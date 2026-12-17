//! Machine session: owns a Link on a worker thread and speaks a controller
//! protocol. `Cmd` is protocol-neutral so other controller families (xTool,
//! Ruida, BJJCZ) can implement their own session loop behind the same API.

use std::collections::VecDeque;
use std::sync::mpsc::{Receiver, TryRecvError};
use std::time::{Duration, Instant};

use serde::Serialize;
use pilight_core::Machine;
use tauri::{AppHandle, Emitter, Manager, Runtime, Wry};

use crate::link::Link;

mod grbl;

thread_local! {
    /// Each connection has a number, chosen by the app (one per laser tab's connection; never reused while the app
    /// runs). Every thread that speaks for a connection knows it, and every laser event carries it (`emit`), so the app
    /// can tell which laser an event is from: several lasers can be connected at once (laser tabs, 2026-12-07). An old
    /// connection closing after a new one is up is told apart the same way (the ComMarker Omni connects in ~10 ms, and
    /// the old one's "closed" then arrived after the new "connected": the UI showed disconnected, 2026-12-04).
    /// 0 = no connection (events from the Add Laser wizard and the laser test, which aren't a session).
    pub static THIS_SESSION: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
}

/// This thread speaks for connection `id` until the guard goes (a command thread opening a connection: what it
/// says while connecting is that connection's).
pub struct AsSession(u64);
impl AsSession {
    pub fn new(id: u64) -> Self {
        AsSession(THIS_SESSION.with(|g| g.replace(id)))
    }
}
impl Drop for AsSession {
    fn drop(&mut self) {
        THIS_SESSION.with(|g| g.set(self.0));
    }
}

/// A laser event as the app gets it: the connection it's from, and what it says.
#[derive(Clone, Serialize)]
pub struct Tagged<T> {
    pub session: u64,
    pub data: T,
}

/// Send a laser event ("laser-…", "xtool-…") from this thread's connection.
pub fn emit<R: Runtime, T: Serialize + Clone>(app: &AppHandle<R>, name: &str, data: T) {
    emit_for(app, THIS_SESSION.with(|g| g.get()), name, data);
}

/// Send a laser event for connection `session` (a command that isn't on the session's thread).
pub fn emit_for<R: Runtime, T: Serialize + Clone>(app: &AppHandle<R>, session: u64, name: &str, data: T) {
    let _ = app.emit(name, Tagged { session, data });
}

/// Tell the UI this thread's connection has closed.
pub fn closed<R: Runtime>(app: &AppHandle<R>) {
    emit(app, "laser-closed", ());
}
mod aliencell;
mod ruida;
mod xtool_d;
mod xtool_v2;

pub use aliencell::ALIENCELL_CONNECT;

pub use ruida::{identify as ruida_identify, identify_usb as ruida_identify_usb, scan as ruida_scan, RUIDA_CONNECT};
pub use grbl::{run_grbl, GRBL_CONNECT};
pub use xtool_d::{XTOOL_D_CONNECT, XTOOL_S1_CONNECT};
pub use xtool_v2::XTOOL_V2_CONNECT;
pub(crate) use xtool_v2::{load_pairing, save_pairing};

pub enum Cmd {
    Line(String),
    Realtime(u8),
    Job(Vec<String>),
    /// trace the job outline (laser off); GRBL treats it as a job
    Frame(Vec<String>),
    /// an xTool V2 job: planned job, machine, material height (mm) and the task
    /// id the machine files it under. The session builds the `PROCESSING.zip`
    /// because the focus height needs the machine's own calibration.
    JobV2(Box<pilight_core::plan::Job>, Box<Machine>, f64, String),
    /// xTool V2: trace this closed path (design mm) with the red dot; machine, material height
    FrameV2(Vec<(f64, f64)>, Box<Machine>, f64),
    /// measure the material (or focus) at this beam position (machine mm), the way the laser's capabilities say
    Measure { x: f64, y: f64, bed_w: f64, bed_h: f64, how: MeasureHow },
    /// xTool V2: take a photo with a machine camera ("far" = workspace), material height (mm)
    CameraSnap(String, f64),
    /// the user answered PiLight's prompt on the laser ("the lid is open")
    PromptOk,
    /// turn the rotary by this many motor steps (negative: the other way), and its steps per rotation; laser off
    RotaryTurn(i64, f64),
    /// xTool V2: move the head (laser off) so the beam is over this point (machine mm,
    /// bed size for limits), then take a close-up with the head camera
    LookAt { x: f64, y: f64, bed_w: f64, bed_h: f64 },
    /// xTool V2: red-dot survey — put the dot at each design point (mm) and
    /// look for it near the expected image position (px): (x, y, img_x, img_y)
    LearnCamera(Box<Machine>, Vec<(f64, f64, f64, f64)>),
    Stop,
    Disconnect,
}

/// What the runner does after a command or a poll: carry on, or end the connection ("Disconnected.").
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Next {
    Go,
    Quit,
}

/// What a session gets from the host with each call: the app (events) and the command queue, for the few
/// waits that must still hear Stop or Disconnect (pairing, the lid prompt).
pub struct Host<'a, R: Runtime = Wry> {
    pub app: &'a AppHandle<R>,
    pub rx: &'a Receiver<Cmd>,
}

impl<R: Runtime> Host<'_, R> {
    /// A line in the Console ("info", "error", "tx", "rx").
    pub fn console(&self, dir: &'static str, text: String) {
        emit(self.app, "laser-console", ConsoleMsg { dir, text });
    }
    /// A problem the user must act on at the laser now (a Stop that didn't get through): in the Console, and shown
    /// over the app.
    pub fn alert(&self, text: String) {
        self.console("error", text.clone());
        emit(self.app, "laser-alert", text);
    }
}

/// What the user asked for while a session was busy waiting (a rotary turning, a link coming back).
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Heard {
    Nothing,
    Stop,
    Quit,
}

impl Heard {
    /// Read the waiting commands: Stop and Disconnect are remembered (Disconnect over Stop), anything else is
    /// refused with `busy`.
    pub fn listen<R: Runtime>(&mut self, h: &Host<R>, busy: &str) {
        loop {
            match h.rx.try_recv() {
                Ok(Cmd::Disconnect) | Err(TryRecvError::Disconnected) => {
                    *self = Heard::Quit;
                    return;
                }
                Ok(Cmd::Stop) | Ok(Cmd::Realtime(0x18)) => {
                    if *self == Heard::Nothing {
                        *self = Heard::Stop;
                    }
                }
                Ok(_) => h.console("error", busy.into()),
                Err(TryRecvError::Empty) => return,
            }
        }
    }
}

/// A laser's session (docs/PLUGINS.md §4.2): the `Cmd` set as methods. The host runs it on its own thread
/// (`run`): it hands each command to its method, then calls `poll` (send, listen, keep alive), and ends the
/// connection when a method or `poll` says `Quit` or the app disconnects. A command a laser doesn't take is
/// ignored unless its session says otherwise.
pub trait Session<R: Runtime = Wry> {
    /// a typed line (the Console, macros, jog)
    fn line(&mut self, _h: &Host<R>, _line: String) {}
    /// a one-byte realtime command (GRBL `!` pause, `~` resume, 0x18 reset)
    fn realtime(&mut self, _h: &Host<R>, _byte: u8) {}
    /// a job as G-code lines
    fn job(&mut self, _h: &Host<R>, _lines: Vec<String>) {}
    /// a frame as G-code lines (laser off)
    fn frame(&mut self, _h: &Host<R>, _lines: Vec<String>) {}
    /// a planned job, built into the laser's own file or moves by its plug-in (`LaserPlugin::job_file`):
    /// machine, material height (mm), and the task id the laser files it under
    fn planned_job(&mut self, _h: &Host<R>, _job: Box<pilight_core::plan::Job>, _m: Box<Machine>, _thickness: f64, _task_id: String) -> Next {
        Next::Go
    }
    /// trace this closed path (design mm); machine, material height
    fn planned_frame(&mut self, _h: &Host<R>, _path: Vec<(f64, f64)>, _m: Box<Machine>, _thickness: f64) {}
    /// measure the material at this beam position (machine mm), the way the laser's capabilities say; the
    /// result is an `xtool-height` event
    fn measure(&mut self, _h: &Host<R>, _x: f64, _y: f64, _bed_w: f64, _bed_h: f64, _how: MeasureHow) {}
    /// a photo with one of the laser's cameras ("far" = the workspace), material height; an `xtool-photo` event
    fn photo(&mut self, _h: &Host<R>, _camera: String, _thickness: f64) -> Next {
        Next::Go
    }
    /// move the head (laser off) over this point and take a close-up with the head camera
    fn look_at(&mut self, _h: &Host<R>, _x: f64, _y: f64, _bed_w: f64, _bed_h: f64) {}
    /// red-dot survey for the camera's placement: (x, y, img_x, img_y) per spot; an `xtool-learn` event
    fn learn_camera(&mut self, _h: &Host<R>, _m: Box<Machine>, _points: Vec<(f64, f64, f64, f64)>) {}
    /// the user answered PiLight's prompt on the laser ("the lid is open")
    fn prompt_ok(&mut self, _h: &Host<R>) {}
    /// turn the rotary by motor steps (galvo cards; gantry rotaries turn with G-code)
    fn rotary_turn(&mut self, h: &Host<R>, _steps: i64, _per_rotation: f64) {
        h.console("error", "PiLight can't turn this laser's rotary by itself.".into());
    }
    fn stop(&mut self, _h: &Host<R>) {}
    /// between commands: send ahead, listen to the laser, keep the link alive. `Quit` when the connection is
    /// lost (the session says why in the Console).
    fn poll(&mut self, h: &Host<R>) -> Next;
    /// the connection is ending, however it ends: leave the laser safe (lights off, lists stopped)
    fn close(&mut self, _h: &Host<R>) {}
}

/// Run a session until it or the app ends the connection, then tell the UI it closed.
pub fn run<R: Runtime>(app: &AppHandle<R>, rx: &Receiver<Cmd>, s: &mut dyn Session<R>) {
    let h = Host { app, rx };
    'main: loop {
        loop {
            let next = match rx.try_recv() {
                Ok(Cmd::Disconnect) | Err(TryRecvError::Disconnected) => break 'main,
                Err(TryRecvError::Empty) => break,
                Ok(Cmd::Line(l)) => { s.line(&h, l); Next::Go }
                Ok(Cmd::Realtime(b)) => { s.realtime(&h, b); Next::Go }
                Ok(Cmd::Job(l)) => { s.job(&h, l); Next::Go }
                Ok(Cmd::Frame(l)) => { s.frame(&h, l); Next::Go }
                Ok(Cmd::JobV2(job, m, thickness, task_id)) => s.planned_job(&h, job, m, thickness, task_id),
                Ok(Cmd::FrameV2(path, m, thickness)) => { s.planned_frame(&h, path, m, thickness); Next::Go }
                Ok(Cmd::Measure { x, y, bed_w, bed_h, how }) => { s.measure(&h, x, y, bed_w, bed_h, how); Next::Go }
                Ok(Cmd::CameraSnap(camera, thickness)) => s.photo(&h, camera, thickness),
                Ok(Cmd::LookAt { x, y, bed_w, bed_h }) => { s.look_at(&h, x, y, bed_w, bed_h); Next::Go }
                Ok(Cmd::LearnCamera(m, points)) => { s.learn_camera(&h, m, points); Next::Go }
                Ok(Cmd::PromptOk) => { s.prompt_ok(&h); Next::Go }
                Ok(Cmd::RotaryTurn(steps, per)) => { s.rotary_turn(&h, steps, per); Next::Go }
                Ok(Cmd::Stop) => { s.stop(&h); Next::Go }
            };
            if next == Next::Quit {
                break 'main;
            }
        }
        if s.poll(&h) == Next::Quit {
            break;
        }
    }
    s.close(&h);
    closed(app);
    h.console("info", "Disconnected.".into());
}

/// How a laser measures the material, as its capabilities say (`capsFor(m).measure` in src/lib/caps.ts,
/// docs/PLUGINS.md §4.7), with the value that way needs. The result is an `xtool-height` event.
#[derive(Clone, Copy, Debug, serde::Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum MeasureHow {
    /// the red dot at a point (X1): how far the empty bed's dot level is above its focus level (the device's
    /// camera data)
    AtPoint {
        #[serde(rename = "bedBelowFocus")]
        bed_below_focus: f64,
    },
    /// its own auto-focus at the field's center (F-series): the lift position it reports on the bare bed, mm
    Center {
        #[serde(rename = "bedZ")]
        bed_z: f64,
    },
    /// its distance sensor, with the bed raised to focus (P-series)
    BedLift,
    /// the head's sensor finds the focus (BSL galvo cards)
    Sensor,
}

#[derive(Clone, Serialize)]
pub struct ConsoleMsg {
    pub dir: &'static str,
    pub text: String,
}

#[derive(Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub state: String,
    pub x: f64,
    pub y: f64,
    pub mx: f64,
    pub my: f64,
    /// third axis (Z, or A on a rotary)
    pub mz: f64,
    pub feed: f64,
    pub s: f64,
    /// false when the controller doesn't report a head position (xTool Wi-Fi)
    pub has_pos: bool,
}

#[derive(Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub running: bool,
    /// `acked`/`total` is the share of the estimated running time (lasers that
    /// don't report progress, like the xTool X1), not lines
    pub by_time: bool,
    /// the job's estimated running time, seconds (0 = the app uses its own)
    pub estimate_s: f64,
    pub sent: usize,
    pub acked: usize,
    pub total: usize,
    pub errors: usize,
    pub elapsed_s: f64,
}

/// How lines are streamed.
#[derive(Clone, Copy)]
pub struct Flow {
    /// bytes allowed in the controller's receive buffer (0 = one line at a time)
    pub rx_limit: usize,
    /// send GRBL `?` status polls
    pub poll_status: bool,
    /// stop the job if a line is not acknowledged within this time
    pub ok_timeout: Option<Duration>,
}

impl Flow {
    /// GRBL character counting: GRBL's receive buffer is 128 bytes, keep one spare.
    pub fn grbl() -> Self {
        Flow { rx_limit: 127, poll_status: true, ok_timeout: None }
    }
    /// Unknown firmware (xTool over USB): one line at a time, no `?` polls,
    /// and stop safely if the machine stops answering.
    pub fn careful() -> Self {
        Flow { rx_limit: 0, poll_status: false, ok_timeout: Some(Duration::from_secs(3)) }
    }
}

/// Sent to the UI after a red-dot measurement.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HeightMsg {
    /// material height in mm (None on failure)
    pub height: Option<f64>,
    pub ok: bool,
}

/// Turn an xTool F2 Ultra report into the X1-shaped events the session already handles:
/// `/work/mode` modes become the X1's state modes and process actions (ready, start, pause,
/// resume, finish, cancel; `P_WORK_DONE` is a finished job). Other F2 Ultra reports are ignored for now.
/// Tell the UI a job file is going to the laser ("sending", with its size) and when that's over
/// ("done" / "failed"): it shows "Sending the job to the laser…" and holds Start meanwhile, so
/// nobody presses Start again thinking nothing happened (the user, 2026-12-02).
fn upload_event<R: Runtime>(app: &AppHandle<R>, state: &str, bytes: usize) {
    emit(app, "laser-upload", serde_json::json!({ "state": state, "kb": (bytes as f64 / 1024.0 * 10.0).round() / 10.0 }));
}

fn strip(l: &str) -> String {
    let l = match l.find(';') {
        Some(i) => &l[..i],
        None => l,
    };
    l.trim().to_string()
}

#[cfg(test)]
mod runner_tests;

#[cfg(test)]
mod tests {
    use super::MeasureHow;

    #[test]
    fn reads_the_measure_requests_the_app_sends() {
        // as `measureHow` in src/lib/caps.ts writes them
        let r = |j: &str| serde_json::from_str::<MeasureHow>(j).unwrap();
        assert!(matches!(r(r#"{"kind":"atPoint","bedBelowFocus":1.25}"#), MeasureHow::AtPoint { bed_below_focus } if bed_below_focus == 1.25));
        assert!(matches!(r(r#"{"kind":"center","bedZ":7.62}"#), MeasureHow::Center { bed_z } if bed_z == 7.62));
        assert!(matches!(r(r#"{"kind":"bedLift"}"#), MeasureHow::BedLift));
        assert!(matches!(r(r#"{"kind":"sensor"}"#), MeasureHow::Sensor));
        assert!(serde_json::from_str::<MeasureHow>(r#"{"kind":"guess"}"#).is_err());
    }
}
