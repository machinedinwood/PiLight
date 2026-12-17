// What a laser can do beyond running a job (docs/PLUGINS.md, Phase 1 step 1): measure the material, focus itself,
// its cameras, how Start sends a job. Read from its driver's descriptor (pidev/drivers.ts), the driver options its
// device picked and the data its device carries, never from its manufacturer or model name. The UI asks here.
import { ownDriver, type DriverCaps, type MeasureKind } from "./pidev/drivers";
import type { LaserKind } from "./types";
import { connKindsFor } from "./connKinds";
import { xtoolProfileFor } from "./laserCatalog";
import type { Machine } from "./types";
import type { XtoolProfile } from "./xcamAlign";

/** A Measure request as the laser's session takes it (Rust `session::MeasureHow`): how, and that way's value. */
export type MeasureHow =
  | { kind: "atPoint"; bedBelowFocus: number }
  | { kind: "center"; bedZ: number }
  | { kind: "bedLift" }
  | { kind: "sensor" };

/** How to ask this laser to measure, from its capabilities (null: it doesn't; type the height). */
export function measureHow(c: Caps): MeasureHow | null {
  switch (c.measure) {
    case "atPoint": return c.cameraData ? { kind: "atPoint", bedBelowFocus: c.cameraData.bedBelowFocus } : null;
    case "center": return { kind: "center", bedZ: c.bedZ };
    case "bedLift": return { kind: "bedLift" };
    default: return null;
  }
}

export interface Caps {
  /** sets its own focus from the material height (the Material height box) */
  ownFocus: boolean;
  /** how it measures the material ("none": type the height) */
  measure: MeasureKind;
  /** "center" measures: the lift position it reports on the bare bed, mm */
  bedZ: number;
  /** its Auto focus setting gives a Focus button, so Laser Settings shows the switch */
  autoFocusSetting: boolean;
  /** the camera its driver brings: on the head (aligned with the device's camera data), a field camera the laser
   *  straightens itself, or none (a camera of its own is then the laser's Camera setting) */
  camera: "none" | "head" | "field";
  /** the device's camera data: targets, red dot and Measure level, measured on a real machine */
  cameraData: XtoolProfile | null;
  /** the head moves with the jog buttons */
  jog: boolean;
  /** takes GRBL commands ($ settings read on connect, $H, macros, the G-code tab, USB speed found by PiLight) */
  grblCommands: boolean;
  /** jobs are plain G-code PiLight writes: the G-code tab (start / end of each job) applies */
  gcodeJobs: boolean;
  /** jobs and frames start at the head (G92 X0 Y0), or after M28 with Home first */
  headOrigin: boolean;
  /** the laser panel offers Home first */
  homeFirstSwitch: boolean;
  /** jobs and frames wait for the laser's button; a first connection may ask for a press */
  buttonStart: boolean;
  /** Start stores the job on the laser; its own panel starts it */
  panelStart: boolean;
  /** PiLight doesn't know a safe way to frame on it: Frame is off */
  noFrame: boolean;
  /** a frame stays ready on the laser, traced at each press of its button, until Stop */
  frameWaits: boolean;
  /** the laser gives a copy of the last job it ran */
  lastJob: boolean;
  /** how the manufacturer's app can be recorded talking to it */
  recorder: "xtool" | "grbl" | null;
  /** the sources whose power control PiLight knows (null: not a question for this driver) */
  powerKnown: LaserKind[] | null;
  /** lens corrections come as a correction file */
  corFile: boolean;
  /** a galvo card with its own settings (`Machine.galvo`), found on USB */
  galvoCard: boolean;
  /** a galvo card that turns a rotary: rotary jobs burn in strips (Rust `galvo_rotary`) */
  galvoRotary: boolean;
  /** PiLight can't turn a rotary on this (gantry) laser */
  noRotary: boolean;
  /** the controller's name in a laser's summary ("" on no driver) */
  label: string;
  /** the manufacturer's usual app, if the driver says */
  makerApp: string | null;
  /** a note under the laser in the Laser panel */
  note: string | null;
}

type M = Pick<Machine, "controller" | "family" | "motion"> & Partial<Pick<Machine, "maker" | "model" | "options" | "bedZ">>;

/** The driver's capabilities for this laser, with the device's option choices applied. */
function driverCaps(m: M): DriverCaps {
  // a driver with profiles drives only the protocol families its profiles name
  const d = ownDriver(m);
  if (!d?.caps) return {};
  let c: DriverCaps = d.caps;
  for (const [k, spec] of Object.entries(d.options ?? {})) {
    const more = spec.caps?.[m.options?.[k] ?? spec.default];
    if (more) c = { ...c, ...more, measure: { ...c.measure, ...more.measure } };
  }
  return c;
}

export function capsFor(m: M | null | undefined): Caps {
  const d = ownDriver(m);
  const c = m ? driverCaps(m) : {};
  const more = {
    jog: !!c.jog, grblCommands: !!c.grblCommands, gcodeJobs: !!c.gcodeJobs, headOrigin: !!c.headOrigin, homeFirstSwitch: !!c.homeFirstSwitch,
    buttonStart: !!c.buttonStart, panelStart: !!c.panelStart, noFrame: !!c.noFrame, frameWaits: !!c.frameWaits, lastJob: !!c.lastJob, recorder: c.recorder ?? null, powerKnown: c.powerKnown ?? null,
    corFile: !!c.corFile, galvoCard: !!d?.galvoCard, galvoRotary: !!c.galvoRotary, noRotary: !!c.noRotary, label: d?.label ?? "", makerApp: d?.makerApp ?? null, note: d?.note ?? null,
  };
  if (!m) return { ownFocus: false, measure: "none", bedZ: 0, autoFocusSetting: false, camera: "none", cameraData: null, ...more };
  const cameraData = xtoolProfileFor(m);
  let measure: MeasureKind = (c.ownFocus && c.measure?.[m.motion]) || "none";
  // a red-dot measure needs the dot's bed level, from the device's camera data
  if (measure === "atPoint" && !cameraData) measure = "none";
  const camera = c.cameras || cameraData ? (m.motion === "gantry" && cameraData ? "head" : "field") : "none";
  return { ownFocus: !!c.ownFocus, measure, bedZ: m.bedZ ?? c.bedZ ?? 0, autoFocusSetting: !!c.autoFocus, camera, cameraData, ...more };
}

/** What a connection does (by `connKind`): a laser that takes the whole job as a file (Start uploads it first),
 *  whose button resumes a paused job, and over which the driver's tools (Measure, the head camera) work. */
const LINKS: Record<string, { upload?: boolean; buttonResumes?: boolean; controlsOnLaser?: boolean; noPause?: boolean; tools?: boolean; autoFocus?: boolean; plannedJob?: boolean }> = {
  "xtool-v2": { upload: true, buttonResumes: true, tools: true, plannedJob: true },
  "xtool-wifi": { upload: true },
  // Aliencell on Wi-Fi: the planned job goes up as an .al file, framed and started on the laser itself; its bed photo
  // pause, carry on and stop only with the laser's button: Aliencell Space has none either (the user, 2026-12-08)
  aliencell: { upload: true, plannedJob: true, tools: true, controlsOnLaser: true },
  // a Ruida on the network: the planned job goes up as its own file
  ruida: { upload: true, plannedJob: true },
  // the same on its USB cable (a driver's own use of a shared connection: "<driver id>/<connKind>")
  "ruida/serial": { upload: true, plannedJob: true },
  // no pause was ever recorded on a galvo card: Stop is all PiLight has
  "usb-galvo": { autoFocus: true, plannedJob: true, noPause: true },
};

export interface LinkCaps {
  upload: boolean;
  buttonResumes: boolean;
  /** PiLight can't pause or stop a job: the laser's own button does both */
  controlsOnLaser: boolean;
  /** PiLight can stop a job but not pause it */
  noPause: boolean;
  /** Measure and the head camera work now */
  tools: boolean;
  /** the Focus button (the laser has auto focus, and it's on this link) */
  autoFocus: boolean;
  /** Start and Frame hand the session the planned job (it builds the laser's file or moves), not G-code lines */
  plannedJob: boolean;
}

export function linkCaps(s: { connKind?: string | null; machine?: Machine | null }): LinkCaps {
  const m = s.machine;
  const l = (s.connKind && (LINKS[`${ownDriver(m)?.id}/${s.connKind}`] ?? LINKS[s.connKind])) || {};
  return {
    upload: !!l.upload,
    buttonResumes: !!l.buttonResumes,
    controlsOnLaser: !!l.controlsOnLaser,
    noPause: !!l.noPause,
    tools: !!l.tools,
    autoFocus: !!l.autoFocus && !!m && capsFor(m).autoFocusSetting && !!m.autoFocus,
    // only on a connection the laser's driver offers (an xTool D can't take the V2's planned job)
    plannedJob: !!l.plannedJob && !!m && connKindsFor(m).some(([k]) => k === s.connKind),
  };
}

/** The rotary is on, but a real job over this connection can't turn it (its job file has no rotary moves): it would burn
 *  flat, so Start and Frame refuse. Over USB an Aliencell runs G-code, which can. */
export function rotaryRefused(s: { connKind?: string | null; machine?: Machine | null }): boolean {
  const m = s.machine;
  return !!m?.rotary?.enabled && s.connKind !== "virtual" && linkCaps(s).plannedJob && !capsFor(m).galvoRotary;
}

/** Lasers with a galvo card (JCZ, BSL…; not G-code galvos): their setup tools are in Laser Settings ▸ Advanced. */
export const galvoCard = (m: Machine) => m.motion === "galvo" && !capsFor(m).gcodeJobs;
