# Web configurator

A browser configurator for this repo's firmware (the CMake/protobuf firmware line). It is branded as
the Three Pieces Configurator by default. It talks to the controller over WebHID, so it runs in
Chrome or Edge with nothing to install.

```bash
npm install
npm run dev        # http://localhost:5173  (add ?demo to use a simulated controller)
npm test           # protocol, rename and fixture tests
npm run build      # static site in dist/, host it anywhere served over https
```

## What it does

- **Connect.** Lists controllers that expose the firmware's config interface (vendor usage page
  `0xFF00`, usage 1). It then reads the firmware version, the board and the whole config, and checks
  the config's CRC.
- **Rename.** Sets the name the controller shows over USB (the product string) and over Bluetooth,
  plus the USB manufacturer string. The firmware picks names in this order:
  1. the active profile's name
  2. `Config.deviceName`
  3. "Santroller" (USB) or "SantrollerBT" (Bluetooth)

  So the tool sets `deviceName` and, by default, gives every profile the same name. That way both
  transports show one name whichever profile is running. A preview shows what each transport will
  display before you save. Names are limited to 31 ASCII characters (`config.options` `max_size:32`).
- **Presets.** One click writes a product config from `branding/<name>/presets/*.json`. The new name
  is applied, and the controller's own Bluetooth pairings are kept.
- **Backup / restore.** Saves the config to a JSON file, or puts one back.
- **Advanced.** Reads the config again, restarts the controller, restarts it into UF2 firmware update
  mode, and shows the config as JSON (read only).

## How it fits the firmware

- `src/proto.ts` parses `../../proto/*.proto` at build time, so the schema is always the repo's.
- `src/client.ts` implements the HID protocol from `src/emulation/usb/hid_config_device.cpp` and
  `src/config/config_storage.cpp`: reading `ConfigInfo` and `Config`, uploading, the `save` command,
  and keepalives.
- Renaming edits the encoded config at the protobuf wire level (`src/names.ts`, `src/wire.ts`).
  Every other byte is kept as it was, including fields this schema doesn't know and the seller
  branding that `BrandingSummary` expects to be last.
- `test/` checks the upload framing and CRC against the official tool's fixtures in
  `tests/host/config/fixtures`. It requires them to match byte for byte. It also drives a whole
  read → rename → write → save cycle against `src/fake-device.ts`, which follows the firmware's
  storage rules.

## Branding

`VITE_BRANDING=<folder> npm run build` picks a folder in `branding/` (default `three-pieces`). Each
folder holds:
- `branding.json`: tool name, vendor, colours, and the product names offered when renaming
- a logo and an icon
- `presets/`

When a controller's config carries seller branding (`GuiConfig.seller`), the tool shows it too.

## Not done yet

- Editing inputs, mappings, LEDs and profiles. The JSON view is read only for now.
- Firmware updates over the config interface. Use UF2 mode for now.
- Bluetooth (BLE) connections to the configurator. USB only for now.
- Presets for Three Pieces products. They have to be made on the new firmware. The old v10.5.x
  product configs (see `../three-pieces`) are for the old PlatformIO firmware and can't be converted.
