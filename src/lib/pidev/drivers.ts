// What each PiLight driver offers a laser device file (.pidev, docs/PIDEV.md §6): the lasers it can drive, the
// links it speaks, its layer fields and their limits, its settings, and the built-in profile it starts from.
// A device names one driver and only says what differs; it never refers to another device.
import type { Controller, LaserKind } from "../types";

export type DeviceLink = "usb" | "wifi" | "ethernet" | "file";
export type Motion = "gantry" | "galvo";

/** One driver setting a device may give: its type and, for numbers, its limits. */
export interface SettingSpec {
  type: "number" | "boolean" | "string" | "object";
  min?: number;
  max?: number;
  enum?: string[];
  /** what it does, for the Laser Device Editor */
  hint?: string;
}

export interface Limit {
  min?: number;
  max?: number;
}

/** A named set of the driver's own code paths (§6.3): the built-in profile it starts from, and its protocol family. */
export interface DriverProfile {
  base: string;
  family?: string;
  /** this profile's option values, where they differ from the option's default */
  options?: Record<string, string>;
  /** the physical connections this profile's lasers have, where they differ from the driver's `connect.links`
   *  (the P2 / P2S: a gantry that also shows up as a network adapter on its USB cable) */
  links?: Partial<Record<"usb" | "wifi" | "ethernet", string>>;
}

/** A choice the driver has code for (docs/PIDEV.md §6.3). Each profile has a value; a device may pick another with
 *  `driver.settings.options`. The driver branches on these, never on manufacturer or model names. */
export interface OptionSpec {
  values: string[];
  default: string;
  hint: string;
  /** what a value changes in the driver's capabilities (the P-series' `focus: "bedLift"` measures by raising the bed) */
  caps?: Record<string, DriverCaps>;
  /** shown in Laser Settings for the user to choose (others are the device file's alone): its name, and each value in
   *  words */
  user?: { label: string; values: Record<string, string> };
}

/** How a laser measures the material height: with its red dot at a point (needs the device's camera data, which
 *  holds the dot's bed level), its own auto-focus at the field's center (galvos), or its distance sensor with the
 *  bed raised to focus (the P-series). */
export type MeasureKind = "none" | "atPoint" | "center" | "bedLift";

/** What a driver's lasers can do beyond running a job (docs/PLUGINS.md, capabilities). The UI asks `capsFor`
 *  (src/lib/caps.ts), never the laser's name. */
export interface DriverCaps {
  /** a galvo card that turns a rotary itself: rotary jobs burn in strips with the object turned between them */
  galvoRotary?: boolean;
  /** gantries: its job files have no rotary moves (Rust `LaserPlugin::no_rotary`) */
  noRotary?: boolean;
  /** the laser sets its own focus from the material height (the Material height box) */
  ownFocus?: boolean;
  /** how it measures the material, by motion */
  measure?: Partial<Record<Motion, MeasureKind>>;
  /** "center" measures: the lift position the laser reports on the bare bed, mm (material = reported − this);
   *  a device may give its own with the driver setting `bedZ` */
  bedZ?: number;
  /** the laser's Auto focus setting gives a Focus button */
  autoFocus?: boolean;
  /** its cameras come with the driver: the head camera (gantries with the device's camera data) or the field
   *  camera the laser straightens itself (galvos, and gantries without camera data) */
  cameras?: boolean;
  /** the head moves with the jog buttons (the laser test's Move step) */
  jog?: boolean;
  /** it takes GRBL commands: its $ settings (read on connect, Machine Settings ▸ Read), $H to home, macros, the
   *  G-code tab, and a USB speed PiLight can find */
  grblCommands?: boolean;
  /** its jobs are plain G-code PiLight writes, so Laser Settings ▸ G-code (start / end of each job, air) applies */
  gcodeJobs?: boolean;
  /** jobs and frames start where the head is (G92 X0 Y0), or after homing (M28) with Home first */
  headOrigin?: boolean;
  /** the laser panel offers Home first (otherwise the head's position is the work area's corner) */
  homeFirstSwitch?: boolean;
  /** a job or frame waits for the laser's button, and a first connection may ask for a press or a prompt */
  buttonStart?: boolean;
  /** Start stores the job on the laser, and its own panel starts it (a Ruida's `jobStart: "panel"`) */
  panelStart?: boolean;
  /** PiLight doesn't know a safe way to frame on it: Frame is off */
  noFrame?: boolean;
  /** a frame stays ready on the laser, traced at each press of its button, until Stop (the P3) */
  frameWaits?: boolean;
  /** the laser keeps the last job it ran and gives a copy (the laser test's "Fetch the job") */
  lastJob?: boolean;
  /** how PiLight can record the manufacturer's app talking to it (docs/LASER-TEST.md): xTool's protocol through
   *  the Mac's redirect, or GRBL (network: redirect or pointing the app at PiLight; USB: passed on to the port) */
  recorder?: "xtool" | "grbl";
  /** the laser sources whose power control PiLight knows (others warn before a job) */
  powerKnown?: LaserKind[];
  /** its lens corrections come as a correction file (Machine Settings ▸ Galvo) */
  corFile?: boolean;
}

/** How PiLight connects to a driver's lasers: the connection types offered (with their labels), and which one each
 *  physical link (USB, Wi-Fi, Ethernet) uses. `galvoLinks` replaces `links` for its galvo lasers. */
export interface DriverConnect {
  kinds: [string, string][];
  links: Partial<Record<"usb" | "wifi" | "ethernet", string>>;
  galvoLinks?: Partial<Record<"usb" | "wifi" | "ethernet", string>>;
}

/** Lasers on no driver PiLight has: GRBL-style, over USB serial or the network. */
export const DEFAULT_CONNECT: DriverConnect = {
  kinds: [["serial", "USB / Serial"], ["tcp", "Network"]],
  links: { usb: "serial", wifi: "tcp", ethernet: "tcp" },
};

export interface DriverDescriptor {
  id: string;
  /** the controller, as a laser's summary names it */
  label: string;
  /** the app the manufacturer's lasers are normally used with (default: the catalog's, else LightBurn) */
  makerApp?: string;
  /** a galvo card: delays, lens and its own settings (`Machine.galvo`); PiLight finds it on USB */
  galvoCard?: boolean;
  /** shown under the laser in the Laser panel */
  note?: string;
  /** raised when the driver gains something devices can ask for (a device's `minDriverVersion`) */
  version: number;
  name: string;
  controller: Controller;
  motion: Motion[];
  kinds: LaserKind[];
  links: DeviceLink[];
  /** the built-in profile a device starts from, by laser kind (drivers without `profiles`) */
  baseByKind?: Partial<Record<LaserKind, string>>;
  /** named profiles; a device picks one with `driver.settings.profile` */
  profiles?: Record<string, DriverProfile>;
  /** the driver's options, with defaults (each profile may set its own) */
  options?: Record<string, OptionSpec>;
  layerFields: {
    /** shown for every laser on this driver (LASER_FIELDS not listed here are left out) */
    default: string[];
    /** shown for lasers of a kind or motion on this driver (the F2 Ultra's two sources, xTool air strength…) */
    when?: { kind?: LaserKind[]; motion?: Motion; show: string[] }[];
    /** a device switches these on with `layerFields.show` */
    optional: string[];
    /** what the controller accepts; a device's `ranges` may only narrow them */
    limits: Record<string, Limit>;
    /** the source's settings (frequency, Q-pulse) sit with Speed rather than below the fill settings */
    sourceFirst?: boolean;
  };
  settings: Record<string, SettingSpec>;
  caps?: DriverCaps;
  connect?: DriverConnect;
}

/** Fields only some lasers have: shown only where a driver or device lists them (and Z only with a Z axis). Every
 *  other standard field shows on every laser unless a device hides it. */
export const LASER_FIELDS = ["frequency", "qPulse", "laserSource", "airLevel", "zOffset", "zStep", "wobble"];

/** Layer field keys every driver shares (the `Layer` settings in the layer pane). */
export const STANDARD_FIELDS = [
  "speed", "power", "powerMin", "passes", "interval", "scanAngle", "overscan", "bidir", "dither", "airAssist",
  "airLevel", "zOffset", "zStep", "frequency", "qPulse", "laserSource", "wobble", "crosshatch", "tabs", "overcut",
  "leadIn", "perforate",
];

const n = (min?: number, max?: number, hint?: string): SettingSpec => ({ type: "number", min, max, hint });
const b = (hint?: string): SettingSpec => ({ type: "boolean", hint });

/** The galvo card settings JCZ and BSL share (LightBurn's galvo pages). The lens field and corrections come from
 *  `corrections.lens`; the frequency range and top speed from `layerFields.ranges`. */
const GALVO_SETTINGS: Record<string, SettingSpec> = {
  maxRate: n(1, undefined, "Top travel speed, mm/min (time estimates)"),
  offsetX: n(), offsetY: n(), angle: n(-360, 360),
  galvo2IsX: b("Galvo 2 moves X"),
  galvo1: { type: "object" }, galvo2: { type: "object" },
  frameSpeed: n(1), jumpSpeed: n(1),
  minJumpDelay: n(0), maxJumpDelay: n(0), jumpDistanceLimit: n(0),
  laserOnDelay: n(), laserOffDelay: n(), endDelay: n(), polygonDelay: n(),
  pwm: b(), fiberType: { type: "string" }, qPulse: b(),
  tickle: b(), ticklePulseUs: n(0), tickleKhz: n(0),
  fpk: b("First pulse killer"), fpkStartPower: n(0, 100), fpkIncrement: n(0),
  redDotOffsetX: n(), redDotOffsetY: n(), redDotScaleX: n(), redDotScaleY: n(),
};

const GALVO_FIELDS = ["speed", "power", "passes", "frequency", "interval", "scanAngle", "crosshatch", "wobble"];
const Z = ["zOffset", "zStep"];
const GALVO_BASES: Partial<Record<LaserKind, string>> = { fiber: "fiber-30w", mopa: "mopa-60w", uv: "uv-5w" };

const XTOOL_SETTINGS: Record<string, SettingSpec> = {
  homeFirst: b("Home first and use absolute coordinates"),
  camera: { type: "string", hint: "A JSON file in the package: camera targets, red dot and Measure data measured on a real machine" },
};
const XTOOL_V2_SETTINGS: Record<string, SettingSpec> = {
  ...XTOOL_SETTINGS,
  bedZ: n(0, 100, "Galvos: the lift position the laser reports when it measures the bare bed, mm"),
};
const XTOOL_FIELDS = { default: ["speed", "power", "passes", "interval", "scanAngle", "bidir", "airAssist"], optional: Z, limits: { power: { min: 0, max: 100 } } };

export const DRIVERS: DriverDescriptor[] = [
  {
    id: "grbl", version: 1, name: "GRBL / grblHAL / FluidNC", controller: "grbl", label: "GRBL",
    // galvos too, when their controller takes G-code and moves its own mirrors (WeCreat Lumos)
    motion: ["gantry", "galvo"], kinds: ["diode", "co2", "fiber"], links: ["usb", "wifi", "ethernet", "file"],
    baseByKind: { diode: "diode-10w", co2: "co2-60w", fiber: "fiber-30w" },
    caps: { jog: true, grblCommands: true, gcodeJobs: true, recorder: "grbl" },
    layerFields: {
      default: ["speed", "power", "powerMin", "passes", "interval", "scanAngle", "overscan", "bidir", "dither", "airAssist", "tabs", "overcut", "leadIn", "perforate"],
      optional: [...Z, "airLevel"],
      limits: { power: { min: 0, max: 100 }, speed: { min: 0 } },
    },
    settings: {
      sMax: n(1, 100000, "The S value that means full power ($30)"),
      maxRate: n(1), accel: n(1), baud: n(1200, 4000000),
      dynamicPower: b("M4: power follows speed"), arcFitting: b("Send arcs as G2/G3"),
      homeOnConnect: b(), zReverse: b("Deeper focus is +Z"),
      gcode: { type: "object" },
    },
  },
  {
    // Aliencell's lasers (the X1): GRBL G-code over USB; on Wi-Fi, Aliencell's own protocol (jobs go up as a file and
    // start on the laser's button; src-tauri/src/aliencell.rs). Its network port 23 also takes GRBL ("LightBurn Mode"),
    // which answers unlike plain GRBL, so PiLight uses the laser's own connection there.
    id: "aliencell", version: 1, name: "Aliencell", controller: "grbl", label: "Aliencell", makerApp: "Aliencell Space",
    motion: ["gantry"], kinds: ["diode"], links: ["usb", "wifi"],
    profiles: { x1: { base: "diode-10w", family: "aliencell" } },
    caps: { gcodeJobs: true, buttonStart: true, recorder: "grbl", cameras: true },
    connect: { kinds: [["aliencell", "Wi-Fi"], ["serial", "USB"]], links: { usb: "serial", wifi: "aliencell" } },
    layerFields: {
      default: ["speed", "power", "powerMin", "passes", "interval", "scanAngle", "overscan", "bidir", "dither", "airAssist", "tabs", "overcut", "leadIn", "perforate"],
      optional: [...Z],
      limits: { power: { min: 0, max: 100 }, speed: { min: 0 } },
    },
    settings: {
      sMax: n(1, 100000, "The S value that means full power ($30, USB)"),
      maxRate: n(1), accel: n(1), baud: n(1200, 4000000),
      dynamicPower: b("M4: power follows speed"), homeOnConnect: b(),
      gcode: { type: "object" },
    },
  },
  {
    id: "jcz", version: 1, name: "JCZ (EZCAD) galvo card", controller: "bjjcz", label: "JCZ (EZCAD)", galvoCard: true,
    motion: ["galvo"], kinds: ["fiber", "mopa", "uv"], links: ["usb"],
    baseByKind: GALVO_BASES,
    // UV as recorded, fiber / MOPA from the published command list
    caps: { powerKnown: ["uv", "fiber", "mopa"], corFile: true, galvoRotary: true },
    // galvo cards on raw USB: PiLight finds the card itself, no port to pick (as LightBurn)
    connect: { kinds: [["usb-galvo", "USB"]], links: { usb: "usb-galvo" } },
    layerFields: {
      default: [...GALVO_FIELDS, "qPulse"], optional: Z,
      limits: { power: { min: 0, max: 100 }, frequency: { min: 1, max: 4000 }, qPulse: { min: 1, max: 65535 }, speed: { min: 1, max: 20000 } },
      sourceFirst: true,
    },
    settings: GALVO_SETTINGS,
  },
  {
    id: "bsl", version: 1, name: "BSL galvo card", controller: "bsl", label: "BSL", galvoCard: true,
    motion: ["galvo"], kinds: ["fiber", "mopa", "uv", "co2"], links: ["usb"],
    baseByKind: { ...GALVO_BASES, co2: "commarker-cox" },
    // power: the COX's RF CO2 mapping
    caps: { autoFocus: true, powerKnown: ["co2"], galvoRotary: true },
    connect: { kinds: [["usb-galvo", "USB"]], links: { usb: "usb-galvo" } },
    layerFields: {
      default: GALVO_FIELDS, optional: ["qPulse", ...Z],
      when: [{ kind: ["mopa", "uv"], show: ["qPulse"] }],
      limits: { power: { min: 0, max: 100 }, frequency: { min: 1, max: 4000 }, speed: { min: 1, max: 20000 } },
    },
    settings: GALVO_SETTINGS,
  },
  {
    id: "xtool-v2", version: 1, name: "xTool (V2: X1, P2, P3, F-series, M-series)", controller: "xtool", label: "xTool", makerApp: "xTool Studio",
    motion: ["gantry", "galvo"], kinds: ["diode", "co2", "fiber", "mopa", "uv"], links: ["usb", "wifi", "ethernet"],
    profiles: {
      x1: { base: "xtool-x1", family: "xtool-v2" },
      // the P-series on its USB cable shows up as a network adapter, as the galvos do; PiLight finds it (address "usb")
      p2: { base: "xtool-p2", family: "xtool-v2", options: { rasterRules: "pSeries", jobFormat: "gcode", jobStart: "upload", camera: "overview", focus: "none", gcodeStyle: "p2s", fileSocket: "kept" },
        links: { usb: "xtool-v2", wifi: "xtool-v2", ethernet: "xtool-v2" } },
      p3: { base: "xtool-p2", family: "xtool-v2", options: { rasterRules: "pSeries", jobFormat: "gcode", jobStart: "liftTable", camera: "lidOpen", focus: "bedLift" },
        links: { usb: "xtool-v2", wifi: "xtool-v2", ethernet: "xtool-v2" } },
      f1: { base: "xtool-f1", family: "xtool-v2" },
      f2: { base: "xtool-f2", family: "xtool-v2" },
      "f2-ultra": { base: "xtool-f2ultra", family: "xtool-v2", options: { passes: "repeat" } },
      "f2-ultra-uv": { base: "xtool-f2ultra-uv", family: "xtool-v2", options: { passes: "repeat" } },
      m1: { base: "xtool-m1", family: "xtool-v2" },
      m2: { base: "xtool-m2", family: "xtool-v2" },
    },
    // what the P-series does differently from the X1 and F2 Ultra (recorded on the P3 and P2S, 2026-12-01/02)
    options: {
      rasterRules: { values: ["x1", "pSeries"], default: "x1", hint: "How fills and pictures run: the X1's run-ups and top raster speed, or the P-series' run-ups, accelerations and start time (as xTool Studio)" },
      jobFormat: { values: ["xf", "gcode"], default: "xf", hint: "Jobs go as an .xf file (F2 Ultra) or one packed G-code file (P-series)", caps: { gcode: { frameWaits: true } } },
      jobStart: { values: ["liftTable", "upload"], default: "liftTable", hint: "G-code jobs: sent with the request that sets the table (P3) or as a plain upload with the lid shut (P2, P2S)",
        // framing was recorded on the P3 only, and the F2 Ultra's frame starts by itself with the laser on: never send that
        caps: { upload: { noFrame: true } } },
      // the P2S's own job file, recorded from xTool Studio 2026-12-17: "P2s" markers, focus by the head's Z, no bed lift
      gcodeStyle: { values: ["p3", "p2s"], default: "p3", hint: "G-code jobs: written as xTool Studio writes them for the P3 (bed lift) or the P2S (head focus)" },
      // xTool Studio opens the P2S's file socket once at connect and keeps it (recorded 2026-12-17)
      fileSocket: { values: ["perTransfer", "kept"], default: "perTransfer", hint: "File transfers: a new file connection for each, or one kept open from connecting on (P2S)" },
      camera: { values: ["auto", "lidOpen", "overview"], default: "auto", hint: "Photos: the laser's usual cameras, the camera in the lid (opened first), or a fixed overview camera above the bed" },
      // the F2 Ultra's .xf has a repeat count per layer: a 256-pass coin is one pass and the count (2026-12-08;
      // not yet run on the laser)
      passes: { values: ["inJob", "repeat"], default: "inJob", hint: "Several passes: each written into the job, or one pass and a repeat count the laser runs itself (F2 Ultra)" },
      focus: {
        values: ["measure", "bedLift", "none"], default: "measure",
        hint: "Measuring the material: the laser's own measure, its IR sensor with the bed raised to focus (P3), or none yet (type the height: the P2 / P2S, whose measure isn't recorded)",
        caps: { bedLift: { measure: { gantry: "bedLift" } }, none: { measure: { gantry: "none", galvo: "none" } } },
      },
    },
    layerFields: {
      ...XTOOL_FIELDS,
      when: [
        { motion: "galvo", show: ["frequency", "wobble"] },
        // the F2 Ultra: a MOPA and a diode, picked per layer; the MOPA takes a pulse width
        { motion: "galvo", kind: ["mopa"], show: ["qPulse", "laserSource"] },
        // network gantry lasers set the air assist strength per layer
        { motion: "gantry", show: ["airLevel"] },
      ],
    },
    settings: XTOOL_V2_SETTINGS,
    // the F2 Ultra's bare-bed lift, measured 2026-12-01 (bare bed 7.62, a 5.94 mm jig plate 13.56)
    caps: { ownFocus: true, measure: { gantry: "atPoint", galvo: "center" }, bedZ: 7.62, cameras: true, headOrigin: true, buttonStart: true, lastJob: true, recorder: "xtool", noRotary: true },
    // the galvos (F2 Ultra …) on their USB cable show up as a network adapter; PiLight finds them (address "usb")
    connect: {
      kinds: [["xtool-v2", "Wi-Fi"]],
      links: { wifi: "xtool-v2", ethernet: "xtool-v2" },
      galvoLinks: { usb: "xtool-v2", wifi: "xtool-v2", ethernet: "xtool-v2" },
    },
  },
  {
    id: "xtool-d", version: 1, name: "xTool D-series", controller: "xtool", label: "xTool", makerApp: "xTool Studio",
    motion: ["gantry"], kinds: ["diode"], links: ["usb", "wifi"],
    caps: { jog: true, headOrigin: true, homeFirstSwitch: true, gcodeJobs: true, recorder: "xtool" },
    profiles: { d1pro: { base: "xtool-d1pro", family: "xtool-d" } },
    connect: { kinds: [["serial", "USB"], ["xtool-wifi", "Wi-Fi"]], links: { usb: "serial", wifi: "xtool-wifi" } },
    layerFields: XTOOL_FIELDS,
    settings: XTOOL_SETTINGS,
  },
  {
    id: "xtool-s1", version: 1, name: "xTool S1", controller: "xtool", label: "xTool", makerApp: "xTool Studio",
    note: "S1 over USB is experimental: the start sequence comes from xTool's LightBurn setup. Try a low-power test first.",
    motion: ["gantry"], kinds: ["diode"], links: ["usb"],
    caps: { jog: true, headOrigin: true, gcodeJobs: true, recorder: "xtool" },
    profiles: { s1: { base: "xtool-s1", family: "xtool-s1" } },
    connect: { kinds: [["serial", "USB"]], links: { usb: "serial" } },
    layerFields: XTOOL_FIELDS,
    settings: XTOOL_SETTINGS,
  },
  {
    // Ruida controllers on the network and on USB (src-tauri/src/session/ruida.rs, crates/core/src/ruida_job.rs): a
    // first version from public descriptions of the protocol, never run on a real one (2026-12-14; USB 2026-12-17: the
    // same commands down a serial port, with no checksum and no acknowledgements).
    id: "ruida", version: 1, name: "Ruida DSP (prototype)", controller: "ruida", label: "Ruida",
    note: "Ruida support is a first version that hasn't run on a real laser yet. Stay at the laser, and try a small job at low power first.",
    motion: ["gantry"], kinds: ["co2"], links: ["usb", "ethernet", "wifi", "file"],
    baseByKind: { co2: "co2-ruida" },
    caps: { jog: true, noRotary: true },
    options: {
      jobStart: {
        values: ["panel", "run"], default: "panel", hint: "Start stores the job on the laser and you press Start on its panel, or the laser runs it as soon as it arrives",
        caps: { panel: { panelStart: true } },
        user: { label: "When you press Start", values: { panel: "Store the job; start it at the laser's panel", run: "Run the job at once" } },
      },
      magic: {
        values: ["auto", "88", "10", "11", "13", "16", "1a", "33", "34", "38", "60", "75", "76", "77", "83", "99", "a1"], default: "auto",
        hint: "How the controller scrambles what it's sent, by model. PiLight works it out when it connects over the network; over a USB cable, and in .rd files saved for a USB stick, it uses 88 unless another is chosen",
        user: { label: "Controller key", values: { auto: "Found when connecting", "88": "88 (most controllers)" } },
      },
    },
    connect: { kinds: [["ruida", "Network"], ["serial", "USB"]], links: { usb: "serial", ethernet: "ruida", wifi: "ruida" } },
    layerFields: {
      default: ["speed", "power", "passes", "interval", "scanAngle", "overscan", "bidir", "dither", "airAssist", "tabs", "overcut", "leadIn", "perforate"],
      optional: [],
      limits: { power: { min: 0, max: 100 }, speed: { min: 0.1, max: 2000 } },
    },
    settings: { maxRate: n(1, undefined, "Top travel speed, mm/min (time estimates)"), accel: n(1), homeOnConnect: b() },
  },
];

/** A laser's full set of driver options: the driver's defaults, its profile's values, then the device's own. */
export function driverOptions(d: DriverDescriptor, profile: string | undefined, own: Record<string, unknown> = {}): Record<string, string> | undefined {
  if (!d.options) return undefined;
  const prof = profile ? d.profiles?.[profile]?.options ?? {} : {};
  return Object.fromEntries(Object.entries(d.options).map(([k, o]) => {
    const v = own[k] ?? prof[k];
    return [k, typeof v === "string" && o.values.includes(v) ? v : o.default];
  }));
}

export const driverById = (id: string): DriverDescriptor | undefined => DRIVERS.find((d) => d.id === id);

/** The driver a laser runs on (from its controller and protocol family). */
export function driverOf(m: { controller?: string; family?: string } | null | undefined): DriverDescriptor | undefined {
  switch (m?.controller) {
    case "grbl": return driverById(m.family === "aliencell" ? "aliencell" : "grbl");
    case "bjjcz": return driverById("jcz");
    case "bsl": return driverById("bsl");
    case "ruida": return driverById("ruida");
    case "xtool": return driverById(m.family === "xtool-d" ? "xtool-d" : m.family === "xtool-s1" ? "xtool-s1" : "xtool-v2");
    default: return undefined;
  }
}

/** The driver that drives a laser, if its protocol family is one of the driver's (an xTool on no known family has
 *  none: PiLight can't speak to it). */
export function ownDriver(m: { controller?: string; family?: string } | null | undefined): DriverDescriptor | undefined {
  const d = driverOf(m);
  if (d?.profiles && !Object.values(d.profiles).some((p) => p.family === m?.family)) return undefined;
  return d;
}

/** The laser-specific fields a driver shows for a kind and motion of laser, before the device's own changes. */
export function driverFields(d: DriverDescriptor | undefined, kind?: string, motion?: string): Set<string> {
  if (!d) return new Set();
  const out = new Set(d.layerFields.default);
  for (const w of d.layerFields.when ?? [])
    if ((!w.kind || w.kind.includes(kind as LaserKind)) && (!w.motion || w.motion === motion)) w.show.forEach((k) => out.add(k));
  return out;
}
