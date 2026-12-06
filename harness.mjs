/**
 * Headless Chrome harness with a mocked navigator.bluetooth.
 * Covers Bluefy's bare-number rejection (2), write serialization,
 * mid-drive disconnect + auto-reconnect, and requestDevice options.
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const playwrightPath = "/usr/local/lib/pnpm/5/.pnpm/playwright-core@1.59.1/node_modules/playwright-core";
const { chromium } = require(playwrightPath);

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".md": "text/plain; charset=utf-8",
  ".ico": "image/x-icon"
};

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      let rel = decodeURIComponent(url.pathname);
      if (rel === "/") rel = "/index.html";
      const file = path.join(ROOT, path.normalize(rel).replace(/^\/+/, ""));
      if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
        res.writeHead(404); res.end("not found"); return;
      }
      res.writeHead(200, { "Content-Type": MIME[path.extname(file)] || "application/octet-stream" });
      fs.createReadStream(file).pipe(res);
    });
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, url: "http://127.0.0.1:" + server.address().port + "/index.html" });
    });
  });
}

const mockSource = () => {
  const mode = window.__MIP_HARNESS_MODE || "success";
  const state = {
    mode,
    requestCount: 0,
    connectCount: 0,
    lastOptions: null,
    writes: [],
    maxInflight: 0,
    inflight: 0,
    overlapErrors: 0,
    disconnected: 0,
    requestDelays: 80,
    hangConnect: mode === "hangConnect",
    failWriteAppOnce: false,
    // realistic-robot options (all opt-in so the older tests are unchanged)
    robotModel: false, ascii: false, writeDelay: 20, noNotify: false,
    hangOp: -1, hangNext: 0,
    robot: { app: false, sense: 0, clap: false, position: 2, battery: 0x60, odoCm: 0, minBand: 1 }
  };

  class FakeChar {
    constructor(uuid, canWoR) {
      this.uuid = uuid;
      this.properties = {
        write: true,
        writeWithoutResponse: !!canWoR,
        notify: String(uuid).toLowerCase().includes("ffe4")
      };
      this.value = null;
    }
    async _write(buf, kind) {
      const bytes = Array.from(new Uint8Array(buf));
      if (state.failWriteAppOnce && bytes[0] === 0x76 && bytes[1] === 0x01) {
        state.failWriteAppOnce = false;
        const err = new Error("simulated App mode write failure");
        err.name = "NetworkError";
        throw err;
      }
      if (state.hangNext > 0 && bytes[0] === state.hangOp) {
        state.hangNext--;
        state.hung = (state.hung || 0) + 1;
        return new Promise(() => {}); // a GATT write that never completes
      }
      state.inflight++;
      state.maxInflight = Math.max(state.maxInflight, state.inflight);
      if (state.inflight > 1) state.overlapErrors++;
      await new Promise((r) => setTimeout(r, state.writeDelay));
      state.writes.push({ kind, bytes, t: performance.now() });
      state.inflight--;
      if (state.robotModel) robotReact(bytes);
    }
    writeValue(buf) { return this._write(buf, "writeValue"); }
    writeValueWithoutResponse(buf) { return this._write(buf, "writeValueWithoutResponse"); }
    addEventListener(type, fn) {
      (this._listeners || (this._listeners = [])).push({ type, fn });
    }
    emitNotify(bytes, ascii) {
      if (state.noNotify) return;
      let raw;
      if (ascii) {
        const hex = Array.from(bytes, (b) => Number(b).toString(16).padStart(2, "0")).join("").toUpperCase();
        raw = Uint8Array.from([...hex].map((c) => c.charCodeAt(0)));
      } else {
        raw = Uint8Array.from(bytes);
      }
      this.value = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
      for (const { fn } of (this._listeners || [])) {
        try { fn({ target: this }); } catch (_) {}
      }
    }
    startNotifications() { return Promise.resolve(); }
  }

  function robotReact(bytes) {
    const r = state.robot;
    const later = (b) => setTimeout(() => notifyChar.emitNotify(b, state.ascii), 30);
    switch (bytes[0]) {
      case 0x76: if (bytes[1] === 1) { r.app = true; r.sense = 0; r.clap = false; } break; // App cancels gesture/radar; clap off
      case 0x0C: if (r.app) r.sense = bytes[1]; break;
      case 0x1E: r.clap = bytes[1] === 1; break;
      case 0x0D: later([0x0D, r.sense]); break;
      case 0x1F: later([0x1F, r.clap ? 1 : 0, 0x00, 0x96]); break;
      case 0x79: later([0x79, r.battery, r.position]); break;
      case 0x81: later([0x81, 0x00]); break;
      case 0x82: later([0x82, r.app ? 1 : 5]); break;
      case 0x85: { const raw = Math.round(r.odoCm * 48.5); later([0x85, (raw >>> 24) & 255, (raw >>> 16) & 255, (raw >>> 8) & 255, raw & 255]); break; }
      case 0x78: {
        const b1 = bytes[1];
        const band = b1 >= 0x21 && b1 <= 0x40 ? b1 - 0x20 : (b1 >= 1 && b1 <= 0x20 ? b1 : 0);
        if (band >= r.minBand) r.odoCm += 0.5; // the robot only moves if the speed is above its stall threshold
        break;
      }
      default: break;
    }
  }
  const writeChar = new FakeChar("0000ffe9-0000-1000-8000-00805f9b34fb", true);
  const notifyChar = new FakeChar("0000ffe4-0000-1000-8000-00805f9b34fb", false);

  const server = {
    connected: false,
    getPrimaryService(uuid) {
      const u = String(uuid).toLowerCase();
      if (u.includes("ffe5")) {
        return Promise.resolve({ getCharacteristic: (id) => {
          if (String(id).toLowerCase().includes("ffe9")) return Promise.resolve(writeChar);
          return Promise.reject(new Error("no char " + id));
        }});
      }
      if (u.includes("ffe0")) {
        return Promise.resolve({ getCharacteristic: (id) => {
          if (String(id).toLowerCase().includes("ffe4")) return Promise.resolve(notifyChar);
          return Promise.reject(new Error("no char " + id));
        }});
      }
      return Promise.reject(new Error("no service " + uuid));
    }
  };

  const listeners = { gattserverdisconnected: [] };
  const device = {
    name: "WowWee-MiP-test",
    addEventListener(type, fn) { (listeners[type] || (listeners[type] = [])).push(fn); },
    gatt: {
      get connected() { return server.connected; },
      connect() {
        state.connectCount++;
        if (state.hangConnect) {
          return new Promise(() => {});
        }
        if (state.refuseConnect || state.failNextConnect) {
          if (state.failNextConnect) state.failNextConnect = false;
          return Promise.reject(Object.assign(new Error("simulated connect fail"), { name: "NetworkError" }));
        }
        server.connected = true;
        return Promise.resolve(server);
      },
      disconnect() {
        server.connected = false;
        state.disconnected++;
        for (const fn of listeners.gattserverdisconnected || []) {
          try { fn(); } catch (_) {}
        }
      }
    }
  };

  const bluetooth = {
    getAvailability() { return Promise.resolve(true); },
    requestDevice(options) {
      state.requestCount++;
      state.lastOptions = JSON.parse(JSON.stringify(options));
      if (state.mode === "reject2") {
        return Promise.reject(2);
      }
      if (state.mode === "cancel") {
        const err = new Error("User cancelled the requestDevice() chooser.");
        err.name = "NotFoundError";
        return Promise.reject(err);
      }
      return new Promise((resolve) => setTimeout(() => resolve(device), state.requestDelays));
    }
  };

  Object.defineProperty(navigator, "bluetooth", { configurable: true, get() { return bluetooth; } });
  window.__harness = {
    state, device, notifyChar,
    fireDisconnect() { device.gatt.disconnect(); },
    setMode(m) { state.mode = m; window.__MIP_HARNESS_MODE = m; },
    emitNotify(bytes, ascii) { notifyChar.emitNotify(bytes, ascii); },
    // Events a real robot would only send if it was configured correctly (App mode, then 0x0C / 0x1E).
    robotEvent(kind, payload) {
      const r = state.robot;
      const ok = kind === "radar" ? r.sense === 4 : kind === "gesture" ? r.sense === 2 : kind === "clap" ? r.clap : true;
      if (!ok || state.noNotify) return false;
      const code = kind === "radar" ? 0x0C : kind === "gesture" ? 0x0A : 0x1D;
      notifyChar.emitNotify([code, payload], state.ascii);
      return true;
    }
  };
};

async function withPage(browser, url, mode, fn) {
  const page = await browser.newPage();
  page.on("pageerror", (err) => console.error("pageerror", err));
  await page.addInitScript((m) => { window.__MIP_HARNESS_MODE = m; }, mode);
  await page.addInitScript(mockSource);
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => document.getElementById("debugLog") && /Page ready v8/.test(document.getElementById("debugLog").textContent || ""));
  try {
    return await fn(page);
  } finally {
    await page.close();
  }
}

function fail(msg) { throw new Error(msg); }

async function run() {
  const { server, url } = await startServer();
  const browser = await chromium.launch({
    executablePath: "/usr/bin/google-chrome",
    headless: true,
    args: ["--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage"]
  });
  const results = [];
  const test = async (name, mode, fn) => {
    if (process.env.ONLY && !new RegExp(process.env.ONLY).test(name)) return;
    try {
      await withPage(browser, url, mode, fn);
      results.push("PASS " + name);
      console.log("PASS " + name);
    } catch (err) {
      results.push("FAIL " + name + ": " + err.message);
      console.error("FAIL " + name + ": " + err.stack);
    }
  };

  await test("layout, version, bluetooth api log", "success", async (page) => {
    const info = await page.evaluate(() => {
      const log = document.getElementById("debugLog").textContent;
      const ver = document.getElementById("verOut").textContent.trim();
      const cards = [...document.querySelectorAll(".card")];
      const lastIsDebug = cards.length && cards[cards.length - 1].contains(document.getElementById("debugLog"));
      const statusCard = document.getElementById("status").closest(".card");
      const versionInStatus = statusCard && statusCard.contains(document.getElementById("verOut"));
      const footer = document.querySelector("footer");
      const debugAfterFooter = footer && (document.getElementById("debugLog").compareDocumentPosition(footer) & Node.DOCUMENT_POSITION_PRECEDING);
      return {
        ver, log, lastIsDebug, versionInStatus, debugAfterFooter,
        app: window.MipProtocol && window.MipProtocol.APP_VERSION
      };
    });
    if (info.ver !== "v8" || info.app !== "v8") fail("version badge/protocol is " + info.ver + "/" + info.app);
    if (!info.versionInStatus) fail("version label is not next to the status line");
    if (!info.lastIsDebug || !info.debugAfterFooter) fail("debug log is not at the bottom of the page");
    const sensorBeforeDebug = await page.evaluate(() => {
      const sensor = document.getElementById("sensorCard");
      const debug = document.getElementById("debugCard") || document.getElementById("debugLog");
      return !!(sensor && debug && (sensor.compareDocumentPosition(debug) & Node.DOCUMENT_POSITION_FOLLOWING));
    });
    if (!sensorBeforeDebug) fail("sensor panel is not above the debug log");
    if (!/Bluetooth API:/.test(info.log) || !/inNavigator=true/.test(info.log) || !/truthy=true/.test(info.log)) {
      fail("Bluetooth API log incomplete: " + info.log);
    }
    if (!/userAgent:/.test(info.log)) fail("missing userAgent: " + info.log);
    if (!/getAvailability: true/.test(info.log)) fail("missing getAvailability: " + info.log);
  });

  await test("requestDevice reject bare number 2", "reject2", async (page) => {
    await page.click("#connectBtn");
    await page.waitForFunction(() => /error 2/i.test(document.getElementById("status").textContent || ""));
    const info = await page.evaluate(() => ({
      status: document.getElementById("status").textContent,
      log: document.getElementById("debugLog").textContent,
      options: window.__harness.state.lastOptions,
      requestCount: window.__harness.state.requestCount
    }));
    if (!/typeof=number/.test(info.log) || !/code=2/.test(info.log) || !/String=2/.test(info.log)) {
      fail("debug log missing robust dump: " + info.log);
    }
    if (!/Browse all devices/i.test(info.status)) fail("should suggest Browse all devices: " + info.status);
    const services = (info.options.optionalServices || []).map((s) => String(s).toLowerCase());
    if (!services.some((s) => s.includes("ffe5")) || !services.some((s) => s.includes("ffe0"))) {
      fail("filtered optionalServices missing FFE5/FFE0: " + JSON.stringify(info.options));
    }
    if (info.options.acceptAllDevices) fail("filtered connect used acceptAllDevices");
    if (info.requestCount !== 1) fail("expected one requestDevice, got " + info.requestCount);
  });

  await test("Browse all devices still requests FFE5/FFE0", "reject2", async (page) => {
    await page.click("#scanAllBtn");
    await page.waitForFunction(() => window.__harness && window.__harness.state.requestCount >= 1);
    const options = await page.evaluate(() => window.__harness.state.lastOptions);
    const services = (options.optionalServices || []).map((s) => String(s).toLowerCase());
    if (!options.acceptAllDevices) fail("browse-all should set acceptAllDevices");
    if (!services.some((s) => s.includes("ffe5")) || !services.some((s) => s.includes("ffe0"))) {
      fail("acceptAll optionalServices missing FFE5/FFE0: " + JSON.stringify(options));
    }
  });

  await test("user cancel is not told to browse all", "cancel", async (page) => {
    await page.click("#connectBtn");
    await page.waitForFunction(() => /cancelled/i.test(document.getElementById("status").textContent || ""));
    const status = await page.evaluate(() => document.getElementById("status").textContent);
    if (/Browse all/i.test(status)) fail("cancel should not suggest browse: " + status);
  });

  await test("double tap is ignored while connecting", "success", async (page) => {
    await page.evaluate(() => { window.__harness.state.requestDelays = 400; });
    await page.evaluate(() => {
      window.__mipConnect({ acceptAll: false });
      window.__mipConnect({ acceptAll: false });
    });
    await page.waitForFunction(() => /Connected to/.test(document.getElementById("status").textContent || ""), { timeout: 8000 });
    const counts = await page.evaluate(() => ({ req: window.__harness.state.requestCount, log: document.getElementById("debugLog").textContent }));
    if (counts.req !== 1) fail("double tap issued " + counts.req + " requestDevice calls");
    if (!/already connecting/i.test(counts.log)) fail("expected 'already connecting' in log: " + counts.log);
  });

  await test("connect, queued writes, mid-drive disconnect and auto-retry", "success", async (page) => {
    await page.click("#connectBtn");
    await page.waitForFunction(() => /Connected to WowWee-MiP-test/.test(document.getElementById("status").textContent || ""), { timeout: 8000 });
    await page.waitForFunction(() => window.__harness.state.writes.length > 0, { timeout: 4000 });

    const writeKinds = await page.evaluate(() => window.__harness.state.writes.map((w) => w.kind));
    if (!writeKinds.length) fail("expected setup writes after connect");
    if (!writeKinds.every((k) => k === "writeValueWithoutResponse")) {
      fail("drive/setup should prefer writeValueWithoutResponse, got " + writeKinds.join(","));
    }

    // Burst commands while the 20ms mock write is in flight; the page queue must keep maxInflight at 1.
    await page.evaluate(() => {
      document.getElementById("statusBtn").click();
      document.getElementById("chestOffBtn").click();
      document.getElementById("stopBtn").click();
    });
    await page.waitForTimeout(300);
    const inflight = await page.evaluate(() => window.__harness.state.maxInflight);
    if (inflight > 1) fail("overlapping GATT writes detected, maxInflight=" + inflight);

    // Hold the joystick so the 50ms drive loop is running, then drop the link.
    const writesBefore = await page.evaluate(() => window.__harness.state.writes.length);
    await page.evaluate(() => {
      const stick = document.getElementById("stick");
      const r = stick.getBoundingClientRect();
      const ev = { bubbles: true, pointerId: 1, clientX: r.left + r.width / 2, clientY: r.top + r.height * 0.2 };
      stick.dispatchEvent(new PointerEvent("pointerdown", ev));
    });
    await page.waitForTimeout(180);
    const writesDuring = await page.evaluate(() => window.__harness.state.writes.length);
    if (writesDuring <= writesBefore) fail("drive loop did not send commands");

    await page.evaluate(() => {
      window.__harness.fireDisconnect();
    });
    await page.waitForFunction(() => /Connection lost|Reconnecting/i.test(document.getElementById("status").textContent || ""));
    const afterDrop = await page.evaluate(() => ({
      status: document.getElementById("status").textContent,
      reconnectHidden: document.getElementById("reconnectBtn").hidden,
      reconnectDisabled: document.getElementById("reconnectBtn").disabled,
      connectCount: window.__harness.state.connectCount,
      connected: window.MipProtocol ? document.getElementById("stopBtn").disabled : true
    }));
    if (afterDrop.reconnectHidden) fail("Reconnect button should be visible after a drop: " + JSON.stringify(afterDrop));
    const stopDisabled = await page.evaluate(() => document.getElementById("stopBtn").disabled);
    if (!stopDisabled) fail("drive/controls were not reset after disconnect");

    // Auto-retry should call gatt.connect() again (no second picker).
    await page.waitForFunction(() => window.__harness.state.connectCount >= 2, { timeout: 4000 });
    await page.waitForFunction(() => /Connected to WowWee-MiP-test/.test(document.getElementById("status").textContent || ""), { timeout: 4000 });
    const afterRetry = await page.evaluate(() => ({
      connectCount: window.__harness.state.connectCount,
      requestCount: window.__harness.state.requestCount,
      status: document.getElementById("status").textContent
    }));
    if (afterRetry.requestCount !== 1) fail("auto-retry should reuse the device, requestCount=" + afterRetry.requestCount);
    if (afterRetry.connectCount < 2) fail("auto-retry did not call gatt.connect again");
  });


  await test("mode switch stops drive loop; App restore sends stop then 0x76 0x01", "success", async (page) => {
    await page.click("#connectBtn");
    await page.waitForFunction(() => /Connected to WowWee-MiP-test/.test(document.getElementById("status").textContent || ""), { timeout: 8000 });
    await page.waitForFunction(() => window.__harness.state.writes.length > 0, { timeout: 4000 });

    await page.evaluate(() => {
      const stick = document.getElementById("stick");
      const r = stick.getBoundingClientRect();
      stick.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1, clientX: r.left + r.width / 2, clientY: r.top + r.height * 0.2 }));
    });
    await page.waitForFunction(() => window.__harness.state.writes.some((w) => w.bytes[0] === 0x78), { timeout: 2000 });

    await page.evaluate(() => {
      document.getElementById("mode").value = "4";
      window.__mipSetGameMode(4);
    });
    await page.waitForFunction(() => /Joystick and background polling are off/.test(document.getElementById("driveHint").textContent || ""), { timeout: 3000 });
    await page.waitForFunction(() => window.__harness.state.writes.some((w) => w.bytes[0] === 0x76 && w.bytes[1] === 0x04), { timeout: 3000 });
    const afterDance = await page.evaluate(() => window.__harness.state.writes.length);
    await page.waitForTimeout(400);
    const afterWait = await page.evaluate(() => ({
      writes: window.__harness.state.writes.map((w) => w.bytes),
      count: window.__harness.state.writes.length,
      disabled: document.getElementById("stick").classList.contains("disabled"),
      log: document.getElementById("debugLog").textContent
    }));
    if (afterWait.count > afterDance) {
      const extra = afterWait.writes.slice(afterDance);
      const drive = extra.filter((b) => b[0] === 0x78);
      if (drive.length) fail("drive loop continued after Dance: " + JSON.stringify(drive));
      const polls = extra.filter((b) => b[0] === 0x79 || b[0] === 0x81);
      if (polls.length) fail("status/weight polling continued after Dance: " + JSON.stringify(polls) + "\n" + afterWait.log);
    }
    if (!afterWait.disabled) fail("joystick was not disabled in Dance mode");
    if (!/0x76 0x04/.test(afterWait.log)) fail("Dance mode bytes not logged: " + afterWait.log);

    // Drop the link, then switch back to App — must reconnect, then Stop, stop-sound, App mode.
    await page.evaluate(() => window.__harness.fireDisconnect());
    await page.waitForTimeout(80);
    const connectsBefore = await page.evaluate(() => window.__harness.state.connectCount);
    await page.evaluate(() => {
      document.getElementById("mode").value = "1";
      window.__mipSetGameMode(1);
    });
    await page.waitForFunction(() => /App mode/.test(document.getElementById("status").textContent || "") || /Connected to WowWee-MiP-test \(App mode\)/.test(document.getElementById("status").textContent || ""), { timeout: 8000 });
    const afterApp = await page.evaluate(() => ({
      connects: window.__harness.state.connectCount,
      writes: window.__harness.state.writes.map((w) => w.bytes),
      disabled: document.getElementById("stick").classList.contains("disabled"),
      log: document.getElementById("debugLog").textContent
    }));
    if (afterApp.connects <= connectsBefore) fail("switching back to App did not reconnect a dropped link");
    const seq = afterApp.writes.map((b) => b.join(","));
    const joined = afterApp.writes.map((b) => b.map((n) => "0x" + n.toString(16)).join(" ")).join(" | ");
    const hasStop = afterApp.writes.some((b) => b[0] === 0x77);
    const hasMute = afterApp.writes.some((b) => b[0] === 0x06 && b[1] === 105);
    const hasApp = afterApp.writes.some((b) => b[0] === 0x76 && b[1] === 0x01);
    if (!hasStop || !hasMute || !hasApp) fail("App restore sequence missing stop/stop-sound/App: " + joined);
    if (afterApp.disabled) fail("joystick stayed disabled after App mode");
    if (!/Switching back to App/.test(afterApp.log)) fail("missing switch-back log: " + afterApp.log);
  });

  await test("hung gatt.connect() times out and shows Tap to reconnect", "hangConnect", async (page) => {
    await page.click("#connectBtn");
    await page.waitForFunction(() => /timed out|Tap to reconnect/i.test(document.getElementById("status").textContent || ""), { timeout: 10000 });
    const info = await page.evaluate(() => ({
      status: document.getElementById("status").textContent,
      log: document.getElementById("debugLog").textContent,
      tapShown: document.getElementById("tapReconnectBtn").classList.contains("show"),
      connectingBlocked: document.getElementById("connectBtn").disabled,
      connectCount: window.__harness.state.connectCount
    }));
    if (!/timed out/i.test(info.status) && !/timed out/i.test(info.log)) fail("expected timeout messaging: " + info.status + "\n" + info.log);
    if (!/gatt\.connect\(\) timed out/.test(info.log)) fail("missing timeout log: " + info.log);
    if (!info.tapShown) fail("Tap to reconnect was not shown: " + JSON.stringify(info));
    if (info.connectingBlocked) fail("connecting guard stuck after timeout");

    await page.evaluate(() => { window.__harness.state.hangConnect = false; });
    await page.click("#tapReconnectBtn");
    await page.waitForFunction(() => /Connected to WowWee-MiP-test/.test(document.getElementById("status").textContent || ""), { timeout: 8000 });
  });

  await test("App mode write is retried once on failure", "success", async (page) => {
    await page.evaluate(() => { window.__harness.state.failWriteAppOnce = true; });
    await page.click("#connectBtn");
    await page.waitForFunction(() => /retrying once/i.test(document.getElementById("debugLog").textContent || ""), { timeout: 8000 });
    await page.waitForFunction(() => window.__harness.state.writes.some((w) => w.bytes[0] === 0x76 && w.bytes[1] === 0x01), { timeout: 8000 });
    const log = await page.evaluate(() => document.getElementById("debugLog").textContent);
    if (!/retrying once/i.test(log)) fail("expected App mode retry log: " + log);
    const apps = await page.evaluate(() => window.__harness.state.writes.filter((w) => w.bytes[0] === 0x76 && w.bytes[1] === 0x01).length);
    if (apps < 1) fail("successful App mode write missing after retry");
  });


  await test("sensor notifies update the panel (raw and ASCII-hex)", "success", async (page) => {
    await page.click("#connectBtn");
    await page.waitForFunction(() => /Connected to WowWee-MiP-test/.test(document.getElementById("status").textContent || ""), { timeout: 8000 });

    await page.evaluate(() => window.__harness.emitNotify([0x79, 0x60, 0x02], false));
    await page.evaluate(() => window.__harness.emitNotify([0x0C, 0x03], true));
    await page.evaluate(() => window.__harness.emitNotify([0x0A, 0x0A], true));
    await page.evaluate(() => window.__harness.emitNotify([0x81, 0xD3], true));
    await page.evaluate(() => window.__harness.emitNotify([0x85, 0x00, 0x00, 0x12, 0xF2], true));
    await page.evaluate(() => window.__harness.emitNotify([0x1D, 0x03], false));
    await page.evaluate(() => window.__harness.emitNotify([0x1A], false));
    await page.evaluate(() => window.__harness.emitNotify([0x14, 0x0E, 0x02, 0x1B, 0x07], true));
    await page.evaluate(() => window.__harness.emitNotify([0x19, 0x02, 0x04], false));
    await page.evaluate(() => window.__harness.emitNotify([0xAB, 0x01], false));

    const info = await page.evaluate(() => ({
      battery: document.getElementById("panelBattery").textContent,
      orient: document.getElementById("panelOrient").textContent,
      radar: document.getElementById("radarLabel").textContent,
      radarCls: document.getElementById("radarIndicator").className,
      gesture: document.getElementById("gestureOut").textContent,
      tilt: document.getElementById("tiltLabel").textContent,
      odo: document.getElementById("odoOut").textContent,
      events: document.getElementById("eventList").textContent,
      info: document.getElementById("robotInfo").textContent,
      fw: document.getElementById("fwOut").textContent,
      log: document.getElementById("debugLog").textContent
    }));
    if (!/4\.97 V/.test(info.battery)) fail("panel battery missing: " + info.battery);
    if (!/Upright/.test(info.orient)) fail("panel orientation missing: " + info.orient);
    if (!/Under 10 cm/.test(info.radar) || !/radar-near/.test(info.radarCls)) fail("radar near not shown: " + info.radar + " " + info.radarCls);
    if (!/Left/.test(info.gesture)) fail("gesture missing: " + info.gesture);
    if (!/Front 45/.test(info.tilt)) fail("tilt missing: " + info.tilt);
    if (!/100\.0 cm/.test(info.odo) || !/1\.000 m/.test(info.odo)) fail("odometer missing: " + info.odo);
    if (!/Clap × 3/.test(info.events) || !/Shake detected/.test(info.events) || !/Gesture: Left/.test(info.events)) {
      fail("events missing: " + info.events);
    }
    if (!/FW 2014-02-27 rev 7/.test(info.info) || !/voice chip 2, hardware 4/.test(info.info)) fail("robot info missing: " + info.info);
    if (!/RX unknown 0xAB 0x01/.test(info.log)) fail("unknown RX not logged: " + info.log);

    await page.evaluate(() => {
      document.getElementById("senseMode").value = "2";
      document.getElementById("senseMode").dispatchEvent(new Event("change", { bubbles: true }));
    });
    await page.waitForFunction(() => window.__harness.state.writes.some((w) => w.bytes[0] === 0x0C && w.bytes[1] === 0x02), { timeout: 3000 });
    await page.evaluate(() => window.__harness.emitNotify([0x0C, 0x02], false));
    const gestureEcho = await page.evaluate(() => document.getElementById("radarLabel").textContent);
    if (/10–30 cm|10-30 cm/.test(gestureEcho)) fail("0x0C 0x02 should not be mid-range radar while in gesture mode: " + gestureEcho);

    await page.evaluate(() => {
      document.getElementById("senseMode").value = "4";
      document.getElementById("senseMode").dispatchEvent(new Event("change", { bubbles: true }));
    });
    await page.waitForFunction(() => window.__harness.state.writes.some((w) => w.bytes[0] === 0x0C && w.bytes[1] === 0x04), { timeout: 3000 });
    await page.evaluate(() => window.__harness.emitNotify([0x0C, 0x02], true));
    const mid = await page.evaluate(() => ({
      label: document.getElementById("radarLabel").textContent,
      cls: document.getElementById("radarIndicator").className
    }));
    if (!/10–30 cm|10-30 cm/.test(mid.label) || !/radar-mid/.test(mid.cls)) fail("radar mid not shown: " + JSON.stringify(mid));
  });

  await test("sensor polling pauses off App and disconnect; sense mode is re-sent after App", "success", async (page) => {
    await page.click("#connectBtn");
    await page.waitForFunction(() => /Connected to WowWee-MiP-test/.test(document.getElementById("status").textContent || ""), { timeout: 8000 });
    await page.evaluate(() => {
      document.getElementById("senseMode").value = "4";
      document.getElementById("senseMode").dispatchEvent(new Event("change", { bubbles: true }));
      document.getElementById("clapEnable").checked = true;
      document.getElementById("clapEnable").dispatchEvent(new Event("change", { bubbles: true }));
    });
    await page.waitForFunction(() => window.__harness.state.writes.some((w) => w.bytes[0] === 0x0C && w.bytes[1] === 0x04), { timeout: 3000 });
    await page.waitForFunction(() => window.__harness.state.writes.some((w) => w.bytes[0] === 0x1E && w.bytes[1] === 0x01), { timeout: 3000 });
    await page.waitForFunction(() => window.__harness.state.writes.some((w) => w.bytes[0] === 0x81), { timeout: 3000 });

    await page.evaluate(() => {
      document.getElementById("mode").value = "4";
      window.__mipSetGameMode(4);
    });
    await page.waitForFunction(() => /Joystick and background polling are off/.test(document.getElementById("driveHint").textContent || ""), { timeout: 3000 });
    const afterDance = await page.evaluate(() => window.__harness.state.writes.length);
    await page.waitForTimeout(1200);
    const danceExtra = await page.evaluate((n) => window.__harness.state.writes.slice(n).map((w) => w.bytes), afterDance);
    const dancePolls = danceExtra.filter((b) => b[0] === 0x81 || b[0] === 0x79);
    if (dancePolls.length) fail("polling continued in Dance: " + JSON.stringify(dancePolls));
    const controlsOff = await page.evaluate(() => document.getElementById("senseMode").disabled && document.getElementById("odoReadBtn").disabled);
    if (!controlsOff) fail("sensor controls stayed enabled in Dance");

    const writesBeforeApp = await page.evaluate(() => window.__harness.state.writes.length);
    await page.evaluate(() => {
      document.getElementById("mode").value = "1";
      window.__mipSetGameMode(1);
    });
    await page.waitForFunction(() => /App mode/.test(document.getElementById("status").textContent || "") || /Connected to WowWee-MiP-test \(App mode\)/.test(document.getElementById("status").textContent || ""), { timeout: 8000 });
    await page.waitForFunction((n) => {
      const later = window.__harness.state.writes.slice(n);
      return later.some((w) => w.bytes[0] === 0x0C && w.bytes[1] === 0x04) &&
        later.some((w) => w.bytes[0] === 0x1E && w.bytes[1] === 0x01);
    }, writesBeforeApp, { timeout: 5000 });

    await page.evaluate(() => {
      window.__harness.state.refuseConnect = true;
      window.__harness.fireDisconnect();
    });
    await page.waitForTimeout(250);
    const afterDrop = await page.evaluate(() => window.__harness.state.writes.length);
    await page.waitForTimeout(1200);
    const dropExtra = await page.evaluate((n) => window.__harness.state.writes.slice(n).map((w) => w.bytes), afterDrop);
    const dropPolls = dropExtra.filter((b) => b[0] === 0x81 || b[0] === 0x79);
    if (dropPolls.length) fail("polling continued after disconnect: " + JSON.stringify(dropPolls));
  });

  await test("odometer reset asks for confirmation before 0x86", "success", async (page) => {
    await page.click("#connectBtn");
    await page.waitForFunction(() => /Connected to WowWee-MiP-test/.test(document.getElementById("status").textContent || ""), { timeout: 8000 });
    page.once("dialog", (d) => d.dismiss());
    await page.click("#odoResetBtn");
    await page.waitForTimeout(300);
    const cancelled = await page.evaluate(() => window.__harness.state.writes.some((w) => w.bytes[0] === 0x86));
    if (cancelled) fail("reset wrote 0x86 after cancel");
    page.once("dialog", (d) => d.accept());
    await page.click("#odoResetBtn");
    await page.waitForFunction(() => window.__harness.state.writes.some((w) => w.bytes[0] === 0x86), { timeout: 3000 });
    await page.waitForFunction(() => window.__harness.state.writes.some((w) => w.bytes[0] === 0x85), { timeout: 3000 });
  });


  // ---------- v7 custom modes ----------
  const CONNECTED = () => /Connected to WowWee-MiP-test/.test(document.getElementById("status").textContent || "");
  async function connectApp(page, scale) {
    await page.evaluate((s) => { window.__MIP_TIME_SCALE = s || 1; }, scale || 1);
    await page.click("#connectBtn");
    await page.waitForFunction(CONNECTED, { timeout: 8000 });
    await page.waitForFunction(() => window.__harness.state.writes.length > 0, { timeout: 4000 });
  }
  const startedOk = (page, id) => page.waitForFunction((i) => { const c = window.__mipCustomState(); return c.active === i && !c.starting; }, id, { timeout: 8000 });
  const wlen = (page) => page.evaluate(() => window.__harness.state.writes.length);
  const wafter = (page, n) => page.evaluate((i) => window.__harness.state.writes.slice(i), n);
  const hasW = (list, ...bytes) => list.some((w) => bytes.every((b, i) => w.bytes[i] === b));
  const waitW = (page, n, ...bytes) => page.waitForFunction(([i, bs]) =>
    window.__harness.state.writes.slice(i).some((w) => bs.every((b, k) => w.bytes[k] === b)), [n, bytes], { timeout: 6000 });
  const emit = (page, bytes, ascii) => page.evaluate(([b, a]) => window.__harness.emitNotify(b, a), [bytes, !!ascii]);
  const text = (page, id) => page.evaluate((i) => document.getElementById(i).textContent, id);
  const btnText = (page, id) => page.evaluate((i) => document.getElementById(i).textContent, id);
  const click = (page, id) => page.evaluate((i) => document.getElementById(i).click(), id);
  const setSel = (page, id, v) => page.evaluate(([i, val]) => {
    const el = document.getElementById(i); el.value = val;
    el.dispatchEvent(new Event("change", { bubbles: true })); el.dispatchEvent(new Event("input", { bubbles: true }));
  }, [id, String(v)]);
  const running = (page) => page.evaluate(() => [...document.querySelectorAll(".cm-mode.running")].map((e) => e.id));
  const noOverlap = async (page) => {
    const s = await page.evaluate(() => ({ o: window.__harness.state.overlapErrors, m: window.__harness.state.maxInflight }));
    if (s.o || s.m > 1) fail("GATT writes overlapped: " + JSON.stringify(s));
  };
  // contiguous 0x78 packets must keep ~50 ms cadence while a motion runs
  function cadence(writes) {
    const d = writes.filter((w) => w.bytes[0] === 0x78).map((w) => w.t);
    let worst = 0, longest = 0;
    for (let i = 1; i < d.length; i++) {
      const gap = d[i] - d[i - 1];
      if (gap < 400) { worst = Math.max(worst, gap); longest++; }
    }
    return { count: d.length, worst, pairs: longest };
  }
  const bandOf = (w) => ({ f: w.bytes[1], t: w.bytes[2] });
  const maxFwdBand = (list) => Math.max(0, ...list.filter((w) => w.bytes[0] === 0x78).map((w) => (w.bytes[1] >= 1 && w.bytes[1] <= 0x20) ? w.bytes[1] : 0));

  await test("custom modes: layout, disabled until connected, enabled in App mode", "success", async (page) => {
    const info = await page.evaluate(() => {
      const cmc = document.getElementById("cmCard"), sc = document.getElementById("sensorCard"), dc = document.getElementById("debugCard");
      const cards = [...document.querySelectorAll(".card")];
      return {
        order: !!(cmc.compareDocumentPosition(sc) & Node.DOCUMENT_POSITION_FOLLOWING) && !!(sc.compareDocumentPosition(dc) & Node.DOCUMENT_POSITION_FOLLOWING),
        debugLast: cards[cards.length - 1] === dc,
        disabled: ["cmBtn_guard","cmBtn_clap","cmBtn_gesture","cmBtn_shy","cmBtn_patrol","rtPlayBtn","rtLoopBtn"].every((i) => document.getElementById(i).disabled),
        stopAllEnabled: !document.getElementById("cmStopAllBtn").disabled,
        speed: document.getElementById("cmSpeedOut").textContent,
        clapOptions: [2,3,4,5].map((n) => document.getElementById("clapAct" + n).value)
      };
    });
    if (!info.order) fail("custom modes are not above the sensor panel above the debug log");
    if (!info.debugLast) fail("debug log is not last");
    if (!info.disabled) fail("mode buttons enabled while disconnected");
    if (!info.stopAllEnabled) fail("STOP ALL should always be enabled");
    if (info.speed !== "50%") fail("default max speed " + info.speed);
    if (info.clapOptions.join() !== "spin,dance,forward,stop") fail("clap defaults " + info.clapOptions);
    await connectApp(page, 5);
    const enabled = await page.evaluate(() => ["cmBtn_guard","cmBtn_clap","cmBtn_gesture","cmBtn_shy","cmBtn_patrol","rtPlayBtn","rtLoopBtn"].every((i) => !document.getElementById(i).disabled));
    if (!enabled) fail("mode buttons not enabled after connect in App mode");
  });

  await test("guard: countdown, radar trigger (flash+alarm+count+timestamp), cooldown, stop restores", "success", async (page) => {
    await connectApp(page, 5);
    // previous sense mode = Gesture, to prove it is restored
    await setSel(page, "senseMode", 2);
    await page.waitForTimeout(100);
    const n0 = await wlen(page);
    await click(page, "cmBtn_guard");
    await waitW(page, n0, 0x0C, 0x04);
    const st1 = await text(page, "cmSt_guard");
    if (!/Arming in/.test(st1)) fail("no arming countdown: " + st1);
    await emit(page, [0x0C, 0x03]); // object during countdown must not trigger
    await page.waitForTimeout(200);
    if (await text(page, "guardCount") !== "0") fail("triggered while still arming");
    await page.waitForFunction(() => /ARMED|TRIGGERED/.test(document.getElementById("cmSt_guard").textContent), { timeout: 4000 });
    // radar still reports "near" -> trigger once armed
    await waitW(page, n0, 0x89, 255, 0, 0);
    await waitW(page, n0, 0x06, 54);
    if (await text(page, "guardCount") !== "1") fail("guard count " + await text(page, "guardCount"));
    if (!/\d/.test(await text(page, "guardLast"))) fail("no timestamp");
    const log1 = await text(page, "debugLog");
    if (!/Guard trigger #1 at /.test(log1)) fail("trigger not logged with timestamp: " + log1);
    // still in range during cooldown (5 s / 5 = 1 s): count stays 1
    await page.waitForTimeout(500);
    if (await text(page, "guardCount") !== "1") fail("cooldown did not suppress a second trigger");
    await page.waitForFunction(() => document.getElementById("guardCount").textContent === "2", { timeout: 3000 });
    const nStop = await wlen(page);
    await click(page, "cmBtn_guard");
    await waitW(page, nStop, 0x0C, 0x02);
    const after = await wafter(page, nStop);
    const iStop = after.findIndex((w) => w.bytes[0] === 0x77);
    const iMute = after.findIndex((w) => w.bytes[0] === 0x06 && w.bytes[1] === 105);
    const iSense = after.findIndex((w) => w.bytes[0] === 0x0C && w.bytes[1] === 0x02);
    if (iStop < 0 || iMute < 0 || iSense < 0 || !(iStop < iMute && iMute < iSense)) fail("stop sequence 0x77, 0x06 0x69, restore 0x0C 0x02 missing/out of order: " + JSON.stringify(after.map((w) => w.bytes)));
    if ((await running(page)).length) fail("mode still marked running");
    await noOverlap(page);
  });

  await test("guard: optional back-up reaction drives 0x78 every 50 ms", "success", async (page) => {
    await connectApp(page, 5);
    await setSel(page, "guardResp", "back");
    await setSel(page, "guardCooldown", "20");
    const n0 = await wlen(page);
    await click(page, "cmBtn_guard");
    await page.waitForFunction(() => /ARMED/.test(document.getElementById("cmSt_guard").textContent), { timeout: 4000 });
    await emit(page, [0x0C, 0x02], true); // 10-30 cm, ASCII-hex
    await page.waitForFunction(() => document.getElementById("guardCount").textContent === "1", { timeout: 2000 });
    await page.waitForTimeout(700);
    const w = await wafter(page, n0);
    const drives = w.filter((x) => x.bytes[0] === 0x78);
    if (!drives.length) fail("back-up reaction sent no 0x78");
    if (!drives.every((x) => x.bytes[1] >= 0x21 && x.bytes[1] <= 0x40 && x.bytes[2] === 0)) fail("back-up bands wrong: " + JSON.stringify(drives.map((x) => x.bytes)));
    const c = cadence(w);
    if (c.pairs > 0 && c.worst > 130) fail("drive cadence too slow: " + JSON.stringify(c));
    await click(page, "cmBtn_guard");
  });

  await test("clap commands: enable claps, per-count actions, last clap shown, editable map", "success", async (page) => {
    await connectApp(page, 5);
    const n0 = await wlen(page);
    await click(page, "cmBtn_clap");
    await waitW(page, n0, 0x1E, 0x01);
    // 2 claps = spin right (turn band 0x41..0x60 in byte 2)
    const n1 = await wlen(page);
    await emit(page, [0x1D, 0x02]);
    await page.waitForFunction((i) => window.__harness.state.writes.slice(i).some((w) => w.bytes[0] === 0x78 && w.bytes[2] >= 0x41 && w.bytes[2] <= 0x60), n1, { timeout: 3000 });
    if (!/2 claps/.test(await text(page, "clapLast"))) fail("last clap not shown: " + await text(page, "clapLast"));
    await page.waitForFunction((i) => window.__harness.state.writes.slice(i).some((w) => w.bytes[0] === 0x77), n1, { timeout: 4000 });
    const spin = await wafter(page, n1);
    const c = cadence(spin);
    if (c.worst > 130) fail("spin cadence " + JSON.stringify(c));
    // 3 claps = dance: sound 76 plus both turn directions
    const n2 = await wlen(page);
    await emit(page, [0x1D, 0x03], true);
    await waitW(page, n2, 0x06, 76);
    await page.waitForFunction((i) => { const w = window.__harness.state.writes.slice(i); return w.some((x) => x.bytes[0] === 0x78 && x.bytes[2] >= 0x41 && x.bytes[2] <= 0x60) && w.some((x) => x.bytes[0] === 0x78 && x.bytes[2] >= 0x61 && x.bytes[2] <= 0x80); }, n2, { timeout: 4000 });
    // 4 claps = forward ~1 s
    const n3 = await wlen(page);
    await emit(page, [0x1D, 0x04]);
    await page.waitForFunction((i) => window.__harness.state.writes.slice(i).some((w) => w.bytes[0] === 0x78 && w.bytes[1] >= 1 && w.bytes[1] <= 0x20 && w.bytes[2] === 0), n3, { timeout: 3000 });
    // remap 5 claps to "sound"
    await setSel(page, "clapAct5", "sound");
    const n4 = await wlen(page);
    await emit(page, [0x1D, 0x05]);
    await waitW(page, n4, 0x06, 93);
    if (!/5 claps/.test(await text(page, "clapLast"))) fail("last clap 5 not shown");
    // unmapped count is reported, nothing driven
    const n5 = await wlen(page);
    await emit(page, [0x1D, 0x07]);
    await page.waitForTimeout(200);
    if (!/no action/.test(await text(page, "clapLast"))) fail("unmapped clap count message missing: " + await text(page, "clapLast"));
    if ((await wafter(page, n5)).some((w) => w.bytes[0] === 0x78)) fail("unmapped clap drove the robot");
    await click(page, "cmBtn_clap");
    await noOverlap(page);
  });

  await test("gesture driving: swipes turn, forward/back drive, hold stops, sweeps spin", "success", async (page) => {
    await connectApp(page, 5);
    const n0 = await wlen(page);
    await click(page, "cmBtn_gesture");
    await waitW(page, n0, 0x0C, 0x02);
    const cases = [
      ["left swipe", [0x0A, 0x0A], (w) => w.bytes[2] >= 0x61 && w.bytes[2] <= 0x80 && w.bytes[1] === 0],
      ["right swipe", [0x0A, 0x0B], (w) => w.bytes[2] >= 0x41 && w.bytes[2] <= 0x60 && w.bytes[1] === 0],
      ["forward", [0x0A, 0x0F], (w) => w.bytes[1] >= 1 && w.bytes[1] <= 0x20 && w.bytes[2] === 0],
      ["back", [0x0A, 0x10], (w) => w.bytes[1] >= 0x21 && w.bytes[1] <= 0x40 && w.bytes[2] === 0],
      ["sweep left", [0x0A, 0x0C], (w) => w.bytes[2] >= 0x61 && w.bytes[2] <= 0x80],
      ["sweep right", [0x0A, 0x0D], (w) => w.bytes[2] >= 0x41 && w.bytes[2] <= 0x60]
    ];
    for (const [name, bytes, pred] of cases) {
      const n = await wlen(page);
      await emit(page, bytes, name === "back");
      await page.waitForFunction(([i, src]) => window.__harness.state.writes.slice(i).some((w) => w.bytes[0] === 0x78 && (new Function("w", "return " + src))(w)), [n, "(" + pred.toString() + ")(w)"], { timeout: 3000 }).catch(() => { throw new Error(name + " did not drive as expected"); });
      await page.waitForFunction((i) => window.__harness.state.writes.slice(i).some((w) => w.bytes[0] === 0x77), n, { timeout: 5000 });
    }
    if (!/Back|Center sweep right/.test(await text(page, "cmGestureLast"))) fail("last gesture not shown: " + await text(page, "cmGestureLast"));
    // hold interrupts a running action
    await emit(page, [0x0A, 0x0D]);
    await page.waitForTimeout(150);
    const nh = await wlen(page);
    await emit(page, [0x0A, 0x0E]);
    await waitW(page, nh, 0x77);
    await page.waitForTimeout(250);
    const tail = await wafter(page, nh);
    const afterStop = tail.slice(tail.findIndex((w) => w.bytes[0] === 0x77) + 1);
    if (afterStop.some((w) => w.bytes[0] === 0x78)) fail("hold did not stop driving: " + JSON.stringify(afterStop.map((w) => w.bytes)));
    await click(page, "cmBtn_gesture");
    await waitW(page, nh, 0x0C, 0x00);
  });

  await test("routine builder: add/reorder/remove, play, loop, stop, record, save, export/import", "success", async (page) => {
    await connectApp(page, 5);
    const add = async (type, extra) => {
      await setSel(page, "rtType", type);
      if (extra && extra.num != null) await page.evaluate((v) => { document.getElementById("rtNum").value = v; }, extra.num);
      if (extra && extra.sound) await setSel(page, "rtSound", extra.sound);
      if (extra && extra.color) await page.evaluate((v) => { document.getElementById("rtColor").value = v; }, extra.color);
      if (extra && extra.head) await setSel(page, "rtHead", extra.head);
      await click(page, "rtAddBtn");
    };
    await add("forward", { num: 0.5 });
    await add("sound", { sound: "29" });
    await add("right", { num: 90 });
    await add("chest", { color: "#00ff00" });
    await add("head", { head: "3,3,3,3" });
    await add("wait", { num: 0.5 });
    await add("back", { num: 0.5 });
    await add("spin", { num: 360 });
    let list = await page.evaluate(() => [...document.querySelectorAll("#rtSteps > li")].map((l) => l.firstChild.textContent.trim()));
    if (list.length !== 8) fail("expected 8 steps: " + JSON.stringify(list));
    // move step 2 (sound) up above forward, remove the spin
    await page.evaluate(() => document.querySelectorAll("#rtSteps > li")[1].querySelector(".rt-move-up").click());
    await page.evaluate(() => { const li = document.querySelectorAll("#rtSteps > li"); li[li.length - 1].querySelector(".rt-remove").click(); });
    list = await page.evaluate(() => [...document.querySelectorAll("#rtSteps > li")].map((l) => l.firstChild.textContent.trim()));
    if (list.length !== 7 || !/^Sound 29/.test(list[0]) || !/^Forward/.test(list[1])) fail("reorder/remove failed: " + JSON.stringify(list));
    // export / import round trip
    await page.evaluate(() => { document.getElementById("rtName").value = "demo"; });
    await click(page, "rtExportBtn");
    const exported = await page.evaluate(() => document.getElementById("rtJson").value);
    const parsed = JSON.parse(exported);
    if (parsed.name !== "demo" || parsed.steps.length !== 7 || parsed.steps[0].type !== "sound") fail("export JSON wrong: " + exported);
    await click(page, "rtClearBtn");
    if ((await page.evaluate(() => document.querySelectorAll("#rtSteps > li button").length)) !== 0) fail("clear failed");
    await click(page, "rtImportBtn");
    list = await page.evaluate(() => [...document.querySelectorAll("#rtSteps > li")].map((l) => l.firstChild.textContent.trim()));
    if (list.length !== 7) fail("import failed: " + list.length + " " + await text(page, "cmStatus"));
    await page.evaluate(() => { document.getElementById("rtJson").value = "{ nope"; });
    await click(page, "rtImportBtn");
    if (!/Import failed/.test(await text(page, "cmStatus"))) fail("bad import not reported");
    list = await page.evaluate(() => document.querySelectorAll("#rtSteps > li").length);
    if (list !== 7) fail("bad import changed the routine");
    // save to localStorage, load back
    await click(page, "rtSaveBtn");
    const stored = await page.evaluate(() => JSON.parse(localStorage.getItem("mipRoutines") || "{}"));
    if (!stored.demo || stored.demo.length !== 7) fail("not saved to localStorage: " + JSON.stringify(stored));
    await click(page, "rtClearBtn");
    await click(page, "rtLoadBtn");
    if ((await page.evaluate(() => document.querySelectorAll("#rtSteps > li").length)) !== 7) fail("load from saved failed");
    // play once
    const n0 = await wlen(page);
    await click(page, "rtPlayBtn");
    await startedOk(page, "routine");
    await page.waitForFunction(() => document.getElementById("rtStopBtn").disabled && !document.querySelector("#cmBox_routine.running"), { timeout: 12000 });
    const w = await wafter(page, n0);
    if (!hasW(w, 0x06, 29, 0)) fail("sound step missing");
    if (!hasW(w, 0x84, 0, 255, 0)) fail("chest color step missing");
    if (!hasW(w, 0x8A, 3, 3, 3, 3)) fail("head LED step missing");
    if (!w.some((x) => x.bytes[0] === 0x78 && x.bytes[1] >= 1 && x.bytes[1] <= 0x20)) fail("forward step missing");
    if (!w.some((x) => x.bytes[0] === 0x78 && x.bytes[1] >= 0x21 && x.bytes[1] <= 0x40)) fail("back step missing");
    if (!w.some((x) => x.bytes[0] === 0x78 && x.bytes[2] >= 0x41 && x.bytes[2] <= 0x60)) fail("turn right step missing");
    if (!hasW(w, 0x77)) fail("routine did not end with Stop");
    const iSound = w.findIndex((x) => x.bytes[0] === 0x06 && x.bytes[1] === 29);
    const iFwd = w.findIndex((x) => x.bytes[0] === 0x78 && x.bytes[1] >= 1 && x.bytes[1] <= 0x20);
    if (!(iSound >= 0 && iSound < iFwd)) fail("steps ran out of order");
    // loop, then stop
    const n1 = await wlen(page);
    await click(page, "rtLoopBtn");
    await page.waitForFunction(() => /pass 2/.test(document.getElementById("cmSt_routine").textContent), { timeout: 14000 });
    await click(page, "rtStopBtn");
    await page.waitForTimeout(300);
    const n2 = await wlen(page);
    await page.waitForTimeout(400);
    if ((await wafter(page, n2)).some((x) => x.bytes[0] === 0x78)) fail("routine kept driving after Stop");
    if ((await running(page)).length) fail("routine still running after Stop");
    await noOverlap(page);
  });

  await test("routine record: joystick drives become timed steps; speed cap slider limits drive bands", "success", async (page) => {
    await connectApp(page, 5);
    await click(page, "rtRecBtn");
    if (await btnText(page, "rtRecBtn") !== "Record: ON") fail("record did not turn on");
    await page.evaluate(() => {
      const stick = document.getElementById("stick");
      const r = stick.getBoundingClientRect();
      stick.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1, clientX: r.left + r.width / 2, clientY: r.top + r.height * 0.1 }));
    });
    await page.waitForTimeout(600);
    await page.evaluate(() => document.getElementById("stick").dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1 })));
    await page.waitForTimeout(700);
    await page.evaluate(() => {
      const stick = document.getElementById("stick");
      const r = stick.getBoundingClientRect();
      stick.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1, clientX: r.left + r.width * 0.95, clientY: r.top + r.height / 2 }));
    });
    await page.waitForTimeout(400);
    await page.evaluate(() => document.getElementById("stick").dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1 })));
    await click(page, "rtRecBtn");
    const list = await page.evaluate(() => [...document.querySelectorAll("#rtSteps > li")].map((l) => l.firstChild.textContent.trim()));
    if (!list.some((s) => /^Forward 0\.[4-8]s/.test(s))) fail("recorded forward missing: " + JSON.stringify(list));
    if (!list.some((s) => /^Wait/.test(s))) fail("recorded pause missing: " + JSON.stringify(list));
    if (!list.some((s) => /^Turn right/.test(s))) fail("recorded turn missing: " + JSON.stringify(list));
    // cap: 100% vs 20% max forward band during a gesture drive
    await setSel(page, "cmSpeed", 100);
    await click(page, "cmBtn_gesture");
    await startedOk(page, "gesture");
    let n = await wlen(page);
    await emit(page, [0x0A, 0x0F]);
    await page.waitForFunction((i) => window.__harness.state.writes.slice(i).some((w) => w.bytes[0] === 0x77), n, { timeout: 4000 });
    const fast = maxFwdBand(await wafter(page, n));
    await setSel(page, "cmSpeed", 30);
    if (await text(page, "cmSpeedOut") !== "30%") fail("speed label " + await text(page, "cmSpeedOut"));
    n = await wlen(page);
    await emit(page, [0x0A, 0x0F]);
    await page.waitForFunction((i) => window.__harness.state.writes.slice(i).some((w) => w.bytes[0] === 0x77), n, { timeout: 4000 });
    const slow = maxFwdBand(await wafter(page, n));
    if (!(fast === 0x20 && slow > 0 && slow < fast && slow <= 0x08)) fail("speed cap bands fast=" + fast + " slow=" + slow);
    await click(page, "cmBtn_gesture");
  });

  await test("shy / curious: backs away, inches forward, happy reaction, look-around when idle", "success", async (page) => {
    await connectApp(page, 10);
    const n0 = await wlen(page);
    await click(page, "cmBtn_shy");
    await waitW(page, n0, 0x0C, 0x04);
    // idle: occasional small turn (radar none)
    await page.waitForFunction((i) => window.__harness.state.writes.slice(i).some((w) => w.bytes[0] === 0x78 && w.bytes[1] === 0 && w.bytes[2] > 0), n0, { timeout: 4000 });
    // shy: under 10 cm -> back away quickly
    let n = await wlen(page);
    await emit(page, [0x0C, 0x03]);
    await page.waitForFunction((i) => window.__harness.state.writes.slice(i).some((w) => w.bytes[0] === 0x78 && w.bytes[1] >= 0x21 && w.bytes[1] <= 0x40), n, { timeout: 3000 });
    const fastBack = (await wafter(page, n)).filter((w) => w.bytes[0] === 0x78 && w.bytes[1] >= 0x21).map((w) => w.bytes[1] - 0x20);
    // shy: 10-30 cm -> slower back-up and nervous sound
    n = await wlen(page);
    await emit(page, [0x0C, 0x02]);
    await waitW(page, n, 0x06, 86);
    await page.waitForTimeout(200);
    const slowBack = (await wafter(page, n)).filter((w) => w.bytes[0] === 0x78 && w.bytes[1] >= 0x21).map((w) => w.bytes[1] - 0x20).slice(-3);
    if (!(slowBack.length && Math.max(...slowBack) < Math.max(...fastBack))) fail("10-30 cm back-up not slower: fast=" + fastBack + " slow=" + slowBack);
    // nothing detected -> stop
    n = await wlen(page);
    await emit(page, [0x0C, 0x01]);
    await waitW(page, n, 0x77);
    // switch to curious live
    await setSel(page, "shyKind", "curious");
    n = await wlen(page);
    await emit(page, [0x0C, 0x02]);
    await page.waitForFunction((i) => window.__harness.state.writes.slice(i).some((w) => w.bytes[0] === 0x78 && w.bytes[1] >= 1 && w.bytes[1] <= 0x20 && w.bytes[2] === 0), n, { timeout: 3000 });
    await page.waitForTimeout(500);
    const pulses = await wafter(page, n);
    if (!hasW(pulses, 0x77)) fail("curious inching should pause between pulses");
    n = await wlen(page);
    await emit(page, [0x0C, 0x03]);
    await waitW(page, n, 0x06, 93);
    await waitW(page, n, 0x84, 0, 255, 0);
    await waitW(page, n, 0x8A, 3, 3, 3, 3);
    await waitW(page, n, 0x77);
    if (!/Curious/.test(await text(page, "cmSt_shy"))) fail("status line " + await text(page, "cmSt_shy"));
    await click(page, "cmBtn_shy");
    await noOverlap(page);
  });

  await test("patrol: pattern, radar avoidance (slow + turn away; stop, back, turn), laps and odometer distance", "success", async (page) => {
    await connectApp(page, 10);
    await setSel(page, "patrolPattern", "square");
    const n0 = await wlen(page);
    await click(page, "cmBtn_patrol");
    await waitW(page, n0, 0x0C, 0x04);
    await waitW(page, n0, 0x85);
    await page.waitForFunction((i) => window.__harness.state.writes.slice(i).some((w) => w.bytes[0] === 0x78 && w.bytes[1] >= 1 && w.bytes[1] <= 0x20), n0, { timeout: 3000 });
    await emit(page, [0x85, 0x00, 0x00, 0x00, 0x00], true);
    await emit(page, [0x85, 0x00, 0x00, 0x12, 0xF2], true); // +100 cm
    if (!/100 cm/.test(await text(page, "patrolDist"))) fail("patrol distance: " + await text(page, "patrolDist"));
    const speedsOpen = (await wafter(page, n0)).filter((w) => w.bytes[0] === 0x78 && w.bytes[1] >= 1 && w.bytes[1] <= 0x20).map((w) => w.bytes[1]);
    // 10-30 cm: slow down and turn away
    let n = await wlen(page);
    await emit(page, [0x0C, 0x02]);
    await page.waitForFunction((i) => window.__harness.state.writes.slice(i).some((w) => w.bytes[0] === 0x78 && w.bytes[2] >= 0x41), n, { timeout: 3000 });
    const near = await wafter(page, n);
    const firstFwd = near.find((w) => w.bytes[0] === 0x78 && w.bytes[1] >= 1 && w.bytes[1] <= 0x20);
    if (firstFwd && firstFwd.bytes[1] > Math.max(...speedsOpen)) fail("did not slow down at 10-30 cm");
    await emit(page, [0x0C, 0x01]);
    // under 10 cm: stop, back up, turn
    await page.waitForTimeout(400);
    n = await wlen(page);
    await emit(page, [0x0C, 0x03]);
    await page.waitForFunction((i) => { const w = window.__harness.state.writes.slice(i); const b = w.findIndex((x) => x.bytes[0] === 0x78 && x.bytes[1] >= 0x21 && x.bytes[1] <= 0x40); return b >= 0 && w.slice(b).some((x) => x.bytes[0] === 0x78 && x.bytes[2] >= 0x41); }, n, { timeout: 4000 }).catch(async () => {
      throw new Error("patrol did not back up then turn: " + JSON.stringify((await wafter(page, n)).slice(0, 40).map((w) => w.bytes)));
    });
    if (!hasW(await wafter(page, n), 0x77)) fail("patrol did not stop before backing up");
    await emit(page, [0x0C, 0x01]);
    await page.waitForFunction(() => Number(document.getElementById("patrolLaps").textContent) >= 1, { timeout: 8000 });
    await click(page, "cmBtn_patrol");
    for (const [pat] of [["back_forth"], ["figure8"], ["wander"]]) {
      await setSel(page, "patrolPattern", pat);
      const m = await wlen(page);
      await click(page, "cmBtn_patrol");
      await page.waitForFunction((i) => window.__harness.state.writes.slice(i).some((w) => w.bytes[0] === 0x78), m, { timeout: 3000 });
      await click(page, "cmBtn_patrol");
    }
    await noOverlap(page);
  });

  await test("exclusivity: only one mode runs; starting one stops the others and the joystick loop", "success", async (page) => {
    await connectApp(page, 5);
    // joystick drive in progress
    await page.evaluate(() => {
      const stick = document.getElementById("stick");
      const r = stick.getBoundingClientRect();
      stick.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1, clientX: r.left + r.width / 2, clientY: r.top + r.height * 0.1 }));
    });
    await page.waitForTimeout(200);
    await click(page, "cmBtn_guard");
    await page.waitForFunction(() => document.getElementById("cmBtn_guard").textContent === "Stop");
    await page.waitForTimeout(150);
    let n = await wlen(page);
    await page.waitForTimeout(400);
    if ((await wafter(page, n)).some((w) => w.bytes[0] === 0x78)) fail("joystick drive loop kept running after a custom mode started");
    if ((await running(page)).join() !== "cmBox_guard") fail("running: " + await running(page));
    n = await wlen(page);
    await click(page, "cmBtn_clap");
    await page.waitForFunction(() => document.getElementById("cmBtn_clap").textContent === "Stop");
    await waitW(page, n, 0x1E, 0x01);
    const r = await running(page);
    if (r.join() !== "cmBox_clap") fail("mode exclusivity broken: " + r);
    if (await btnText(page, "cmBtn_guard") !== "Start") fail("guard button still says Stop");
    if (!/Stopped/.test(await text(page, "cmSt_guard"))) fail("guard status after being replaced: " + await text(page, "cmSt_guard"));
    const sw = await wafter(page, n);
    if (!hasW(sw, 0x77) || !hasW(sw, 0x06, 105)) fail("switching modes did not send Stop + stop-sound");
    if (!hasW(sw, 0x1E, 0x01)) fail("clap mode did not enable claps");
    // guard's radar no longer triggers anything
    await emit(page, [0x0C, 0x03]);
    await page.waitForTimeout(300);
    if (await text(page, "guardCount") !== "0") fail("stopped guard still counted");
    // cycle through every other mode quickly
    for (const id of ["gesture", "shy", "patrol"]) {
      await click(page, "cmBtn_" + id);
      await page.waitForFunction((i) => { const c = window.__mipCustomState(); return c.active === i && !c.starting; }, id);
      const rr = await running(page);
      if (rr.length !== 1 || rr[0] !== "cmBox_" + id) fail("exclusivity at " + id + ": " + rr);
    }
    await click(page, "rtPlayBtn");
    await page.waitForFunction(() => /no steps|Nothing to play/i.test(document.getElementById("cmSt_routine").textContent), { timeout: 3000 });
    await page.waitForFunction(() => !document.querySelector(".cm-mode.running"), { timeout: 3000 });
    await noOverlap(page);
  });

  await test("STOP ALL: stops motion, sound and the running mode; works with nothing running", "success", async (page) => {
    await connectApp(page, 5);
    await setSel(page, "rtType", "forward");
    await click(page, "rtAddBtn");
    await click(page, "rtLoopBtn");
    await page.waitForFunction(() => !document.getElementById("rtStopBtn").disabled);
    await page.waitForFunction(() => window.__harness.state.writes.some((w) => w.bytes[0] === 0x78), { timeout: 3000 });
    const n = await wlen(page);
    await click(page, "cmStopAllBtn");
    await waitW(page, n, 0x77);
    await waitW(page, n, 0x06, 105);
    await page.waitForTimeout(100);
    const m = await wlen(page);
    await page.waitForTimeout(500);
    if ((await wafter(page, m)).some((w) => w.bytes[0] === 0x78)) fail("still driving after STOP ALL");
    if ((await running(page)).length) fail("mode still running after STOP ALL");
    if (!/STOP ALL/.test(await text(page, "cmStatus"))) fail("status after STOP ALL: " + await text(page, "cmStatus"));
    const k = await wlen(page);
    await click(page, "cmStopAllBtn");
    await waitW(page, k, 0x77);
    // STOP ALL also ends a recording
    await click(page, "rtRecBtn");
    await click(page, "cmStopAllBtn");
    await page.waitForFunction(() => document.getElementById("rtRecBtn").textContent === "Record: off", { timeout: 2000 });
  });

  await test("pause: disconnect, fall, firmware-mode switch; refuse to start when not upright", "success", async (page) => {
    await connectApp(page, 5);
    // fall
    await click(page, "cmBtn_clap");
    await page.waitForFunction(() => document.getElementById("cmBtn_clap").textContent === "Stop");
    let n = await wlen(page);
    await emit(page, [0x79, 0x60, 0x02]); // upright keeps running
    await page.waitForTimeout(150);
    if ((await running(page)).length !== 1) fail("upright status stopped the mode");
    await emit(page, [0x79, 0x60, 0x00]); // on back
    await page.waitForFunction(() => document.getElementById("cmBtn_clap").textContent === "Start", { timeout: 2000 });
    if (!/fall|upright/i.test(await text(page, "cmSt_clap"))) fail("pause reason missing: " + await text(page, "cmSt_clap"));
    const afterFall = await wafter(page, n);
    if (!hasW(afterFall, 0x77) || !hasW(afterFall, 0x06, 105)) fail("fall pause did not send Stop + stop-sound");
    n = await wlen(page);
    await click(page, "cmBtn_guard");
    await page.waitForTimeout(1200);
    if ((await running(page)).length) fail("mode started while not upright");
    if (!/not upright/.test(await text(page, "cmStatus"))) fail("refusal message: " + await text(page, "cmStatus"));
    if (hasW(await wafter(page, n), 0x0C, 0x04)) fail("sense mode was turned on for a refused start");
    await emit(page, [0x79, 0x60, 0x02]);
    // firmware mode switch
    await click(page, "cmBtn_gesture");
    await page.waitForFunction(() => document.getElementById("cmBtn_gesture").textContent === "Stop");
    n = await wlen(page);
    await page.evaluate(() => { document.getElementById("mode").value = "4"; window.__mipSetGameMode(4); });
    await waitW(page, n, 0x76, 0x04);
    const fw = await wafter(page, n);
    const iStop = fw.findIndex((w) => w.bytes[0] === 0x77);
    const iMode = fw.findIndex((w) => w.bytes[0] === 0x76 && w.bytes[1] === 0x04);
    if (iStop < 0 || iStop > iMode) fail("Stop must precede the firmware mode write: " + JSON.stringify(fw.map((w) => w.bytes)));
    if ((await running(page)).length) fail("mode still running in Dance");
    if (!(await page.evaluate(() => document.getElementById("cmBtn_guard").disabled))) fail("mode buttons should be disabled outside App mode");
    // back to App, start, then disconnect mid-run
    await page.evaluate(() => { document.getElementById("mode").value = "1"; window.__mipSetGameMode(1); });
    await page.waitForFunction(() => !document.getElementById("cmBtn_shy").disabled, { timeout: 8000 });
    await page.waitForTimeout(300);
    await click(page, "cmBtn_shy");
    await page.waitForFunction(() => document.getElementById("cmBtn_shy").textContent === "Stop");
    await page.evaluate(() => { window.__harness.state.refuseConnect = true; window.__harness.fireDisconnect(); });
    await page.waitForFunction(() => document.getElementById("cmBtn_shy").textContent === "Start", { timeout: 2000 });
    if (!/disconnect/i.test(await text(page, "cmSt_shy"))) fail("disconnect reason: " + await text(page, "cmSt_shy"));
    const k = await wlen(page);
    await page.waitForTimeout(600);
    if ((await wafter(page, k)).some((w) => [0x78, 0x77, 0x06].includes(w.bytes[0]))) fail("writes after disconnect: " + JSON.stringify((await wafter(page, k)).map((w) => w.bytes)));
  });

  await test("sensing: modes turn on what they need; stop restores previous sense mode and clap setting; panel locks while running", "success", async (page) => {
    await connectApp(page, 5);
    await page.evaluate(() => { document.getElementById("clapEnable").checked = false; });
    const n0 = await wlen(page);
    await click(page, "cmBtn_clap");
    await waitW(page, n0, 0x1E, 0x01);
    if (!(await page.evaluate(() => document.getElementById("clapEnable").disabled && document.getElementById("senseMode").disabled))) fail("sensor panel toggles should lock while a mode runs");
    const n1 = await wlen(page);
    await click(page, "cmBtn_clap");
    await waitW(page, n1, 0x1E, 0x00); // previous: claps off
    if (await page.evaluate(() => document.getElementById("senseMode").disabled)) fail("sensor panel still locked after stop");
    // claps were on before: stay on after
    await page.evaluate(() => { const c = document.getElementById("clapEnable"); c.checked = true; c.dispatchEvent(new Event("change", { bubbles: true })); });
    const n2 = await wlen(page);
    await click(page, "cmBtn_clap");
    await page.waitForFunction(() => { const c = window.__mipCustomState(); return c.active === "clap" && !c.starting; });
    await click(page, "cmBtn_clap");
    await page.waitForFunction((i) => window.__harness.state.writes.slice(i).some((w) => w.bytes[0] === 0x77), n2, { timeout: 3000 });
    await page.waitForTimeout(300);
    if (hasW(await wafter(page, n2), 0x1E, 0x00)) fail("claps were disabled although they were on before the mode");
  });


  // ---------- v8: real-device failure paths ----------
  const robot = (page, patch) => page.evaluate((p) => { Object.assign(window.__harness.state, p.state || {}); Object.assign(window.__harness.state.robot, p.robot || {}); }, patch);
  const robotState = (page) => page.evaluate(() => JSON.parse(JSON.stringify(window.__harness.state.robot)));

  await test("v8 realistic robot: guard works with ASCII-hex events and slow (90 ms) writes; logs started/sensing/events", "success", async (page) => {
    await robot(page, { state: { robotModel: true, ascii: true, writeDelay: 90 } });
    await connectApp(page, 5);
    await robot(page, {});
    await click(page, "cmBtn_guard");
    await startedOk(page, "guard");
    await page.waitForFunction(() => window.__harness.state.robot.sense === 4, { timeout: 4000 });
    await page.waitForFunction(() => /ARMED/.test(document.getElementById("cmSt_guard").textContent), { timeout: 6000 });
    const delivered = await page.evaluate(() => window.__harness.robotEvent("radar", 3));
    if (!delivered) fail("robot was not in radar mode, so it would never have sent a radar event");
    await page.waitForFunction(() => document.getElementById("guardCount").textContent === "1", { timeout: 4000 });
    await page.waitForTimeout(2600); // the arming timer must have stopped (v7 logged "Guard armed" every second)
    const log = await text(page, "debugLog");
    const armedLines = log.split("\n").filter((l) => /Guard armed/.test(l)).length;
    if (armedLines !== 1) fail("Guard armed logged " + armedLines + " times");
    if (!/RX raw 0x30 0x43 0x30 0x33 => 0x0C 0x03 \[ASCII-hex decoded\]/.test(log)) fail("raw RX bytes of the radar event not logged:\n" + log.slice(0, 2000));
    if (!/RX raw 0x79 .* => 0x79 .* \[binary\]|RX raw 0x37 0x39/.test(log)) fail("status RX raw not logged");
    for (const re of [/Start requested: Guard/, /Mode Guard started\. Sensing requested: radar \(0x0C 0x04\)/, /TX 0x0C 0x04/, /TX 0x0D/, /RX radar\/gesture mode 0x0D 0x04 \(radar\)/, /Radar event Under 10 cm \(mode Guard\)/, /Guard trigger #1/]) {
      if (!re.test(log)) fail("log is missing " + re + "\n" + log.slice(0, 2500));
    }
    await click(page, "cmBtn_guard");
    await noOverlap(page);
  });

  await test("v8 stale state: Start always re-sends 0x0C / 0x1E even if the page thinks sensing is already on", "success", async (page) => {
    await robot(page, { state: { robotModel: true, ascii: true } });
    await connectApp(page, 5);
    await setSel(page, "senseMode", 4);
    await page.evaluate(() => { const c = document.getElementById("clapEnable"); c.checked = true; c.dispatchEvent(new Event("change", { bubbles: true })); });
    await page.waitForFunction(() => window.__harness.state.robot.sense === 4 && window.__harness.state.robot.clap, { timeout: 3000 });
    // the robot silently drops its settings (e.g. an App-mode write or firmware reset)
    await robot(page, { robot: { sense: 0, clap: false } });
    const n = await wlen(page);
    await click(page, "cmBtn_shy");
    await startedOk(page, "shy");
    await waitW(page, n, 0x0C, 0x04);
    if ((await robotState(page)).sense !== 4) fail("robot never got radar mode back");
    await click(page, "cmBtn_shy");
    await page.waitForTimeout(400);
    await robot(page, { robot: { sense: 0, clap: false } });
    const n2 = await wlen(page);
    await click(page, "cmBtn_clap");
    await startedOk(page, "clap");
    await waitW(page, n2, 0x1E, 0x01);
    if (!(await robotState(page)).clap) fail("robot never got clap detection back");
    if (!(await page.evaluate(() => window.__harness.robotEvent("clap", 4)))) fail("clap event could not be delivered");
    await page.waitForFunction(() => /4 claps/.test(document.getElementById("clapLast").textContent), { timeout: 3000 });
    await click(page, "cmBtn_clap");
  });

  await test("v8 verification: robot reply to 0x0D / 0x1F that disagrees triggers one re-send", "success", async (page) => {
    await robot(page, { state: { robotModel: true, ascii: true } });
    await connectApp(page, 5);
    // simulate by making the robot forget sense right after the first 0x0C write
    await page.evaluate(() => {
      const st = window.__harness.state;
      let once = true;
      const t = setInterval(() => { if (once && st.robot.sense === 2) { once = false; st.robot.sense = 0; clearInterval(t); } }, 5);
    });
    await click(page, "cmBtn_gesture");
    await startedOk(page, "gesture");
    await page.waitForFunction(() => /re-sending 0x0C once/.test(document.getElementById("debugLog").textContent), { timeout: 5000 });
    await page.waitForFunction(() => window.__harness.state.robot.sense === 2, { timeout: 4000 });
    await click(page, "cmBtn_gesture");
  });

  await test("v8 orientation gating: unknown or stale never blocks; fresh not-upright is refused visibly; persistent picked-up pauses", "success", async (page) => {
    await connectApp(page, 5);
    // (a) robot does not answer status at all -> unknown -> allowed
    await click(page, "cmBtn_gesture");
    await startedOk(page, "gesture");
    if (!/Orientation unknown or stale/.test(await text(page, "debugLog"))) fail("unknown orientation not logged");
    await click(page, "cmBtn_gesture");
    await page.waitForTimeout(300);
    // (b) an old picked-up reading must not block when the robot now answers "upright"
    await robot(page, { state: { robotModel: true, ascii: true } });
    await emit(page, [0x79, 0x60, 0x03]);
    await page.waitForTimeout(100);
    await click(page, "cmBtn_clap");
    await startedOk(page, "clap");
    // one picked-up reading does not pause; a lasting one does (robot reports picked up)
    await emit(page, [0x79, 0x60, 0x03]);
    await page.waitForTimeout(100);
    if ((await running(page)).length !== 1) fail("one picked-up reading paused the mode");
    await robot(page, { robot: { position: 3 } });
    await page.waitForFunction(() => !document.querySelector(".cm-mode.running"), { timeout: 8000 });
    if (!/fall|upright/i.test(await text(page, "cmSt_clap"))) fail("pause reason " + await text(page, "cmSt_clap"));
    // (c) fresh not-upright reading -> refused, visibly, in the mode's own line, the status line and the log
    await robot(page, { robot: { position: 0 } });
    await click(page, "cmBtn_guard");
    await page.waitForFunction(() => /not upright/.test(document.getElementById("cmSt_guard").textContent), { timeout: 4000 });
    const vis = await page.evaluate(() => ({
      own: document.getElementById("cmSt_guard").textContent, warn: document.getElementById("cmSt_guard").classList.contains("cm-warn"),
      status: document.getElementById("cmStatus").textContent, log: document.getElementById("debugLog").textContent
    }));
    if (!vis.warn || !/not upright/.test(vis.status) || !/NOT started/.test(vis.log)) fail("refusal not visible everywhere: " + JSON.stringify(vis));
    // (d) robot stands up again: next Start works
    await robot(page, { robot: { position: 2 } });
    await click(page, "cmBtn_guard");
    await startedOk(page, "guard");
    await click(page, "cmBtn_guard");
  });

  await test("v8 why-disabled hint: not connected, and App-mode requirement are explained on screen", "success", async (page) => {
    if (!/not connected/i.test(await text(page, "cmHint"))) fail("no reason while disconnected: " + await text(page, "cmHint"));
    await connectApp(page, 5);
    if (await text(page, "cmHint")) fail("hint should be empty when ready: " + await text(page, "cmHint"));
    await page.evaluate(() => { document.getElementById("mode").value = "4"; window.__mipSetGameMode(4); });
    await page.waitForFunction(() => /App/.test(document.getElementById("cmHint").textContent), { timeout: 4000 });
    if (!/Set mode/.test(await text(page, "cmHint"))) fail("firmware-mode reason: " + await text(page, "cmHint"));
  });

  await test("v8 hung GATT write does not stall start, the queue, or sensing", "success", async (page) => {
    await robot(page, { state: { robotModel: true, ascii: true, hangOp: 0x0C, hangNext: 1 } });
    await connectApp(page, 5);
    await click(page, "cmBtn_guard");
    await startedOk(page, "guard"); // the UI must not hang waiting for the stuck write
    await page.waitForFunction(() => /GATT write 0x0C 0x04 timed out/.test(document.getElementById("debugLog").textContent), { timeout: 8000 });
    // the verification read (0x0D) shows the robot never got radar mode, so it is re-sent and works
    await page.waitForFunction(() => window.__harness.state.robot.sense === 4, { timeout: 10000 });
    if (!(await page.evaluate(() => window.__harness.robotEvent("radar", 2)))) fail("radar still not enabled after recovery");
    await click(page, "cmBtn_guard");
  });

  await test("v8 test move: custom drive path reports odometer; says so when the robot does not move; drive log is throttled", "success", async (page) => {
    await robot(page, { state: { robotModel: true, ascii: true } });
    await connectApp(page, 1);
    const n = await wlen(page);
    await click(page, "cmTestMoveBtn");
    await page.waitForFunction(() => /Test move done/.test(document.getElementById("cmTestOut").textContent), { timeout: 10000 }).catch(async (e) => { console.error("DBG", await text(page, "cmTestOut"), (await text(page, "debugLog")).split("\n").slice(0, 25).join("\n")); throw e; });
    const out = await text(page, "cmTestOut");
    if (!/custom drive path works/.test(out)) fail("test move verdict: " + out);
    const w = await wafter(page, n);
    const drive = w.filter((x) => x.bytes[0] === 0x78);
    if (drive.length < 12) fail("expected ~20 drive packets in 1 s, got " + drive.length);
    if (!drive.every((x) => x.bytes[1] >= 0x08 && x.bytes[1] <= 0x20 && x.bytes[2] === 0)) fail("test-move bands " + JSON.stringify(drive.slice(0, 3).map((x) => x.bytes)));
    const span = drive[drive.length - 1].t - drive[0].t;
    if (span < 800 || span > 1600) fail("1 s move lasted " + span + " ms");
    if (cadence(w).worst > 130) fail("cadence " + JSON.stringify(cadence(w)));
    if (!hasW(w.slice(w.indexOf(drive[drive.length - 1])), 0x77)) fail("no Stop after the move");
    const lines = (await text(page, "debugLog")).split("\n").filter((l) => /custom drive/.test(l));
    if (lines.length < 1 || lines.length > 4) fail("drive log lines not throttled: " + lines.length);
    // robot that cannot move at this speed (stall threshold)
    await robot(page, { robot: { minBand: 0x1A } });
    await page.waitForFunction(() => !window.__mipCustomState().active && !document.getElementById("cmTestMoveBtn").disabled);
    await click(page, "cmTestMoveBtn");
    await page.waitForFunction(() => /did NOT move/.test(document.getElementById("cmTestOut").textContent), null, { timeout: 10000 }).catch(async (e) => { console.error("DBG", await text(page, "cmTestOut"), "\n", (await text(page, "debugLog")).split("\n").slice(0, 30).join("\n")); throw e; });
    await page.waitForFunction(() => !window.__mipCustomState().active && !document.getElementById("cmTestMoveBtn").disabled);
    await click(page, "cmTestTurnBtn");
    await page.waitForFunction(() => /Test turn done/.test(document.getElementById("cmTestOut").textContent), { timeout: 10000 });
    const turn = await wafter(page, n);
    if (!turn.some((x) => x.bytes[0] === 0x78 && x.bytes[1] === 0 && x.bytes[2] >= 0x41 && x.bytes[2] <= 0x60)) fail("test turn drive bytes missing");
  });

  await test("v8 time scale cannot leak: outside the harness marker a 1 s move really lasts 1 s, even with scale 0", "success", async (page) => {
    await robot(page, { state: { robotModel: true, ascii: true } });
    await connectApp(page, 1);
    await page.evaluate(() => { window.__MIP_TIME_SCALE = 0; delete window.__MIP_HARNESS_MODE; });
    const n = await wlen(page);
    await click(page, "cmTestMoveBtn");
    await page.waitForFunction(() => /Test move done/.test(document.getElementById("cmTestOut").textContent), { timeout: 10000 });
    const drive = (await wafter(page, n)).filter((x) => x.bytes[0] === 0x78);
    const span = drive[drive.length - 1].t - drive[0].t;
    if (span < 850) fail("move too short (" + span + " ms): time scale leaked into production");
    await page.evaluate(() => { window.__MIP_TIME_SCALE = 25; });
    await page.waitForFunction(() => !window.__mipCustomState().active && !document.getElementById("cmTestMoveBtn").disabled);
    const m = await wlen(page);
    await page.evaluate(() => { document.getElementById("cmTestOut").textContent = ""; });
    await click(page, "cmTestMoveBtn");
    await page.waitForFunction(() => /Test move done/.test(document.getElementById("cmTestOut").textContent) && !window.__mipCustomState().active, { timeout: 10000 });
    const d2 = (await wafter(page, m)).filter((x) => x.bytes[0] === 0x78);
    if (d2[d2.length - 1].t - d2[0].t < 850) fail("scale 25 without the harness marker shortened the move");
  });

  await test("v8 slow writes (150 ms): the queue stays bounded and Stop still follows a move", "success", async (page) => {
    await robot(page, { state: { robotModel: true, ascii: true, writeDelay: 150 } });
    await connectApp(page, 1);
    await page.evaluate(() => { window.__maxQ = 0; window.__qt = setInterval(() => { const q = window.__mipCustomState().queued; if (q > window.__maxQ) window.__maxQ = q; }, 20); });
    const n = await wlen(page);
    await click(page, "cmTestMoveBtn");
    await page.waitForFunction(() => /Test move done/.test(document.getElementById("cmTestOut").textContent), { timeout: 15000 });
    const maxQ = await page.evaluate(() => { clearInterval(window.__qt); return window.__maxQ; });
    if (maxQ > 9) fail("write queue grew to " + maxQ);
    const w = await wafter(page, n);
    if (!w.some((x) => x.bytes[0] === 0x78) || !hasW(w, 0x77)) fail("no drive / stop with slow writes");
    if (!/backed up|custom drive/.test(await text(page, "debugLog"))) fail("no diagnostics for slow writes");
  });

  await test("v8 waiting hint: silent radar/gesture/clap shows a visible hint; events clear it; dead notifications are called out", "success", async (page) => {
    await robot(page, { state: { robotModel: true, ascii: true } });
    await connectApp(page, 5);
    await click(page, "cmBtn_gesture");
    await startedOk(page, "gesture");
    await page.waitForFunction(() => /Waiting for gesture events/.test(document.getElementById("cmHint").textContent), { timeout: 6000 });
    const hint = await text(page, "cmHint");
    if (!/The robot is talking/.test(hint) || !/sense mode 2/.test(hint)) fail("hint lacks robot-state detail: " + hint);
    if (!/HINT: Waiting for gesture/.test(await text(page, "debugLog"))) fail("hint not logged");
    if (!(await page.evaluate(() => window.__harness.robotEvent("gesture", 0x0F)))) fail("gesture not delivered");
    await page.waitForFunction(() => !/Waiting for/.test(document.getElementById("cmHint").textContent), { timeout: 4000 });
    if (!/Gesture event|RX gesture/.test(await text(page, "debugLog"))) fail("gesture event not logged");
    await click(page, "cmBtn_gesture");
    await page.waitForTimeout(400);
    // notifications dead
    await robot(page, { state: { noNotify: true } });
    await click(page, "cmBtn_clap");
    await startedOk(page, "clap");
    await page.waitForFunction(() => /Waiting for clap events/.test(document.getElementById("cmHint").textContent), { timeout: 6000 });
    if (!/No data at all from the robot/.test(await text(page, "cmHint"))) fail("dead-notification hint: " + await text(page, "cmHint"));
    await click(page, "cmBtn_clap");
  });

  await test("v8 routine and patrol move the robot with no sensors at all (movement path)", "success", async (page) => {
    await robot(page, { state: { robotModel: true, ascii: true, noNotify: true } });
    await connectApp(page, 5);
    await setSel(page, "rtType", "forward");
    await click(page, "rtAddBtn");
    await click(page, "rtPlayBtn");
    await page.waitForFunction(() => window.__harness.state.writes.some((w) => w.bytes[0] === 0x78 && w.bytes[1] >= 8), { timeout: 5000 });
    await page.waitForFunction(() => !document.querySelector(".cm-mode.running"), { timeout: 8000 });
    await click(page, "cmBtn_patrol");
    await startedOk(page, "patrol");
    const n = await wlen(page);
    await page.waitForFunction((i) => window.__harness.state.writes.slice(i).filter((w) => w.bytes[0] === 0x78 && w.bytes[1] >= 8).length > 5, n, { timeout: 5000 });
    await click(page, "cmBtn_patrol");
  });

  await browser.close();

  server.close();
  const failed = results.filter((l) => l.startsWith("FAIL"));
  console.log(results.join("\n"));
  if (failed.length) {
    process.exit(1);
  }
  console.log("ok: " + results.length + " harness tests passed");
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
