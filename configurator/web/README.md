# Web configurator

A browser configurator for this repo's firmware (the CMake/protobuf firmware line), branded as the Three
Pieces Configurator by default. It replaces the old v10.5.x Three Pieces Configurator (see `../three-pieces`):
it sets controllers up as the same 17 products, installs the firmware, and edits everything the firmware can
be configured with. It talks to controllers over WebHID (and WebUSB for old-firmware controllers), so it runs
in Chrome or Edge with nothing to install.

## Try it

Run these from the repo root. Use Chrome or Edge; Firefox and Safari don't have WebHID.

### 1. Without a controller

```bash
npm --prefix configurator/web install && npm --prefix configurator/web run dev
```

Open <http://localhost:5173/?demo> and click **Connect controller**. You get a simulated Polybar Mini
(KB2040) with moving inputs, so live view, calibration, LED colours, editing, saving and the firmware update
all work. <http://localhost:5173/?demo=blank> simulates a controller with nothing set up yet.

### 2. Build the firmware into the configurator

"Erase and Configure" and firmware updates use the firmware built from this repo. Build it (needs
`cmake`, `ninja`, `python3` and `arm-none-eabi-gcc`; CMake downloads the Pico SDK):

```bash
git submodule update --init --recursive
```

```bash
cmake -S . -B build-fw -G Ninja -DPICO_BOARD=pico_w_compat && cmake --build build-fw
```

```bash
npm --prefix configurator/web run firmware
```

The last step copies `build-fw/santroller_fota.uf2` (bootloader, firmware and radio firmware) and
`santroller_fota_image.bin` (the OTA image) into `public/firmware/` with a manifest of their version and
flash layout. `pico_w_compat` is the generic RP2040 build every Three Pieces board (Pi Pico / Pico W, KB2040,
USK, handwired) uses.

No toolchain? With Docker, `tools/docker/build.sh` (Linux, macOS, Git Bash) or `tools\docker\build.ps1`
(Windows PowerShell) does all three steps in a container (`tools/docker/Dockerfile`: Ubuntu 24.04 with cmake,
ninja, Arm GCC, python and node). The host needs only Docker. `tools/docker/container-build.sh` copies the
source into a Docker volume, checks the submodules out there with Linux git (so a Windows checkout's CRLF line
endings and missing symlinks don't matter), builds there (fast and incremental even on Windows and macOS
shared folders), and copies `build-fw/` and `public/firmware/` back:

```bash
tools/docker/build.sh firmware
```

```powershell
powershell -ExecutionPolicy Bypass -File tools\docker\build.ps1 firmware
```

`tests` instead of `firmware` runs the firmware's host tests the same way, and no argument does both.

### 3. Set up a controller

Start the dev server (step 1) and open <http://localhost:5173>.

- **A controller on the old firmware, or a blank board:** under **Set up a controller**, pick the
  **Device type** and **Device variant**, then **Erase and Configure**. The tool puts an old-firmware
  controller into update mode (or you hold BOOT while plugging it in), then writes one UF2 holding the
  firmware *and* the product's settings onto the `RPI-RP2` drive (Chrome asks you to pick the drive; if it
  can't, the file is downloaded for you to copy).
- **A controller on this firmware:** **Connect controller**, then use the tabs below.

On Linux the browser needs permission to open the controller. Install these udev rules once, then replug it:

```bash
printf '%s\n' 'SUBSYSTEM=="hidraw", ATTRS{idVendor}=="1209", TAG+="uaccess"' 'SUBSYSTEM=="usb", ATTRS{idVendor}=="1209", TAG+="uaccess"' 'SUBSYSTEM=="usb", ATTRS{idVendor}=="2e8a", TAG+="uaccess"' | sudo tee /etc/udev/rules.d/69-santroller-web.rules
```

```bash
sudo udevadm control --reload-rules && sudo udevadm trigger
```

### 4. Package it as a Windows app (optional)

```bash
npm --prefix configurator/web run package:windows
```

Writes `release/Three Pieces Configurator.exe`: Node, `desktop/launcher.cjs` (a small web server on 127.0.0.1)
and the built app with its firmware, as a Node single executable application (`scripts/package-desktop.mjs`).
Double-clicking it serves the app and opens it in Edge or Chrome as an app window (WebHID needs Chromium; Edge
is on every Windows 10/11 PC). Keep its console window open while using it: it shows the configurator's log, which
also goes to a log file next to the exe (see *Debug logging*). Options: `--log <level>`, `--log-file <path>`,
`--port <n>`, `--no-open`, `--verbose` (log every request).

- **The firmware is embedded when you package**, from `public/firmware/` (filled by step 2). Build the firmware
  first, then package; the packager prints which firmware it bundled, or warns that there is none. The exe never
  reads firmware from disk: it's self-contained and runs from anywhere. Rebuild the firmware, then package
  again, to ship a newer one.
- It builds on Windows with the installed Node, or on Linux and macOS by downloading the same version's official
  `node.exe` from nodejs.org (checked against its SHASUMS256.txt) into `.cache/`.
- `npm run package:desktop -- host` builds one for the current OS instead, to test the packaging.
- It isn't code signed (node.exe's signature is removed, since adding the app would break it), so SmartScreen
  may warn: More info → Run anyway.

### 5. Package it for macOS and Linux (optional, for advanced users)

```bash
npm --prefix configurator/web run package:unix
```

Writes `release/three-pieces-configurator-<version>-unix.tar.gz` (about 1.5 MB, `scripts/package-unix.mjs`): the
built app with its firmware, the launcher as one script, and `run.sh`. It runs with the **Node.js already
installed** on the computer (20 or newer), so nothing is compiled or code signed, and one archive works on Intel
and Apple Silicon Macs and on any Linux. Build the firmware first, as for the exe.

On the Mac or Linux computer:

```bash
tar -xzf three-pieces-configurator-<version>-unix.tar.gz
```

```bash
./three-pieces-configurator-<version>/run.sh
```

- It opens Chrome, Edge, Brave, Chromium, Vivaldi or Arc as an app window, or the default browser with a warning
  (Safari and Firefox can't talk to USB controllers). It takes the same options as the exe (`--log trace`,
  `--no-open`, `--port`, `--no-send-logs`, `--no-usb-scan`).
- The log goes to the terminal and to `<Tool Name>.log` in the unpacked folder, and to support like the exe's
  (a log destination in `.env.local` goes into the archive's `manifest.json`, readable by anyone with it).
- It lists the computer's USB devices like the exe: from `/sys/bus/usb/devices` on Linux and `system_profiler`
  on macOS.
- Linux still needs the udev rules from step 3.

## What it does

Like the old branded tool, customers see a simple view; the **Advanced** switch shows everything else.

| Tab | What you can do |
| --- | --- |
| **Controller** | Name, board, firmware and profiles. **Product**: Device type / Device variant, **Reset to factory** (or set up a blank controller), **Erase and Configure**. **Rename**: one name for USB *and* Bluetooth, with colour and number tags for telling identical controllers apart ("Polybar Micro - USK - Red 2") (sets `deviceName` and the profile names, since a profile's own name overrides it on both), plus the USB manufacturer. |
| **Live view** | A drawing of the controller that lights up as you use it: frets, strum, whammy and tilt, pads, sticks and triggers move with the firmware's live values. Drawings for gamepads (and fight sticks, flight sticks, wheels), 5-fret Guitar Hero / Rock Band guitars, the 6-fret Guitar Hero Live guitar, Guitar Hero and Rock Band drums and the DJ Hero turntable; every other type gets a generic one built from its bindings, and bindings a drawing has no part for show as extra tiles. Parts with no binding are faded. Beside it: every binding's raw and calibrated value, details of the part you click (input, calibration or debounce, LED, config), an event log, and **What the PC receives**, the controller as the computer sees it through the browser's Gamepad API (in modes the PC sees as a gamepad). |
| **Buttons** | Every binding with its live state (buttons light up, axes show a bar and the raw value), button legends for Xbox / PlayStation / Switch, debounce, axis calibration with "set from current" for minimum, maximum and center, deadzone and invert. Advanced: change any binding's input and output (every input and output type the firmware has), **Detect pin** (press the button to find its GPIO), add and remove bindings. |
| **LEDs** | Released / pressed colours and brightness for each button's LED. Advanced: every LED type and mapping (patterns, player, rumble, stage kit, status, displays...), add and remove. |
| **Profiles** (Advanced) | Every profile option, the rules for when each runs (USB console types, Bluetooth, button held at plug-in, USB host devices...), order, duplicate, add and delete. |
| **Devices** (Advanced) | Everything attached to the board: LED strips, accelerometers, Wii / PS2 / SNES / N64 / USB host / MIDI inputs, Bluetooth, displays, multiplexers, peripherals and so on. |
| **Settings** | Controller-wide settings (sleep, peripheral boot, Xbox One adapter...). Advanced: seller branding and labels. |
| **Firmware** | Compare with the bundled firmware and **Update firmware** over USB (verified OTA, settings kept), or reinstall from a UF2 with the current settings put back. Restart, UF2 update mode, disconnect. |
| **Backup** | Download / restore the settings as a file. Advanced: the config as JSON. |

Edits collect until **Save to controller** (or **Discard**), like the old tool's Write button. Profiles,
devices, settings and the binding / LED editors are generated from the firmware's own `.proto` files
(`src/ui/schema-form.ts`), with the `.proto` comments as help, so every setting the firmware has can be
edited and new firmware settings show up without changes here.

## The Three Pieces products

`branding/three-pieces/presets/` holds the 17 products of the old Three Pieces Configurator, converted for
this firmware by `src/legacy.ts` (`npm run presets` regenerates them; `legacy/conversion-notes.md` lists
anything not converted, currently nothing). Pins, LEDs and their colours, thresholds, combos, the
accelerometer and the Polypedal's USB host passthrough carry over. The old "Fortnite Festival" mode button
(hold it at plug-in) now picks a Rock Band guitar profile, which Festival supports natively. Each product's
USB name is its product name, as in the old firmware.

`legacy/products.json` is each product's old config, decoded with the old configurator's own deserializer:
`../three-pieces/branding.py unpack` the original binary, run `../three-pieces/legacy-dump` on the
`*.config.pb` files, then `legacy-dump/make_products.py`.

## How it fits the firmware

- `src/proto.ts` parses `../../proto/*.proto`, so the schema is always the repo's.
- `src/client.ts`: the HID config protocol from `src/emulation/usb/hid_config_device.cpp` and
  `src/config/config_storage.cpp` (ConfigInfo, chunked reads and uploads, save, keepalives, live events
  after SetProfileCommand, pin detection).
- `src/flash.ts`: OTA updates (`ReportIdUpdateFirmware` / `ReportIdUploadFirmware`, 4096 byte blocks, the
  SHA-256 trailer pico_fota_bootloader checks), the old firmware's bootloader jump over WebUSB, writing UF2s to
  the BOOTSEL drive.
- `src/uf2-config.ts`: adds a config to a firmware UF2, laid out like `ConfigStorage` (data before a 24 byte
  footer in the last 32 KB of the build's flash layout).
- `src/config-codec.ts`: re-encodes edited configs, keeping seller branding last with its `BrandingSummary`.
  A config with fields this schema doesn't know is shown read-only, so nothing is dropped.

## Debug logging

Everything the configurator does is logged (`src/log.ts`): connecting, firmware and board, the config
read / upload / save with sizes, CRCs and timings, commands, keepalive failures, live inputs, pin detection,
OTA blocks and retries, the old firmware's update-mode request, writing to the UF2 drive, every edit / save /
preset / rename, and any error with its stack. To look at it:

- **In the app:** the **Debug log** panel on the Backup tab (or at the bottom of the start page before
  connecting) shows it live. **Download log** saves it with a header (browser, page, controller, firmware) to
  attach to a bug report; **Copy** and **Clear** too.
- **In the browser console** (F12): messages at the chosen level and up.
- **Choosing the detail:** the panel's **Detail** setting, or `?log=trace|debug|info|warn|error` in the URL
  (`?debug` is `?log=debug`), remembered between visits. **Trace** adds every USB report with its bytes in hex;
  the app keeps the last 5000 messages.

```text
http://localhost:5173/?log=trace
```

- **In the Windows app:** the page sends its log to the exe (`POST /__log`, only from the app's own page), which
  prints it in its console window and appends it, with its own server messages, to `<Tool Name>.log` next to the
  exe (or in `%TEMP%`; `--log-file <path>` to choose). The file always gets debug and up. `--log <level>` sets
  what the console shows and opens the page at that level, so it doesn't depend on which port the app got:
  `"Three Pieces Configurator.exe" --log trace` logs every USB report to both. The log file keeps one previous
  copy (`.log.old`) once it passes 10 MB.

### Sending the log to support (OpenObserve)

The exe and the dev / preview servers can send the log straight to an OpenObserve ingest endpoint, so people
don't have to find and send the log file (`desktop/remote-log.cjs`).

- **What happens:** each run gets a random **support code** (for example `0BD9532F`). The exe's console window, the
  start page and the Debug log panel show it. Everything that goes to the log file is sent in batches to
  `<O2_URL>/api/<O2_ORG>/<O2_STREAM>/_json`, each record tagged with `session` = that code, plus `level`,
  `scope`, `message`, `data`, `source` (`page` or `server`), `app`, `version` and `os`. In OpenObserve, search the
  stream for `session='0BD9532F'`. While sending is on, the page logs everything (trace, every USB report).
- **Every USB device:** the exe and the Mac / Linux archive also log each USB device and interface the computer sees when it starts,
  and each one plugged in, removed or changing driver while it runs (VID:PID, name, class, driver, problem
  code; the RPI-RP2 update drive is marked), from PowerShell on Windows, `/sys/bus/usb` on Linux and
  `system_profiler` on macOS. It shows whether a controller or its update drive reached the computer at all, and
  which driver its interfaces got. `--no-usb-scan` turns it off (`desktop/usb-inventory.cjs`).
- **Old firmware hints:** a controller on the old Santroller firmware (`1209:2882`) carries its mode in its
  serial number (the third-from-last character, as the old configurator reads it). The start page then says what
  to do: in Festival (keyboard) or another console mode it has no config interface, so it has to be replugged
  without holding buttons (holding the orange fret starts Festival mode on Three Pieces controllers) or put in
  update mode with BOOT. In Windows or Universal mode it can be switched from Erase and Configure. An RP2040
  update drive appearing gets a hint too. Desktop app and Mac / Linux archive only.
- **How the browser sees a device:** a page can't list USB devices (it only sees ones picked for it, which it
  logs at start). **Pick any USB device** and **Pick any HID device** in the Debug log panel open an unfiltered
  picker and log the chosen device's details, or that nothing was picked. For USB they also try to open it and
  each interface, showing whether Windows lets the browser use it. Compare with the exe's list in the same
  session.
- **Privacy:** the user's home folder becomes `%USERPROFILE%` and their user name becomes `<user>` before anything
  is sent. **Stop sending** (start page or Debug log panel) turns it off for the run, and `--no-send-logs`
  starts the exe with it off.
- **Failures:** sending never blocks the app. It retries with backoff, and stops after 8 failures in a row; the
  log file is unaffected.
- **Setting the destination:** put it in `configurator/web/.env.local` (gitignored; the environment overrides
  it):

  ```text
  O2_URL=https://o2-ingest.example.com
  O2_ORG=default
  O2_STREAM=configurator
  O2_HEADERS=CF-Access-Client-Id=<id>,CF-Access-Client-Secret=<secret>
  ```

  `O2_HEADERS` takes extra request headers in the `Name=value,Name=value` form (here a Cloudflare Access service
  token). For an OpenObserve instance without a gateway, use `O2_USER` and `O2_TOKEN` (basic auth) instead.
  Without `O2_URL`, nothing is sent.
- **The exe:** `npm run package:windows` embeds the destination and its credentials in the exe, and prints
  whether log upload is on. Never in the repo: only in the exe. **Anyone with the exe can extract them**, so use a
  credential that can only ingest, and revoke it when you stop handing that exe out.
- **The web version:** `npm run dev` and `npm run preview` send it through the Vite server (it prints
  `[log upload] on: session ...`). A static build (`npm run build`, served from a plain web host) can't: browsers
  have to post to the gateway themselves, and Cloudflare Access refuses their CORS preflight. To support that,
  the Access application must let OPTIONS requests through and the endpoint must send CORS headers.

## Tests

```bash
npm --prefix configurator/web test
```

- Upload framing and CRC byte-for-byte against the official tool's fixtures (`tests/host/config/fixtures`).
- Rename, read → write → save against `src/fake-device.ts` (which follows the firmware's storage, update and
  event handling).
- OTA uploads, UF2 parsing, config-in-UF2; with the firmware built (`npm run firmware`), the real OTA image
  and UF2 too.

The presets are also loaded by the firmware's own `ConfigStorage` and `ConfigLoader` in the host tests
(`tests/host/config/three_pieces_presets_test.cpp`, fixtures written by `npm run presets`):

```bash
cmake -S tests/host -B build-tests -G Ninja && cmake --build build-tests --target config_tests && ./build-tests/config_tests
```

Or in Docker: `tools/docker/build.sh tests`.

## Branding

`VITE_BRANDING=<folder> npm run build` picks a folder in `branding/` (default `three-pieces`): `branding.json`
(tool name, vendor, colours, product names), a logo and icon, and `presets/`. A controller's own seller
branding (`GuiConfig.seller`) is shown too.

## Not done yet

- Not tried on real hardware yet: everything was checked against the firmware's code, its host tests and
  the simulated controller.
- Configuring over Bluetooth (BLE). USB only.
- Radio firmware and secondary Pico updates (`FirmwareUpdate.radioFirmware` / `deviceId`).
- RP2350 boards need a `pico2_w_compat` build added with `npm run firmware <build dir>`.
