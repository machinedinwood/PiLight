import { useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import { MacroButton } from "./Macros";
import { isGrbl } from "../lib/macros";
import { clearConsole, getState, setState, toast, useStore, type ConnKind } from "../lib/store";
import { canAutoFocus, connectLaser, disconnectLaser, exportMachineFile, focusLaser, openLaserTest, connectOrOffer, frameJob, home, jog, pauseResume, rotaryJog, startJob, stopLaser } from "../lib/actions";
import { Num, Section, Segmented, Select, Toggle, PopSelect } from "./fields";
import { fmtLen, fmtSizeU, type Units } from "../lib/units";
import { bedUpY } from "../lib/coords";

// design points shown with 0,0 at the lower left
const fmtPt = (x: number, y: number, u: Units) => (u === "in" ? `${(x / 25.4).toFixed(2)}, ${(bedUpY(y) / 25.4).toFixed(2)} in` : `${x.toFixed(1)}, ${bedUpY(y).toFixed(1)} mm`);
import { CameraRow } from "./CameraRow";
import { RotaryPanel } from "./RotaryPanel";
import { deleteMachine, patchMachine } from "../lib/machineSettings";
import { LINK_LABEL, connKindsFor, connectionOf, isUsbAddress, linkOf, simulating } from "../lib/connKinds";
import type { Machine, StartFrom } from "../lib/types";
import { getPrefs, usePrefs } from "../lib/prefs";
import { VariableTextBox } from "./VariableText";
import { openMachineSettings, openNewMachine } from "./MachineDialog";
import { MenuIcon } from "./MenuIcon";
import { showConsoleMenu } from "./contextMenu";
import { clearJobs, jobList, jobsCsv, onJobs, type JobRecord, type JobResult } from "../lib/jobLog";
import { ask, save } from "@tauri-apps/plugin-dialog";
import { canMeasureHeight, cancelHeightPick, measureMaterial, setMaterialHeight, setsOwnFocus, startHeightPick } from "../lib/actions";
import { capsFor, linkCaps, rotaryRefused } from "../lib/caps";
import { ownDriver } from "../lib/pidev/drivers";
import { cancelSeries, addRegistrationMarks, alignToPrint, exportArtworkSvg, hasVariableText, useSelectedAsMarks } from "../lib/actions";
import { lengthError } from "../lib/printCut";
import { describe } from "../lib/series";
import type { Pt } from "../lib/types";
import { useKeyTip } from "./keyTip";
import { t } from "../lib/i18n";

const KIND_LABEL: Record<string, string> = { diode: t("Diode"), co2: "CO2", fiber: t("Fiber"), mopa: "MOPA", uv: "UV" };

export function fmtTime(s: number) {
  if (!isFinite(s)) return "—";
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = Math.round(s % 60);
  return h ? `${h}h ${m}m` : m ? `${m}m ${sec}s` : `${sec}s`;
}

/** Elapsed against the estimate: "1m 20s elapsed · about 2m 05s left (estimate 3m 25s)",
 * "… 15s over the estimate", or at the end "took 3m 40s (estimate 3m 25s)". */
function timing(elapsed: number, estimate: number, running: boolean) {
  if (!(estimate > 0)) return running ? t("{time} elapsed", { time: fmtTime(elapsed) }) : t("took {time}", { time: fmtTime(elapsed) });
  if (!running) return t("took {time} (estimate {estimate})", { time: fmtTime(elapsed), estimate: fmtTime(estimate) });
  const left = estimate - elapsed;
  return left >= 0
    ? t("{elapsed} elapsed · about {left} left (estimate {estimate})", { elapsed: fmtTime(elapsed), left: fmtTime(left), estimate: fmtTime(estimate) })
    : t("{elapsed} elapsed · {over} over the estimate ({estimate})", { elapsed: fmtTime(elapsed), over: fmtTime(-left), estimate: fmtTime(estimate) });
}

const ANCHOR_NAMES = [t("Top left"), t("Top"), t("Top right"), t("Left"), t("Center"), t("Right"), t("Bottom left"), t("Bottom"), t("Bottom right")];

/** Start From: absolute / current position / user origin, plus the 9-point job origin. */
function StartFromBox() {
  const machine = useStore((s) => s.machine)!;
  const status = useStore((s) => s.status);
  const connected = useStore((s) => s.connected);
  const sf = machine.startFrom ?? { mode: "absolute", anchor: 6, userX: 0, userY: 0, headX: 0, headY: 0 };
  const set = (p: Partial<StartFrom>) => patchMachine({ startFrom: { ...sf, ...p } });
  const havePos = connected && !!status?.hasPos;
  const units = useStore((s) => s.units);
  return (
    <div className="start-from">
      <Select
        label={t("Start from")}
        value={sf.mode}
        onChange={(mode) => set({ mode })}
        options={[["absolute", t("Absolute")], ["current", t("Current position")], ["user", t("User origin")]]}
        hint={t("Where the job is placed: as on the design (Absolute), at the head, or at an origin you set")}
      />
      {(sf.mode !== "absolute" || isGrbl(machine)) && (
        <div className="start-from-row">
          {sf.mode !== "absolute" && (
            <div className="anchor-grid" title={sf.mode === "current" ? t("Job origin: the point of the design that lands on the head") : t("Job origin: the point of the design that lands on the origin")}>
              {ANCHOR_NAMES.map((n, i) => (
                <button key={n} className={i === sf.anchor ? "on" : ""} title={n} onClick={() => set({ anchor: i })} />
              ))}
            </div>
          )}
          {sf.mode === "user" && (
            <button className="btn small" disabled={!havePos} onClick={() => status && set({ userX: status.x, userY: status.y })} title={t("Save the head's position as the user origin (now {pos})", { pos: fmtPt(sf.userX, sf.userY, units) })}>
              {t("Set origin here")}
            </button>
          )}
          <span className="spacer" />
          <MacroButton />
        </div>
      )}
    </div>
  );
}

/** Print & Cut: line the cut up with a print by jogging to its two registration marks. */
function PrintCutBox() {
  const marks = useStore((s) => s.doc.regMarks);
  const status = useStore((s) => s.status);
  const connected = useStore((s) => s.connected);
  const units = useStore((s) => s.units);
  const [m1, setM1] = useState<Pt | null>(null);
  const [m2, setM2] = useState<Pt | null>(null);
  const [scale, setScale] = useState(false);
  const havePos = connected && !!status?.hasPos;
  const here = (): Pt | null => (status ? { x: status.x, y: status.y } : null);
  const fmt = (p: Pt) => fmtPt(p.x, p.y, units);
  const err = marks && m1 && m2 ? lengthError(marks.p1, marks.p2, m1, m2) : null;
  return (
    <div className="print-cut">
      <div className="row">
        <button className="btn small" onClick={addRegistrationMarks} title={t("Two marks round the selection (or everything), on a layer that isn't burned")}>{t("Add marks")}</button>
        <button className="btn small" onClick={useSelectedAsMarks} title={t("Your artwork already has marks: select the two of them")}>{t("Use 2 selected")}</button>
        <button className="btn small" onClick={exportArtworkSvg} title={t("Print this at 100 % with the marks")}>{t("Export SVG…")}</button>
      </div>
      {!marks ? (
        <div className="muted-text">{t("1. Add marks (or pick your own) · 2. print the artwork at actual size · 3. put the print on the bed · 4. jog to each mark and record it · 5. align.")}</div>
      ) : (
        <>
          <div className="pc-step">
            <span>{t("Mark 1")} <em>{t("(top-left)")}</em>: {m1 ? <b>{fmt(m1)}</b> : <span className="muted-text">{t("jog the laser onto it")}</span>}</span>
            <button className="btn small" disabled={!havePos} onClick={() => setM1(here())}>{t("Record")}</button>
          </div>
          <div className="pc-step">
            <span>{t("Mark 2")} <em>{t("(bottom-right)")}</em>: {m2 ? <b>{fmt(m2)}</b> : <span className="muted-text">{t("then onto this one")}</span>}</span>
            <button className="btn small" disabled={!havePos} onClick={() => setM2(here())}>{t("Record")}</button>
          </div>
          {err != null && (
            <div className={Math.abs(err) > 1 ? "warning" : "muted-text"}>
              {err >= 0
                ? Math.abs(err) > 1 ? t("Marks measured {len} further apart than designed — check you're on the right marks.", { len: fmtLen(Math.abs(err), units) }) : t("Marks measured {len} further apart than designed.", { len: fmtLen(Math.abs(err), units) })
                : Math.abs(err) > 1 ? t("Marks measured {len} closer together than designed — check you're on the right marks.", { len: fmtLen(Math.abs(err), units) }) : t("Marks measured {len} closer together than designed.", { len: fmtLen(Math.abs(err), units) })}
            </div>
          )}
          <div className="row">
            <Toggle label={t("Allow scale")} value={scale} onChange={setScale} hint={t("Stretch the cut to match if your printer shrinks or grows prints slightly")} />
            <span className="spacer" />
            <button
              className="btn small primary"
              disabled={!m1 || !m2}
              onClick={() => {
                alignToPrint(m1!, m2!, scale);
                setM1(null);
                setM2(null);
              }}
            >
              {t("Align cut to print")}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

/** Production runs: repeat the job, pausing between runs or starting again after a delay. */
function RepeatBox() {
  const cfg = useStore((s) => s.seriesCfg);
  const series = useStore((s) => s.series);
  const [, tick] = useState(0);
  useEffect(() => {
    if (series.kind !== "countdown") return;
    const t = setInterval(() => tick((n) => n + 1), 250);
    return () => clearInterval(t);
  }, [series.kind]);
  const set = (p: Partial<typeof cfg>) => setState({ seriesCfg: { ...cfg, ...p } });
  return (
    <div className="repeat-box">
      <div className="row">
        <Num label={t("Runs")} value={cfg.count} min={1} max={9999} step={1} onChange={(v) => set({ count: Math.max(1, Math.round(v)) })} hint={t("Run the job this many times — variable text (serials, CSV rows) moves on each run")} />
        {cfg.count > 1 && (
          <div style={{ display: "flex", flexDirection: "column", gap: 4, paddingTop: 14 }}>
            <Toggle label={t("Pause between runs")} value={cfg.waitForUser} onChange={(waitForUser) => set({ waitForUser })} hint={t("Wait for you to load the next piece and press Start next")} />
          </div>
        )}
        {cfg.count > 1 && !cfg.waitForUser && <Num label={t("Delay")} unit="s" value={cfg.delayS} min={0} step={1} onChange={(delayS) => set({ delayS })} />}
      </div>
      {series.kind !== "idle" && (
        <div className={`series-banner ${series.kind}`}>
          <span>{describe(series, Date.now())}</span>
          {series.kind !== "running" && (
            <>
              <button className="btn small go" onClick={startJob}>{series.kind === "waiting" ? t("Start next") : t("Start now")}</button>
              <button className="btn small" onClick={cancelSeries}>{t("End series")}</button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

/** Laser pane: which machine, and how to connect to it. */
export function LaserPane() {
  const tip = useKeyTip();
  const machine = useStore((s) => s.machine);
  const machines = useStore((s) => s.machines);
  const connected = useStore((s) => s.connected);
  const kind = useStore((s) => s.connKind);
  const sim = useStore(simulating);
  const address = useStore((s) => s.address);
  const status = useStore((s) => s.status);
  const progress = useStore((s) => s.progress);
  const units = useStore((s) => s.units);
  const autoConnect = usePrefs().autoConnect;
  const mc = capsFor(machine);
  // a serial laser whose USB speed isn't one of its settings (the xTool D / S1): fixed, said under Connect
  const fixedBaud = !!ownDriver(machine) && !ownDriver(machine)!.settings.baud;
  // connection types this machine supports
  const kinds = connKindsFor(machine);
  // each laser remembers how it connects: load that when switching lasers
  useEffect(() => {
    if (connected || !machine) return;
    const k = kinds.some(([x]) => x === machine.connKind) ? machine.connKind! : kinds[0][0];
    setState({ connKind: k, address: k === machine.connKind ? machine.address ?? "" : "" });
  }, [machine?.id, machine?.fileOnly, machine?.connKind, machine?.address]);
  // how it connects, said in one line: "Wi-Fi · 192.168.1.42", "USB"
  const link = machine && kind !== "file" && kind !== "virtual" ? linkOf({ ...machine, connKind: kind, address }) : undefined;
  const shownAddress = isUsbAddress(address) ? "" : address;
  const linkText = link ? (shownAddress ? `${LINK_LABEL[link]} · ${shownAddress}` : LINK_LABEL[link]) : "";
  const noAddress = !!link && link !== "usb" && !shownAddress;
  /** switch lasers; with Laser Settings ▸ Features ▸ "Laser automatically connects" on, disconnect the one before and
   * connect to this one straight away (off: the list is locked while connected, as before) */
  const pickLaser = async (m: Machine | null) => {
    const auto = getPrefs().autoConnect;
    if (connected) {
      if ((!auto && !sim) || m?.id === machine?.id) return;
      if (progress?.running) return toast(t("Wait for the job to finish (or stop it) before switching lasers."), "info");
      if (!(await disconnectLaser())) return;
    }
    setState({ machine: m, output: null });
    if (!m) return;
    const c = connectionOf(m);
    setState({ connKind: c.kind, address: c.address });
    // only where it has connected before (a USB laser's port is found again), and never from a simulation to a real laser
    if (auto && c.auto && !sim) await connectLaser();
  };
  /** change the connection, and remember it on the laser */
  const setConn = (p: { connKind?: ConnKind; address?: string }) => {
    setState(p);
    if (machine) patchMachine({ connKind: p.connKind ?? kind, address: p.address ?? address });
  };



  return (
    <>
      <Section>
        <div className="machine-box">
          <label className="field">
            <span className="field-label">{t("Laser")}</span>
            <PopSelect
              className="machine-select"
              value={machine?.id ?? ""}
              disabled={connected && !autoConnect && !sim}
              placeholder={machines.length ? t("Choose a laser") : t("No lasers yet")}
              onChange={(v) => void pickLaser(machines.find((m) => m.id === v) ?? null)}
              hint={t("Your lasers (add one with the + button below)")}
              // A–Z by name, numbers in order ("Omni 1" before "Omni 10")
              options={[...machines].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" })).map((m) => ({ value: m.id, label: m.name }))}
            />
          </label>
          {machine && (
            <div className="machine-facts">
              <span className={`badge k-${machine.kind}`}>{KIND_LABEL[machine.kind]}</span>
              <span>{machine.motion === "galvo" ? t("Galvo") : t("Gantry")}</span>
              <span>{fmtSizeU(machine.bedW, machine.bedH, units)}</span>
              <span>{machine.watts} W</span>
              {sim && <span className="sim-tag" title={t("Simulated: nothing burns")}>{t("Simulated")}</span>}
              <span className={`conn-dot ${connected ? "on" : ""}`}>{connected ? status?.state ?? t("Connected") : t("Offline")}</span>
            </div>
          )}
          {mc.homeFirstSwitch && (
            <>
              <label className="toggle" title={t("Home the head (M28) before every job and frame, and place the design in absolute bed coordinates")}>
                <input type="checkbox" checked={machine!.homeFirst} disabled={connected && !!progress?.running} onChange={(e) => patchMachine({ homeFirst: e.target.checked })} />
                <span>{t("Home before each job")}</span>
              </label>
              <div className="muted-text">
                {machine!.homeFirst
                  ? t("Designs are placed by their position on the bed.")
                  : t("The top-left corner of the on-screen work area is wherever the head is when you press Start or Frame — position the head (or its red cross) first, as in xTool Creative Space.")}
              </div>
            </>
          )}
          {mc.note && <div className="muted-text">{mc.note}</div>}
          <div className="row machine-actions">
            <button className="btn small icon-only" onClick={openNewMachine} aria-label={t("Add Laser…")} title={t("Add Laser…: find it on USB, pick it by model, import a LightBurn file or set it up yourself")}>
              <MenuIcon id="laser.add" size={14} />
            </button>
            <button
              className="btn small icon-only"
              disabled={!machine || connected}
              aria-label={t("Remove Laser…")}
              title={connected ? t("Remove Laser…: disconnect first") : t("Remove Laser…: take this laser off your list")}
              onClick={async () => {
                if (!machine) return;
                const sure = await ask(
                  t("Are you sure you want to remove “{name}” from your lasers?\n\nYou can add it again with the + button. PiLight then offers its calibration, rotary settings and macros back. Its material library settings are kept.", { name: machine.name }),
                  { title: t("Remove laser"), kind: "warning", okLabel: t("Remove"), cancelLabel: t("Cancel") },
                );
                if (sure) {
                  const name = machine.name;
                  deleteMachine(machine.id);
                  toast(t("Removed “{name}”.", { name }));
                }
              }}
            >
              <MenuIcon id="laser.remove" size={14} />
            </button>
            <button className="btn small" disabled={!machine} onClick={openMachineSettings} title={tip("app.settings", t("Laser settings"), t(": work area, origin, max power, speed…"))}>
              <MenuIcon id="app.settings" size={14} />
              {t("Laser Settings…")}
            </button>
          </div>
        </div>
      </Section>

      <Section>
        {/* the connection is the laser's own, set when it was added (Laser Settings ▸ Machine ▸ Connection changes it) */}
        {linkText && <div className="muted-text conn-line">{t("Connects by {how}", { how: linkText })}</div>}
        {noAddress && <div className="warning">{t("No IP address yet: add it in Laser Settings ▸ Machine ▸ Connection.")}</div>}
        {kind === "serial" && fixedBaud && !linkCaps({ connKind: kind, machine }).plannedJob && <div className="muted-text">{t("USB baud rate {baud} · lines are sent one at a time and the job stops if the machine stops answering.", { baud: machine!.baud.toLocaleString() })}</div>}
        {kind === "tcp" && (
          <input className="wide" placeholder={t("host:port (e.g. 192.168.1.50:23)")} value={address} disabled={connected} onChange={(e) => setConn({ address: e.target.value })} />
        )}
        {kind === "file" ? (
          <>
            <div className="muted-text">
              {machine?.maker
                ? t("This laser takes jobs as a G-code file (send it with {maker}'s app, or copy it to the laser's card or USB stick). The manufacturer's start and end code are added for you.", { maker: machine.maker })
                : t("This laser takes jobs as a G-code file (send it with the manufacturer's app, or copy it to the laser's card). The manufacturer's start and end code are added for you.")}
            </div>
            <button className="btn wide primary" onClick={exportMachineFile}>{t("Save G-code file…")}</button>
          </>
        ) : (
          <>
            <button className={`btn wide ${connected ? "" : "primary"}`} onClick={connected ? disconnectLaser : connectOrOffer}>
              {sim ? t("Stop Simulating") : connected ? t("Disconnect") : t("Connect")}
            </button>
            {!connected && kind !== "virtual" && (
              <button className="link-btn conn-trouble" onClick={() => openLaserTest()} title={t("Walk through connecting, framing and a tiny test burn, and send a report")}>{t("Laser won't connect? Test it…")}</button>
            )}
          </>
        )}
      </Section>

    </>
  );
}

/** Move pane: jog the head and home it. */
export function MovePane() {
  const machine = useStore((s) => s.machine);
  const connected = useStore((s) => s.connected);
  const units = useStore((s) => s.units);
  const status = useStore((s) => s.status);
  const [step, setStep] = useState(10);
  useEffect(() => setStep(units === "in" ? 25.4 : 10), [units]);
  const jogFeed = Math.min(machine?.maxRate ?? 3000, 3000);
  const hasPos = connected && status?.hasPos;
  const fmtPos = (v: number) => (units === "in" ? `${(v / 25.4).toFixed(3)} in` : `${v.toFixed(2)} mm`);
  // a galvo steers the beam with mirrors: there's no head to jog or home
  const galvo = machine?.motion === "galvo";
  const rotary = !galvo && !!machine?.rotary?.enabled;
  return (
    <div className={galvo ? "pane-off" : undefined}>
      {galvo && <div className="pane-note muted-text">{t("Galvo lasers have no moving head to jog or home. Use Frame to see where a job will go.")}</div>}
      <fieldset disabled={galvo} className="pane-fieldset">
      <Section>
        <span className="field-label">{t("Laser Position")}</span>
        <div className="pos-current">
          <div className="pos-xy">
            <span title={t("The head's current position on the bed")}><em>X</em>{hasPos ? fmtPos(status!.x) : "—"}</span>
            <span title={t("The head's current position on the bed")}><em>Y</em>{hasPos ? fmtPos(status!.y) : "—"}</span>
          </div>
          <button
            className="btn small"
            disabled={!connected}
            title={t("Ask the laser where the head is now")}
            onClick={() => api.realtime(getState().session, 0x3f).catch(() => {})}
          >
            {t("Load from laser")}
          </button>
        </div>
        <div className="jog">
          <div className="jog-pad">
            <span />
            <button disabled={!connected} onClick={() => jog(0, -1, step, jogFeed)}>▲</button>
            <span />
            <button disabled={!connected} onClick={() => jog(-1, 0, step, jogFeed)}>◀</button>
            <button className="jog-home" disabled={!connected} onClick={home} title={t("Home ($H)")}>⌂</button>
            <button disabled={!connected} onClick={() => jog(1, 0, step, jogFeed)}>▶</button>
            <span />
            <button disabled={!connected} onClick={() => jog(0, 1, step, jogFeed)}>▼</button>
            <span />
          </div>
          {rotary && (
            <div className="jog-rot" title={t("Turn the object on the rotary by the step size, measured on its surface")}>
              <span className="field-label">{t("Rotary")}</span>
              <button disabled={!connected} onClick={() => rotaryJog(-1, step, jogFeed)} title={t("Turn the object so the design moves up")}>▲</button>
              <button disabled={!connected} onClick={() => rotaryJog(1, step, jogFeed)} title={t("Turn the object so the design moves down")}>▼</button>
            </div>
          )}
          <div className="jog-steps">
            {(units === "in" ? [[0.254, "0.01 in"], [2.54, "0.1 in"], [25.4, "1 in"], [50.8, "2 in"]] as const : [[0.1, "0.1 mm"], [1, "1 mm"], [10, "10 mm"], [50, "50 mm"]] as const).map(([s, l]) => (
              <button key={l} className={Math.abs(s - step) < 1e-9 ? "on" : ""} onClick={() => setStep(s)}>{l}</button>
            ))}
          </div>
        </div>
      </Section>
      </fieldset>
    </div>
  );
}

/** Job pane: where it starts, repeats, frame / start / pause / stop and progress. */
/** Material height for lasers that focus themselves (xTool X1 …): typed in, or measured with the red dot. */
function MaterialHeightBox() {
  const height = useStore((s) => s.materialHeight);
  const measuring = useStore((s) => s.measuring);
  const picking = useStore((s) => s.heightPicking);
  const hasMeasure = useStore((s) => canMeasureHeight(s));
  const galvoMeasure = useStore((s) => capsFor(s.machine).measure === "center");
  const canMeasure = useStore((s) => s.connected && linkCaps(s).tools && !s.progress?.running);
  return (
    <div className="material-height">
      <div className="material-height-row">
        <Num label={t("Height")} unit="mm" value={height} min={0} max={80} step={0.5} digits={1} onChange={setMaterialHeight}
          hint={t("How thick the material is. The laser adjusts its focus for this thickness.")} />
        {hasMeasure && (
          <button className={picking ? "btn small primary" : "btn small"} disabled={!canMeasure || measuring} onClick={picking ? cancelHeightPick : startHeightPick}
            title={picking ? t("Click on the design where the material should be measured (Esc or Measure again to cancel)") : galvoMeasure ? t("Measure the material and focus (at the center of the field)") : t("Measure the material with the laser's red dot: then click on the design where")}>
            {t("Measure")}
          </button>
        )}
      </div>
    </div>
  );
}

export function JobPane() {
  const machine = useStore((s) => s.machine);
  const connected = useStore((s) => s.connected);
  const progress = useStore((s) => s.progress);
  const frameMode = useStore((s) => s.frameMode);
  const framing = useStore((s) => s.framing);
  const hasVar = useStore((s) => hasVariableText(s.doc));
  const paused = useStore((s) => s.paused);
  // USB galvo cards: Stop only
  const noPause = useStore((s) => linkCaps(s).noPause);
  const running = !!progress?.running;
  const pct = progress && progress.total ? (progress.acked / progress.total) * 100 : 0;
  // xTool network lasers pause from PiLight but only go on from their own button
  const buttonResumes = useStore((s) => linkCaps(s).buttonResumes);
  // Aliencell: only the laser's button pauses, carries on and stops
  const onLaser = useStore((s) => linkCaps(s).controlsOnLaser);
  const uploading = useStore((s) => !!s.upload);
  const autoFocus = useStore((s) => canAutoFocus(s));
  const focusing = useStore((s) => s.measuring);
  const held = useStore((s) => s.status?.state === "Hold");
  const out = useStore((s) => s.output);
  const fresh = useStore((s) => s.output != null && s.outputFor === s.doc);
  const toFile = useStore((s) => s.connKind === "file" && !s.connected);
  const sim = useStore(simulating);
  const noFrame = !!machine && capsFor(machine).noFrame && !sim;
  return (
      <Section>
        <div className="job-estimate" title={t("How long the job should take on this machine, from its speeds and acceleration")}>
          <span>{t("Estimated time")}</span>
          <b>{out ? fmtTime(out.stats.timeS) : "—"}</b>
          {out && !fresh && <i>{t("updating…")}</i>}
        </div>
        {machine && <StartFromBox />}
        {machine && setsOwnFocus() && <MaterialHeightBox />}
        {hasVar && <VariableTextBox />}
        <RepeatBox />
        {toFile && (
          <div className="job-buttons">
            <button className="btn go" onClick={exportMachineFile} title={machine && !capsFor(machine).gcodeJobs && ownDriver(machine) ? t("Save the job as the laser's own file, to carry to it on a USB stick") : t("Write the job, with the laser's own start and end code, to a G-code file")}>{machine && !capsFor(machine).gcodeJobs && ownDriver(machine) ? t("Save job file…") : t("Save G-code file…")}</button>
          </div>
        )}
        {!toFile && <div className="job-buttons">
          <span className="frame-split">
            {/* outline / box choice on the left of Frame (the user, 2026-12-04) */}
            <button
              className="btn frame-mode"
              title={frameMode === "outline" ? t("Framing the outline (rubber band) — click for the box") : t("Framing the box — click to frame the outline round what burns (rubber band)")}
              onClick={() => setState({ frameMode: frameMode === "outline" ? "box" : "outline" })}
            >
              {frameMode === "outline" ? "⬠" : "▭"}
            </button>
            {/* a looping frame: the same button stops it (Stop works too) */}
            <button
              className={`btn${framing ? " on" : ""}`}
              disabled={!connected || noFrame || (running && !framing)}
              onClick={framing ? stopLaser : () => frameJob()}
              title={noFrame ? t("PiLight can't frame on this laser yet. Take a photo to see where the job goes.") : framing ? t("Stop framing") : frameMode === "outline" ? t("Trace the outline round everything that burns") : t("Trace the job's bounding box")}
            >
              {framing ? t("Framing…") : t("Frame")}
            </button>
          </span>
          <button className="btn go" disabled={!connected || running || uploading} onClick={startJob}>{uploading ? <><span className="spinner" />{t("Sending…")}</> : sim ? t("Start simulation") : t("Start")}</button>
          {onLaser ? (
            <>
              <button className="btn" disabled title={t("Use the button on the laser to pause and carry on")}>{held && running ? t("Paused") : t("Pause")}</button>
              <button className="btn danger" disabled title={t("Use the button on the laser to stop")}>{t("Stop")}</button>
            </>
          ) : buttonResumes ? (
            <button className="btn" disabled={!running || held} onClick={() => void api.realtime(getState().session, 0x21)} title={held ? t("Press the button on the laser to carry on (lid closed)") : t("Pause the job; carry on with the laser's button")}>{held ? t("Paused") : t("Pause")}</button>
          ) : noPause ? (
            <button className="btn" disabled title={t("PiLight can't pause this laser. Use Stop.")}>{t("Pause")}</button>
          ) : (
            <button className="btn" disabled={!running} onClick={pauseResume}>{paused ? t("Resume") : t("Pause")}</button>
          )}
          {!onLaser && <button className="btn danger" disabled={!connected} onClick={stopLaser}>{t("Stop")}</button>}
        </div>}
        {!toFile && onLaser && <div className="muted-text">{t("This laser pauses and carries on with its own button. PiLight can't stop or pause it.")}</div>}
        {/* the row under Start: Focus (auto focus lasers) and the camera; the four-column row above stays Frame, Start,
            Pause, Stop (the user, 2026-12-08: Focus wedged in there looked messy) */}
        {!toFile && (
          <CameraRow
            focus={autoFocus && (
              <button className="btn" disabled={!connected || running || focusing} onClick={focusLaser} title={t("Set the head to the best height for the material under the left red dot (laser off)")}>
                {focusing ? <><span className="spinner" />{t("Focusing…")}</> : t("Focus")}
              </button>
            )}
          />
        )}
        {progress && (
          <div className="progress">
            <div className="bar"><div style={{ width: `${pct}%` }} /></div>
            <div className="progress-text">
              {!running ? (progress.acked >= progress.total ? t("Finished") : t("Stopped")) : progress.byTime ? t("About {pct}%", { pct: Math.round(pct) }) : progress.acked >= progress.total ? t("Finishing — last moves in the machine's buffer") : t("{done} / {total} lines", { done: progress.acked.toLocaleString(), total: progress.total.toLocaleString() })}
              {" · "}{timing(progress.elapsedS, progress.estimateS || out?.stats.timeS || 0, running)}
              {progress.errors ? <b className="err"> · {t("{n} errors", { n: progress.errors })}</b> : null}
            </div>
          </div>
        )}
      </Section>
  );
}

export function PrintCutPane() {
  return (
    <Section title={t("Print & Cut")}>
      <PrintCutBox />
    </Section>
  );
}
export function RotaryPane() {
  const machine = useStore((s) => s.machine);
  const refused = useStore((s) => rotaryRefused(s));
  const caps = capsFor(machine);
  // its job files can't turn a rotary (on this laser, or over this connection): say so, and a way to turn it off
  if (machine && ((machine.motion === "gantry" && caps.noRotary) || refused))
    return (
      <div className="muted-text pane-note">
        {caps.noRotary ? t("PiLight can't turn a rotary on this laser yet.") : t("PiLight can't turn a rotary over this connection yet. Connect with USB to use it.")}
        {machine.rotary?.enabled && (
          <p><button className="btn small" onClick={() => patchMachine({ rotary: { ...machine.rotary, enabled: false } })}>{t("Turn Rotary off")}</button></p>
        )}
      </div>
    );
  return machine?.motion === "gantry" || capsFor(machine).galvoRotary ? <RotaryPanel /> : <div className="muted-text pane-note">{t("Rotary for galvo lasers is coming. PiLight needs one recording of your laser's own software turning a rotary to learn its commands. If you have a rotary for this laser and can help, get in touch with Help ▸ Report a Problem….")}</div>;
}
export { JobHistory as HistoryPane, ConsoleBox as ConsolePane };

const RESULT: Record<JobResult, [string, string]> = {
  running: [t("Running"), "run"],
  finished: [t("Done"), "ok"],
  stopped: [t("Stopped"), "warn"],
  errors: [t("Errors"), "err"],
  unknown: [t("No report"), "warn"],
};

/** Every job sent to a laser: estimate vs actual, how it ended; CSV export. */
function JobHistory() {
  const [jobs, setJobs] = useState<JobRecord[]>(jobList());
  const [open, setOpen] = useState(false);
  useEffect(() => onJobs(() => setJobs([...jobList()])), []);
  const done = jobs.filter((j) => j.actualS != null);
  const total = done.reduce((t, j) => t + (j.actualS ?? 0), 0);
  const ratio = done.length ? done.reduce((t, j) => t + (j.actualS ?? 0), 0) / Math.max(1, done.reduce((t, j) => t + j.estimateS, 0)) : null;
  const shown = open ? jobs.slice(0, 50) : jobs.slice(0, 3);
  return (
    <Section
      right={jobs.length ? <button className="link-btn" onClick={() => setOpen(!open)}>{open ? t("Less") : t("All {n}", { n: jobs.length })}</button> : undefined}
    >
      {!jobs.length ? (
        <div className="muted-text">{t("Jobs you run are listed here, with how long they really took.")}</div>
      ) : (
        <>
          <div className="job-history">
            {shown.map((j) => (
              <div key={j.id} className="job-row" title={t("{machine} · {connection} · {layers} · {len} m burned", { machine: j.machine, connection: j.connection, layers: j.layers.join(", "), len: (j.cutMm / 1000).toFixed(2) })}>
                <span className="job-when">{new Date(j.startedAt).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}</span>
                <span className="job-name">{j.project}</span>
                <span className="job-time">{j.actualS != null ? fmtTime(j.actualS) : "—"}<em> {t("/ est {time}", { time: fmtTime(j.estimateS) })}</em></span>
                <span className={`job-result ${RESULT[j.result][1]}`}>{RESULT[j.result][0]}</span>
              </div>
            ))}
          </div>
          <div className="muted-text">
            {done.length === 1 ? t("{n} job · {time} of laser time", { n: done.length, time: fmtTime(total) }) : t("{n} jobs · {time} of laser time", { n: done.length, time: fmtTime(total) })}
            {ratio != null && done.length >= 3 ? ` · ${t("jobs take {pct} % of the estimate", { pct: Math.round(ratio * 100) })}` : ""}
          </div>
          {open && (
            <div className="row">
              <button
                className="btn small"
                onClick={async () => {
                  const path = await save({ filters: [{ name: "CSV", extensions: ["csv"] }], defaultPath: "laser-jobs.csv" });
                  if (path) {
                    await api.writeText(path, jobsCsv(jobs));
                    toast(t("Exported {n} jobs.", { n: jobs.length }));
                  }
                }}
              >
                {t("Export CSV…")}
              </button>
              <span className="spacer" />
              <button className="btn small" onClick={async () => { if (await ask(t("Clear the job history?"), { title: t("History"), kind: "warning" })) clearJobs(); }}>{t("Clear")}</button>
            </div>
          )}
        </>
      )}
    </Section>
  );
}

/** Machine messages, a command box, and the Macros drop-down (GRBL lasers). */
function ConsoleBox() {
  const lines = useStore((s) => s.console);
  const connected = useStore((s) => s.connected);
  const [cmd, setCmd] = useState("");
  // ↑ / ↓ walk back through what was sent (newest last), like a terminal
  const history = useRef<string[]>([]);
  const at = useRef(-1);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => { box.current?.scrollTo(0, box.current.scrollHeight); }, [lines]);
  return (
    <Section className="console-section">
      <div
        className="console"
        ref={box}
        tabIndex={-1}
        onContextMenu={(e) => {
          e.preventDefault();
          if (box.current) showConsoleMenu(box.current, clearConsole).catch(() => {});
        }}
      >
        {lines.map((l, i) => (
          <div key={i} className={`c-${l.dir}`}>{l.dir === "tx" ? "› " : ""}{l.text}</div>
        ))}
      </div>
      <form
        className="row console-send"
        onSubmit={(e) => {
          e.preventDefault();
          if (!cmd.trim()) return;
          api.sendLine(getState().session, cmd.trim()).catch(() => {});
          const h = history.current;
          if (h[h.length - 1] !== cmd.trim()) h.push(cmd.trim());
          if (h.length > 100) h.shift();
          at.current = -1;
          setCmd("");
        }}
      >
        <MacroButton />
        <input
          className="grow mono"
          placeholder={connected ? t("Send command ($$, $I, G0 X10…) · ↑ for history") : t("Connect to send commands")}
          disabled={!connected}
          value={cmd}
          onChange={(e) => setCmd(e.target.value)}
          onKeyDown={(e) => {
            const h = history.current;
            if (!h.length || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
            e.preventDefault();
            let i = at.current < 0 ? h.length : at.current;
            i = e.key === "ArrowUp" ? Math.max(0, i - 1) : i + 1;
            if (i >= h.length) {
              at.current = -1;
              setCmd("");
            } else {
              at.current = i;
              setCmd(h[i]);
            }
          }}
        />
        <button type="button" className="btn small" title={t("Clear the console")} disabled={!lines.length} onClick={() => clearConsole()}>
          {t("Clear")}
        </button>
      </form>
    </Section>
  );
}
