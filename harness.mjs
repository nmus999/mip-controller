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
    failWriteAppOnce: false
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
      state.inflight++;
      state.maxInflight = Math.max(state.maxInflight, state.inflight);
      if (state.inflight > 1) state.overlapErrors++;
      await new Promise((r) => setTimeout(r, 20));
      state.writes.push({ kind, bytes });
      state.inflight--;
    }
    writeValue(buf) { return this._write(buf, "writeValue"); }
    writeValueWithoutResponse(buf) { return this._write(buf, "writeValueWithoutResponse"); }
    addEventListener(type, fn) {
      (this._listeners || (this._listeners = [])).push({ type, fn });
    }
    emitNotify(bytes, ascii) {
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
    emitNotify(bytes, ascii) { notifyChar.emitNotify(bytes, ascii); }
  };
};

async function withPage(browser, url, mode, fn) {
  const page = await browser.newPage();
  page.on("pageerror", (err) => console.error("pageerror", err));
  await page.addInitScript((m) => { window.__MIP_HARNESS_MODE = m; }, mode);
  await page.addInitScript(mockSource);
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => document.getElementById("debugLog") && /Page ready v6/.test(document.getElementById("debugLog").textContent || ""));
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
    if (info.ver !== "v6" || info.app !== "v6") fail("version badge/protocol is " + info.ver + "/" + info.app);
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
