//! Ruida controllers over the network (UDP) and over USB. PROTOTYPE, 2026-12-14: written from public descriptions of the protocol
//! (sources in `pilight_core::ruida_job`) and tried only against a stand-in (`crates/core/examples/virtual-ruida`),
//! never a real Ruida.
//!
//! PiLight sends packets to the laser's port 50200 and listens on this computer's 40200, where a Ruida always answers
//! (so one program at a time can talk to one, RDWorks or LightBurn included). Every packet is acknowledged with one
//! byte; questions (`DA 00`) then get a second packet with the value.
//!
//! Over USB (added 2026-12-17, from MeerK40t's notes on a recorded RDC6442: `meerk40t/ruida/usb_transport.py`) the
//! controller is a serial port (an FTDI chip, 0403:6001). The bytes are scrambled the same way, but there is no
//! checksum and the controller acknowledges nothing: only questions are answered. So PiLight asks for the status
//! after a Stop and after a job is sent, to know the laser is still listening.
//!
//! How a job starts is the laser's `jobStart` option: "panel" (default) stores it on the controller and the user starts
//! it at the laser's panel; "run" sends it to run at once.
//!
//! Safe by design: head moves use only the laser-off kinds (`D9` option 00 and 02), nothing writes the controller's
//! settings (`DA 01`), and packets of a job are never sent twice unless the laser asks (a repeated packet would
//! repeat its relative moves).

use std::net::{SocketAddr, ToSocketAddrs, UdpSocket};

use super::*;
use crate::connect::{Connect, Cx};
use pilight_core::ruida::{self, Reply};
use pilight_core::ruida_job::{num5, read5, split};

/// How long a packet may wait for its acknowledgement while a job is sent (the laser may be busy storing it).
const ACK_WAIT: Duration = Duration::from_secs(4);
/// The same for a question or an order.
const QUICK: Duration = Duration::from_millis(600);
/// Frames run at this speed, mm/s.
const FRAME_SPEED: f64 = 100.0;

pub struct RuidaConnect;
pub static RUIDA_CONNECT: RuidaConnect = RuidaConnect;

impl Connect for RuidaConnect {
    fn id(&self) -> &'static str {
        "ruida"
    }
    fn opens(&self, kind: &str, _m: &Machine) -> Result<bool, String> {
        match kind {
            "ruida" | "serial" => Ok(true),
            _ => Ok(false),
        }
    }
    fn open(&self, cx: &Cx, kind: &str, address: &str, machine: Machine) -> Result<(), String> {
        let (link, about) = if kind == "serial" {
            open_usb(address, ruida::key_of(&machine))?
        } else {
            open(address, ruida::UDP_TO_LASER, ruida::UDP_FROM_LASER, ruida::key_of(&machine))?
        };
        cx.start(move |app, rx| run_ruida(app, rx, link, about, machine));
        Ok(())
    }
}

/// What a Ruida at this address says it is (Test link, the Add Laser wizard). Nothing moves.
pub fn identify(address: &str, m: &Machine) -> Result<String, String> {
    let (_, a) = open(address, ruida::UDP_TO_LASER, ruida::UDP_FROM_LASER, ruida::key_of(m))?;
    Ok(a.name())
}

/// What a Ruida on this USB port says it is (Test link). Only asks questions: nothing moves.
pub fn identify_usb(port: &str, m: &Machine) -> Result<String, String> {
    let (_, a) = open_usb(port, ruida::key_of(m))?;
    Ok(a.name())
}

/// What the controller said on connecting.
struct About {
    /// the controller's card number (its high half names the model)
    card: i64,
    key: u8,
    /// its work area, mm
    bed: Option<(f64, f64)>,
}

impl About {
    fn name(&self) -> String {
        let bed = self.bed.map(|(w, h)| format!(", {w:.0} × {h:.0} mm")).unwrap_or_default();
        format!("Ruida controller (card {:04X}{bed})", (self.card >> 16) & 0xFFFF)
    }
}

/// Every Ruida among these addresses and what it says it is (Find my Laser): each is asked "are you there?", then
/// the ones that answer, what they are. Nothing moves. Nothing if another program holds the port Ruidas answer to.
pub fn scan(hosts: &[std::net::Ipv4Addr]) -> Vec<(String, String)> {
    scan_on(hosts, ruida::UDP_TO_LASER, ruida::UDP_FROM_LASER)
}

fn scan_on(hosts: &[std::net::Ipv4Addr], to_port: u16, from_port: u16) -> Vec<(String, String)> {
    let mut seen: Vec<std::net::IpAddr> = Vec::new();
    {
        let Ok(sock) = UdpSocket::bind(("0.0.0.0", from_port)) else { return Vec::new() };
        let _ = sock.set_read_timeout(Some(Duration::from_millis(100)));
        let p = ruida::udp_packet(&[ruida::ENQ], ruida::MAGICS[0]);
        for h in hosts {
            let _ = sock.send_to(&p, (*h, to_port));
        }
        let end = Instant::now() + Duration::from_millis(1500);
        let mut b = [0u8; 64];
        while Instant::now() < end {
            if let Ok((1, from)) = sock.recv_from(&mut b) {
                if ruida::key_from_ack(b[0]).is_some() && !seen.contains(&from.ip()) {
                    seen.push(from.ip());
                }
            }
        }
    }
    seen.into_iter()
        .filter_map(|ip| open(&ip.to_string(), to_port, from_port, None).ok().map(|(_, a)| (ip.to_string(), a.name())))
        .collect()
}

// ------------------------------------------------------------------ the link

/// How the bytes travel.
enum Wire {
    /// the network: a checksum on every packet, and every packet acknowledged
    Udp { sock: UdpSocket, to: SocketAddr },
    /// USB serial: no checksum and no acknowledgements. `inbox`: what the controller said, unscrambled
    Usb { port: Box<dyn crate::link::Link>, inbox: Vec<u8> },
}

struct Link_ {
    wire: Wire,
    key: u8,
    /// answers that came while waiting for an acknowledgement
    early: Vec<Vec<u8>>,
}

#[derive(Debug, PartialEq)]
enum Fail {
    /// nothing came back in time
    Silent,
    /// the laser refused the packet
    Refused,
    Net(String),
}

impl Fail {
    fn text(&self) -> String {
        match self {
            Fail::Silent => "the laser didn't answer".into(),
            Fail::Refused => "the laser refused it".into(),
            Fail::Net(e) => e.clone(),
        }
    }
}

fn open(address: &str, to_port: u16, from_port: u16, key: Option<u8>) -> Result<(Link_, About), String> {
    let host = address.trim().split(':').next().unwrap_or("");
    if host.is_empty() {
        return Err("Enter the laser's IP address first (it's on the laser's panel, in its network settings).".into());
    }
    let to = (host, to_port)
        .to_socket_addrs()
        .map_err(|e| format!("{host} isn't an address PiLight can reach: {e}"))?
        .find(|a| a.is_ipv4())
        .ok_or_else(|| format!("{host} has no IPv4 address."))?;
    let sock = UdpSocket::bind(("0.0.0.0", from_port))
        .map_err(|e| format!("Another program is already listening for a Ruida on this computer (UDP port {from_port}: {e}). Close RDWorks, LightBurn or the other laser's connection, then try again."))?;
    let mut l = Link_ { wire: Wire::Udp { sock, to }, key: key.unwrap_or(ruida::MAGICS[0]), early: Vec::new() };
    if key.is_none() {
        l.find_key().map_err(|e| format!("{e} ({host})"))?;
    }
    let card = l
        .get(ruida::MEM_CARD)
        .map_err(|e| format!("No Ruida answered at {host}: {}. Check the address on the laser's panel, and that the laser is on this network.", e.text()))?;
    let bed = match (l.get(ruida::MEM_BED_X), l.get(ruida::MEM_BED_Y)) {
        (Ok(x), Ok(y)) if x > 0 && y > 0 => Some((x as f64 / 1000.0, y as f64 / 1000.0)),
        _ => None,
    };
    let about = About { card, key: l.key, bed };
    Ok((l, about))
}

/// A Ruida's USB port: 8 bits, no parity, DTR and RTS on. The speed doesn't matter (the chip isn't a real serial line).
struct UsbPort {
    name: String,
    port: Box<dyn serialport::SerialPort>,
}

impl crate::link::Link for UsbPort {
    fn describe(&self) -> String {
        format!("USB {}", self.name)
    }
    fn write_all(&mut self, b: &[u8]) -> std::io::Result<()> {
        std::io::Write::write_all(&mut self.port, b)
    }
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        match std::io::Read::read(&mut self.port, buf) {
            Ok(n) => Ok(n),
            Err(e) if e.kind() == std::io::ErrorKind::TimedOut => Ok(0),
            Err(e) => Err(e),
        }
    }
}

fn open_usb(port: &str, key: Option<u8>) -> Result<(Link_, About), String> {
    let name = port.trim();
    if name.is_empty() {
        return Err("Choose the laser's USB port first.".into());
    }
    let mut sp = serialport::new(name, 115_200)
        .flow_control(serialport::FlowControl::None)
        .timeout(Duration::from_millis(5))
        .open()
        .map_err(|e| format!("Couldn't open {name}: {e}. Is another program (LightBurn, RDWorks) using the laser? Close it, then try again."))?;
    let _ = sp.write_data_terminal_ready(true);
    let _ = sp.write_request_to_send(true);
    open_wire(Box::new(UsbPort { name: name.into(), port: sp }), key)
}

/// Ask the controller on a USB link what it is. Without acknowledgements the key can't be found by "are you
/// there?", and trying keys would send the controller bytes that mean something else under its real one: so the
/// laser's own key, or the usual 88, and nothing else.
fn open_wire(port: Box<dyn crate::link::Link>, key: Option<u8>) -> Result<(Link_, About), String> {
    let at = port.describe();
    let mut l = Link_ { wire: Wire::Usb { port, inbox: Vec::new() }, key: key.unwrap_or(ruida::MAGICS[0]), early: Vec::new() };
    // a port that was just opened may take a moment
    let mut card = l.get(ruida::MEM_CARD);
    for _ in 0..2 {
        if matches!(card, Err(Fail::Silent)) {
            card = l.get(ruida::MEM_CARD);
        }
    }
    let card = card.map_err(|e| {
        let more = if key.is_none() { " If its controller isn't one of the usual ones, choose its key in Laser Settings (Controller key)." } else { " Check the Controller key in Laser Settings." };
        format!("No Ruida answered on {at}: {}. Check that the laser is switched on, that this is its port, and that LightBurn or RDWorks isn't connected to it.{more}", e.text())
    })?;
    let bed = match (l.get(ruida::MEM_BED_X), l.get(ruida::MEM_BED_Y)) {
        (Ok(x), Ok(y)) if x > 0 && y > 0 => Some((x as f64 / 1000.0, y as f64 / 1000.0)),
        _ => None,
    };
    let about = About { card, key: l.key, bed };
    Ok((l, about))
}

impl Link_ {
    fn usb(&self) -> bool {
        matches!(self.wire, Wire::Usb { .. })
    }

    /// Where the laser is, for the Console.
    fn at(&self) -> String {
        match &self.wire {
            Wire::Udp { to, .. } => to.ip().to_string(),
            Wire::Usb { port, .. } => port.describe(),
        }
    }

    /// USB: take what the controller has said so far into the inbox.
    fn usb_read(&mut self) -> Result<usize, Fail> {
        let key = self.key;
        let Wire::Usb { port, inbox } = &mut self.wire else { return Ok(0) };
        let mut b = [0u8; 512];
        let n = port.read(&mut b).map_err(|e| Fail::Net(format!("the USB connection failed: {e}")))?;
        inbox.extend(b[..n].iter().map(|&x| ruida::unscramble(x, key)));
        Ok(n)
    }

    /// USB: ask for a value. The answer is found in whatever the controller sends (`DA 01` + address + value).
    fn usb_get(&mut self, mem: u16) -> Result<i64, Fail> {
        self.hush();
        let q = ruida::ask(mem);
        self.send(&q, QUICK)?;
        let a = [q[0], 0x01, q[2], q[3]];
        let end = Instant::now() + QUICK;
        loop {
            self.usb_read()?;
            if let Wire::Usb { inbox, .. } = &self.wire {
                if let Some(i) = inbox.windows(4).position(|w| w == &a[..]) {
                    if inbox.len() >= i + 9 {
                        return Ok(read5(&inbox[i + 4..]));
                    }
                }
            }
            if Instant::now() >= end {
                return Err(Fail::Silent);
            }
        }
    }

    /// The next packet from the laser, within `wait` (the network only).
    fn hear(&mut self, wait: Duration) -> Result<Option<Vec<u8>>, Fail> {
        let end = Instant::now() + wait;
        let mut b = [0u8; 2048];
        loop {
            let left = end.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Ok(None);
            }
            let Wire::Udp { sock, to } = &self.wire else { return Ok(None) };
            sock.set_read_timeout(Some(left.max(Duration::from_millis(1)))).map_err(|e| Fail::Net(e.to_string()))?;
            match sock.recv_from(&mut b) {
                // only this laser (a second Ruida answers to the same port)
                Ok((n, from)) if n > 0 && from.ip() == to.ip() => return Ok(Some(b[..n].to_vec())),
                Ok(_) => {}
                // Windows reports a closed port at the other end as a reset: the laser may still be starting
                Err(e) if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut | std::io::ErrorKind::ConnectionReset | std::io::ErrorKind::Interrupted) => {}
                Err(e) => return Err(Fail::Net(e.to_string())),
            }
        }
    }

    /// Forget anything that came late.
    fn hush(&mut self) {
        self.early.clear();
        match &mut self.wire {
            Wire::Udp { sock, .. } => {
                let mut b = [0u8; 2048];
                if sock.set_nonblocking(true).is_ok() {
                    while sock.recv_from(&mut b).is_ok() {}
                }
                let _ = sock.set_nonblocking(false);
            }
            Wire::Usb { port, inbox } => {
                let mut b = [0u8; 512];
                // no more than a moment's worth, should the controller never fall silent
                for _ in 0..32 {
                    if !matches!(port.read(&mut b), Ok(n) if n > 0) {
                        break;
                    }
                }
                inbox.clear();
            }
        }
    }

    /// Send a packet of commands and wait for its acknowledgement. Sent again only when the laser asks.
    /// Over USB the commands are written and nothing is waited for: the controller acknowledges nothing there.
    fn send(&mut self, commands: &[u8], wait: Duration) -> Result<(), Fail> {
        let key = self.key;
        if let Wire::Usb { port, .. } = &mut self.wire {
            let body: Vec<u8> = commands.iter().map(|&b| ruida::scramble(b, key)).collect();
            return port.write_all(&body).map_err(|e| Fail::Net(format!("couldn't send to the laser over USB: {e}")));
        }
        let p = ruida::udp_packet(commands, self.key);
        for _ in 0..4 {
            if let Wire::Udp { sock, to } = &self.wire {
                sock.send_to(&p, *to).map_err(|e| Fail::Net(format!("couldn't send to the laser: {e}")))?;
            }
            let end = Instant::now() + wait;
            loop {
                let Some(d) = self.hear(end.saturating_duration_since(Instant::now()))? else { return Err(Fail::Silent) };
                if d.len() > 1 {
                    self.early.push(d);
                    continue;
                }
                match ruida::reply(d[0], self.key) {
                    Some(Reply::Got) => return Ok(()),
                    Some(Reply::Again) => break,
                    Some(Reply::Error) => return Err(Fail::Refused),
                    _ => {}
                }
            }
        }
        Err(Fail::Refused)
    }

    /// Ask for a value.
    fn get(&mut self, mem: u16) -> Result<i64, Fail> {
        if self.usb() {
            return self.usb_get(mem);
        }
        self.hush();
        let q = ruida::ask(mem);
        self.send(&q, QUICK)?;
        let end = Instant::now() + QUICK;
        loop {
            let d = match self.early.pop() {
                Some(d) => d,
                None => self.hear(end.saturating_duration_since(Instant::now()))?.ok_or(Fail::Silent)?,
            };
            let un = ruida::unscramble_all(&d, self.key);
            // the answer alone, or after a checksum
            let a = [q[0], 0x01, q[2], q[3]];
            for at in [0, 2] {
                if un.len() >= at + 9 && un[at..at + 4] == a {
                    return Ok(read5(&un[at + 4..]));
                }
            }
        }
    }

    /// Which key this controller scrambles with: its acknowledgement of "are you there?" shows it.
    fn find_key(&mut self) -> Result<(), String> {
        let mut odd = None;
        for _ in 0..3 {
            self.hush();
            let Wire::Udp { sock, to } = &self.wire else { return Err("A Ruida on USB doesn't show its key".into()) };
            sock.send_to(&ruida::udp_packet(&[ruida::ENQ], ruida::MAGICS[0]), *to).map_err(|e| format!("Couldn't send to the laser: {e}"))?;
            while let Some(d) = self.hear(Duration::from_secs(1)).map_err(|e| e.text())? {
                if d.len() != 1 {
                    continue;
                }
                match ruida::key_from_ack(d[0]) {
                    Some(k) => {
                        self.key = k;
                        return Ok(());
                    }
                    None => {
                        odd = Some(d[0]);
                        break;
                    }
                }
            }
        }
        Err(match odd {
            Some(b) => format!("Something answered ({b:02x}), but not the way PiLight knows a Ruida to. Please report it, with the controller's model"),
            None => "No Ruida answered. Check the address on the laser's panel, and that the laser is switched on and on this network".into(),
        })
    }
}

// ------------------------------------------------------------------ the session

enum Job {
    None,
    /// on the controller, waiting for Start on its panel
    Stored { name: String, est_s: f64 },
    /// sent to run at once; the laser hasn't said it's running yet
    Sent { since: Instant, est_s: f64 },
    Running { since: Instant, est_s: f64, quiet: u32 },
}

struct Frame {
    /// µm, the next corner first
    to: std::collections::VecDeque<(i64, i64)>,
    speed: f64,
    /// when the move under way was sent
    sent: Option<Instant>,
}

pub(super) struct RuidaSession {
    link: Link_,
    job: Job,
    frame: Option<Frame>,
    paused: bool,
    busy: bool,
    moving: bool,
    /// µm
    pos: Option<(i64, i64)>,
    bed: (f64, f64),
    heard: Instant,
    asked: Instant,
    /// homing: the controller may not answer until it's done
    homing: Option<Instant>,
}

fn run_ruida<R: Runtime>(app: AppHandle<R>, rx: Receiver<Cmd>, link: Link_, about: About, m: Machine) {
    let h = Host { app: &app, rx: &rx };
    h.console("info", format!("Connected to a {} at {} (key {:02X}).", about.name(), link.at(), about.key));
    h.console("info", "PiLight's Ruida support is a first version that has not run on a real laser yet. Stay at the laser, and try a small job at low power first.".into());
    if let Some((w, d)) = about.bed.filter(|(w, d)| (w - m.bed_w).abs() > 1.0 || (d - m.bed_h).abs() > 1.0) {
        h.console("error", format!("The laser says its work area is {w:.0} × {d:.0} mm, but PiLight has {:.0} × {:.0} mm. Change it in Laser Settings ▸ Machine & Work Area, or jobs will land in the wrong place.", m.bed_w, m.bed_h));
    }
    let now = Instant::now();
    let mut s = RuidaSession { link, job: Job::None, frame: None, paused: false, busy: false, moving: false, pos: None, bed: (m.bed_w, m.bed_h), heard: now, asked: now - Duration::from_secs(1), homing: None };
    super::run(&app, &rx, &mut s);
}

fn progress<R: Runtime>(h: &Host<R>, running: bool, est_s: f64, elapsed_s: f64, whole: bool) {
    let total = (est_s * 1000.0).max(1.0) as usize;
    // the laser doesn't say how far it is: by time, and not finished until it says so
    let acked = if whole { total } else { ((elapsed_s * 1000.0) as usize).min(total * 99 / 100) };
    super::emit(h.app, "laser-progress", Progress { running, by_time: true, estimate_s: est_s, sent: total, acked, total, elapsed_s, ..Default::default() });
}

impl RuidaSession {
    fn order<R: Runtime>(&mut self, h: &Host<R>, c: &[u8], what: &str) -> bool {
        self.link.hush();
        match self.link.send(c, QUICK) {
            Ok(()) => {
                self.heard = Instant::now();
                true
            }
            Err(e) => {
                h.console("error", format!("{what}: {}.", e.text()));
                false
            }
        }
    }

    /// Why the laser can't take a job, frame or move now.
    fn not_ready(&self) -> Option<String> {
        if self.homing.is_some() {
            Some("The laser is homing. Wait until it's done.".into())
        } else if self.frame.is_some() {
            Some("The laser is framing. Wait until it's done, or press Stop.".into())
        } else if self.busy || self.paused {
            Some("The laser is running a job. Stop it or wait for it to finish.".into())
        } else if self.moving {
            Some("The laser is moving. Wait a moment and try again.".into())
        } else {
            None
        }
    }

    fn status<R: Runtime>(&self, h: &Host<R>) {
        let state = match () {
            _ if self.paused => "Hold",
            _ if self.homing.is_some() => "Home",
            _ if self.busy || self.frame.is_some() => "Run",
            _ if self.moving => "Jog",
            _ => "Idle",
        };
        let (x, y) = self.pos.map_or((0.0, 0.0), |(x, y)| (x as f64 / 1000.0, y as f64 / 1000.0));
        super::emit(h.app, "laser-status", Status { state: state.into(), x, y, mx: x, my: y, has_pos: self.pos.is_some(), ..Default::default() });
    }

    fn ask(&mut self) -> Result<(), Fail> {
        let st = self.link.get(ruida::MEM_STATUS)?;
        let x = self.link.get(ruida::MEM_X)?;
        let y = self.link.get(ruida::MEM_Y)?;
        self.busy = st & ruida::STATUS_JOB != 0;
        self.moving = st & ruida::STATUS_MOVING != 0;
        self.pos = Some((x, y));
        self.heard = Instant::now();
        Ok(())
    }

    /// What the laser's "running a job" means for the job PiLight sent.
    fn follow_job<R: Runtime>(&mut self, h: &Host<R>) {
        self.job = match std::mem::replace(&mut self.job, Job::None) {
            Job::Stored { est_s, .. } | Job::Sent { est_s, .. } if self.busy => {
                h.console("info", "The job is running.".into());
                progress(h, true, est_s, 0.0, false);
                Job::Running { since: Instant::now(), est_s, quiet: 0 }
            }
            Job::Sent { since, est_s } if since.elapsed() > Duration::from_secs(20) => {
                h.console("error", "The laser took the job but hasn't said it's running. Look at its panel: it may be showing a message.".into());
                progress(h, false, est_s, 0.0, false);
                Job::None
            }
            Job::Running { since, est_s, .. } if self.busy || self.paused => {
                progress(h, true, est_s, since.elapsed().as_secs_f64(), false);
                Job::Running { since, est_s, quiet: 0 }
            }
            // idle twice running, so one odd answer doesn't end it
            Job::Running { since, est_s, quiet } if quiet < 1 => Job::Running { since, est_s, quiet: quiet + 1 },
            Job::Running { since, est_s, .. } => {
                let t = since.elapsed().as_secs_f64();
                h.console("info", format!("The job ended after {t:.1} s."));
                progress(h, false, est_s, t, true);
                Job::None
            }
            j => j,
        };
    }

    fn follow_frame<R: Runtime>(&mut self, h: &Host<R>) {
        let Some(f) = &mut self.frame else { return };
        let Some(&(x, y)) = f.to.front() else {
            self.frame = None;
            return h.console("info", "Framing done.".into());
        };
        if let Some(sent) = f.sent {
            if self.pos.is_some_and(|p| (p.0 - x).abs() <= 50 && (p.1 - y).abs() <= 50) {
                f.to.pop_front();
                f.sent = None;
            } else if sent.elapsed() > Duration::from_secs(60) {
                self.frame = None;
                h.console("error", "The laser didn't reach the frame's next corner, so framing stopped.".into());
                self.halt(h);
            }
            return;
        }
        f.sent = Some(Instant::now());
        // 00: laser off, to an absolute position
        let mut c = vec![0xC9, 0x02];
        c.extend(num5((f.speed * 1000.0) as i64));
        c.extend([0xD9, 0x10, 0x00]);
        c.extend(num5(x));
        c.extend(num5(y));
        if !self.order(h, &c, "Framing stopped") {
            self.frame = None;
            self.halt(h);
        }
    }

    /// Stop, sent until the laser takes it. Says so at once when it doesn't.
    fn halt<R: Runtime>(&mut self, h: &Host<R>) -> bool {
        for _ in 0..4 {
            self.link.hush();
            // USB acknowledges nothing: the laser took Stop if it still answers a question after it
            if self.link.send(&[0xD8, 0x01], QUICK).is_ok() && (!self.link.usb() || self.link.get(ruida::MEM_STATUS).is_ok()) {
                self.heard = Instant::now();
                return true;
            }
        }
        h.alert("The laser didn't answer Stop. Stop it at the laser now: its Stop button, or the emergency stop.".into());
        false
    }

    /// Send a job's commands, packet by packet. `Ok(false)`: Stop was pressed on the way. `quit`: Disconnect was.
    fn upload<R: Runtime>(&mut self, h: &Host<R>, commands: &[u8], runs: bool, quit: &mut bool) -> Result<bool, String> {
        // answers still under way would be taken for this job's acknowledgements
        self.link.get(ruida::MEM_STATUS).map_err(|e| e.text())?;
        self.link.hush();
        let mut heard = Heard::Nothing;
        let mut packet: Vec<u8> = Vec::with_capacity(ruida::MAX_PACKET);
        let cmds = split(commands);
        for (i, c) in cmds.iter().enumerate() {
            packet.extend_from_slice(c);
            if cmds.get(i + 1).is_some_and(|n| packet.len() + n.len() <= ruida::MAX_PACKET) {
                continue;
            }
            self.link.send(&packet, ACK_WAIT).map_err(|e| e.text())?;
            self.heard = Instant::now();
            packet.clear();
            heard.listen(h, "The job is still on its way to the laser.");
            *quit = heard == Heard::Quit;
            // a job that runs as it arrives stops at once; one being stored is finished (it runs only from the
            // panel), so the controller isn't left in the middle of a file
            if heard != Heard::Nothing && runs {
                self.halt(h);
                return Ok(false);
            }
        }
        // USB acknowledges nothing: the job got there if the laser still answers (it may be busy storing it)
        if self.link.usb() {
            let end = Instant::now() + ACK_WAIT;
            while let Err(e) = self.link.get(ruida::MEM_STATUS) {
                if matches!(e, Fail::Net(_)) || Instant::now() >= end {
                    return Err(e.text());
                }
            }
            self.heard = Instant::now();
        }
        Ok(heard == Heard::Nothing)
    }
}

impl<R: Runtime> Session<R> for RuidaSession {
    fn line(&mut self, h: &Host<R>, l: String) {
        let l = l.trim().to_uppercase();
        if l == "$H" {
            if let Some(why) = self.not_ready() {
                return h.console("error", why);
            }
            if self.order(h, &[0xD8, 0x2A], "Home") {
                h.console("info", "Homing…".into());
                self.homing = Some(Instant::now());
                self.status(h);
            }
            return;
        }
        let Some(j) = l.strip_prefix("$J=") else {
            return h.console("error", "A Ruida doesn't take G-code. The Move buttons, Home, Frame and Start work.".into());
        };
        if let Some(why) = self.not_ready() {
            return h.console("error", why);
        }
        let Some(pos) = self.pos else { return h.console("error", "The laser hasn't said where its head is yet.".into()) };
        let word = |k: char| j.split_whitespace().find_map(|w| w.strip_prefix(k).and_then(|v| v.parse::<f64>().ok())).filter(|v| v.is_finite());
        if !j.split_whitespace().any(|w| w == "G91") || word('A').is_some() || word('Z').is_some() {
            return h.console("error", "PiLight can only move a Ruida's head in X and Y.".into());
        }
        let speed = (word('F').unwrap_or(3000.0) / 60.0).clamp(1.0, 500.0);
        let mut c = vec![0xC9, 0x02];
        c.extend(num5((speed * 1000.0) as i64));
        let mut any = false;
        for (axis, d, at, len) in [(0x00, word('X'), pos.0, self.bed.0), (0x01, word('Y'), pos.1, self.bed.1)] {
            // no further than the edge of the work area (a head already past it may come back)
            let Some(d) = d.map(|d| (d * 1000.0).round() as i64) else { continue };
            let max = (len * 1000.0) as i64;
            let d = if d > 0 { d.min((max - at).max(0)) } else { d.max(-at.max(0)) };
            if d != 0 {
                // 02: laser off, from where the head is
                c.extend([0xD9, axis, 0x02]);
                c.extend(num5(d));
                any = true;
            }
        }
        if !any {
            return h.console("info", "The head is at the edge of the work area.".into());
        }
        if self.order(h, &c, "Move") {
            self.moving = true;
        }
    }

    fn realtime(&mut self, h: &Host<R>, b: u8) {
        match b {
            b'!' if self.busy => {
                if self.order(h, &[0xD8, 0x02], "Pause") {
                    self.paused = true;
                }
            }
            b'~' if self.paused => {
                if self.order(h, &[0xD8, 0x03], "Resume") {
                    self.paused = false;
                }
            }
            0x18 => Session::<R>::stop(self, h),
            _ => {}
        }
        self.status(h);
    }

    fn planned_frame(&mut self, h: &Host<R>, path: Vec<(f64, f64)>, m: Box<Machine>, _thickness: f64) {
        if let Some(why) = self.not_ready() {
            return h.console("error", why);
        }
        let pts: Vec<(f64, f64)> = path.iter().map(|&(x, y)| m.to_machine(x, y)).collect();
        if pts.is_empty() || pts.iter().any(|&(x, y)| !(x > -0.01 && y > -0.01 && x < m.bed_w + 0.01 && y < m.bed_h + 0.01)) {
            return h.console("error", "The frame runs off the work area.".into());
        }
        let to = pts.iter().map(|&(x, y)| ((x * 1000.0).round() as i64, (y * 1000.0).round() as i64)).collect();
        self.frame = Some(Frame { to, speed: FRAME_SPEED.min(m.max_rate / 60.0).max(1.0), sent: None });
        h.console("info", "Framing (laser off)…".into());
        self.status(h);
    }

    fn planned_job(&mut self, h: &Host<R>, job: Box<pilight_core::plan::Job>, m: Box<Machine>, thickness: f64, _task: String) -> Next {
        let ctx = pilight_core::plugin::JobCtx { thickness, ..Default::default() };
        let built = match self.not_ready() {
            Some(why) => Err(why),
            None => pilight_core::plugin::plugin_for(&m).job_file(&job, &m, &ctx),
        };
        let commands = match built {
            Ok(pilight_core::plugin::JobFile::Upload(b)) => b,
            r => {
                upload_event(h.app, "failed", 0);
                h.alert(r.err().unwrap_or_else(|| "PiLight couldn't build the job.".into()));
                return Next::Go;
            }
        };
        let est_s = pilight_core::gcode::estimate(&job, &m).time_s;
        let runs = m.option("jobStart") == "run";
        // a name of its own each time, so an older job on the controller is never taken for this one
        let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs());
        let name = format!("PL{:06}", secs % 1_000_000);
        let file = if runs {
            commands
        } else {
            let mut f = vec![0xE8, 0x02, 0xE7, 0x01];
            f.extend(name.bytes());
            f.push(0);
            f.extend(commands);
            f
        };
        h.console("info", format!("Sending the job ({:.1} KB)…", file.len() as f64 / 1024.0));
        upload_event(h.app, "sending", file.len());
        let mut quit = false;
        let sent = self.upload(h, &file, runs, &mut quit);
        upload_event(h.app, if sent == Ok(true) { "done" } else { "failed" }, 0);
        match sent {
            Ok(true) if runs => {
                h.console("info", "The laser has the job and starts it by itself.".into());
                self.job = Job::Sent { since: Instant::now(), est_s };
            }
            Ok(true) => {
                h.console("info", format!("The job is stored on the laser as {name} ✓ Choose it under File on the laser's panel and press Start there."));
                self.job = Job::Stored { name, est_s };
            }
            Ok(false) if runs => h.console("info", "Stopped.".into()),
            Ok(false) => h.console("info", format!("Stopped. The job was already on its way, so the laser has it as {name}; it won't run unless you start it at the panel.")),
            Err(e) => {
                h.alert(format!("The job didn't get through: {e}. Don't run it from the panel: delete it there and send it again."));
                if runs {
                    self.halt(h);
                }
            }
        }
        if quit { Next::Quit } else { Next::Go }
    }

    fn stop(&mut self, h: &Host<R>) {
        self.frame = None;
        if !self.halt(h) {
            return;
        }
        (self.paused, self.busy, self.homing) = (false, false, None);
        match std::mem::replace(&mut self.job, Job::None) {
            Job::Running { since, est_s, .. } => progress(h, false, est_s, since.elapsed().as_secs_f64(), false),
            Job::Sent { est_s, .. } => progress(h, false, est_s, 0.0, false),
            // still there for the panel's Start
            Job::Stored { name, est_s } => {
                h.console("info", format!("{name} is still stored on the laser."));
                self.job = Job::Stored { name, est_s };
            }
            Job::None => {}
        }
        h.console("info", "Stopped.".into());
        self.status(h);
    }

    fn poll(&mut self, h: &Host<R>) -> Next {
        let every = Duration::from_millis(if self.frame.is_some() || self.moving { 60 } else { 250 });
        if self.asked.elapsed() < every {
            std::thread::sleep(Duration::from_millis(10));
            return Next::Go;
        }
        self.asked = Instant::now();
        match self.ask() {
            Ok(()) => {
                // homing is over once the head rests (the controller takes a moment to say it moves)
                if self.homing.is_some_and(|t| t.elapsed() > Duration::from_secs(1)) && !self.moving {
                    self.homing = None;
                    h.console("info", "Homed.".into());
                }
                self.follow_job(h);
                self.follow_frame(h);
                self.status(h);
            }
            Err(Fail::Net(e)) => {
                h.console("error", format!("Lost the laser: {e}"));
                return self.lost(h);
            }
            Err(_) => {
                let patience = if self.homing.is_some() { 90 } else { 10 };
                if self.heard.elapsed() > Duration::from_secs(patience) {
                    h.console("error", format!("The laser hasn't answered for {patience} s. Is it still switched on and connected?"));
                    return self.lost(h);
                }
            }
        }
        Next::Go
    }

    fn close(&mut self, h: &Host<R>) {
        // a frame is moved corner by corner from here: don't leave the head on its way
        if self.frame.take().is_some() {
            self.halt(h);
        }
    }
}

impl RuidaSession {
    fn lost<R: Runtime>(&mut self, h: &Host<R>) -> Next {
        self.frame = None;
        if let Job::Running { since, est_s, .. } = std::mem::replace(&mut self.job, Job::None) {
            progress(h, false, est_s, since.elapsed().as_secs_f64(), false);
            h.alert("PiLight lost the connection while a job was running. The laser carries on by itself: watch it, and stop it at the laser if you need to.".into());
        }
        Next::Quit
    }
}

#[cfg(test)]
#[path = "../../../crates/core/examples/virtual-ruida/sim.rs"]
mod sim;

#[cfg(test)]
mod tests;
