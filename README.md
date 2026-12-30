# The Santroller Platform
The Santroller platform provides the ability to program micro controllers that emulate various rhythm game controllers for computers and various consoles. This is done using the Santroller Configurator, which can program various microcontrollers to emulate different controllers.

Documentation can be found at https://santroller.tangentmc.net/

## Quick start

Run these from the repo root.

**Try the web configurator** (Chrome or Edge). It is branded as the Three Pieces Configurator.

```bash
npm --prefix configurator/web install && npm --prefix configurator/web run dev
```

Open http://localhost:5173/?demo to try it with a simulated controller, or http://localhost:5173 to
connect a real one.

**Build the firmware** and bundle it into the configurator, using Docker (no local toolchain needed):

```bash
tools/docker/build.sh firmware
```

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