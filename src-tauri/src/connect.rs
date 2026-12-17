//! How a laser plug-in connects (docs/PLUGINS.md §4.2). Each plug-in's session side is a `Connect`, kept next to
//! its session (`session/grbl.rs`, `session/xtool_d.rs`, `session/xtool_v2/`, `bsl_session.rs`, `jcz_session.rs`):
//! which connection kinds it opens for a laser, and how it opens one and starts its session. `connect` finds it by
//! the laser's plug-in id (`pilight_core::plugin::plugin_for`); nothing here goes by controller, family or model.
//! The virtual laser plays any laser as a GRBL machine.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{channel, Receiver};
use std::sync::Arc;
use std::time::{Duration, Instant};

use pilight_core::Machine;
use tauri::{AppHandle, State};

use crate::link::{self, Link, SerialLink, TcpLink, VirtualLink};
use crate::session::{Cmd, Flow};
use crate::{bsl_session, jcz_session, session, start_session, AppState, R};

/// What a plug-in needs to start its session.
pub struct Cx<'a> {
    pub app: AppHandle,
    /// the connection's number (the app's, for this tab)
    pub id: u64,
    /// the laser's id in the list (one laser connects in one tab only)
    pub machine_id: String,
    pub kind: &'a str,
    pub address: &'a str,
    /// the virtual laser's playback speed, this connection's own
    pub speed: Arc<AtomicU64>,
    pub state: &'a State<'a, AppState>,
}

impl Cx<'_> {
    /// Run a session on its own thread; the app's commands reach it through `rx`.
    pub fn start(&self, run: impl FnOnce(AppHandle, Receiver<Cmd>) + Send + 'static) {
        let (tx, rx) = channel();
        let app = self.app.clone();
        start_session(self.state, self.id, &self.machine_id, self.kind, self.address, self.speed.clone(), tx, move || run(app, rx));
    }
}

/// A laser plug-in's connect side.
pub trait Connect: Sync {
    /// the plug-in it belongs to (`LaserPlugin::id`)
    fn id(&self) -> &'static str;
    /// Whether it opens connection `kind` for this laser: `Ok(true)` it does, `Ok(false)` that kind isn't one of
    /// its (the app says why), `Err` its own reason this laser can't use it.
    fn opens(&self, kind: &str, m: &Machine) -> Result<bool, String>;
    /// Open `kind` at `address` and start the session (only for a kind `opens` took).
    fn open(&self, cx: &Cx, kind: &str, address: &str, machine: Machine) -> R<()>;
}

/// Every plug-in's session.
pub fn connectors() -> [&'static dyn Connect; 8] {
    [&session::GRBL_CONNECT, &session::ALIENCELL_CONNECT, &session::XTOOL_D_CONNECT, &session::XTOOL_S1_CONNECT, &session::XTOOL_V2_CONNECT, &bsl_session::CONNECT, &jcz_session::CONNECT, &session::RUIDA_CONNECT]
}

pub fn connector(id: &str) -> Option<&'static dyn Connect> {
    connectors().into_iter().find(|c| c.id() == id)
}

/// Which plug-in opens `kind` for this laser, or why none does.
pub fn route(kind: &str, m: &Machine) -> Result<&'static dyn Connect, String> {
    let plugin = pilight_core::plugin::plugin_for(m);
    match connector(plugin.id()).map(|c| c.opens(kind, m).map(|ok| ok.then_some(c))) {
        Some(Ok(Some(c))) => Ok(c),
        Some(Err(e)) => Err(e),
        None | Some(Ok(None)) => Err(refused(kind, plugin.name())),
    }
}

/// Why a laser's plug-in doesn't open a connection kind.
fn refused(kind: &str, name: &str) -> String {
    match kind {
        "usb-galvo" => format!("A USB galvo connection is for lasers on a BSL or JCZ (EZCAD) card, not {name} lasers."),
        "xtool-wifi" => "Wi-Fi control is supported for the xTool D1 / D1 Pro / D1 Pro 2.0. Connect the S1 with USB.".into(),
        "xtool-v2" => "This connection is for xTool's newer network models (X1, M2, F2, P2, M1 …).".into(),
        "aliencell" => "This connection is for Aliencell lasers on Wi-Fi.".into(),
        "ruida" => "This connection is for lasers with a Ruida controller.".into(),
        "serial" | "tcp" => format!("{name} machines need their own driver, which is not written yet. Use the virtual laser to test jobs."),
        other => format!("unknown connection type {other}"),
    }
}

pub fn connect(app: AppHandle, state: &State<AppState>, id: u64, kind: &str, address: &str, machine: Machine) -> R<()> {
    let speed = Arc::new(AtomicU64::new(state.sim_speed.load(Ordering::Relaxed)));
    let cx = Cx { app, id, machine_id: machine.id.clone(), kind, address, speed, state };
    // the virtual laser plays any laser as a GRBL machine
    if kind == "virtual" {
        return stream(&cx, kind, address, machine, Flow::grbl());
    }
    route(kind, &machine)?.open(&cx, kind, address, machine)
}

/// Lasers that take G-code line by line (GRBL, the xTool D-series and S1 over USB or the network), and the virtual
/// laser.
pub fn stream(cx: &Cx, kind: &str, address: &str, machine: Machine, flow: Flow) -> R<()> {
    let link: Box<dyn Link> = match kind {
        "virtual" => {
            let app2 = cx.app.clone();
            let m = machine.clone();
            // x0, y0, x1, y1 (design mm), power, feed, z0, z1 (Z / A axis)
            let mut batch: Vec<[f32; 8]> = Vec::new();
            let mut last = Instant::now();
            Box::new(VirtualLink::new(
                machine.bed_w,
                machine.bed_h,
                machine.max_rate,
                cx.speed.clone(),
                Box::new(move |burns| {
                    for b in burns {
                        let (x0, y0) = m.to_design(b.x0 as f64, b.y0 as f64);
                        let (x1, y1) = m.to_design(b.x1 as f64, b.y1 as f64);
                        batch.push([x0 as f32, y0 as f32, x1 as f32, y1 as f32, b.power, b.feed, b.z0, b.z1]);
                    }
                    if last.elapsed() > Duration::from_millis(30) || batch.len() > 20000 {
                        crate::session::emit(&app2, "laser-burns", std::mem::take(&mut batch));
                        last = Instant::now();
                    }
                }),
            ))
        }
        "serial" => Box::new(SerialLink::open(address, machine.baud)?),
        "tcp" => Box::new(TcpLink::open(address)?),
        other => return Err(format!("unknown connection type {other}")),
    };
    // everything over USB and the network goes in the connection log (not the virtual laser)
    let link: Box<dyn Link> = if kind == "virtual" { link } else { Box::new(link::Logged::new(link)) };
    cx.start(move |app, rx| session::run_grbl(app, link, machine, rx, flow));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use pilight_core::machine::{presets, Controller};

    /// The routing before the plug-ins connected themselves (`connect` as of 2026-12-06): which plug-in's session
    /// opened a connection kind for a laser, or the message refusing it. "virtual" isn't routed.
    fn old_route(kind: &str, m: &Machine) -> Result<&'static str, String> {
        let plugin = pilight_core::plugin::plugin_for(m);
        match (plugin.id(), kind) {
            ("bsl", "usb-galvo") => Ok("bsl"),
            ("jcz", "usb-galvo") => Ok("jcz"),
            (_, "usb-galvo") => Err(format!("A USB galvo connection is for lasers on a BSL or JCZ (EZCAD) card, not {} lasers.", plugin.name())),
            ("xtool-d", "xtool-wifi") if m.family == "xtool-d" => Ok("xtool-d"),
            (_, "xtool-wifi") => Err("Wi-Fi control is supported for the xTool D1 / D1 Pro / D1 Pro 2.0. Connect the S1 with USB.".into()),
            ("xtool-v2", "xtool-v2") => Ok("xtool-v2"),
            (_, "xtool-v2") => Err("This connection is for xTool's newer network models (X1, M2, F2, P2, M1 …).".into()),
            // a driver of its own since 2026-12-14; over USB too since 2026-12-17
            ("ruida", "serial") => Ok("ruida"),
            (_, "serial" | "tcp") => match plugin.id() {
                "grbl" | "xtool-s1" => Ok(plugin.id()),
                "xtool-d" if m.family == "xtool-d" => Ok("xtool-d"),
                "xtool-d" | "xtool-v2" => Err("This xTool model uses xTool's newer encrypted protocol, which PiLight can't drive yet. Use the virtual laser to test jobs.".into()),
                _ => Err(format!("{} machines need their own driver, which is not written yet. Use the virtual laser to test jobs.", plugin.name())),
            },
            (_, other) => Err(format!("unknown connection type {other}")),
        }
    }

    #[test]
    fn every_plugin_with_a_session_connects_itself() {
        for p in pilight_core::plugin::plugins() {
            assert!(connector(p.id()).is_some(), "{}", p.id());
        }
        let ids: Vec<_> = connectors().iter().map(|c| c.id()).collect();
        assert!(ids.iter().all(|id| pilight_core::plugin::plugin_by_id(id).is_some()), "{ids:?}");
    }

    #[test]
    fn routes_as_before() {
        let kinds = ["serial", "tcp", "usb-galvo", "xtool-wifi", "xtool-v2", "file", "bogus"];
        let families = ["", "xtool-d", "xtool-s1", "xtool-v2", "other"];
        let controllers = [Controller::Grbl, Controller::Xtool, Controller::Bjjcz, Controller::Bsl, Controller::Ruida];
        let mut n = 0;
        for base in presets() {
            for c in controllers {
                for f in families {
                    let m = Machine { controller: c, family: f.into(), ..base.clone() };
                    for k in kinds {
                        assert_eq!(route(k, &m).map(|c| c.id()), old_route(k, &m), "{k} for {c:?} / {f:?} ({})", base.id);
                        n += 1;
                    }
                }
            }
        }
        assert!(n > 500, "{n}");
    }
}
