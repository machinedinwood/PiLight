// Checks PiLight's laser device files (devices/<id>/, docs/PIDEV.md) and the .pidev loader:
//   - every device passes the schema and its driver's checks, with no warnings;
//   - each of its lasers sets up from its driver's profile, at every power, and joins the catalog once;
//   - a .pidev zip reads the same as its folder, and bad devices and G-code templates are refused.
// Run with `npm run test-devices` (bundled by esbuild, run by node; the built-in profiles come from Rust).
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { buildIndex } from "./device-index";
import { onlineState } from "../src/lib/pidev/online";
import { join, relative } from "node:path";
import { LASER_CATALOG, addDevice, fromCatalog, removeDevice, type CatalogMaker, type CatalogModel } from "../src/lib/laserCatalog";
import { devicesMatching, matchCatalog } from "../src/lib/pidev/match";
import { entriesOf } from "../src/ui/LaserTree";
import { heldToRanges, layerFieldsFor } from "../src/lib/pidev/layerFields";
import { blankDevice, deviceFromMachine, nextVersion, suggestId, zipPidev } from "../src/lib/pidev/write";
import { DRIVERS, driverById, driverFields, driverOf, driverOptions, ownDriver } from "../src/lib/pidev/drivers";
import { fillDriverOptions, makerMacros, rebaseOnDevice, reportedModelPatch, stamp, updateFromDevice, userChanges, withMakerValue } from "../src/lib/pidev/deviceUpdates";
import { makeLayer } from "../src/lib/store";
import { checkDevice, deviceModels, readPidev, templateProblems, templateValueProblem, type Device } from "../src/lib/pidev/load";
import type { Machine } from "../src/lib/types";
import { capsFor, linkCaps, measureHow } from "../src/lib/caps";
import { connKindsFor, connectionOf, familyFor, fitsFound, linksFor } from "../src/lib/connKinds";
import { fillMachine, ownConnection } from "../src/lib/machineSettings";
import { makerAppFor, xtoolProfileFor } from "../src/lib/laserCatalog";
import { pageSendsFor, type MakerPage } from "../src/lib/deviceTabs";
import { parseLbdev } from "../src/lib/lbdev";
import { parseLbrn } from "../src/lib/lbrn";
import { expandSubLayers, findLayer, fullName, moveSub, pictureOutline } from "../src/lib/subLayers";
import { DEFAULT_SETTINGS, normalizeEntry } from "../src/lib/library";
import { PARAM_INFO, defaultAxis, labelWidth, planTest, testShades, type TestParam } from "../src/lib/materialTest";

let failed = 0;
const ok = (cond: boolean, what: string) => {
  if (!cond) {
    failed++;
    console.log(`✗ ${what}`);
  }
};
/** JSON-equal; undefined, null and missing alike */
const same = (a: unknown, b: unknown) => JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b));
function sortKeys(x: unknown): unknown {
  if (Array.isArray(x)) return x.map(sortKeys);
  if (x && typeof x === "object") return Object.fromEntries(Object.keys(x).sort().filter((k) => (x as never)[k] !== undefined && (x as never)[k] !== null).map((k) => [k, sortKeys((x as never)[k])]));
  return x;
}

const root = new URL("..", import.meta.url).pathname;
const profiles: Machine[] = JSON.parse(execFileSync("cargo", ["run", "-q", "-p", "pilight-core", "--example", "presets_json"], { cwd: root, encoding: "utf8" }));

// ---- the shipped device folders
const files = (dir: string): string[] => readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? files(join(dir, f)) : [join(dir, f)]));
const folderDevice = (dir: string): Device => ({
  json: JSON.parse(readFileSync(join(dir, "device.json"), "utf8")),
  read: (p) => {
    try { return JSON.parse(readFileSync(join(dir, p), "utf8")); } catch { return undefined; }
  },
  source: "shipped",
});
const devDir = join(root, "devices");
const dirs = readdirSync(devDir).filter((d) => statSync(join(devDir, d)).isDirectory());
const names = new Map<string, string>();
let models = 0;
for (const d of dirs) {
  const dev = folderDevice(join(devDir, d));
  ok(dev.json.id === d, `${d}: the folder is named after the device's id (${dev.json.id})`);
  const c = checkDevice(dev);
  ok(c.errors.length === 0, `${d}: ${c.errors.join("; ")}`);
  ok(c.warnings.length === 0, `${d}: warnings: ${c.warnings.join("; ")}`);
  if (c.errors.length) continue;
  const { maker, models: ms } = deviceModels(dev);
  for (const m of ms) {
    models++;
    const key = `${maker.toLowerCase()} ${m.model.toLowerCase()}`;
    ok(!names.has(key), `${maker} ${m.model}: in two devices (${names.get(key)} and ${d})`);
    names.set(key, d);
    for (const w of m.powers.length ? m.powers : [undefined]) {
      const b = fromCatalog(profiles, maker, m, w);
      ok(!!b, `${maker} ${m.model}: base profile ${m.base} exists`);
      ok(!!b?.device && b.device.id === dev.json.id, `${maker} ${m.model}: the laser remembers its device`);
      ok(!w || b?.watts === w, `${maker} ${m.model}: set up at ${w} W`);
    }
  }
  ok(addDevice(dev), `${d}: joins the catalog`);
}
const listed = LASER_CATALOG.flatMap((c) => c.models).filter((m) => m.device).length;
ok(listed === models, `every device's lasers are in the catalog (${listed} of ${models})`);
ok(models > 200, `PiLight's lasers are all devices (${models})`);

// ---- Find my Laser names a newer xTool by what it says it is (connect.reportsAs, else the model's name)
{
  const xt = LASER_CATALOG.filter((c) => c.maker === "xTool");
  const named = (r: string) => devicesMatching(xt, { reports: r }).map((m) => m.model.model).join(" | ");
  for (const [r, want] of [["P3", "P3"], ["P2S", "P2 / P2S"], ["P2", "P2 / P2S"], ["GS004", "F2 Ultra"], ["GS009", "F2 Ultra UV"], ["xTool-P3", "P3"], ["F2 Ultra", "F2 Ultra"], ["GS999", ""]])
    ok(named(r) === want, `an xTool that says "${r}" is ${want || "no laser"} (got ${named(r) || "none"})`);
  for (const c of LASER_CATALOG) for (const m of c.models) for (const r of m.device?.connect?.reportsAs ?? [])
    ok(devicesMatching([c], { reports: r }).length === 1, `"${r}" (${c.maker} ${m.model}'s reportsAs) names one ${c.maker} laser only`);
}

// ---- a .pidev (zip) reads the same as its folder
function zip(entries: [string, Uint8Array][]): Uint8Array {
  // stored (uncompressed) entries: enough to test the reader
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let off = 0;
  const crc = (b: Uint8Array) => {
    let c = ~0;
    for (const x of b) { c ^= x; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); }
    return ~c >>> 0;
  };
  for (const [name, data] of entries) {
    const nm = new TextEncoder().encode(name);
    const h = new DataView(new ArrayBuffer(30));
    h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint32(14, crc(data), true);
    h.setUint32(18, data.length, true); h.setUint32(22, data.length, true); h.setUint16(26, nm.length, true);
    const c = new DataView(new ArrayBuffer(46));
    c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint32(16, crc(data), true);
    c.setUint32(20, data.length, true); c.setUint32(24, data.length, true); c.setUint16(28, nm.length, true); c.setUint32(42, off, true);
    parts.push(new Uint8Array(h.buffer), nm, data);
    central.push(new Uint8Array(c.buffer), nm);
    off += 30 + nm.length + data.length;
  }
  const cdSize = central.reduce((s, p) => s + p.length, 0);
  const e = new DataView(new ArrayBuffer(22));
  e.setUint32(0, 0x06054b50, true); e.setUint16(8, entries.length, true); e.setUint16(10, entries.length, true);
  e.setUint32(12, cdSize, true); e.setUint32(16, off, true);
  const all = [...parts, ...central, new Uint8Array(e.buffer)];
  const out = new Uint8Array(all.reduce((s, p) => s + p.length, 0));
  let p = 0;
  for (const a of all) { out.set(a, p); p += a.length; }
  return out;
}
const titanDir = join(devDir, "com.commarker.titan1");
const titanV = JSON.parse(readFileSync(join(titanDir, "device.json"), "utf8")).version as string;
const titanZip = zip(files(titanDir).map((f) => [relative(titanDir, f), readFileSync(f)]));
const fromZip = await readPidev(titanZip, "titan1.pidev");
ok(checkDevice(fromZip).errors.length === 0, "the Titan 1 as a .pidev passes its checks");
ok(same(deviceModels(fromZip).models.map((m) => ({ ...m, device: undefined })), deviceModels(folderDevice(titanDir)).models.map((m) => ({ ...m, device: undefined }))), "the Titan 1 reads the same from a .pidev as from its folder");
const refuses = async (bytes: Uint8Array, what: string) => {
  try { await readPidev(bytes, "x.pidev"); ok(false, `refuses ${what}`); } catch { /* refused */ }
};
const enc = (s: string) => new TextEncoder().encode(s);
await refuses(enc("{}"), "a file that isn't a zip");
await refuses(zip([["readme.txt", enc("hi")]]), "a zip without device.json");
await refuses(zip([["device.json", enc("{}")], ["../evil.json", enc("{}")]]), "a path outside the package");

// ---- bad devices are refused, with reasons
const ortur = folderDevice(join(devDir, "com.ortur.aufero2-s2"));
const bad = (change: (j: any) => void, expect: RegExp, what: string) => {
  const j = structuredClone(ortur.json);
  change(j);
  const c = checkDevice({ json: j, read: ortur.read });
  ok(c.errors.some((e) => expect.test(e)), `refuses ${what} (got: ${c.errors.join("; ") || "no errors"})`);
};
bad((j) => delete j.model, /model is missing/, "a device with no model");
bad((j) => (j.driver.id = "trocen"), /no "trocen" driver/, "a driver PiLight doesn't have");
bad((j) => (j.driver.minDriverVersion = 99), /newer PiLight/, "a device needing a newer driver");
bad((j) => (j.laser.kind = "uv"), /doesn't drive uv/, "a laser kind the driver can't drive");
bad((j) => (j.layerFields = { ranges: { power: { max: 150 } } }), /above the driver's 100/, "a range wider than the driver's");
bad((j) => (j.layerFields = { show: ["qPulse"] }), /no optional "qPulse"/, "a field the driver doesn't offer");
bad((j) => (j.driver.settings.maxRate = "fast"), /should be a number/, "a setting of the wrong type");
bad((j) => (j.connect = { start: "wifi", usb: {} }), /no wifi link/, "a start link it doesn't list");
{
  // the start / end of each job take any G-code (the user, 2026-12-06)
  const j = structuredClone(ortur.json);
  j.driver.settings = { ...(j.driver.settings ?? {}), gcode: { start: "$32=1\nM14S1", end: "G28\nM84" } };
  const c = checkDevice({ json: j, read: ortur.read });
  ok(!c.errors.length, `takes any G-code at the start and end of a job (got: ${c.errors.join("; ") || "no errors"})`);
}
bad((j) => (j.id = "Not An Id"), /id .* right form/, "an id that isn't reverse-domain");
const x1 = folderDevice(join(devDir, "com.xtool.x1"));
const j = structuredClone(x1.json);
j.connect = { usb: {} };
j.driver.settings.profile = "x9";
const cx = checkDevice({ json: j, read: x1.read });
ok(cx.errors.some((e) => /profile should be one of/.test(e)), "refuses an xTool profile the driver doesn't have");

// ---- G-code templates (§6.2)
for (const t of ["M8", "M106 S{fan*2.55}", "G4 P0.5", "G0 Z-1 F600", "M62 P2", "M9 ; air off"]) ok(templateProblems(t).length === 0, `allows "${t}"`);
for (const t of ["$32=1", "$H", "G0 X10", "M3 S1000", "M500", "G10 L20 P1 X0"]) ok(templateProblems(t).length > 0, `refuses "${t}"`);

// ---- layer fields (§5): every catalog laser shows the same fields as the layer pane's old rules
const oldRules = (m: Machine) => {
  // the old tables had no G-code galvos (WeCreat Lumos, 2026-12-06): their controller moves its own mirrors
  const galvo = m.motion === "galvo" && m.controller !== "grbl";
  const jcz = m.controller === "bjjcz";
  const twoSources = m.controller === "xtool" && m.family === "xtool-v2" && galvo && m.kind === "mopa";
  return {
    power: !m.fixedPower,
    frequency: jcz || galvo,
    qPulse: jcz || (galvo && (m.kind === "mopa" || (m.kind === "uv" && m.controller !== "xtool"))),
    laserSource: twoSources,
    airLevel: m.controller === "xtool" && m.family === "xtool-v2" && m.motion === "gantry",
    zOffset: !!m.zAxis,
    zStep: !!m.zAxis,
    wobble: galvo,
    sourceFirst: jcz,
    speedMax: galvo ? m.galvo?.maxSpeed || undefined : undefined,
    freq: jcz && m.galvo?.maxFreqKhz ? [m.galvo.minFreqKhz || 1, m.galvo.maxFreqKhz] : undefined,
  };
};
let lasers = 0;
for (const c of LASER_CATALOG)
  for (const model of c.models)
    for (const w of model.powers.length ? model.powers : [undefined]) {
      const m = fromCatalog(profiles, c.maker, model, w);
      if (!m) continue;
      lasers++;
      const f = layerFieldsFor(m);
      const o = oldRules(m);
      for (const k of ["power", "frequency", "qPulse", "laserSource", "airLevel", "zOffset", "zStep", "wobble"] as const)
        ok(f.has(k) === o[k], `${c.maker} ${model.model}: ${k} ${f.has(k) ? "shows" : "hidden"} (was ${o[k] ? "shown" : "hidden"})`);
      ok(f.sourceFirst === o.sourceFirst, `${c.maker} ${model.model}: frequency placement`);
      // (Ruida, 2026-12-14, came after the old rules: its 2000 mm/s is its own)
      if (m.controller !== "ruida") ok(f.range("speed").max === o.speedMax || (o.speedMax === undefined && f.range("speed").max === undefined), `${c.maker} ${model.model}: top speed ${f.range("speed").max} (was ${o.speedMax})`);
      if (o.freq) ok(f.range("frequency").min === o.freq[0] && f.range("frequency").max === o.freq[1], `${c.maker} ${model.model}: frequency ${f.range("frequency").min}–${f.range("frequency").max} (was ${o.freq.join("–")})`);
    }
ok(lasers > 200, `layer fields compared on every catalog laser (${lasers})`);

// ---- values outside a laser's range are held to it before sending
const titan = fromCatalog(profiles, "ComMarker", LASER_CATALOG.find((c) => c.maker === "ComMarker")!.models.find((x) => x.model === "Titan 1 (110 mm lens)")!, 60)!;
const L = makeLayer(0, { name: "Fast", speed: 25000, powerMax: 120, frequencyKhz: 5000, pulseNs: 200 });
const h = heldToRanges([L], titan);
ok(h.layers[0].speed === 10000 && h.layers[0].powerMax === 100 && h.layers[0].frequencyKhz === 4000 && h.layers[0].pulseNs === 200, `Titan 1: held to 10000 mm/s, 100 %, 4000 kHz (got ${h.layers[0].speed}, ${h.layers[0].powerMax}, ${h.layers[0].frequencyKhz})`);
ok(h.held.length === 3, `says which values were held (${h.held.join("; ")})`);
const fine = heldToRanges([makeLayer(0, { speed: 1000, powerMax: 50, frequencyKhz: 30 })], titan);
ok(fine.layers[0] === fine.layers[0] && fine.held.length === 0, "values in range are sent unchanged");
const twoPowers: string[] = [];
// the power is in the name once, also when the model's own name has it
for (const c of LASER_CATALOG) for (const model of c.models) for (const w of model.powers) {
  const n = fromCatalog(profiles, c.maker, model, w)?.name ?? "";
  if (model.model.includes(" / ")) twoPowers.push(n);
  ok((n.match(new RegExp(`(^|[^\\d.])${w} ?W\\b`, "gi")) ?? []).length === 1, `${n}: says ${w} W once`);
}
ok(twoPowers.every((n) => (n.match(/\d ?W\b/g) ?? []).length === 1 && !/\([^)]*$/.test(n)), `one power, no cut-off bracket: ${twoPowers.join(", ")}`);
const diode = fromCatalog(profiles, "Ortur", LASER_CATALOG.find((c) => c.maker === "Ortur")!.models.find((x) => x.model === "Aufero 2 S2")!, 10)!;
ok(heldToRanges([makeLayer(0, { frequencyKhz: 99999 })], diode).held.length === 0, "fields a laser doesn't show aren't touched");

// ---- the editor's way in: every catalog laser, written back as a device on its own, sets up the same laser
{
  let written = 0;
  for (const c of LASER_CATALOG)
    for (const model of c.models) {
      const m = fromCatalog(profiles, c.maker, model, model.powers[0])!;
      const w = deviceFromMachine(profiles, m, { manufacturer: c.maker, model: model.model, watts: model.powers, about: model.note }, { xtool: model.xtool });
      const dev = { json: w.json, read: (p: string) => w.files[p], source: "editor" };
      const chk = checkDevice(dev);
      ok(chk.errors.length === 0 && w.problems.length === 0, `${c.maker} ${model.model} as a device: ${[...chk.errors, ...w.problems].join("; ")}`);
      if (chk.errors.length) continue;
      const back = deviceModels(dev).models[0];
      for (const pw of model.powers.length ? model.powers : [undefined]) {
        const a: any = { ...fromCatalog(profiles, c.maker, model, pw)!, id: "", device: undefined };
        const b: any = { ...fromCatalog(profiles, c.maker, back, pw)!, id: "", device: undefined };
        ok(same(a, b), `${c.maker} ${model.model} ${pw ?? ""} W written and read back: ${JSON.stringify(Object.keys(a).filter((k) => !same(a[k], b[k])))}`);
      }
      written++;
    }
  ok(written === models, `every catalog laser written as a device (${written})`);
  const titanM = fromCatalog(profiles, "ComMarker", LASER_CATALOG.find((c) => c.maker === "ComMarker")!.models.find((x) => x.model === "Titan 1 (110 mm lens)")!, 60)!;
  const tw = deviceFromMachine(profiles, titanM, { manufacturer: "ComMarker", model: "Titan 1 test" });
  const z = await readPidev(await zipPidev(tw.json, tw.files), "t.pidev");
  ok(checkDevice(z).errors.length === 0 && same(z.read("lens/lens.json"), titanM.galvo?.cor), "a written .pidev zip reads back, lens file and all");
}

// ---- LightBurn import: a Custom GCode device's blocks, its end commands and what follows each rapid move
{
  const [d] = parseLbdev(JSON.stringify({ DeviceList: [{ DisplayName: "Test", Name: "Custom GCode", Width: 100, Height: 80, Settings: {
    GCodeBlocks: { start_user: "M14 S1", end_user: "G0X0Y0\nM6", end_cmd: "M2", move_rapid: "G0 [X]{x}[Y]{y}\nM16", tool_on: "M4" },
  } }] }));
  const g = d.patch.gcode!;
  ok(g.start === "M14 S1" && g.end === "G0X0Y0\nM6\nM2" && g.afterRapid === "M16", `start, end + end commands, after each rapid move (${JSON.stringify(g)})`);
  ok(d.found.some((f) => f.includes("after each rapid move")), "and says so");
  const [plain] = parseLbdev(JSON.stringify({ DeviceList: [{ DisplayName: "P", Name: "GRBL", Width: 100, Height: 80, Settings: { GCodeBlocks: { move_rapid: "G0 [X]{x}[Y]{y}" } } }] }));
  ok(plain.patch.gcode === undefined, "a plain rapid template adds nothing");
  // LightBurn's mirror X + Y (a Ruida CO2) is a rear-right origin; a galvo card's label has no "planned" any more
  const [ruida] = parseLbdev(JSON.stringify({ DeviceList: [{ DisplayName: "Bleu", Name: "Ruida", Width: 1400, Height: 900, MirrorX: true, MirrorY: true }] }));
  ok(ruida.patch.origin === "rearRight" && ruida.patch.controller === "ruida" && !ruida.notes.some((n) => n.includes("origin")), `Ruida mirror X + Y → rear right (${ruida.patch.origin})`);
  const [bsl] = parseLbdev(JSON.stringify({ DeviceList: [{ DisplayName: "B", Name: "BSL Galvo", Width: 110, Height: 110 }] }));
  ok(bsl.found.includes("controller: BSL galvo"), `BSL import label (${bsl.found[0]})`);
}

// ---- the editor's "Start from scratch": a blank device on every driver and laser kind is valid once named
for (const dr of DRIVERS)
  for (const kind of dr.kinds) {
    const j = { ...blankDevice(dr.id, kind, profiles), manufacturer: "My Shop", model: `Test ${kind}` };
    j.id = suggestId(j.manufacturer, j.model);
    const c = checkDevice({ json: j, read: () => undefined });
    ok(c.errors.length === 0, `a blank ${kind} device on ${dr.id}: ${c.errors.join("; ")}`);
    if (!c.errors.length) ok(!!fromCatalog(profiles, "My Shop", deviceModels({ json: j, read: () => undefined, source: "x" }).models[0]), `a blank ${kind} device on ${dr.id} sets up a laser`);
  }
ok(suggestId("Steve's Shop", "K40 + Ruida") === "user.steve-s-shop.k40-plus-ruida" && nextVersion("1.0.3") === "1.1.0", "ids and versions for the editor");

// ---- the user's changes are kept apart from the device's values (§10)
{
  const titanModel = () => LASER_CATALOG.find((c) => c.maker === "ComMarker")!.models.find((x) => x.model === "Titan 1 (110 mm lens)")!;
  const fresh = { ...fromCatalog(profiles, "ComMarker", titanModel(), 60)!, id: "laser-test" };
  // a laser added before it remembered its device (or from the old tables) starts to, changing nothing
  const old = { ...fresh, device: undefined };
  const adopted = updateFromDevice(profiles, old)!;
  ok(!!adopted?.machine.deviceBase && adopted.machine.device?.id === "com.commarker.titan1" && adopted.machine.device?.variant === "110" && adopted.taken.length === 0, "a laser without a remembered device finds it and remembers its values");
  ok(same({ ...adopted.machine, device: undefined, deviceBase: undefined }, old), "remembering changes no setting");
  ok(Object.values(adopted.machine.deviceBase!).every((v) => v.length <= 400), `lens corrections are remembered as a short stamp (${stamp(fresh.galvo?.cor).slice(0, 20)}…)`);
  ok(updateFromDevice(profiles, adopted.machine) === undefined, "nothing to do when the device hasn't changed");
  // the user changes three things
  const mine = { ...adopted.machine, bedW: 100, connKind: "usb-galvo" as const, galvo: { ...adopted.machine.galvo!, frameSpeed: 2500, fpk: false } };
  const ch = userChanges(profiles, mine);
  ok(same(ch.map((c) => c.path).sort(), ["bedW", "galvo.fpk", "galvo.frameSpeed"]), `lists what the user changed, not how they connect (${ch.map((c) => c.path).join(", ")})`);
  ok(ch.find((c) => c.path === "galvo.frameSpeed")?.maker === 3000, "with the manufacturer's value");
  const back = withMakerValue(profiles, mine, "galvo.fpk");
  ok(back.galvo?.fpk === true && back.galvo?.frameSpeed === 2500 && userChanges(profiles, back).length === 2, "one setting goes back to the manufacturer's");
  ok(userChanges(profiles, withMakerValue(profiles, mine)).length === 0, "all of them go back");
  // empty lists saved where the device gives nothing aren't changes, nor is a value the manufacturer now gives too
  // (the user, 2026-12-08: Laser Settings listed values equal to the manufacturer's)
  ok(userChanges(profiles, { ...adopted.machine, customFields: [], pageSends: [] } as Machine).length === 0, "an empty list where the device gives nothing isn't a change");
  const stale = { ...adopted.machine, bedW: 100, deviceBase: { ...adopted.machine.deviceBase!, bedW: "90" } };
  ok(userChanges(profiles, { ...stale, bedW: adopted.machine.bedW }).length === 0 && userChanges(profiles, stale).some((c) => c.path === "bedW"), "a value equal to the manufacturer's isn't listed");
  // ComMarker ships version 1.1.0: a new frame speed and tickle off for the 110 mm lens, and a new lens field
  const dir = join(devDir, "com.commarker.titan1");
  const v2 = folderDevice(dir);
  v2.json = structuredClone(v2.json);
  v2.json.version = "1.1.0";
  const s110 = v2.json.variants[0].set;
  s110["driver.settings"] = { ...s110["driver.settings"], frameSpeed: 3500, tickle: false };
  s110["corrections.lens"] = { ...s110["corrections.lens"], fieldSize: 123 };
  ok(addDevice(v2), "the newer Titan 1 replaces the old one in the catalog");
  const u = updateFromDevice(profiles, mine)!;
  ok(u?.from === titanV && u.to === "1.1.0", "a newer device version updates the laser");
  ok(same(u.taken.sort(), ["galvo.fieldSize", "galvo.tickle"]), `takes the new values the user hadn't changed (${u.taken.join(", ")})`);
  ok(same(u.kept, ["galvo.frameSpeed"]), `keeps the user's where the manufacturer changed them too (${u.kept.join(", ")})`);
  const g = u.machine.galvo!;
  ok(g.tickle === false && g.fieldSize === 123 && g.frameSpeed === 2500 && g.fpk === false && u.machine.bedW === 100 && u.machine.connKind === "usb-galvo", "the laser has the new values and the user's own");
  ok(same(g.cor, fresh.galvo?.cor), "untouched values stay as they were");
  ok(u.machine.device?.version === "1.1.0" && updateFromDevice(profiles, u.machine) === undefined, "and remembers the new version");
  ok(userChanges(profiles, u.machine).find((c) => c.path === "galvo.frameSpeed")?.maker === 3500, "the manufacturer's value shown is the new one");
  // macros: the manufacturer's changed one is taken, one the user deleted stays deleted, a new one is added
  const nanoDir = join(devDir, "com.longer.nano-nano-pro");
  const nanoModel = () => LASER_CATALOG.find((c) => c.maker === "Longer")!.models.find((x) => x.model === "Nano / Nano Pro")!;
  const nano = updateFromDevice(profiles, { ...fromCatalog(profiles, "Longer", nanoModel(), 6)!, id: "laser-nano" })!.machine;
  const nanoMine = { ...nano, macros: nano.macros!.filter((x) => x.id !== "longer-wifi").map((x) => (x.id === "longer-slide" ? { ...x, name: "Slide" } : x)) };
  const n2 = folderDevice(nanoDir);
  n2.json = structuredClone(n2.json);
  n2.json.version = "99.0.0"; // newer than the shipped one
  n2.json.macros = [...n2.json.macros.map((x: any) => (x.id === "longer-carve" || x.id === "longer-wifi" || x.id === "longer-slide" ? { ...x, gcode: x.gcode + "\nG4 P0.1" } : x)), { id: "longer-new", name: "New", gcode: "M8" }];
  addDevice(n2);
  const nu = updateFromDevice(profiles, nanoMine)!;
  const ids = nu.machine.macros!.map((x) => x.id);
  ok(same(ids, ["longer-carve", "longer-rotary", "longer-slide", "longer-new"]), `macros: deleted stays deleted, new one added (${ids.join(", ")})`);
  ok(nu.machine.macros![0].gcode.endsWith("G4 P0.1") && nu.machine.macros![2].name === "Slide" && !nu.machine.macros![2].gcode.endsWith("G4 P0.1"), "a changed macro is taken unless the user changed it");
  // the Macros list marks the manufacturer's: which the user changed, which they deleted (to restore)
  const mk = makerMacros(profiles, nu.machine)!;
  ok(mk.by === "Longer" && mk.list.length === 5, `the manufacturer's macros, by name (${mk.by}, ${mk.list.length})`);
  ok(same([...mk.edited], ["longer-slide"]) && same(mk.missing.map((x) => x.id), ["longer-wifi"]), `changed: ${[...mk.edited].join(", ")}; deleted: ${mk.missing.map((x) => x.id).join(", ")}`);
  const restored = { ...nu.machine, macros: [...nu.machine.macros!.map((x) => (x.id === "longer-slide" ? mk.list.find((y) => y.id === x.id)! : x)), ...mk.missing] };
  const mk2 = makerMacros(profiles, restored)!;
  ok(mk2.edited.size === 0 && mk2.missing.length === 0 && userChanges(profiles, restored).every((c) => !c.path.startsWith("macros#")), "putting them back leaves nothing changed");
  ok(makerMacros(profiles, { ...nu.machine, device: undefined }) === undefined && makerMacros(profiles, adopted.machine) === undefined, "none for a laser without a device, or a device without macros");
  addDevice(folderDevice(dir));
}

// ---- driver profiles and options (§6.3): the xTool driver branches on options, never on model names
{
  const xm = (model: string) => fromCatalog(profiles, "xTool", LASER_CATALOG.find((c) => c.maker === "xTool")!.models.find((x) => x.model === model)!)!;
  const v2 = driverById("xtool-v2")!;
  const p3 = xm("P3"), p2 = xm("P2 / P2S"), x1m = xm("X1 CO2"), f2u = xm("F2 Ultra");
  ok(p3.profile === "p3" && p3.options?.rasterRules === "pSeries" && p3.options.jobFormat === "gcode" && p3.options.camera === "lidOpen" && p3.options.focus === "bedLift" && p3.options.jobStart === "liftTable", "the P3 has the P-series rules, G-code jobs, the lid camera and bed-lift focus");
  ok(p2.options?.rasterRules === "pSeries" && p2.options.camera === "overview" && p2.options.jobStart === "upload", "the P2 / P2S: P-series rules, overview camera, plain upload");
  ok(same(x1m.options, driverOptions(v2, "x1")) && x1m.options?.rasterRules === "x1" && f2u.options?.jobFormat === "xf", "the X1 and F2 Ultra keep the driver's defaults");
  ok(Object.keys(fromCatalog(profiles, "Ortur", LASER_CATALOG.find((c) => c.maker === "Ortur")!.models.find((x) => x.model === "Aufero 2 S2")!, 10)!.options ?? {}).length === 0, "GRBL lasers have no options");
  // a device may pick an option its profile doesn't have, and bad ones are refused
  const own = structuredClone(x1.json);
  own.driver.settings.options = { camera: "overview" };
  ok(checkDevice({ json: own, read: x1.read }).errors.length === 0, "a device may set an option");
  ok(deviceModels({ json: own, read: x1.read, source: "test" } as Device).models[0].patch?.options?.camera === "overview", "and the laser has it");
  own.driver.settings.options = { camera: "sideways", lens: "big" };
  const errs = checkDevice({ json: own, read: x1.read }).errors.join(" | ");
  ok(/camera should be one of/.test(errs) && /lens isn't a/.test(errs), `bad options are refused (${errs})`);
  const grblOpt = structuredClone(ortur.json);
  grblOpt.driver.settings = { ...(grblOpt.driver.settings ?? {}), options: { camera: "auto" } };
  ok(/has no options/.test(checkDevice({ json: grblOpt, read: ortur.read }).errors.join(" ")), "drivers without options refuse them");
  // the editor writes an option that differs from the profile, and nothing else
  const w = deviceFromMachine(profiles, { ...x1m, options: { ...x1m.options!, camera: "lidOpen" } }, { manufacturer: "xTool", model: "X1 CO2" });
  ok(same(w.json.driver.settings.options, { camera: "lidOpen" }) && deviceFromMachine(profiles, p3, { manufacturer: "xTool", model: "P3" }).json.driver.settings.options === undefined, "the editor writes only options that differ from the profile");
  // lasers saved before options get them: their device's, else the profile their model fits
  const { options: _o, profile: _p, ...oldP3 } = { ...p3, id: "old-p3", device: undefined };
  const filled = fillDriverOptions(profiles, oldP3 as Machine)!;
  ok(filled?.profile === "p3" && same(filled.options, p3.options), "a saved P3 gets the P3's options");
  const bare = fillDriverOptions(profiles, { ...(oldP3 as Machine), maker: "", model: "", options: {} })!;
  ok(bare?.profile === "x1" && bare.options?.rasterRules === "x1", "an unnamed xTool CO2 gantry gets the X1's (as before)");
  ok(fillDriverOptions(profiles, p3) === undefined, "a laser that has options keeps them");
  const based = updateFromDevice(profiles, { ...p3, id: "based-p3" })!.machine;
  const { options: _o2, profile: _p2, ...basedOld } = based;
  const deviceBase = Object.fromEntries(Object.entries(based.deviceBase!).filter(([k]) => !k.startsWith("options.") && k !== "profile"));
  const refilled = fillDriverOptions(profiles, { ...(basedOld as Machine), deviceBase })!;
  ok(userChanges(profiles, refilled).length === 0, "options filled from its device aren't counted as the user's changes");
  // an xTool added by hand takes the profile of the model it reports
  const hand = { ...(oldP3 as Machine), maker: "", model: "", options: driverOptions(v2, "x1") };
  ok(reportedModelPatch(profiles, hand, "P3")?.options?.camera === "lidOpen", "a hand-added xTool that says it's a P3 gets the P3's options");
  ok(reportedModelPatch(profiles, hand, "xTool P2S")?.profile === "p2" && reportedModelPatch(profiles, hand, "P2-55W")?.profile === "p2", "however it names a P2");
  ok(reportedModelPatch(profiles, p3, "P3") === undefined && reportedModelPatch(profiles, x1m, "P3") === undefined, "a laser set up from a device keeps its own");
}

// ---- a device's picture, removing a device, "Save to the device" (§11.4)
{
  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
  const json = { ...structuredClone(ortur.json), id: "user.test.pictured", model: "Pictured", image: "picture.png" };
  const dev = await readPidev(await zipPidev(json, { "picture.png": png }), "pictured.pidev");
  ok(same([...dev.raw!("picture.png")!], [...png]), "a picture goes into the zip as it is");
  ok(checkDevice(dev).errors.length === 0, `a device with its picture is fine (${checkDevice(dev).errors.join("; ")})`);
  ok(deviceModels(dev).models[0].image?.startsWith("data:image/png;base64,") === true, "Add Laser gets the picture");
  const noPic = await readPidev(await zipPidev(json, {}), "nopic.pidev");
  ok(/picture.png isn't in the package/.test(checkDevice(noPic).errors.join(" ")), "a missing picture is refused");
  ok(/should be a .png/.test(checkDevice(await readPidev(await zipPidev({ ...json, image: "p.gif" }, { "p.gif": png }), "gif.pidev")).errors.join(" ")), "only pictures of known kinds");
  // removing an installed device takes it out of the list; PiLight's own comes back
  ok(addDevice(dev) && LASER_CATALOG.some((c) => c.models.some((m) => m.device?.id === "user.test.pictured")), "an installed device is listed");
  removeDevice("user.test.pictured");
  ok(!LASER_CATALOG.some((c) => c.models.some((m) => m.device?.id === "user.test.pictured")), "and gone once removed");
  const orturId = ortur.json.id;
  const mine2 = { ...ortur.json, version: "9.0.0", source: "x" };
  addDevice({ json: mine2, read: ortur.read, source: "mine.pidev" });
  removeDevice(orturId);
  ok(!LASER_CATALOG.some((c) => c.models.some((m) => m.device?.id === orturId)), "removing a user's copy of a shipped device clears it");
  addDevice(ortur);
  ok(LASER_CATALOG.some((c) => c.models.some((m) => m.device?.id === orturId && m.device.version === ortur.json.version)), "and PiLight's own comes back");
  // the user's settings become the device's: after the new version, nothing is the user's
  const om = () => LASER_CATALOG.find((c) => c.maker === "Ortur")!.models.find((x) => x.model === "Aufero 2 S2")!;
  const base = updateFromDevice(profiles, { ...fromCatalog(profiles, "Ortur", om(), 10)!, id: "laser-save" })!.machine;
  const tuned = { ...base, maxRate: base.maxRate + 1234, accel: base.accel + 100 };
  ok(userChanges(profiles, tuned).length === 2, "two settings tuned by the user");
  const w = deviceFromMachine(profiles, tuned, { manufacturer: ortur.json.manufacturer, model: ortur.json.model, id: orturId, version: "9.1.0" });
  addDevice({ json: { ...ortur.json, version: "9.1.0", laser: w.json.laser, driver: w.json.driver }, read: ortur.read, source: "mine.pidev" });
  const rebased = rebaseOnDevice(profiles, tuned);
  ok(rebased.device?.version === "9.1.0" && userChanges(profiles, rebased).length === 0, `saved to the device, they're its values now (${userChanges(profiles, rebased).map((c) => c.path).join(", ")})`);
  removeDevice(orturId);
  addDevice(ortur);
}

// ---- custom layer fields (§6.2), versions and materials as the editor writes them (§8, §9)
{
  const fan = { key: "fan", label: "Fan", kind: "number", unit: "%", min: 0, max: 100, default: 80, send: { gcodeBefore: "M106 S{fan*2.55}", gcodeAfter: "M107" } };
  const pump = { key: "pump", label: "Water pump", kind: "boolean", default: true, send: { gcodeBefore: "M62 P{pump}" } };
  const withFields = (custom: unknown[], driverId = "grbl") => ({ ...structuredClone(ortur.json), id: "user.test.fields", driver: { ...ortur.json.driver, id: driverId }, layerFields: { ...(ortur.json.layerFields ?? {}), custom } });
  const good = { json: withFields([fan, pump]), read: ortur.read };
  ok(checkDevice(good).errors.length === 0, `a GRBL device may add fields (${checkDevice(good).errors.join("; ")})`);
  const cm = deviceModels({ ...good, source: "t" } as Device).models[0];
  ok(same(cm.patch?.customFields?.map((f) => [f.key, f.kind, f.default]), [["fan", "number", 80], ["pump", "boolean", 1]]), "the laser keeps them (on / off as 1 / 0)");
  const lm = { ...fromCatalog(profiles, "Ortur", cm, 10)!, id: "laser-fields" };
  const lf = layerFieldsFor(lm);
  ok(same(lf.custom.map((f) => f.key), ["fan", "pump"]), "the layer pane shows them");
  const held = heldToRanges([makeLayer(0, { custom: { fan: 150, pump: 5 } })], lm);
  ok(held.layers[0].custom?.fan === 100 && held.layers[0].custom?.pump === 1 && held.held.length === 2, `values are held to the field's range (${held.held.join("; ")})`);
  const back = deviceFromMachine(profiles, lm, { manufacturer: "Ortur", model: "Fields" });
  ok(same(back.json.layerFields.custom.map((f: any) => [f.key, f.default]), [["fan", 80], ["pump", true]]), "and they're written back into a device");
  const errs = (custom: unknown[], driverId = "grbl") => checkDevice({ json: withFields(custom, driverId), read: ortur.read }).errors.join(" | ");
  ok(/no field "speed"/.test(errs([{ ...fan, send: { gcodeBefore: "M106 S{speed}" } }])), "a template may only use the fields' keys");
  ok(/\$ commands/.test(errs([{ ...fan, send: { gcodeBefore: "$32=1" } }])), "no $ settings");
  ok(/standard field/.test(errs([{ ...fan, key: "speed" }])), "a standard field's key can't be reused");
  ok(/same key/.test(errs([fan, fan])), "keys are unique");
  ok(/has no way to send/.test(errs([fan], "jcz")), "only GRBL can send them");
  ok(templateValueProblem("M106 S{(fan+1)*2}", ["fan"]) === "" && templateValueProblem("M106 S{fan*}", ["fan"]) !== "" && templateValueProblem("M106 S{fan", ["fan"]) !== "", "template values are read as Rust reads them");
  // versions, as the editor writes them: each changes only what differs, with its own materials
  const titanBase = folderDevice(join(devDir, "com.commarker.titan1"));
  const j = structuredClone(ortur.json);
  j.id = "user.test.versions";
  j.laser.watts = [10];
  j.variants = [
    { id: "small", label: "Small bed", default: true, set: { "laser.workArea": { x: 200, y: 150 } }, materials: "small" },
    { id: "big", label: "Big bed", set: { "laser.workArea": { x: 600 }, "laser.watts": [20, 40] } },
  ];
  j.materials = { source: "Tester", sets: { small: { byWatts: { 10: "materials/small-10W.json" } } } };
  const mats = { "materials/small-10W.json": [{ material: "Plywood", thickness: 3, settings: { speed: 10 }, notes: "" }] };
  const vd = { json: j, read: (p: string) => (mats as Record<string, unknown>)[p] ?? ortur.read(p), source: "t" } as Device;
  ok(checkDevice(vd).errors.length === 0, `versions as the editor writes them are fine (${checkDevice(vd).errors.join("; ")})`);
  const vm = deviceModels(vd).models;
  ok(vm.length === 2 && vm.every((x) => x.group === ortur.json.model) && vm[0].patch?.bedW === 200 && vm[0].patch?.bedH === 150 && vm[1].patch?.bedW === 600 && same(vm[1].powers, [20, 40]), "each version is a model of the group with its own values");
  ok(vm[0].makerMaterials?.byPower[10]?.length === 1 && !vm[1].makerMaterials, "materials go with their version");
  ok(titanBase.json.variants.length > 1, "the Titan's own versions still load");
}

// ---- Laser Settings pages (deviceTabs.ts MakerPage) and versions' other changes
{
  const page = { id: "head", label: "Laser head", sections: [{ title: "Head", fields: [
    { key: "nozzle", label: "Nozzle", kind: "choice", options: [["small", "Small"], ["big", "Big"]] },
    { key: "height", label: "Height", kind: "number", unit: "mm", min: 0, max: 20, default: 5 },
    { key: "start", label: "Start code", kind: "gcode", default: "M8" },
  ] }] };
  const j = { ...structuredClone(ortur.json), id: "user.test.pages", settingsPages: [page] };
  ok(checkDevice({ json: j, read: ortur.read }).errors.length === 0, `a device with its own Laser Settings page is fine (${checkDevice({ json: j, read: ortur.read }).errors.join("; ")})`);
  ok(same(deviceModels({ json: j, read: ortur.read, source: "t" } as Device).models[0].pages?.[0].id, "head"), "and the laser gets the page");
  const bad = (change: (pg: any) => void) => {
    const pj = structuredClone(j);
    change(pj.settingsPages);
    return checkDevice({ json: pj, read: ortur.read }).errors.join(" | ");
  };
  ok(/two pages have the id/.test(bad((ps) => ps.push(structuredClone(ps[0])))), "page ids are unique");
  ok(/two fields on the page/.test(bad((ps) => ps[0].sections[0].fields.push({ key: "height", label: "Again", kind: "toggle" }))), "field keys are unique on a page");
  ok(/needs options/.test(bad((ps) => delete ps[0].sections[0].fields[0].options)), "a choice needs its options");
  ok(/kind should be/.test(bad((ps) => (ps[0].sections[0].fields[1].kind = "slider"))), "only known kinds");
  ok(/\$ commands/.test(bad((ps) => (ps[0].sections[0].fields[2].default = "$H"))), "a G-code field's starting value follows the template rules");
  // fields that send G-code with each job (§11.6)
  const sp = { id: "extras", label: "Extras", sections: [{ title: "Job", fields: [
    { key: "nozzle", label: "Nozzle", kind: "choice", options: [["small", "Small"], ["big", "Big"]] },
    { key: "power", label: "Pump", kind: "choice", options: [["1", "Low"], ["3", "High"]], default: "3" },
    { key: "lift", label: "Lift", kind: "number", min: 0, max: 10, default: 2, send: { at: "start", gcode: "G0 Z{value}\nM106 S{power*50}" } },
    { key: "air", label: "Air", kind: "toggle", default: true, send: { at: "start", gcode: "M8", gcodeOff: "M9" } },
    { key: "bye", label: "End code", kind: "gcode", default: "M107\nG4 P{1+1}", send: { at: "end" } },
    { key: "note", label: "Note", kind: "text" },
  ] }] };
  const sj = { ...structuredClone(ortur.json), id: "user.test.sends", settingsPages: [sp] };
  const sc = checkDevice({ json: sj, read: ortur.read });
  ok(sc.errors.length === 0 && sc.warnings.length === 0, `page fields may send G-code with each job (${[...sc.errors, ...sc.warnings].join("; ")})`);
  const sends = (ms: Record<string, number | string | boolean>) => pageSendsFor({ makerSettings: { extras: ms } } as unknown as Machine, [sp as MakerPage]);
  const s1 = sends({});
  ok(same(s1.map((x) => [x.key, x.at, x.gcode]), [["extras.lift", "start", "G0 Z{value}\nM106 S{power*50}"], ["extras.air", "start", "M8"], ["extras.bye", "end", "M107\nG4 P{1+1}"]]), "each sends its G-code with the starting values");
  ok(s1[0].values.value === 2 && s1[0].values.power === 3 && s1[0].values.air === 1 && !("nozzle" in s1[0].values) && !("value" in s1[2].values), "with the page's numbers (choices with number values, on / off as 1 / 0)");
  const s2 = sends({ lift: 6, air: false, bye: "M5" });
  ok(s2[0].values.value === 6 && s2[1].gcode === "M9" && s2[2].gcode === "M5", "the user's values: off sends its own G-code, a G-code field sends its text");
  ok(sends({ air: false, bye: "" }).length === 2, "nothing is sent for an empty G-code field");
  const badS = (change: (fs: any[]) => void) => {
    const pj = structuredClone(sj);
    change(pj.settingsPages[0].sections[0].fields);
    return checkDevice({ json: pj, read: ortur.read }).errors.join(" | ");
  };
  ok(/no field "nozzle"/.test(badS((fs) => (fs[2].send.gcode = "M106 S{nozzle}"))), "a choice of words can't be used as a number");
  ok(/send.at should be/.test(badS((fs) => (fs[2].send.at = "middle"))), "sent at the start or the end");
  ok(/text field can't send/.test(badS((fs) => (fs[5].send = { at: "start", gcode: "M8" }))), "text fields send nothing");
  ok(/\$ commands/.test(badS((fs) => (fs[2].send.gcode = "$32=1"))), "sent G-code follows the template rules");
  ok(/only an on \/ off field/.test(badS((fs) => (fs[2].send.gcodeOff = "M9"))), "only on / off fields have G-code for off");
  ok(/sends nothing/.test(badS((fs) => (fs[2].send.gcode = ""))), "a send with no G-code is caught");
  const titan = folderDevice(join(devDir, "com.commarker.titan1"));
  const galvoSends = { ...structuredClone(titan.json), id: "user.test.galvo-sends", settingsPages: [sp] };
  ok(/never sent/.test(checkDevice({ json: galvoSends, read: titan.read }).warnings.join(" ")), "a galvo's page G-code is flagged as never sent");
  // a version may change other settings too
  const v = structuredClone(ortur.json);
  v.id = "user.test.other";
  v.variants = [
    { id: "a", label: "Slow", default: true, about: "The slow one", set: { "driver.settings": { maxRate: 3000 }, "laser.spot": 0.05 } },
    { id: "b", label: "Fast", set: {} },
  ];
  const vd = { json: v, read: ortur.read, source: "t" } as Device;
  ok(checkDevice(vd).errors.length === 0, `versions may change other settings (${checkDevice(vd).errors.join("; ")})`);
  const [slow, fast] = deviceModels(vd).models;
  ok(slow.patch?.maxRate === 3000 && slow.patch?.spot === 0.05 && slow.note === "The slow one" && fast.patch?.maxRate !== 3000, "each version has its own");
  const badV = structuredClone(v);
  badV.variants[0].set = { "materials.sets": {} };
  ok(/can't be changed by a variant/.test(checkDevice({ json: badV, read: ortur.read }).errors.join(" ")), "but only what a version may change");
}

// ---- the online list (docs/PIDEV.md §10.1): building it, and how its devices compare with PiLight's
{
  const repo = mkdtempSync(join(tmpdir(), "pilight-index-"));
  mkdirSync(join(repo, "packages"));
  const pk = (dir: string, name: string) => execFileSync("zip", ["-qr", "-X", join(repo, "packages", name), "."], { cwd: join(devDir, dir) });
  const aufV = JSON.parse(readFileSync(join(devDir, "com.ortur.aufero2-s2", "device.json"), "utf8")).version as string;
  pk("com.ortur.aufero2-s2", `com.ortur.aufero2-s2-${aufV}.pidev`);
  pk("com.commarker.titan1", `com.commarker.titan1-${titanV}.pidev`);
  writeFileSync(join(repo, "from.json"), JSON.stringify({ "com.commarker.titan1": { kind: "manufacturer", name: "ComMarker" } }));
  const built = await buildIndex(repo);
  const ix = JSON.parse(built.json);
  ok(built.problems.length === 0, `the online list builds (${built.problems.join("; ")})`);
  const titanE = ix.packages.find((p: any) => p.id === "com.commarker.titan1");
  ok(ix.format === 1 && ix.packages.length === 2 && titanE.from.name === "ComMarker" && ix.packages.find((p: any) => p.id !== titanE.id).from.kind === "pilight", "each package says who sent it");
  ok(titanE.sha256 === createHash("sha256").update(readFileSync(join(repo, titanE.file))).digest("hex") && titanE.size === statSync(join(repo, titanE.file)).size && titanE.versions.length > 1, "with its checksum, size and versions");
  renameSync(join(repo, "packages", `com.commarker.titan1-${titanV}.pidev`), join(repo, "packages", "titan.pidev"));
  writeFileSync(join(repo, "from.json"), JSON.stringify({ "com.commarker.titan1": { kind: "maker" }, "com.none": { kind: "manufacturer", name: "X" } }));
  const bad = (await buildIndex(repo)).problems.join(" | ");
  ok(bad.includes(`should be named com.commarker.titan1-${titanV}.pidev`) && /from.json com.commarker.titan1/.test(bad) && /com.none, which has no package/.test(bad), "misnamed packages and wrong senders are caught");
  rmSync(repo, { recursive: true, force: true });
  ok(onlineState({ id: "com.ortur.aufero2-s2", version: aufV }).state === "have" && onlineState({ id: "com.ortur.aufero2-s2", version: "9.0.0" }).state === "update"
    && onlineState({ id: "com.ortur.aufero2-s2", version: "0.9.0" }).state === "have" && onlineState({ id: "com.example.none", version: "1.0.0" }).state === "new", "online devices: new, an update, or already here");
}

// ---- Find my Laser: devices that recognise what was found (match.ts), and the list's tree (LaserTree entriesOf)
{
  const jcz = devicesMatching(LASER_CATALOG, { usb: { vid: 0x9588, pid: 0x9899 } });
  ok(jcz.length > 1 && jcz.every((m) => m.model.device?.connect?.usb?.ids?.length) && jcz.every((m) => m.why === "its USB ids"), `a common galvo card's USB ids narrow the list to the lasers that have them (${jcz.length})`);
  ok(devicesMatching(LASER_CATALOG, { usb: { vid: 0x1a86, pid: 0x7523 } }).length === 0, "USB ids no device lists match nothing");
  const olf = devicesMatching(LASER_CATALOG, { said: "Grbl 1.1f ['$' for help] [OLF 2.1.0]" });
  ok(olf.length > 0 && olf.every((m) => m.maker === "Ortur" && /OLF/.test(m.why)), `words in a GRBL banner pick the manufacturer's lasers (${olf.map((m) => m.model.model).join(", ")})`);
  ok(devicesMatching(LASER_CATALOG, { said: "Grbl 1.1h ['$' for help]" }).length === 0, "a plain GRBL banner matches nothing");
  const fake = [{ maker: "Acme", models: [
    { ...LASER_CATALOG[0].models[0], model: "Net One", device: { id: "x.a", version: "1.0.0", source: "t", connect: { wifi: { discover: { nameStartsWith: "ACME-" } } } } },
    { ...LASER_CATALOG[0].models[0], model: "Plain", device: { id: "x.b", version: "1.0.0", source: "t", connect: {} } },
  ] }] as CatalogMaker[];
  const net = devicesMatching(fake, { netName: "acme-4F21" });
  ok(net.length === 1 && net[0].model.model === "Net One" && matchCatalog(net)[0].models.length === 1, "a network name matches the device that names its start");
  const titanMk = LASER_CATALOG.find((c) => c.maker === "ComMarker")!;
  const es = entriesOf(titanMk.models);
  ok(es.some((e) => e.name === "Titan 1" && e.items.length > 1) && es.reduce((n, e) => n + e.items.length, 0) === titanMk.models.length, "the tree shows a device's versions as one model");
}

// every catalog laser, as the app gets it, for `cargo run -p pilight-core --example job_bytes` (byte checks of Rust
// refactors, docs/PLUGINS.md §5)
writeFileSync(join(root, "target/catalog-machines.json"), JSON.stringify(LASER_CATALOG.flatMap((c) => c.models.map((x) => fromCatalog(profiles, c.maker, x, x.powers[0])).filter(Boolean))));

// capabilities (src/lib/caps.ts) give every catalog laser, on every link, what the checks they replaced gave
// (the old checks, as they were in src/lib/actions/laser.ts and the UI before 2026-12-06)
{
  type S = { machine: Machine; connKind: string };
  const ownFocus = (m: Machine) => m.controller === "xtool" && m.family === "xtool-v2";
  const old = {
    canMeasureHeight: (m: Machine) => ownFocus(m) && (!!xtoolProfileFor(m) || m.motion === "galvo" || m.options?.focus === "bedLift"),
    measureKind: (m: Machine) => (m.motion === "galvo" ? "center" : m.options?.focus === "bedLift" ? "bedLift" : xtoolProfileFor(m) ? "atPoint" : "none"),
    cameraFromDriver: (m: Machine) => !!xtoolProfileFor(m) || (m.controller === "xtool" && m.family === "xtool-v2"),
    autoFocusMatters: (m: Machine) => m.controller === "bsl",
    canAutoFocus: (s: S) => s.connKind === "usb-galvo" && s.machine.controller === "bsl" && !!s.machine.autoFocus,
    upload: (s: S) => s.connKind === "xtool-v2" || s.connKind === "xtool-wifi",
    buttonResumes: (s: S) => s.connKind === "xtool-v2",
    headCamOk: (s: S) => s.connKind === "xtool-v2" && s.machine.family === "xtool-v2" && s.machine.motion === "gantry" && !!xtoolProfileFor(s.machine),
    fieldCam: (m: Machine) => m.controller === "xtool" && m.family === "xtool-v2" && (m.motion === "galvo" || !xtoolProfileFor(m)),
    xtoolCam: (m: Machine) => ownFocus(m) && !!xtoolProfileFor(m),
  };
  const kinds = ["virtual", "serial", "tcp", "xtool-wifi", "xtool-v2", "usb-galvo", "file"];
  let n = 0;
  const differ: string[] = [];
  for (const c of LASER_CATALOG)
    for (const model of c.models) {
      const base = fromCatalog(profiles, c.maker, model, model.powers[0])!;
      if (base.family === "aliencell") continue; // its own driver since 2026-12-08, checked with the Aliencell checks
      for (const autoFocus of [false, true]) {
        const m = { ...base, autoFocus };
        const k = capsFor(m);
        const why = (w: string) => differ.push(`${c.maker} ${model.model}: ${w}`);
        if ((k.measure !== "none") !== old.canMeasureHeight(m)) why("Measure");
        if (k.measure !== "none" && k.measure !== old.measureKind(m)) why(`measures ${k.measure}, was ${old.measureKind(m)}`);
        if (k.ownFocus !== ownFocus(m)) why("own focus");
        if ((k.camera !== "none") !== old.cameraFromDriver(m)) why("driver's camera");
        if ((k.camera === "field") !== old.fieldCam(m)) why("field camera");
        if ((k.camera === "head") !== old.xtoolCam(m)) why("head camera");
        if (k.autoFocusSetting !== old.autoFocusMatters(m)) why("Auto focus setting");
        if (k.measure === "center" && k.bedZ !== 7.62) why(`bare bed ${k.bedZ}`);
        for (const connKind of kinds) {
          const s = { machine: m, connKind };
          const l = linkCaps(s);
          n++;
          if (l.autoFocus !== old.canAutoFocus(s)) why(`Focus button on ${connKind}`);
          // a Ruida on its USB cable takes the whole job since 2026-12-17: checked with the Ruida checks
          if (l.upload !== old.upload(s) && !(m.controller === "ruida" && connKind === "serial")) why(`uploads on ${connKind}`);
          if (l.buttonResumes !== old.buttonResumes(s)) why(`button resumes on ${connKind}`);
          if ((l.tools && k.camera === "head") !== old.headCamOk(s)) why(`head camera on ${connKind}`);
        }
      }
    }
  ok(differ.length === 0, `capabilities match the checks they replace:\n    ${[...new Set(differ)].slice(0, 20).join("\n    ")}`);
  ok(n > 1000, `capabilities checked on ${n} laser × link pairs`);
  const f2u = fromCatalog(profiles, "xTool", LASER_CATALOG.find((c) => c.maker === "xTool")!.models.find((x) => x.model.startsWith("F2 Ultra"))!)!;
  ok(capsFor(f2u).measure === "center" && capsFor({ ...f2u, bedZ: 9 }).bedZ === 9, "a device's own bare-bed lift wins over its driver's");
  const p2 = LASER_CATALOG.find((c) => c.maker === "xTool")!.models.find((x) => x.model.startsWith("P2"))!;
  const p2m = fromCatalog(profiles, "xTool", p2)!;
  // the P2 / P2S doesn't measure yet (2026-12-17: xTool Studio's P2S measure moves no bed; the P3's would)
  ok(
    capsFor(p2m).measure === "none" &&
      capsFor({ ...p2m, options: { ...p2m.options, focus: "bedLift" } }).measure === "bedLift" &&
      capsFor({ ...p2m, options: { ...p2m.options, focus: "measure" } }).measure === "none",
    "the focus option picks how a P-series laser measures (red dot needs camera data)",
  );
  ok(capsFor(p2m).noFrame && !capsFor(f2u).noFrame, "no Frame on the P2 / P2S (the F2 Ultra's would start by itself with the CO2 laser on)");
  const p3m = fromCatalog(profiles, "xTool", LASER_CATALOG.find((c) => c.maker === "xTool")!.models.find((x) => x.model.startsWith("P3"))!)!;
  ok(!capsFor(p3m).noFrame && capsFor(p3m).frameWaits && !capsFor(f2u).frameWaits, "the P3 frames, waiting for its button until Stop");
  ok(capsFor({ ...p2m, family: "" }).measure === "none", "an xTool laser on no V2 family gets no V2 capabilities");
  // every laser that Measures gets a request its session takes, with the value it had before (2026-12-06)
  const asked: string[] = [];
  for (const c of LASER_CATALOG)
    for (const model of c.models) {
      const m = fromCatalog(profiles, c.maker, model, model.powers[0])!;
      const k = capsFor(m);
      const how = measureHow(k);
      if (k.measure === "none") ok(how === null, `${c.maker} ${model.model}: no Measure request`);
      else {
        asked.push(`${c.maker} ${model.model}: ${how?.kind}`);
        ok(!!how && how.kind === k.measure, `${c.maker} ${model.model}: a ${k.measure} request`);
        if (how?.kind === "atPoint") ok(how.bedBelowFocus === xtoolProfileFor(m)!.bedBelowFocus, `${model.model}: its camera data's dot level`);
        if (how?.kind === "center") ok(how.bedZ === 7.62, `${model.model}: the bare-bed lift`);
      }
    }
  ok(asked.length >= 6, `Measure requests for ${asked.length} lasers: ${asked.join("; ")}`);
}

// connection lists (connKinds.ts) come from the driver descriptors and give what the checks they replaced gave
{
  type L = Pick<Machine, "controller" | "family" | "fileOnly" | "virtualLaser" | "motion"> | null;
  const oldKinds = (m: L): [string, string][] => {
    if (m?.virtualLaser) return [["virtual", "Virtual Laser"]];
    if (m?.fileOnly) return [["file", "Save G-code file"]];
    const xt = m?.controller === "xtool" ? m.family : "";
    if (xt === "xtool-d") return [["serial", "USB"], ["xtool-wifi", "Wi-Fi"]];
    if (xt === "xtool-s1") return [["serial", "USB"]];
    if (xt === "xtool-v2") return [["xtool-v2", "Wi-Fi"]];
    if (m?.controller === "bsl" || m?.controller === "bjjcz") return [["usb-galvo", "USB"]];
    return [["serial", "USB / Serial"], ["tcp", "Network"]];
  };
  const oldLinks = (m: L): Record<string, string> => {
    if (m?.virtualLaser || m?.fileOnly) return {};
    const xt = m?.controller === "xtool" ? m.family : "";
    if (xt === "xtool-d") return { usb: "serial", wifi: "xtool-wifi" };
    if (xt === "xtool-s1") return { usb: "serial" };
    // the P2 / P2S and P3 also connect on their USB cable (2026-12-17, the user), as the galvos do
    if (xt === "xtool-v2") return m?.motion === "galvo" || ["p2", "p3"].includes((m as { profile?: string } | null)?.profile ?? "") ? { usb: "xtool-v2", wifi: "xtool-v2", ethernet: "xtool-v2" } : { wifi: "xtool-v2", ethernet: "xtool-v2" };
    if (m?.controller === "bsl" || m?.controller === "bjjcz") return { usb: "usb-galvo" };
    return { usb: "serial", wifi: "tcp", ethernet: "tcp" };
  };
  const ms: L[] = [null];
  for (const c of LASER_CATALOG) for (const model of c.models) ms.push(fromCatalog(profiles, c.maker, model, model.powers[0]));
  for (const p of profiles) ms.push(p, { ...p, virtualLaser: true }, { ...p, fileOnly: true }, { ...p, family: "" }, { ...p, motion: p.motion === "galvo" ? "gantry" : "galvo" });
  // the Aliencell driver (2026-12-08) came after those checks: its own connection is checked below
  const differ = ms.filter((m) => m?.family !== "aliencell" && m?.controller !== "ruida").filter((m) => !same(connKindsFor(m), oldKinds(m)) || !same(linksFor(m), oldLinks(m))).map((m) => `${(m as Machine | null)?.name ?? m?.controller}`);
  ok(differ.length === 0, `connection lists match the checks they replace: ${differ.slice(0, 10).join(", ")}`);
  ok(ms.length > 300, `connection lists checked on ${ms.length} lasers`);
}

// the UI's controller / family checks (docs/PLUGINS.md §7) became driver capabilities and data: every catalog laser
// and built-in profile (also with the other motion, and each laser kind) gets what the checks they replaced gave.
// (The old checks, as they were in the UI and src/lib before 2026-12-06.) An xTool on no protocol family is left
// out: it now gets no xTool capabilities, as for Measure above.
{
  const xt = (m: Machine) => (m.controller === "xtool" ? m.family : "");
  const old = {
    jog: (m: Machine) => m.controller === "grbl" || xt(m) === "xtool-d" || xt(m) === "xtool-s1",
    grbl: (m: Machine) => m.controller === "grbl",
    headOrigin: (m: Machine) => m.controller === "xtool",
    homeFirstSwitch: (m: Machine) => xt(m) === "xtool-d",
    v2: (m: Machine) => xt(m) === "xtool-v2",
    recorder: (m: Machine) => (m.controller === "xtool" ? "xtool" : m.controller === "grbl" ? "grbl" : null),
    powerUnknown: (m: Machine) => (m.controller === "bjjcz" ? !(m.kind === "uv" || m.kind === "fiber" || m.kind === "mopa") : m.controller === "bsl" ? m.kind !== "co2" : false),
    jcz: (m: Machine) => m.controller === "bjjcz",
    galvoCard: (m: Machine) => m.controller === "bjjcz" || m.controller === "bsl",
    makerApp: (m: Machine) => (m.controller === "xtool" ? "xTool Studio" : null),
    s1: (m: Machine) => xt(m) === "xtool-s1",
    baudField: (m: Machine) => m.controller !== "xtool",
    sources: (m: Machine) => xt(m) === "xtool-v2" && m.motion === "galvo" && m.kind === "mopa",
    plannedJob: (m: Machine, k: string) => (xt(m) === "xtool-v2" && k === "xtool-v2") || k === "usb-galvo",
    fits: (m: Machine, k: string) => (m.controller === "xtool" ? k !== "tcp" : k === "tcp"),
    family: (m: Machine, k: string) => (m.controller === "xtool" && k !== "tcp" ? (k === "xtool-v2" ? "xtool-v2" : "xtool-d") : undefined),
  };
  const ms: Machine[] = [];
  for (const c of LASER_CATALOG) for (const model of c.models) ms.push(fromCatalog(profiles, c.maker, model, model.powers[0])!);
  for (const p of profiles) ms.push(p, { ...p, motion: p.motion === "galvo" ? "gantry" : "galvo" });
  for (const m of [...ms]) for (const kind of ["diode", "co2", "fiber", "mopa", "uv"] as const) ms.push({ ...m, kind });
  const differ: string[] = [];
  let pairs = 0;
  for (const m of ms) {
    if (m.controller === "xtool" && !ownDriver(m)) continue;
    if (m.family === "aliencell" || m.controller === "ruida") continue; // a driver of its own since 2026-12-08, checked below
    const k = capsFor(m);
    const d = driverOf(m);
    const why = (w: string) => differ.push(`${m.name} (${m.kind}, ${m.motion}): ${w}`);
    if (k.jog !== old.jog(m)) why("jog");
    if (k.grblCommands !== old.grbl(m)) why("GRBL commands");
    if (k.headOrigin !== old.headOrigin(m)) why("head origin");
    if (k.homeFirstSwitch !== old.homeFirstSwitch(m)) why("Home first switch");
    if (k.buttonStart !== old.v2(m) || k.lastJob !== old.v2(m) || k.ownFocus !== old.v2(m)) why("button start / last job / own focus");
    if (k.recorder !== old.recorder(m)) why(`recorder ${k.recorder}`);
    if ((!!k.powerKnown && !k.powerKnown.includes(m.kind)) !== old.powerUnknown(m)) why("power unknown");
    if (k.corFile !== old.jcz(m)) why("correction file");
    if (k.galvoCard !== old.galvoCard(m) || !!d?.galvoCard !== old.galvoCard(m)) why("galvo card");
    if ((k.makerApp ?? null) !== old.makerApp(m) || (old.makerApp(m) && makerAppFor(m) !== old.makerApp(m))) why("maker's app");
    if (!!k.note !== old.s1(m)) why("note");
    // the baud field is on the USB serial step only (galvo cards take no serial connection)
    if (connKindsFor(m).some(([c]) => c === "serial") && (!d || !!d.settings.baud) !== old.baudField(m)) why("baud field");
    if (driverFields(ownDriver(m), m.kind, m.motion).has("laserSource") !== old.sources(m)) why("two sources");
    for (const [connKind] of connKindsFor(m)) {
      pairs++;
      if (linkCaps({ machine: m, connKind }).plannedJob !== old.plannedJob(m, connKind)) why(`planned job on ${connKind}`);
    }
    // found on the network (only lasers with a network link get that step)
    const l = linksFor(m);
    if (l.wifi || l.ethernet)
      for (const found of ["tcp", "xtool-v2", "xtool-wifi"]) {
        if (fitsFound(m, found) !== old.fits(m, found)) why(`found as ${found} fits`);
        if (familyFor(m, found) !== old.family(m, found)) why(`found as ${found}: family ${familyFor(m, found)}`);
      }
  }
  ok(differ.length === 0, `driver capabilities match the name checks they replace:\n    ${[...new Set(differ)].slice(0, 20).join("\n    ")}`);
  ok(ms.length > 1000 && pairs > 1000, `name checks compared on ${ms.length} lasers, ${pairs} laser × connection pairs`);
  ok(DRIVERS.every((d) => d.label), "every driver names its controller");
}

// Aliencell's lasers (X1, X1 Lite, E1): its own protocol on Wi-Fi (jobs start on its button), plain GRBL on USB, a
// bed camera on every one (2026-12-08); each model keeps its own work area and powers
{
  const ac = LASER_CATALOG.find((c) => c.maker === "Aliencell")!.models.map((x) => fromCatalog(profiles, "Aliencell", x, x.powers[0])!);
  ok(ac.length > 0 && ac.every((m) => driverOf(m)?.id === "aliencell"), "every Aliencell is on the Aliencell driver");
  ok(ac.every((m) => same(connKindsFor(m), [["aliencell", "Wi-Fi"], ["serial", "USB"]]) && linksFor(m).wifi === "aliencell" && linksFor(m).usb === "serial"), "Aliencell: Wi-Fi is its own connection, USB is serial");
  ok(ac.every((m) => linkCaps({ machine: m, connKind: "aliencell" }).plannedJob && !linkCaps({ machine: m, connKind: "serial" }).plannedJob), "Aliencell: planned jobs on Wi-Fi only");
  ok(ac.every((m) => capsFor(m).buttonStart && capsFor(m).makerApp === "Aliencell Space"), "Aliencell: jobs start on its button; its app is Aliencell Space");
  ok(ac.every((m) => capsFor(m).camera === "field" && capsFor(m).measure === "none" && linkCaps({ machine: m, connKind: "aliencell" }).tools && !linkCaps({ machine: m, connKind: "serial" }).tools), "Aliencell: its bed photo on Wi-Fi (a field photo, no Measure), not on USB");
  const acModels = LASER_CATALOG.find((c) => c.maker === "Aliencell")!.models;
  const names = acModels.map((x) => x.model).sort().join(", ");
  ok(names === "E1 (10 W), E1 (20 W), X1 (20 W), X1 (40 W), X1 (60 W), X1 Lite (20 W), X1 Lite (40 W), X1 Lite (60 W)", `Aliencell models: ${names}`);
  const sized = (name: string, w: number, x: number, y: number) => {
    const spec = acModels.find((c) => c.model === `${name} (${w} W)`);
    const m = spec && fromCatalog(profiles, "Aliencell", spec, spec.powers[0] ?? w);
    return !!m && m.watts === w && m.bedW === x && m.bedH === y && driverOf(m)?.id === "aliencell" && capsFor(m).camera === "field";
  };
  ok(sized("E1", 10, 305, 305) && sized("E1", 20, 305, 305), "Aliencell E1: 305 × 305 mm, 10 / 20 W, a camera");
  ok(sized("X1 Lite", 20, 610, 465) && sized("X1 Lite", 40, 610, 465) && sized("X1 Lite", 60, 595, 455), "Aliencell X1 Lite: 610 × 465 mm (60 W: 595 × 455), a camera");
  ok(sized("X1", 20, 610, 465) && sized("X1", 40, 610, 465) && sized("X1", 60, 595, 455), "Aliencell X1: 610 × 465 mm (60 W: 595 × 455), a camera");
}

// Ruida lasers (a prototype, 2026-12-14): the network only, jobs as its own file, stored and started at its panel
// unless the user chooses otherwise
{
  const r = LASER_CATALOG.find((c) => c.maker === "Ruida")!.models.map((x) => fromCatalog(profiles, "Ruida", x, 80)!);
  const m = r[0];
  ok(r.length === 1 && driverOf(m)?.id === "ruida" && m.controller === "ruida" && m.origin === "rearRight" && m.watts === 80, "the Ruida laser is on the Ruida driver, X from the right");
  ok(same(connKindsFor(m), [["ruida", "Network"], ["serial", "USB"]]) && same(linksFor(m), { usb: "serial", ethernet: "ruida", wifi: "ruida" }), "Ruida: the network and USB");
  ok(linkCaps({ machine: m, connKind: "serial" }).plannedJob && linkCaps({ machine: m, connKind: "serial" }).upload, "Ruida on USB: planned jobs, sent whole, as on the network");
  ok(!linkCaps({ machine: profiles[0], connKind: "serial" }).plannedJob && !linkCaps({ machine: profiles[0], connKind: "serial" }).upload, "a GRBL laser on USB still takes G-code lines");
  ok(linkCaps({ machine: m, connKind: "ruida" }).plannedJob && linkCaps({ machine: m, connKind: "ruida" }).upload && !linkCaps({ machine: m, connKind: "ruida" }).noPause, "Ruida: planned jobs, sent whole; pause works");
  ok(capsFor(m).panelStart && capsFor({ ...m, options: {} }).panelStart && !capsFor({ ...m, options: { jobStart: "run" } }).panelStart, "Ruida: Start stores the job unless the user chose to run it at once");
  ok(capsFor(m).jog && capsFor(m).noRotary && !capsFor(m).gcodeJobs && !capsFor(m).grblCommands && !!capsFor(m).note, "Ruida: jogs, no rotary, no G-code, and says it's a first version");
  const found = { address: "10.0.0.9", connKind: "ruida" as const, model: "Ruida controller", usb: false };
  ok(fitsFound(m, found.connKind) && !fitsFound(profiles[0], "ruida"), "a Ruida found on the network fits a Ruida laser only");
}

// no Ortur laser has a motorized Z (the user, 2026-12-08: the Aufero 2 S2's file said it had)
{
  const ortur = LASER_CATALOG.find((c) => c.maker === "Ortur")!.models.map((x) => fromCatalog(profiles, "Ortur", x, x.powers[0])!);
  const z = ortur.filter((m) => m.zAxis).map((m) => m.model);
  ok(ortur.length >= 17 && z.length === 0, `no Ortur has motorized Z (${ortur.length} checked): ${z.join(", ")}`);
}

// Material Test labels: no label runs into another or into a square, for every pair of settings, on galvo and
// gantry sizes (the rows' name used to sit in the row values' column and ran into the first column's value)
{
  const bad: string[] = [];
  const params = Object.keys(PARAM_INFO) as TestParam[];
  for (const galvo of [false, true])
    for (const r of params)
      for (const c of params) {
        if (r === c) continue;
        const h = galvo ? 2 : 3;
        const spec = { name: "t", rows: defaultAxis(r, galvo), cols: defaultAxis(c, galvo), mode: "fill" as const, base: { speed: 100, power: 50, interval: 0.1, passes: 1, frequency: 30 }, cell: galvo ? 8 : 10, gap: galvo ? 3 : 4, x: 30, y: 30, labels: true, labelSize: h };
        const p = planTest(spec);
        // the full size covers every label and square (what the dialog's fit check and size line use)
        const minX = Math.min(spec.x, ...p.labels.map((l) => l.x)), minY = Math.min(spec.y, ...p.labels.map((l) => l.y));
        const maxX = Math.max(spec.x + p.width, ...p.labels.map((l) => l.x + labelWidth(l.text, h))), maxY = Math.max(spec.y + p.height, ...p.labels.map((l) => l.y + h));
        if (Math.abs(p.fullWidth - (maxX - minX)) > 1e-9 || Math.abs(p.fullHeight - (maxY - minY)) > 1e-9 || p.fullWidth <= p.width || p.fullHeight <= p.height)
          bad.push(`${galvo ? "galvo" : "gantry"} ${r}×${c}: full size ${p.fullWidth}×${p.fullHeight} for squares ${p.width}×${p.height}`);
        const boxes = [
          ...p.labels.map((l) => ({ what: l.text, x0: l.x, y0: l.y, x1: l.x + labelWidth(l.text, h), y1: l.y + h })),
          ...p.cells.map((q) => ({ what: `square ${q.row},${q.col}`, x0: q.x, y0: q.y, x1: q.x + spec.cell, y1: q.y + spec.cell })),
        ];
        for (let i = 0; i < boxes.length; i++)
          for (let j = i + 1; j < boxes.length; j++) {
            const a = boxes[i], b = boxes[j];
            if (a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1) bad.push(`${galvo ? "galvo" : "gantry"} ${r}×${c}: "${a.what}" / "${b.what}"`);
          }
      }
  ok(bad.length === 0, `material test labels don't touch, and the full size covers them:\n    ${bad.slice(0, 10).join("\n    ")}`);
}

// the dialog's fit check (full size with labels against the work area): the default 5 × 5 galvo test fits a
// 110 mm field, and the same test with 20 mm squares doesn't
{
  const spec = (cell: number) => ({ name: "t", rows: defaultAxis("speed", true), cols: defaultAxis("power", true), mode: "fill" as const, base: { speed: 100, power: 50, interval: 0.1, passes: 1, frequency: 30 }, cell, gap: 3, x: 0, y: 0, labels: true, labelSize: 2 });
  const fits = (cell: number) => { const p = planTest(spec(cell)); return p.fullWidth <= 110 && p.fullHeight <= 110; };
  ok(fits(8) && !fits(20), `material test fit check: 8 mm squares fit a 110 mm field (${fits(8)}), 20 mm squares don't (${!fits(20)})`);
}

// the Material Test picture (2026-12-15): slower and stronger squares come out darker, 0 % power stays blank, and
// every shade is between blank and black; passes and a closer fill interval darken too
{
  const base = { speed: 100, power: 50, interval: 0.1, passes: 1, frequency: 30 };
  const spec = { name: "t", rows: { param: "speed" as const, from: 20, to: 200, count: 5 }, cols: { param: "power" as const, from: 0, to: 100, count: 5 }, mode: "fill" as const, base, cell: 10, gap: 4, x: 0, y: 0, labels: false, labelSize: 3 };
  const p = planTest(spec);
  const sh = testShades(p.cells, "fill");
  const at = (r: number, c: number) => sh[p.cells.findIndex((q) => q.row === r && q.col === c)];
  const rowsDarken = [0, 1, 2, 3].every((r) => at(r, 3) > at(r + 1, 3)); // faster down the rows: lighter
  const colsDarken = [1, 2, 3].every((c) => at(2, c) < at(2, c + 1)); // more power across: darker
  const blank = [0, 1, 2, 3, 4].every((r) => at(r, 0) === 0);
  const inRange = sh.every((v) => v >= 0 && v < 1);
  const passes = testShades([{ settings: { speed: 100, powerMax: 50, interval: 0.1, passes: 1 } }, { settings: { speed: 100, powerMax: 50, interval: 0.1, passes: 3 } }], "fill");
  const interval = testShades([{ settings: { speed: 100, powerMax: 50, interval: 0.2 } }, { settings: { speed: 100, powerMax: 50, interval: 0.05 } }], "fill");
  ok(rowsDarken && colsDarken && blank && inRange && passes[1] > passes[0] && interval[1] > interval[0],
    `material test shading: slower darker ${rowsDarken}, more power darker ${colsDarken}, 0 % blank ${blank}, in range ${inRange}, passes ${passes}, interval ${interval}`);
}

// connecting by itself (at launch and when picked in the Laser pane, `connectionOf`): only a connection the laser's
// driver offers, and only where it has connected before. A galvo whose saved connection is a stale "serial" (the
// ComMarker B4 on 2026-12-06 tried the USB serial port search at launch) must not connect by itself.
{
  const bad: string[] = [];
  for (const c of LASER_CATALOG)
    for (const model of c.models) {
      const m = fromCatalog(profiles, c.maker, model, model.powers[0]);
      if (!m) continue;
      const kinds = connKindsFor(m).map(([k]) => k);
      for (const [connKind, address] of [[undefined, undefined], ["serial", "/dev/cu.x"], ["tcp", ""], ["tcp", "10.0.0.2"], ["usb-galvo", "usb"], ["virtual", ""], ["file", ""]] as const) {
        const r = connectionOf({ ...m, connKind: connKind as Machine["connKind"], address });
        const offered = kinds.includes(connKind as string);
        const name = `${c.maker} ${model.model} saved ${connKind ?? "none"} ${address ?? ""}`;
        if (!kinds.includes(r.kind)) bad.push(`${name}: ${r.kind} isn't one of its connections`);
        if (connKind && !offered && r.auto && r.kind !== "virtual") bad.push(`${name}: connects by itself on ${r.kind}, which it never used`);
        if (offered && connKind === "tcp" && address === "10.0.0.2" && !r.auto) bad.push(`${name}: doesn't reconnect where it connected before`);
        if (offered && connKind === "tcp" && !address && r.auto) bad.push(`${name}: connects with no address`);
      }
    }
  const galvo = profiles.find((p) => p.controller === "bjjcz")!;
  const stale = connectionOf({ ...galvo, connKind: "serial", address: "/dev/cu.debug-console" });
  // loading tidies it: a saved connection the driver doesn't offer becomes the driver's first, with no address; one
  // it offers stays as it was
  const tidied = fillMachine({ ...galvo, connKind: "serial", address: "/dev/cu.debug-console" });
  if (tidied.connKind !== connKindsFor(galvo)[0][0] || tidied.address !== "") bad.push(`stale serial galvo loads as ${tidied.connKind} ${tidied.address}`);
  for (const p of profiles)
    for (const [k] of connKindsFor(p)) {
      const kept = ownConnection({ ...p, connKind: k, address: "10.0.0.2" });
      if (kept.connKind !== k || kept.address !== "10.0.0.2") bad.push(`${p.id}: its own ${k} was changed`);
    }
  ok(bad.length === 0 && !stale.auto && stale.kind !== "serial", `lasers connect by themselves only on their own connections, where they connected before (a JCZ galvo with a stale serial: ${stale.kind}, auto ${stale.auto}):\n    ${bad.slice(0, 10).join("\n    ")}`);
  // an Aliencell X1 saved on plain GRBL (from Aliencell's LightBurn files, or before its driver, 2026-12-08) moves to
  // the Aliencell driver, its network address kept; on USB it stays USB
  const grbl = profiles.find((p) => p.controller === "grbl" && !p.virtualLaser)!;
  for (const model of ["X1", "X1 (20 W)", "X1 40W", "X1 Lite", "E1"]) {
    const old = fillMachine({ ...grbl, maker: "Aliencell", model, family: "", connKind: "tcp", address: "192.168.4.76:23" });
    ok(driverOf(old)?.id === "aliencell" && old.connKind === "aliencell" && old.address === "192.168.4.76", `Aliencell ${model} on GRBL's tcp → ${driverOf(old)?.id} ${old.connKind} ${old.address}`);
    const usb = fillMachine({ ...grbl, maker: "Aliencell", model, family: "", connKind: "serial", address: "/dev/cu.usbserial-1" });
    ok(driverOf(usb)?.id === "aliencell" && usb.connKind === "serial" && usb.address === "/dev/cu.usbserial-1", `Aliencell ${model} on USB stays on USB`);
  }
  ok(driverOf(fillMachine({ ...grbl, maker: "Sculpfun", model: "X1", family: "" }))?.id === "grbl", "another maker's X1 stays on GRBL");
}

// ---- Cut and Score became Line (2026-12-08): an older Score keeps the word in its name; a Cut keeps its name
{
  const line = { ...DEFAULT_SETTINGS, mode: "line" as const };
  const n = (e: object) => normalizeEntry({ material: "Plywood", thickness: 3, ...e } as Parameters<typeof normalizeEntry>[0]);
  const a = n({ name: "", settings: { ...line, score: true } });
  ok(a.name === "Score" && !("score" in a.settings), `old Score, no name → "Score" (${a.name})`);
  ok(n({ name: "Deep", settings: { ...line, score: true } }).name === "Score, deep", "old Score with a name keeps both");
  ok(n({ name: "Deep", settings: { ...line, score: false } }).name === "Deep", "old Cut keeps its name");
  ok(n({ operation: "Score", settings: line }).name === "Score", "free-text Score operation");
  ok(n({ operation: "Cut", settings: line }).name === "", "free-text Cut operation");
  ok(n({ operation: "Line · Deep", settings: line }).name === "Deep", "a share's Line · name");
  ok(n({ name: "Score", settings: { ...line, score: true } }).name === "Score", "not Score twice");
}

// ---- sub-layers (2026-12-08): more passes over a layer's objects, run right after it
{
  const base = { ...DEFAULT_SETTINGS, enabled: true } as never as import("../src/lib/types").Layer;
  const L = (id: string, mode: "line" | "fill" | "image", subs?: object[]) => ({ ...base, id, name: id, color: "#f00", mode, ...(subs ? { subs } : {}) }) as import("../src/lib/types").Layer;
  const vec = (id: string, layerId: string) => ({ kind: "vector", id, layerId, name: id, paths: [] }) as never as import("../src/lib/types").Item;
  const img = (id: string, layerId: string) => ({ kind: "image", id, layerId, name: id, x: 10, y: 20, w: 30, h: 40, rotation: 90 }) as never as import("../src/lib/types").Item;
  const doc = {
    layers: [L("A", "fill", [{ ...base, id: "s1", name: "Cut round", mode: "line" }, { ...base, id: "s2", name: "Pic", mode: "image" }]), L("B", "line")],
    items: [vec("v1", "A"), img("p1", "A"), vec("v2", "B")],
  };
  const x = expandSubLayers(doc);
  ok(x.layers.map((l) => l.id).join(",") === "A,A~s1,A~s2,B", `sub-layers run right after their layer (${x.layers.map((l) => l.id)})`);
  ok(x.layers.every((l) => !l.subs), "expanded layers carry no sub-layers");
  ok(x.layers[1].color === "#f00" && x.layers[1].name === "A ▸ Cut round", "a sub-layer pass has its layer's color and a full name");
  const on = (id: string) => x.items.filter((i) => i.layerId === id).map((i) => i.id).join(",");
  ok(on("A~s1") === "v1~s1,p1~s1", `a Line sub-layer goes over the layer's shapes and round its pictures (${on("A~s1")})`);
  const round = x.items.find((i) => i.id === "p1~s1");
  ok(round?.kind === "vector" && round.paths[0].closed && round.paths[0].pts.length === 4, "a picture's stand-in outline is its rectangle");
  const traced = (x as { pictureOutlines?: Record<string, { id: string }> }).pictureOutlines ?? {};
  ok(Object.keys(traced).join(",") === "p1~s1" && traced["p1~s1"].id === "p1", "the planner is told which outline to trace from which picture");
  ok(on("A~s2") === "p1~s2", `an Image sub-layer goes over its pictures only (${on("A~s2")})`);
  ok(on("B") === "v2" && on("A") === "v1,p1", "the layers' own objects are unchanged");
  ok(expandSubLayers({ layers: [L("B", "line")], items: [] }).layers.length === 1, "no sub-layers: as it was");
  // "Run last" (2026-12-13): a cut waits for the layers after its own; several keep the list's order
  const sub = (id: string, runLast?: boolean) => ({ ...base, id, name: id, mode: "line", ...(runLast ? { runLast } : {}) }) as never as import("../src/lib/types").SubLayer;
  const late = expandSubLayers({ layers: [L("A", "fill", [sub("s1", true), sub("s2")]), L("B", "fill", [sub("s3", true)]), L("C", "line")], items: [vec("v1", "A"), vec("v2", "B")] });
  ok(late.layers.map((l) => l.id).join(",") === "A,A~s2,B,C,A~s1,B~s3", `sub-layers set to run last burn after every layer (${late.layers.map((l) => l.id)})`);
  ok(late.layers.every((l) => !("runLast" in l)) && late.items.some((i) => i.id === "v1~s1" && i.layerId === "A~s1"), "…over their own layer's objects");
  const ids = (s: { id: string }[] | null) => s?.map((x) => x.id).join(",");
  const four = [sub("a"), sub("x", true), sub("b"), sub("y", true)];
  ok(ids(moveSub(four, "b", 0)) === "b,x,a,y" && ids(moveSub(four, "x", 2)) === "a,y,b,x" && moveSub(four, "a", 1) === null, "dragging reorders only those that run at the same time");
  const offParent = expandSubLayers({ ...doc, layers: doc.layers.map((l) => (l.id === "A" ? { ...l, enabled: false } : l)) });
  ok(offParent.layers.filter((l) => l.id.startsWith("A")).every((l) => !l.enabled), "a layer's output off turns off its sub-layers");
  ok(doc.layers[0].subs!.every((s) => s.enabled), "…without changing their own output setting");
  ok(findLayer(doc.layers, "A~s1")?.mode === "line" && findLayer(doc.layers, "A~s1")?.color === "#f00", "findLayer by key");
  ok(fullName(doc.layers, "A~s2") === "A ▸ Pic" && fullName(doc.layers, "B") === "B", "fullName");
  // a turned picture's outline: a 30 × 40 picture turned 90° covers 40 × 30 round the same center (25, 40)
  const o = pictureOutline({ x: 10, y: 20, w: 30, h: 40, rotation: 90 } as never)[0].pts;
  const xs = o.map((p) => p.x), ys = o.map((p) => p.y);
  ok(Math.abs(Math.min(...xs) - 5) < 1e-9 && Math.abs(Math.max(...xs) - 45) < 1e-9 && Math.abs(Math.min(...ys) - 25) < 1e-9 && Math.abs(Math.max(...ys) - 55) < 1e-9, `turned picture outline (${JSON.stringify(o)})`);
  const masked = pictureOutline({ x: 0, y: 0, w: 9, h: 9, mask: [{ pts: [{ x: 1, y: 1 }, { x: 2, y: 1 }, { x: 2, y: 2 }], closed: true }] } as never);
  ok(masked.length === 1 && masked[0].pts.length === 3, "a masked picture's outline is its mask");
  // LightBurn: <SubLayer> inside a <CutSetting>, settings it leaves out are LightBurn's defaults
  const p = parseLbrn(`<?xml version="1.0"?><LightBurnProject AppVersion="1.7" FormatVersion="1">
    <CutSetting type="Scan"><index Value="1"/><name Value="Engrave"/><speed Value="400"/><maxPower Value="20"/>
      <SubLayer type="Cut" index="1"><maxPower Value="40"/><speed Value="12"/><subname Value="Outline"/></SubLayer>
      <SubLayer type="Cut" index="2"><suboutput Value="0"/></SubLayer>
    </CutSetting></LightBurnProject>`);
  const lb = p.layers[0];
  ok(lb.settings.mode === "fill" && lb.settings.speed === 400, "the layer itself");
  ok(lb.subs.length === 2 && lb.subs[0].mode === "line" && lb.subs[0].speed === 12 && lb.subs[0].powerMax === 40 && lb.subs[0].name === "Outline", `its sub-layer (${JSON.stringify(lb.subs[0])})`);
  ok(lb.subs[1].enabled === false && lb.subs[1].name === "Sub-layer 2", "a sub-layer with its output off");
}

console.log(failed ? `${failed} check(s) failed` : `All device checks passed (${dirs.length} devices, ${models} lasers, layer fields on ${lasers} lasers at each power).`);
process.exit(failed ? 1 : 0);
