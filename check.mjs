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

assert(P.APP_VERSION === "v5", "APP_VERSION v5");
assert(P.UUID.sendService.includes("ffe5"), "send service");
assert(P.UUID.sendChar.includes("ffe9"), "send char");
assert(P.UUID.recvService.includes("ffe0"), "recv service");
assert(P.UUID.recvChar.includes("ffe4"), "recv char");
assert(P.CMD.CONTINUOUS_DRIVE === 0x78, "0x78");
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
assert(P.batteryVolts(0x4D) === 4, "4.0V");
assert(P.batteryVolts(0x7C) === 6.4, "6.4V");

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
  "sound","volume","mode","unsupported","debugLog","verOut","reconnectBtn"
];
for (const id of requiredIds) {
  assert(html.includes('id="' + id + '"'), "missing #" + id);
}

console.log("ok: syntax, v5, UUIDs, drive encoding, notify parse, error mapping, markup");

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
