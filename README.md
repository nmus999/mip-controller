# CoderMIP Web Bluetooth Controller

A single-page controller for Nathan’s WowWee CoderMIP (same BLE protocol as the original MiP). Open it in Chrome on a computer, or in the Bluefy browser on iPhone. Safari cannot talk to the robot.

This is an unofficial page. It is not affiliated with WowWee.

Live page: <https://nmus999.github.io/mip-controller/>  
Current app version: **v8**. Cache-bust: <https://nmus999.github.io/mip-controller/?v=8>

## v8 notes: custom modes that report what they are doing

v7 modes could look armed while nothing happened. v8 fixes and diagnoses that:

- **Guard re-arm bug**: the arming timer was never cleared, so "Guard armed" was logged every second. It is now cleared; it logs once.
- **Every notification is logged with raw bytes**: `RX raw <bytes> => <parsed> [ASCII-hex decoded|binary]` (weight replies are throttled).
- **Sensing setup is always re-sent on Start** (0x0C or 0x1E), then verified with 0x0D / 0x1F; one automatic re-send on mismatch. The log shows `Mode X started. Sensing requested: radar (0x0C 0x04)`.
- **GATT writes time out after 4 s** and the setup writes no longer block Start, so a stuck write cannot lock the mode. A start lock stuck for over 4 s is cleared.
- **Orientation**: unknown or stale (over 10 s) readings never block Start. Only a fresh not-upright reading refuses it. Lying-down positions pause a running mode at once; picked up / hand stand need two readings at least 1 s apart.
- **Visible refusals**: every refusal appears in the mode's own line (warning colour), in the status line and in the log. A hint under the Custom modes title says why Start is disabled.
- **Waiting hint**: if no radar / gesture / clap event arrives for 5 s, a hint and log line say so.
- **Test move / Test turn buttons** drive 1 s forward or about 90° through the custom-mode path and compare the odometer before and after.
- **Speed floor**: drive bands never go below 0x08 and the speed slider minimum is 30%, since slow bands stall on a weak battery.
- **Test-only time scale** (`__MIP_TIME_SCALE`) is honoured only when `window.__MIP_HARNESS_MODE` is set, so it cannot leak into production.
- Weight polling pauses while a custom mode runs.
- `harness.mjs` has a realistic mock robot (ASCII-hex notifications, slow and hung writes, sensing that only works if enabled). `ONLY=<regex> node harness.mjs` runs a subset.

## v7 notes: custom modes

A **Custom modes** card sits above the sensor panel (the debug log stays at the bottom). Every mode runs on the page, only while connected in App mode (`0x76 0x01`), through the existing serialized write queue. Only one runs at a time; starting one stops the others and the joystick loop and turns on the sensing it needs (`0x0C` radar/gesture, `0x1E` claps). Stopping a mode sends Stop `0x77`, stop-sound `0x06 0x69`, and restores the previous sense / clap setting. Modes pause on disconnect, a fall (status `0x79` position not upright), or a switch to a firmware game mode. **STOP ALL** always sends `0x77` and stop-sound, stops any mode and any recording.

- Movement is `0x78` re-sent every 50 ms while moving, then `0x77`. Custom-mode speed is capped by a **Max speed** slider (default 50%, never the “crazy” bands). Turns are timed (`0x78` spin), so they are approximate: tune **Turn calibration** (ms per 90° at 50% speed) on your floor. Status polling is raised to every 2 s while a mode runs so a fall is noticed.
- **Guard**: radar on, 5 s arming countdown, then within 30 cm (or only under 10 cm) it flashes the chest red (`0x89`), plays an alarm sound, optionally backs up or turns ~90°, logs each trigger with a timestamp and count, and has a cooldown (3–20 s).
- **Clap commands**: enables claps; 2/3/4/5 claps each run a chosen action (defaults spin, short dance, forward ~1 s, stop). Shows the last clap count and action.
- **Gesture driving**: gesture mode; left/right swipe turn ~90°, forward/back drive ~1 s, hold stops, center sweeps spin.
- **Routine builder**: steps for forward/back (seconds), turn left/right (degrees), spin, sound, chest color, head LEDs, wait. Add / remove / reorder, Play, Loop, Stop. **Record** turns joystick drives into timed steps (played back at the custom-mode speed cap). Save by name in localStorage; export / import as JSON text.
- **Shy / curious**: Shy backs away (fast under 10 cm, slow with a nervous sound at 10–30 cm, never longer than 3 s). Curious inches forward at 10–30 cm and does a happy sound, green chest and head-LED blink under 10 cm. With nothing in range it idles with an occasional small look-around turn.
- **Patrol**: back-and-forth, square, figure 8 or random wander at slow/medium/fast (fractions of the max speed). At 10–30 cm it slows and turns away; under 10 cm it stops, backs up and turns. Shows laps (legs for wander) and odometer distance.
- Limits: radar looks forward only and gives no bearing, MiP has no rear sensors, turn angles and distances are timed estimates, and radar responses only arrive when the reading changes.

## v6 notes

- Live sensor panel sits above the debug log (the log stays at the bottom).
- Radar / gesture toggle uses official Set Gesture Radar Mode `0x0C` with `0x00` off, `0x02` gesture, `0x04` radar. Radar responses `0x0C` (`0x01` none, `0x02` 10–30 cm, `0x03` under 10 cm) show as a large colored indicator. Gesture events `0x0A` (left, right, sweep left/right, hold, forward, back) show with a timestamp. Setting App mode cancels gesture/radar, so the page re-sends the last non-off choice after it sets App. Both default to off in App mode.
- Outbound `0x0C 0x02` (set gesture) and inbound `0x0C 0x02` (radar mid-range) share a byte. Mid-range is shown only while the page is in Radar mode (`0x04`); `0x01` and `0x03` are always treated as radar range.
- Weight is polled with `0x81` about once a second while connected in App mode. The byte is signed degrees (`0xD3..0xFF` = −45..−1° front, `0x00..0x2D` = 0..+45° back).
- Odometer Read (`0x85`, 4-byte big-endian / 48.5 = cm) and Reset (`0x86`, confirm dialog).
- Orientation and battery come from status `0x79`, requested about every 5 seconds in App mode, and unsolicited updates are shown on the panel.
- Clap counts `0x1D` and shakes `0x1A` appear in a short event list. Enable claps (`0x1E 0x01`) because clap detect is disabled after an app connect.
- On connect the page also reads software `0x14` and hardware `0x19` for a small Robot info line.
- All of this polling goes through the existing serialized write queue, pauses in non-App modes and while disconnected, and stays light beside the 50 ms drive loop. Unknown notify payloads are logged as raw RX bytes.

## v5 notes

- Official Set Game Mode is **0x76 plus one byte**: 0x01 App, 0x02 Cage, 0x03 Tracking, 0x04 Dance, 0x05 Default, 0x06 Stack, 0x07 Trick, 0x08 Roam. The page logs the exact bytes it sends. Invalid values are refused.
- In Dance and other non-App modes the drive loop and status polling stop. The joystick is disabled. Nothing is written in the background.
- Switching back to App first checks `gatt.connected`. If the link dropped (which can happen during Dance, or when leaving Dance), it reconnects with a 6 s timeout, then sends Stop (`0x77`), stop-sound (`0x06` `0x69`), and App mode (`0x76` `0x01`), retrying the App write once on failure.
- A fresh Connect still sends App mode. A reconnect after you deliberately chose Dance (etc.) does **not** automatically force App mode; use Set mode.
- `device.gatt.connect()` on the reuse/auto-retry path has a 6 second timeout. On timeout the page calls `disconnect()`, clears the connecting guard, and shows a large **Tap to reconnect** button that opens the Bluetooth picker (a user gesture is required).
- Each disconnect log includes the last command sent and the time since connect. Each status reading logs battery voltage (and a note if it is below the official 4.0 V floor).

## v4 notes

- Debug log is at the **bottom** of the page. The version badge stays next to the status line at the top.
- Connect errors are logged in full (`typeof`, `String(e)`, `name`, `message`, `code`, own properties). Bluefy sometimes rejects `requestDevice` with a bare number such as `2` instead of an Error; the status line now shows a readable hint instead of “Connect failed: 2”.
- Startup log reports whether `navigator.bluetooth` exists, `getAvailability()` when the browser supports it, and the userAgent.
- If a device was already chosen, Connect / Reconnect calls `device.gatt.connect()` before opening the picker again. Unexpected disconnects stop the drive loop, offer a one-tap Reconnect button, and auto-retry up to twice with backoff.
- GATT writes are queued so they never overlap. The 50 ms drive loop prefers `writeValueWithoutResponse` when the characteristic allows it.
- After a filtered `requestDevice` failure that was not a user cancel, the page suggests **Browse all devices**. Both connect modes request optional services FFE5 and FFE0.
- Tests: `node check.mjs` (protocol + error mapping) and `node harness.mjs` (headless Chrome with a mocked `navigator.bluetooth`).


## Files

- `index.html` — the whole app (inline CSS and JavaScript, no build step)
- `check.mjs` — syntax and protocol-encoding checks (no robot required)

Source on the box: `/workspace/mip-controller/`
Copy on the Mac mini: `~/mip-controller/index.html`

## Open it on the Mac mini (Chrome)

Web Bluetooth will not run from a `file://` URL. It will run from `http://localhost`.

1. Power on the CoderMIP and set it upright on a clear floor.
2. In Terminal:

   ```bash
   cd ~/mip-controller
   python3 -m http.server 8000
   ```

3. Open [http://localhost:8000](http://localhost:8000) in Google Chrome (not Safari).
4. Click **Connect**. Pick the robot (often named like `WowWee-MiP-#####`). If it does not appear, click **Browse all devices** and select it there.
5. When the status reads Connected, the chest LED and a status request should follow. Try **Read status**, then a short joystick nudge, then **Stop**.

Leave the Terminal window open while you use the page. Stop the server with Ctrl+C when you are done.

## Open it on iPhone (Bluefy)

Safari, and Chrome on iOS, do not support Web Bluetooth. Use the free [Bluefy](https://apps.apple.com/app/bluefy-web-ble-browser/id1492822055) browser.

Bluefy also requires a **secure context**: HTTPS, or localhost. A plain `http://<Mac-LAN-IP>:8000` page usually will **not** be allowed to use Bluetooth.

This copy is only on the Mac right now. GitHub is not signed in on the box, and nothing was published under Nathan’s name. To use the phone, host the same `index.html` on HTTPS first. Options, if Nathan approves one:

- Sign in to GitHub (`gh auth login`) and put the file on GitHub Pages (the URL would be under that GitHub account).
- Drag `index.html` onto a static host such as Netlify Drop, Cloudflare Pages, or tiiny.host (some of these now require an account).
- A temporary HTTPS tunnel to the Mac’s local server (ngrok, Cloudflare Tunnel, and similar; usually needs an account).

Once there is an `https://…` URL, open it in Bluefy, allow Bluetooth, then Connect as above. Keep Bluefy in the foreground while driving.

## What the controls do

| Control | Protocol command | Notes |
| --- | --- | --- |
| Joystick / WASD / arrows | Continuous Drive `0x78` every 50 ms | Release or Space / Stop sends Stop `0x77` |
| Crazy drive | Same `0x78`, crazy speed bands `0x81–0xFF` | Off by default. Documented in the official table |
| Stop | `0x77` | Also sent when the stick is released |
| Get up | `0x23`, `0x02` | Tries front or back if the angle is right |
| Fall over (back) | Set Position `0x08`, `0x00` | Tips the robot onto its back |
| Read status | `0x79` (plus volume, mode, firmware) | Battery is mapped from `0x4D` = 4.0 V to `0x7C` = 6.4 V |
| Chest color / off | Set Chest LED `0x84` | RGB 0–255 |
| Flash chest | Flash Chest LED `0x89` | 200 ms on / 200 ms off |
| Head / eye LEDs | Set Head LED `0x8A` | 0=off, 1=on, 2=slow blink, 3=fast blink for four lights |
| Volume slider | Set Volume `0x15`, 0–7 | Official docs: saved across power-off |
| Play / stop sound | Play Sound `0x06` | Indexes 1–106; **105 stops playback** |
| Game mode | Set Game Mode `0x76` | Switch back to **App** (`0x01`) before driving |
| Sleep | `0xFA` | Asks first. Powers down Bluetooth until you wake the robot |
| Radar / gesture toggle | Set Gesture Radar Mode `0x0C` | `0x00` off, `0x02` gesture, `0x04` radar. App mode clears this, then the page re-sends it |
| Weight / tilt | Get Weight `0x81` | Polled ~1 s in App mode; signed degrees |
| Odometer | Read `0x85` / Reset `0x86` | 4-byte big-endian / 48.5 = cm. Reset asks first |
| Enable claps | `0x1E` | Needed after an app connect; events arrive as `0x1D` / shake `0x1A` |

On connect the page sets **App** mode (`0x76 0x01`) so gesture/radar mode does not fight the joystick, then requests status, volume, mode, firmware, hardware, and the chest LED color. If you had radar, gesture, or clap-detect enabled, those are re-sent after App because the robot clears them.

## Protocol sources (verified, not invented)

UUIDs and connection notes, from [WowWeeLabs/MiP-BLE-Protocol README](https://github.com/WowWeeLabs/MiP-BLE-Protocol):

- Send Data Service `0xFFE5`, write characteristic `0xFFE9`
- Receive Data Service `0xFFE0`, notify characteristic `0xFFE4`
- Those services appear **only after you connect**. Advertising may show `0xFFF0` / `0xFFB0`, which the README says to ignore for communication.
- Product ID in manufacturer data is `5`. Default name in WowWee’s Windows SDK and in [vlimit/mip](https://github.com/vlimit/mip): `WowWee-MiP-xxxxx`.
- Outbound commands are raw bytes. Inbound notifications are an ASCII hex string (example in the README: send `0x14`, receive ASCII `140E021B07`). The page also accepts raw binary if the payload is not ASCII hex, which some ports report.

Command bytes and payload layouts: [MiP-Protocol.md](https://github.com/WowWeeLabs/MiP-BLE-Protocol/blob/master/MiP-Protocol.md)

Cross-checks (same UUIDs / opcodes, used only to confirm encoding, not as a substitute for the official table):

- [adamgreen/MiP](https://github.com/adamgreen/MiP) — `ffe0`/`ffe4`, `ffe5`/`ffe9`
- [arnaud-ramey/libmip](https://github.com/arnaud-ramey/libmip) — Continuous Drive `0x78` bands, including `0x00` = no motion on an axis
- Official iOS SDK [`MipCommandValues.h`](https://github.com/WowWeeLabs/MiP-iOS-SDK/blob/master/WowWeeMiPSDK.framework/Headers/MipCommandValues.h) — sound index names 1–106, and confirmation that `0x08` is “fall over”

The CoderMIP advertising name was not independently documented in those sources. If it is not `WowWee-MiP-…` or `Coder…`, use **Browse all devices**.

## What was tested, and what was not

Tested on the box, without a robot:

- JavaScript syntax (`node --check`)
- Drive-byte encoding against the official `0x78` ranges
- Notification parsing (ASCII hex and raw binary)
- Battery voltage mapping
- The HTML loads as a document with the expected controls
- Sensor decoding (weight degrees, odometer cm, ASCII-hex and raw notifies)
- Headless Chrome harness with mocked FFE4 notifications, including start/stop, exclusivity, STOP ALL and pause rules for each custom mode

Not tested, because there is no robot on this machine:

- Actual BLE connect / write / notify against a CoderMIP
- Bluefy on iPhone
- Whether this CoderMIP’s firmware sends ASCII hex or raw notifications
- Fit of “Crazy drive,” fall-over, get-up, and game modes on this hardware

**First things for Nathan to try:** Connect, confirm the name in the status line, tap **Read status** (battery and position should appear if notifications work), set the chest LED to a new color, play a short sound (try 29, “Go”), then a gentle joystick move and **Stop**. If the robot ignores the stick, set Game mode back to **App**. If status stays blank but motion works, writes are fine and only notifications need a look.

## Hosting note

`gh` on the box is not logged in, so this was not published to GitHub Pages. No other public HTTPS host was used.
