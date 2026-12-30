# The Santroller Platform
The Santroller platform provides the ability to program micro controllers that emulate various rhythm game controllers for computers and various consoles. This is done using the Santroller Configurator, which can program various microcontrollers to emulate different controllers.

Documentation can be found at https://santroller.tangentmc.net/

## Flashing a controller with the web configurator

The web configurator (in `configurator/web`, branded as the Three Pieces Configurator) installs firmware
onto controllers, but it doesn't include any. **You have to build the firmware first.** The build puts the
firmware files into the configurator, and the configurator then flashes them onto the controller. If you
skip step 1, **Erase and Configure** and **Update firmware** stop with "No firmware is bundled".

Run these from the repo root.

### Step 1: build the firmware (once per firmware version)

This needs only Docker (Docker Desktop on Windows and macOS); you don't need a local toolchain or anything else.

On Linux, macOS, or Windows with Git Bash:

```bash
tools/docker/build.sh firmware
```

On Windows in PowerShell:

```powershell
powershell -ExecutionPolicy Bypass -File tools\docker\build.ps1 firmware
```

#### On Windows, step by step

1. Install [Docker Desktop](https://www.docker.com/products/docker-desktop/) with its default (WSL 2)
   setting. Start it and wait until it says the engine is running.
2. Install [Git for Windows](https://git-scm.com/download/win) and clone the repo:

   ```powershell
   git clone https://github.com/parrajustin/Santroller.git
   ```

   ```powershell
   cd Santroller
   ```

   You don't need to fetch the submodules: the build checks them out inside Docker. The default line-ending
   setting (CRLF) is fine too.
3. Build the firmware from the repo folder in PowerShell:

   ```powershell
   powershell -ExecutionPolicy Bypass -File tools\docker\build.ps1 firmware
   ```

   - `-ExecutionPolicy Bypass` lets this one script run without changing Windows' script policy.
   - The first run downloads about 1 GB (the build image and the Pico SDK) and takes a while. Later runs only
     rebuild what changed.
   - It ends with `copied pico_w_compat firmware ... to /src/configurator/web/public/firmware/` and `done`.
   - If it says Docker isn't running, start Docker Desktop and try again.
4. Continue with step 2 below. To make the Windows app, also install [Node.js](https://nodejs.org/) (LTS)
   and run:

   ```powershell
   npm --prefix configurator/web install
   ```

   ```powershell
   npm --prefix configurator/web run package:windows
   ```

   The app is written to `configurator\web\release\Three Pieces Configurator.exe`. It contains the firmware
   built in step 3. Package after building the firmware, and package again whenever you rebuild it.

In Git Bash, `tools/docker/build.sh firmware` does the same as `build.ps1`.

The command:
- copies the source into a Docker volume, checks out the submodules there and builds the firmware in a
  container, so Windows line endings and slow shared folders don't matter, and later builds are incremental;
- writes the build to `build-fw/`;
- copies the files the configurator needs into `configurator/web/public/firmware/`:
  - `santroller_pico_w_compat.uf2`: the full install;
  - `santroller_pico_w_compat.bin`: the update image;
  - `manifest.json`: the version and flash layout.

That one generic RP2040 build covers every Three Pieces board: Pi Pico / Pico W, KB2040, USK and
handwired. Run step 1 again whenever the firmware source changes.

`public/firmware/` isn't committed to git. Every fresh clone needs step 1 again.

To build without Docker you need `cmake`, `ninja`, `python3` and `arm-none-eabi-gcc`. See
[configurator/web/README.md](configurator/web/README.md).

### Step 2: start the web configurator

```bash
npm --prefix configurator/web install && npm --prefix configurator/web run dev
```

Open http://localhost:5173 in **Chrome or Edge**. Firefox and Safari can't talk to USB devices.

To try the configurator without a controller, open http://localhost:5173/?demo instead. You don't need
step 1 for the demo.

**Or as a Windows app:** to hand the configurator to someone as a single file, build the exe after step 1:

```bash
npm --prefix configurator/web install && npm --prefix configurator/web run package:windows
```

This writes `configurator/web/release/Three Pieces Configurator.exe` (about 90 MB). It bundles Node, a small
local web server, the web app and the firmware from step 1.

**The firmware is copied into the exe when you package it**, from `configurator/web/public/firmware/`, which
step 1 fills. So on the machine that builds the exe the order is:

1. Build the firmware (step 1).
2. Package the exe.

The exe doesn't look for firmware anywhere when it runs. Once built, it's a single self-contained file you
can put in any folder or copy to any PC, without `build-fw/` or the repo. If you package before step 1, the
exe has no firmware: the packager warns, and in the app **Erase and Configure** and **Update firmware**
say no firmware is bundled. To ship newer firmware, run step 1 again and then package again. The exe's
Firmware tab, and its console window on start, show which firmware build it contains. Double-clicking it starts the server on
127.0.0.1 and opens the configurator in Edge or Chrome. The person using it needs nothing else installed.
It builds on Windows, Linux or macOS; elsewhere than Windows it downloads the official Node `node.exe`
first. The exe isn't code signed, so Windows SmartScreen may warn the first time (More info → Run anyway).

**Or for macOS and Linux (advanced users):** after step 1, build an archive that runs with the Node.js installed
on the computer, with no code signing needed:

```bash
npm --prefix configurator/web run package:unix
```

It writes `configurator/web/release/three-pieces-configurator-<version>-unix.tar.gz`. On the Mac or Linux
computer, unpack it and run `./three-pieces-configurator-<version>/run.sh` (it needs Node.js 20 or newer, for
example `brew install node`, and Chrome or Edge). See *Package it for macOS and Linux* in
[configurator/web/README.md](configurator/web/README.md).

To host it for other people, build a static site and serve `configurator/web/dist/` from any https host.
Those people need only the web page: no Docker and no command line.

```bash
npm --prefix configurator/web run build
```

### Step 3: flash the controller from the configurator

All of this happens in the browser. Docker isn't used here.

- **A new controller, or one still on the old firmware:**
  1. Under **Set up a controller**, pick the **Device type** and the **Device variant**.
  2. Click **Erase and Configure**.
  3. Put the controller into update mode. For a controller on the old firmware, the configurator does it.
     Otherwise, hold the board's BOOT button while you plug it in.
  4. When the browser asks for a folder, pick the **RPI-RP2** drive.
  5. The configurator writes one file: the firmware from step 1 together with that product's settings.
     The controller restarts already set up. If the browser can't write to the drive, the file downloads
     instead. Copy it onto the RPI-RP2 drive yourself.
- **To check a controller works:** connect it and open **Live view**. A drawing of the controller lights up as
  you press buttons and move the whammy or tilt, with each binding's values, an event log, and what the PC
  itself receives.
- **A controller already on this firmware:** click **Connect controller**. Then:
  - **Firmware → Update firmware** installs the firmware from step 1 over USB and keeps the settings.
  - **Controller → Reset to factory** writes the product's settings again.

On Linux, the browser needs permission to open the controller. See the udev rules in
[configurator/web/README.md](configurator/web/README.md).

**If something goes wrong in the Windows app:** start it from a terminal with more detail:

```powershell
& ".\Three Pieces Configurator.exe" --log trace
```

Everything the configurator does then shows in its console window: every USB report, config reads and
saves, firmware updates and errors. All of it is also written to `Three Pieces Configurator.log` next to the
exe, or in `%TEMP%` if that folder isn't writable. The console window shows the log file's path when it
starts. Send that file with a bug report. `--log debug` gives less detail, and the default is `info`.

If the exe was packaged with a log destination (`O2_URL` in `configurator/web/.env.local`, see *Sending the log
to support* in [configurator/web/README.md](configurator/web/README.md)), the log is also sent there
automatically. The console window and the start page show a **support code**: ask the person for it and search
for that `session` in OpenObserve, with no file to send. `--no-send-logs` turns it off.

**If something goes wrong in the browser version:** open the configurator with `?log=trace` (for example
http://localhost:5173/?log=trace) to log every USB report, and try again. Then use **Download log** in the
**Debug log** panel (Backup tab, or the bottom of the start page). The log also shows in the browser console
(F12). See *Debug logging* in [configurator/web/README.md](configurator/web/README.md).

## Other commands

**Run the firmware's host tests** in Docker:

```bash
tools/docker/build.sh tests
```

**Rebuild the old Three Pieces Configurator** (v10.5.17) from source with its branding:

```bash
configurator/three-pieces/build.sh
```

More detail:

- [configurator/web/README.md](configurator/web/README.md): the web configurator. Covers setting up a
  controller as a product, Erase and Configure, firmware updates, the editor, Linux udev rules, and
  building without Docker.
- [configurator/three-pieces/README.md](configurator/three-pieces/README.md): what the old binary is,
  and editing its branding.
- [tests/host/README.md](tests/host/README.md): the firmware's host tests.

## Firmware update integrity

OTA images include a 256-byte trailer: 224 zero bytes followed by the SHA-256 digest of
the preceding application bytes. Firmware verifies the staged image before marking it
valid and rebooting into the update. Raw application binaries without this trailer are
not valid OTA inputs; use the generated `santroller_fota_image.bin` or the configurator's
packaged OTA image. Automatic secondary-Pico updates generate the same trailer from
the running application.

The configurator requires a one-time UF2 update for installed builds before 3493, which first
enabled verification. Firmware without a build number must report image verification support
instead. Subsequent updates can use verified OTA images.
This detects accidental corruption, not image authenticity or hardware compatibility.