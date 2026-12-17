//! Test link (Add Laser wizard): check PiLight can reach a laser over the chosen connection,
//! without connecting to it. Read-only: nothing is moved or fired.

use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::time::{Duration, Instant};

pub use laserlink::net::NetLaser;
use laserlink::net::{check, grbl_firmware, reach};
use pilight_core::{machine::Controller, Machine};

/// What answered, in words for the user; Err says what went wrong.
pub fn test(kind: &str, address: &str, machine: &Machine) -> Result<String, String> {
    let address = address.trim();
    match kind {
        // a Ruida on USB isn't GRBL: asked in its own way (GRBL's check would send it bytes that aren't its commands)
        "serial" if machine.controller == Controller::Ruida => Ok(format!("A {} answered on {address}.", crate::session::ruida_identify_usb(address, machine)?)),
        "serial" => serial(address, machine),
        "tcp" => grbl_network(address),
        "xtool-wifi" => {
            if address.is_empty() {
                return Err("Enter the laser's IP address first.".into());
            }
            let client = xtool::XtoolD::new(address);
            client.ping().map_err(|e| format!("No xTool answered at {address}: {e}"))?;
            let model = client.machine_type().unwrap_or_else(|_| "xTool".into());
            Ok(format!("{model} answered at {address}."))
        }
        "xtool-v2" => {
            if is_usb(address) {
                let host = find_xtool_usb()?;
                return Ok(format!("Found an xTool on the USB cable ({host}). Connecting will check it fully."));
            }
            let sock = reach(address, xtool::v2::PORT)?;
            drop(sock);
            Ok(format!("An xTool is listening at {address}. {ALLOW}"))
        }
        "aliencell" => {
            let mut c = crate::aliencell::Aliencell::connect(address).map_err(|e| format!("No Aliencell answered at {address}: {e}"))?;
            let i = c.info().map_err(|e| format!("Something at {address} answered but didn't say what it is: {e}"))?;
            Ok(format!("{} ({}) answered at {address}.", if i.name.is_empty() { "An Aliencell" } else { &i.name }, i.laser_model))
        }
        "ruida" => Ok(format!("A {} answered at {address}.", crate::session::ruida_identify(address, machine)?)),
        _ => Err("This connection has nothing to test.".into()),
    }
}

/// After a failed network test: which connection PiLight knows does answer at this address?
/// Read-only (TCP connects, an xTool V2 ping, an xTool D status request, a GRBL `$I`); nothing moves.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Found {
    /// the connection that answered: "xtool-v2", "xtool-wifi" or "tcp"; None if none did
    pub conn_kind: Option<String>,
    /// what PiLight found, in words for the user
    pub text: String,
}

pub fn investigate(address: &str, tried: &str) -> Found {
    let host = address.trim().split(':').next().unwrap_or("").to_string();
    let none = |text: String| Found { conn_kind: None, text };
    if host.is_empty() {
        return none("Enter the laser's IP address first.".into());
    }
    // knock on each plug-in's port at once: (port, answered, refused)
    let finds = pilight_core::plugin::network_finds();
    let ports: Vec<u16> = finds.iter().map(|f| f.port).collect();
    let knocks: Vec<_> = ports
        .iter()
        .map(|&p| {
            let h = host.clone();
            std::thread::spawn(move || match (h.as_str(), p).to_socket_addrs().ok().and_then(|mut a| a.next()) {
                Some(sa) => match TcpStream::connect_timeout(&sa, Duration::from_secs(3)) {
                    Ok(_) => (p, true, false),
                    Err(e) => (p, false, e.kind() == std::io::ErrorKind::ConnectionRefused),
                },
                None => (p, false, false),
            })
        })
        .collect();
    let knocks: Vec<(u16, bool, bool)> = knocks.into_iter().filter_map(|t| t.join().ok()).collect();
    let open = |p: u16| knocks.iter().any(|k| k.0 == p && k.1);
    // then ask what answered, in the plug-ins' order, by its connection's own protocol
    for f in finds.iter().filter(|f| f.conn_kind != tried && open(f.port)) {
        if let Some(model) = check(&host, f.port, f.conn_kind, &aliencell_name) {
            let text = match f.conn_kind {
                "xtool-v2" => format!("An xTool at {host} answered on its newer connection (port {}), the one the X1 and F2 use. {ALLOW}", f.port),
                "xtool-wifi" => format!("{} at {host} answered on the D1-style connection (port {}).", if model.is_empty() { "An xTool" } else { &model }, f.port),
                "aliencell" => format!("{model} at {host} answered on Aliencell's own connection (port {}).", f.port),
                _ => format!("A GRBL laser at {host} answered on port {} ({model}).", f.port),
            };
            return Found { conn_kind: Some(f.conn_kind.into()), text };
        }
    }
    let alive = knocks.iter().any(|k| k.1 || k.2);
    if alive {
        none(format!("Something is at {host}, but it doesn't answer any way PiLight knows a laser. Check the IP address, or use “My laser won't connect” to send a report."))
    } else {
        none(format!("Nothing answered at {host}. Check the IP address, that the laser is switched on, and that it's on the same network as this computer."))
    }
}

/// Look for lasers on this computer's networks (see `laserlink::net::scan`).
pub fn scan_network() -> Vec<NetLaser> {
    laserlink::net::scan(&aliencell_name, &crate::session::ruida_scan)
}

fn aliencell_name(host: &str) -> Option<String> {
    let mut c = crate::aliencell::Aliencell::connect(host).ok()?;
    let i = c.info().ok()?;
    // "Aliencell X1 · X1-PW20-01": the wizard reads the model and the power (PW20) from it
    let name = if i.name.is_empty() { "Aliencell".to_string() } else { i.name };
    Some(if i.laser_model.is_empty() { name } else { format!("{name} · {}", i.laser_model) })
}

/// What a newer xTool does the first time PiLight connects over the network (on USB it doesn't ask).
pub const ALLOW: &str = "The first time you connect, the laser asks you to allow PiLight: press its button or accept it on its screen.";

/// The address "usb": an xTool network model on its USB cable (it shows up as a network adapter).
pub fn is_usb(address: &str) -> bool {
    address.trim().eq_ignore_ascii_case("usb")
}

/// xTool's galvo lasers (F2 Ultra …) on USB appear as a network adapter: the computer gets an address
/// 172.25.N.x from the laser, which is 172.25.N.1. N changes between plug-ins (3 one day, 4 the next),
/// so look at this computer's adapters each time and ask .1 on each 172.25 network.
pub fn find_xtool_usb() -> Result<String, String> {
    let ifs = if_addrs::get_if_addrs().map_err(|e| format!("Couldn't list this computer's network adapters: {e}"))?;
    let mut tried = Vec::new();
    for i in ifs {
        let std::net::IpAddr::V4(v4) = i.ip() else { continue };
        let o = v4.octets();
        if o[0] != 172 || o[1] != 25 || o[3] == 1 {
            continue;
        }
        let host = format!("172.25.{}.1", o[2]);
        if tried.contains(&host) {
            continue;
        }
        if reach(&host, xtool::v2::PORT).is_ok() {
            return Ok(host);
        }
        tried.push(host);
    }
    Err(if tried.is_empty() {
        "No xTool found on USB. Plug the laser into this computer with its USB cable and switch it on; after a few seconds it shows up as a network adapter.".into()
    } else {
        format!("The laser's USB network is there ({}), but it didn't answer. Switch the laser off and on, and try again.", tried.join(", "))
    })
}

fn serial(port: &str, machine: &Machine) -> Result<String, String> {
    if port.is_empty() {
        return Err("Choose the laser's USB port first.".into());
    }
    // the laser's own speed first, then the other usual ones (the wizard switches to the one that answers)
    if let Some((baud, lines)) = crate::probe::find_baud(port, machine.baud) {
        let fw = lines
            .iter()
            .find(|l| l.to_lowercase().starts_with("grbl") || l.starts_with("[VER:"))
            .cloned()
            .unwrap_or_else(|| "a GRBL controller".into());
        return Ok(if baud == machine.baud {
            format!("The laser answered on {port}: {fw}.")
        } else {
            format!("The laser answered on {port} at {baud} baud: {fw}.")
        });
    }
    // nothing laser-like answered: does the port at least open?
    match serialport::new(port, machine.baud).timeout(Duration::from_millis(50)).open() {
        Ok(_) if machine.controller == Controller::Xtool => {
            Ok(format!("{port} opens. xTool lasers don't answer the GRBL check, so connect to be sure."))
        }
        Ok(_) => Err(format!(
            "{port} opens, but no laser answered at any usual speed. Is the laser switched on, and is it a GRBL laser?"
        )),
        Err(e) => Err(format!("Couldn't open {port}: {e}. Is another program (LightBurn, the manufacturer's app) using it?")),
    }
}

fn grbl_network(address: &str) -> Result<String, String> {
    let (host, port) = match address.rsplit_once(':') {
        Some((h, p)) => (h, p.parse::<u16>().map_err(|_| format!("Bad port number in {address}"))?),
        None => (address, 23),
    };
    let sock = reach(host, port)?;
    Ok(match grbl_firmware(sock) {
        Some(fw) => format!("The laser answered at {host}:{port}: {fw}."),
        None => format!("Reached {host}:{port}, but it didn't say what it is. Connect to check it's the laser."),
    })
}



#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    #[test]
    fn network_grbl_answers() {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        std::thread::spawn(move || {
            let (mut s, _) = l.accept().unwrap();
            let mut buf = [0u8; 64];
            let _ = s.read(&mut buf);
            s.write_all(b"[VER:1.1f.20170801:]\r\nok\r\n").unwrap();
        });
        let r = grbl_network(&format!("127.0.0.1:{port}")).unwrap();
        assert!(r.contains("[VER:1.1f"), "{r}");
    }

    #[test]
    fn network_silent_device_is_reached() {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        std::thread::spawn(move || { let _keep = l.accept(); std::thread::sleep(Duration::from_secs(3)); });
        let r = grbl_network(&format!("127.0.0.1:{port}")).unwrap();
        assert!(r.starts_with("Reached"), "{r}");
    }

    /// `cargo test -p pilight scan_this_network -- --ignored --nocapture`: lists the lasers on this computer's networks.
    #[test]
    #[ignore]
    fn scan_this_network() {
        let t = Instant::now();
        for l in scan_network() {
            println!("{l:?}");
        }
        println!("scan took {:.1} s", t.elapsed().as_secs_f64());
    }

    #[test]
    fn plugins_list_the_ports_this_module_knocks_on() {
        use pilight_core::plugin::{network_finds, NetFind};
        // the same ports, in the same order, as before the plug-ins carried them (2026-12-06)
        assert_eq!(
            network_finds(),
            vec![
                NetFind { port: xtool::v2::PORT, conn_kind: "xtool-v2" },
                NetFind { port: 8080, conn_kind: "xtool-wifi" },
                NetFind { port: 6688, conn_kind: "aliencell" },
                NetFind { port: 23, conn_kind: "tcp" },
            ]
        );
        assert!(check("127.0.0.1", 1, "ruida", &aliencell_name).is_none(), "a connection with no check finds nothing");
    }

    #[test]
    fn investigate_says_what_to_do() {
        assert!(investigate("", "tcp").text.contains("IP address"));
        // a local GRBL-like listener on a non-standard port isn't one of the known ports: nothing found
        let f = investigate("127.0.0.1", "xtool-wifi");
        assert!(f.conn_kind.as_deref() != Some("xtool-wifi"));
    }

    #[test]
    fn empty_addresses_say_what_to_do() {
        let m = Machine::default();
        assert!(test("serial", "", &m).unwrap_err().contains("USB port"));
        assert!(test("tcp", " ", &m).unwrap_err().contains("IP address"));
        assert!(test("xtool-v2", "", &m).unwrap_err().contains("IP address"));
    }
}
