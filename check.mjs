import fs from "node:fs";
import vm from "node:vm";
import { spawnSync } from "node:child_process";

const htmlPath = new URL("./index.html", import.meta.url);
const html = fs.readFileSync(htmlPath, "utf8");
const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
// First script is the early onerror hook; the app lives in the second (IIFE) script.
const source = scripts.filter((s) => s.includes("MipProtocol")).pop();
if (!source) throw new Error("could not extract MipProtocol script; found " + scripts.length);

const extracted = new URL("./.extracted-mip.js", import.meta.url);
fs.writeFileSync(extracted, source);
const check = spawnSync(process.execPath, ["--check", extracted.pathname], { encoding: "utf8" });
if (check.status !== 0) {
  console.error(check.stderr || check.stdout);
  process.exit(1);
}

const context = { console, globalThis: {}, window: { addEventListener() {}, onerror: null }, document: undefined, navigator: undefined, setTimeout, clearTimeout };
context.globalThis = context;
context.window = Object.assign(context.window, { addEventListener() {} });
vm.createContext(context);
vm.runInContext(source, context);
const P = context.MipProtocol;
if (!P) throw new Error("MipProtocol was not exported");

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}
function same(a, b, msg) {
  assert(JSON.stringify(a) === JSON.stringify(b), msg + " got " + JSON.stringify(a) + " expected " + JSON.stringify(b));
}

assert(P.APP_VERSION === "v8", "APP_VERSION v8");
assert(P.UUID.sendService.includes("ffe5"), "send service");
assert(P.UUID.sendChar.includes("ffe9"), "send char");
assert(P.UUID.recvService.includes("ffe0"), "recv service");
assert(P.UUID.recvChar.includes("ffe4"), "recv char");
assert(P.CMD.CONTINUOUS_DRIVE === 0x78, "0x78");
assert(P.CMD.SET_GESTURE_RADAR === 0x0C, "0x0C set radar/gesture");
assert(P.CMD.GET_RADAR_MODE === 0x0D, "0x0D get radar mode");
assert(P.CMD.GESTURE_DETECT === 0x0A, "0x0A gesture");
assert(P.CMD.GET_WEIGHT === 0x81, "0x81 weight");
assert(P.CMD.READ_ODOMETER === 0x85, "0x85 odometer");
assert(P.CMD.RESET_ODOMETER === 0x86, "0x86 reset odo");
assert(P.CMD.CLAP_TIMES === 0x1D, "0x1D clap");
assert(P.CMD.SET_CLAP_ENABLED === 0x1E, "0x1E clap enable");
assert(P.CMD.SHAKE_DETECTED === 0x1A, "0x1A shake");
assert(P.CMD.GET_HARDWARE === 0x19, "0x19 hardware");
assert(P.DRIVE_INTERVAL_MS === 50, "50ms");

same(P.encodeContinuousDrive(0, 0, false), [0x78, 0, 0], "idle");
same(P.encodeContinuousDrive(1, 0, false), [0x78, 0x20, 0], "full forward");
same(P.encodeContinuousDrive(-1, 0, false), [0x78, 0x40, 0], "full back");
same(P.encodeContinuousDrive(0, 1, false), [0x78, 0, 0x60], "full right");
same(P.encodeContinuousDrive(0, -1, false), [0x78, 0, 0x80], "full left");
same(P.encodeContinuousDrive(1, 0, true), [0x78, 0xA0, 0], "crazy forward");
same(P.encodeContinuousDrive(0, -1, true), [0x78, 0, 0xFF], "crazy left");
const justMove = P.DEADZONE + 0.001;
same(P.encodeContinuousDrive(justMove, 0, false), [0x78, 0x01, 0], "slowest forward");

const ascii = Uint8Array.from([0x31,0x34,0x30,0x45,0x30,0x32,0x31,0x42,0x30,0x37]);
same(P.parseNotify(ascii), [0x14, 0x0E, 0x02, 0x1B, 0x07], "ascii firmware reply");
same(P.parseNotify(Uint8Array.from([0x79, 0x60, 0x02])), [0x79, 0x60, 0x02], "raw status");
same(P.parseNotify(P.encodeAsciiNotify([0x0C, 0x03])), [0x0C, 0x03], "ascii radar near");
same(P.parseNotify(P.encodeAsciiNotify([0x0A, 0x0F])), [0x0A, 0x0F], "ascii gesture forward");
same(P.parseNotify(P.encodeAsciiNotify([0x81, 0xD3])), [0x81, 0xD3], "ascii weight front");
same(P.parseNotify(P.encodeAsciiNotify([0x85, 0x00, 0x00, 0x12, 0xF2])), [0x85, 0x00, 0x00, 0x12, 0xF2], "ascii odometer");
same(P.parseNotify(Uint8Array.from([0x1D, 0x03])), [0x1D, 0x03], "raw clap");
same(P.parseNotify(Uint8Array.from([0x1A])), [0x1A], "raw shake");
assert(P.batteryVolts(0x4D) === 4, "4.0V");
assert(P.batteryVolts(0x7C) === 6.4, "6.4V");
assert(P.weightDegrees(0x00) === 0, "weight 0");
assert(P.weightDegrees(0x2D) === 45, "weight +45 back");
assert(P.weightDegrees(0x01) === 1, "weight +1 back");
assert(P.weightDegrees(0xD3) === -45, "weight -45 front");
assert(P.weightDegrees(0xFF) === -1, "weight -1 front");
assert(P.weightDegrees(0xE7) === -25, "weight -25 front");
assert(P.weightDegrees(0x80) === 0, "weight reserved mid");
assert(P.weightLabel(-45) === "Front 45°", "front label");
assert(P.weightLabel(12) === "Back 12°", "back label");
assert(P.weightLabel(0) === "Level 0°", "level label");
assert(P.odometerCm([0x00, 0x00, 0x12, 0xF2]) === 100, "odo 100cm from 4 bytes");
assert(P.odometerCm([0x85, 0x00, 0x00, 0x12, 0xF2]) === 100, "odo 100cm from 0x85 reply");
assert(P.odometerCm(Uint8Array.from([0x85, 0x00, 0x00, 0x2F, 0x5D])) === 250, "odo 250cm typed array");
assert(P.GESTURES[0x0A] === "Left" && P.GESTURES[0x10] === "Back", "gesture map");
assert(P.RADAR_RANGE[0x01].label && P.RADAR_RANGE[0x02].cls === "radar-mid" && P.RADAR_RANGE[0x03].cls === "radar-near", "radar map");

// Error formatting: Bluefy bare number 2
const bare = P.describeError(2);
assert(bare.typeof === "number", "typeof number");
assert(bare.string === "2", "String(2)");
assert(bare.code === 2, "code 2");
const log2 = P.formatErrorLog(2);
assert(log2.includes("typeof=number"), log2);
assert(log2.includes("code=2"), log2);
const explained2 = P.explainConnectError(2, { filtered: true });
assert(/error 2/i.test(explained2.status), "status mentions error 2: " + explained2.status);
assert(/Browse all devices/i.test(explained2.status), "suggest browse after filtered fail: " + explained2.status);
assert(explained2.suggestBrowse === true, "suggestBrowse true");
assert(!P.isUserCancel(2), "bare 2 is not a cancel");

const cancel = P.explainConnectError(Object.assign(new Error("User cancelled the requestDevice() chooser."), { name: "NotFoundError" }), { filtered: true });
assert(P.isUserCancel(Object.assign(new Error("User cancelled the requestDevice() chooser."), { name: "NotFoundError" })), "chrome cancel");
assert(cancel.cancelled, "cancelled flag");
assert(!/Browse all/i.test(cancel.status), "do not suggest browse on cancel: " + cancel.status);

const busy = P.explainConnectError(Object.assign(new Error("GATT operation already in progress"), { name: "InvalidStateError" }));
assert(/busy|already/i.test(busy.status), busy.status);

const off = P.explainConnectError(Object.assign(new Error("Bluetooth adapter not available."), { name: "NetworkError" }));
assert(/off|unavailable/i.test(off.status), off.status);

const filtered = P.buildRequestDeviceOptions(false);
const all = P.buildRequestDeviceOptions(true);
for (const opts of [filtered, all]) {
  const services = opts.optionalServices.map((s) => String(s).toLowerCase());
  assert(services.some((s) => s.includes("ffe5")), "optionalServices ffe5: " + services);
  assert(services.some((s) => s.includes("ffe0")), "optionalServices ffe0: " + services);
}
assert(filtered.filters && !filtered.acceptAllDevices, "filtered mode");
assert(all.acceptAllDevices === true && !all.filters, "acceptAll mode");

// Markup: version at top, debug log after footer, reconnect button
const footerAt = html.indexOf("</footer>");
const debugAt = html.indexOf('id="debugLog"');
assert(debugAt > footerAt, "debug log should be below the footer/controls");
const sensorAt = html.indexOf('id="sensorCard"');
assert(sensorAt > footerAt && sensorAt < debugAt, "sensor panel should sit above the debug log");
assert(html.includes('id="verOut"'), "version label");
assert(html.includes('id="reconnectBtn"'), "reconnect button");
assert(html.includes('id="tapReconnectBtn"'), "tap to reconnect");
assert(P.isValidGameMode(1) && P.isValidGameMode(8) && P.isAppMode(P.APP_MODE), "valid app mode");
assert(!P.isValidGameMode(0) && !P.isValidGameMode(9) && !P.isValidGameMode(1.5), "reject invalid modes");
assert(P.formatCommandBytes([0x76, 0x01]) === "0x76 0x01", "format 0x76 0x01");
assert(P.formatCommandBytes([0x77]) === "0x77", "format stop");
assert(P.GATT_CONNECT_TIMEOUT_MS === 6000, "6s connect timeout");
assert((html.match(/id="verOut"/g) || []).length === 1, "single version label at top");
assert((html.match(/id="debugLog"/g) || []).length === 1, "single debug log");

const requiredIds = [
  "connectBtn","scanAllBtn","disconnectBtn","stick","knob","stopBtn","crazyBtn",
  "getUpBtn","fallBtn","statusBtn","sleepBtn","battery","position","chestColor",
  "sound","volume","mode","unsupported","debugLog","verOut","reconnectBtn",
  "sensorCard","senseMode","radarIndicator","radarLabel","gestureOut",
  "tiltBar","tiltLabel","odoOut","odoReadBtn","odoResetBtn",
  "panelBattery","panelOrient","clapEnable","eventList","robotInfo"
];
for (const id of requiredIds) {
  assert(html.includes('id="' + id + '"'), "missing #" + id);
}


// ---- v7 custom modes ----
assert(Object.keys(P.CUSTOM_MODES).join() === "guard,clap,gesture,routine,shy,patrol", "six custom modes");
assert(P.CUSTOM_MODES.guard.sense === 0x04 && P.CUSTOM_MODES.shy.sense === 0x04 && P.CUSTOM_MODES.patrol.sense === 0x04, "radar modes");
assert(P.CUSTOM_MODES.gesture.sense === 0x02, "gesture mode sense 0x02");
assert(P.CUSTOM_MODES.clap.claps === true, "clap mode needs claps");
assert(P.SPEED_CAP_DEFAULT === 0.5, "default speed cap is moderate");
assert(P.clampSpeedCap(5) === 1 && P.clampSpeedCap(-1) === 0.3 && P.clampSpeedCap("x") === 0.5, "clampSpeedCap (floor 30%)");
assert(P.scaleSpeed(0, 0.5) === 0, "scaleSpeed zero");
assert(P.scaleSpeed(1, 0.5) === 0.5 && P.scaleSpeed(-1, 0.5) === -0.5, "scaleSpeed cap");
assert(P.scaleSpeed(0.01, 0.5) > P.DEADZONE, "scaleSpeed clears the dead zone");
assert(Math.abs(P.scaleSpeed(5, 0.3)) <= 0.3, "scaleSpeed never exceeds cap");
const capFwd = P.encodeContinuousDrive(P.scaleSpeed(1, 0.5), 0, false);
assert(capFwd[1] > 0 && capFwd[1] <= 0x11, "50% cap keeps forward band low: 0x" + capFwd[1].toString(16));
const capFull = P.encodeContinuousDrive(P.scaleSpeed(1, 1), 0, false);
assert(capFull[1] === 0x20, "100% cap = official max 0x20");
assert(P.encodeContinuousDrive(P.scaleSpeed(1, 0.5), 0, false)[1] < P.encodeContinuousDrive(P.scaleSpeed(1, 1), 0, false)[1], "cap reduces speed");
assert(P.turnDurationMs(90, 800, 0.5) === 800, "90 deg at calibration speed");
assert(P.turnDurationMs(180, 800, 0.5) === 1600, "180 deg doubles");
assert(P.turnDurationMs(90, 800, 1) === 400, "faster cap shortens turns");

same(P.normalizeStep({ type: "forward", value: "2.34" }), { type: "forward", value: 2.3 }, "forward step rounds");
same(P.normalizeStep({ type: "forward", value: 99 }), { type: "forward", value: 5 }, "forward step clamps");
same(P.normalizeStep({ type: "left", value: 92 }), { type: "left", value: 90 }, "turn rounds to 5");
same(P.normalizeStep({ type: "sound", value: 29 }), { type: "sound", value: 29 }, "sound step");
assert(P.normalizeStep({ type: "sound", value: 400 }) === null, "bad sound rejected");
same(P.normalizeStep({ type: "chest", value: "#FF0000" }), { type: "chest", value: "#ff0000" }, "chest step");
assert(P.normalizeStep({ type: "chest", value: "red" }) === null, "bad color rejected");
same(P.normalizeStep({ type: "head", value: "1,0,2,3" }), { type: "head", value: [1, 0, 2, 3] }, "head step");
assert(P.normalizeStep({ type: "head", value: "1,0,2,9" }) === null, "bad head rejected");
assert(P.normalizeStep({ type: "teleport", value: 1 }) === null, "unknown step type rejected");
assert(P.describeStep({ type: "forward", value: 1 }) === "Forward 1s", P.describeStep({ type: "forward", value: 1 }));
assert(/Sound 29/.test(P.describeStep({ type: "sound", value: 29 })), "describe sound");

const steps = [
  { type: "forward", value: 1 }, { type: "right", value: 90 }, { type: "sound", value: 29 },
  { type: "chest", value: "#00ff00" }, { type: "head", value: [1, 1, 1, 1] }, { type: "wait", value: 0.5 }, { type: "spin", value: 360 }
];
const json = P.routineToJson("demo", steps);
const back = P.parseRoutineJson(json);
assert(back.name === "demo", "routine name round trip");
same(back.steps, steps, "routine JSON round trip");
same(P.parseRoutineJson(JSON.stringify([{ type: "back", value: 1 }])).steps, [{ type: "back", value: 1 }], "bare array import");
for (const bad of ["not json", "{}", "[]", JSON.stringify({ steps: [{ type: "nope" }] }), JSON.stringify(new Array(201).fill({ type: "wait", value: 1 }))]) {
  let threw = false;
  try { P.parseRoutineJson(bad); } catch (_) { threw = true; }
  assert(threw, "parseRoutineJson should reject: " + bad.slice(0, 40));
}

assert(P.classifyDrive(0, 0) === null && P.classifyDrive(0.05, 0.05) === null, "idle drive");
assert(P.classifyDrive(1, 0.2) === "forward" && P.classifyDrive(-1, 0.2) === "back", "forward/back classify");
assert(P.classifyDrive(0.1, 1) === "right" && P.classifyDrive(0.1, -1) === "left", "turn classify");
same(P.recordedStep("forward", 1530, 800, 0.5), { type: "forward", value: 1.5 }, "recorded forward");
same(P.recordedStep("right", 800, 800, 0.5), { type: "right", value: 90 }, "recorded 90 right");
same(P.recordedStep("left", 1600, 800, 0.5), { type: "left", value: 180 }, "recorded 180 left");
assert(P.recordedStep(null, 100, 800, 0.5) === null, "no step for idle");

for (const n of [2, 3, 4, 5]) assert(P.CLAP_DEFAULTS[n], "clap default for " + n);
assert(P.CLAP_DEFAULTS[2] === "spin" && P.CLAP_DEFAULTS[4] === "forward", "clap defaults");
const clapIds = P.CLAP_ACTIONS.map((a) => a[0]);
for (const n of [2, 3, 4, 5]) assert(clapIds.includes(P.CLAP_DEFAULTS[n]), "default action exists");
assert(P.GESTURE_ACTIONS[0x0A] === "left" && P.GESTURE_ACTIONS[0x0B] === "right" && P.GESTURE_ACTIONS[0x0E] === "stop" && P.GESTURE_ACTIONS[0x0F] === "forward" && P.GESTURE_ACTIONS[0x10] === "back", "gesture actions");
assert(P.GESTURE_ACTIONS[0x0C] && P.GESTURE_ACTIONS[0x0D], "center sweeps map to spins");

const sq = P.patrolSegments("square", () => 0.5);
assert(sq.filter((s) => s.kind === "turn").length === 4 && sq.every((s) => s.kind === "fwd" || s.deg === 90), "square pattern");
const bf = P.patrolSegments("back_forth", () => 0.5);
assert(bf.filter((s) => s.kind === "turn" && s.deg === 180).length === 2, "back and forth pattern");
const f8 = P.patrolSegments("figure8", () => 0.5);
assert(f8.some((s) => s.dir === 1) && f8.some((s) => s.dir === -1), "figure 8 turns both ways");
assert(f8.filter((s) => s.kind === "turn").reduce((a, s) => a + s.dir * s.deg, 0) === 0, "figure 8 nets to zero heading");
const wd = P.patrolSegments("wander", () => 0.3);
assert(wd.length === 2 && wd[0].kind === "turn" && wd[1].kind === "fwd", "wander leg");
assert(P.PATROL_PATTERNS.length === 4, "four patrol patterns");

// markup: custom modes above the sensor panel, debug log still last
const cmAt = html.indexOf('id="cmCard"');
assert(cmAt > footerAt && cmAt < sensorAt && sensorAt < debugAt, "custom modes sit above the sensor panel and the debug log");
for (const id of ["cmStopAllBtn","cmStatus","cmSpeed","cmBtn_guard","cmBtn_clap","cmBtn_gesture","cmBtn_shy","cmBtn_patrol","rtPlayBtn","rtLoopBtn","rtStopBtn","rtRecBtn","rtJson","rtSaveBtn","guardCount","clapLast","cmGestureLast","patrolLaps","patrolDist","shyKind"]) {
  assert(html.includes('id="' + id + '"'), "missing #" + id);
}

// ---- v8 real-device hardening ----
assert(P.MIN_DRIVE_POWER === 0.3 && P.SPEED_CAP_MIN === 0.3, "drive power floor");
for (const v of [0.05, 0.2, 0.35, 0.4, 1]) {
  for (const cap of [0.3, 0.5, 1]) {
    const band = P.encodeContinuousDrive(P.scaleSpeed(v, cap), 0, false)[1];
    assert(band >= 0x08 && band <= 0x20, "forward band for v=" + v + " cap=" + cap + " is 0x" + band.toString(16) + " (never below 0x08)");
    const tb = P.encodeContinuousDrive(0, P.scaleSpeed(v, cap), false)[2];
    assert(tb >= 0x48 && tb <= 0x60, "turn band 0x" + tb.toString(16));
  }
}
// time scale is honored only inside the harness
assert(P.timeScaleFrom(null) === 1 && P.timeScaleFrom({}) === 1, "no scale by default");
assert(P.timeScaleFrom({ __MIP_TIME_SCALE: 5 }) === 1, "scale without harness marker is ignored");
assert(P.timeScaleFrom({ __MIP_HARNESS_MODE: "success", __MIP_TIME_SCALE: 5 }) === 5, "scale honored in harness");
for (const bad of [0, -2, NaN, undefined, "x", Infinity]) assert(P.timeScaleFrom({ __MIP_HARNESS_MODE: "success", __MIP_TIME_SCALE: bad }) === 1, "bad scale " + bad);
// orientation gating
assert(P.positionKnown(2, 100, 1) && !P.positionKnown(null, 100, 1) && !P.positionKnown(0, null, 1), "known/unknown");
assert(!P.positionKnown(0, P.POSITION_STALE_MS + 1, 1) && P.positionKnown(0, P.POSITION_STALE_MS - 1, 1), "stale after 10 s");
assert(P.positionKnown(0, 900, 10) && !P.positionKnown(0, 1100, 10), "stale threshold scales with the test clock");
assert(!P.shouldPauseForPosition(2, 5, 9999, 1), "upright never pauses");
assert(P.shouldPauseForPosition(0, 1, 0, 1) && P.shouldPauseForPosition(1, 1, 0, 1) && P.shouldPauseForPosition(5, 1, 0, 1) && P.shouldPauseForPosition(6, 1, 0, 1), "lying down pauses immediately");
assert(!P.shouldPauseForPosition(3, 1, 0, 1), "one picked-up reading is not a fall");
assert(!P.shouldPauseForPosition(3, 2, 200, 1), "two readings too close together");
assert(P.shouldPauseForPosition(3, 2, 1500, 1) && P.shouldPauseForPosition(4, 3, 4000, 1), "persistent picked up / hand stand pauses");
for (const id of ["cmHint","cmTestMoveBtn","cmTestTurnBtn","cmTestOut"]) assert(html.includes('id="' + id + '"'), "missing #" + id);
assert(/id="cmSpeed" type="range" min="30"/.test(html), "speed slider floor 30%");

console.log("ok: syntax, v8, custom-mode helpers, UUIDs, drive encoding, notify parse, sensors, error mapping, markup");

const started = Date.now();
try {
  await P.withTimeout(new Promise(() => {}), 40, "hang");
  throw new Error("withTimeout should have rejected");
} catch (err) {
  if (err && err.message === "withTimeout should have rejected") throw err;
  assert(err && err.name === "TimeoutError", "TimeoutError name: " + (err && err.name));
  assert(/timed out after 40ms/.test(err.message), err.message);
  assert(Date.now() - started >= 35, "timeout waited");
}

const resolved = await P.withTimeout(Promise.resolve("ok"), 200, "quick");
assert(resolved === "ok", "withTimeout passes through");
fs.unlinkSync(extracted);
