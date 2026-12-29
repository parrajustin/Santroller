# Three Pieces Configurator: rebuilt from source

This directory rebuilds `Three Pieces Configurator - v0.3 Linux-64` from source.

## What the shipped binary is

The binary was taken apart with REA (it was not run during that analysis):

| Part | What it is | Where it comes from |
|---|---|---|
| ELF host plus .NET 8 single-file bundle (224 files) | Upstream **SantrollerConfiguratorBranded** (Avalonia 11.2.1), assembly version 10.5.17 | [Santroller/SantrollerConfigurator](https://github.com/Santroller/SantrollerConfigurator) commit `b716c1e` (tag `v10.5.17`). The commit hash is in the assembly's informational version. |
| 14.9 MB blob appended after the bundle, with an int32 offset in the last 4 bytes | protobuf-net `SerialisedBrandedConfigurationStore`: tool name, colours, logo and icon, and 4 product sections with 17 products. Each product has a prebuilt RP2040 UF2 and a serialized controller config. | Made by the upstream *Builder* app (`ExecutableUtils.AppendConfig`) and read by `BrandedConfigurationStore.LoadBranding` |

None of the Three Pieces logic is closed source. The only parts that are not in the
upstream repo are the branding blob and the build glue. This directory supplies both.

How the rebuild compares with the original:
- Both bundles contain the same 224 files.
- `SantrollerConfigurator.dll` and `SantrollerConfiguratorBranded.dll` have the same type and member names.
- A headless screenshot of the unpatched rebuild matches the original pixel for pixel.
- The remaining differences come from the toolchain: the rebuild uses .NET runtime pack 8.0.34 (the original used 8.0.11), a newer Roslyn, and a different `deps.json` layout.

## Build

You need the .NET SDK (8 or newer), git and python3.

```bash
./build.sh                                   # branding taken from the original binary at the repo root
./build.sh --branding-dir branding/          # branding packed from an unpacked (editable) directory
./build.sh --no-patches                      # upstream exactly as shipped
./build.sh --rid win-x64                     # other targets (not tested)
```

The output goes to `dist/Three Pieces Configurator - <rid>`. The upstream checkout and
intermediate files go in `.build/`. Both directories are gitignored.

## Edit the branding

```bash
python3 branding.py extract "../../Three Pieces Configurator - v0.3 Linux-64" branding.bin
python3 branding.py unpack branding.bin branding/
#   branding/branding.json       tool name, colours (#AARRGGBB), sections, products
#   branding/logo.png, icon.png
#   branding/<section>/<product>.uf2         standard UF2 (RP2040 family e48bff56)
#   branding/<section>/<product>.config.pb   protobuf-net SerializedConfiguration (opaque)
./build.sh --branding-dir branding/
```

`unpack` checks that re-packing gives back the exact same bytes before it returns.
It also refuses to unpack if it finds a protobuf field it doesn't know, so it can't
silently lose data. The `.config.pb` files are best edited with the upstream Builder
app: it is `Builder/` in the upstream checkout and needs a GitHub login.

## Patches (`patches/`)

- `0001-branded-register-yes-no-dialog.patch`: upstream `BrandedMainWindow` never
  registers the `ShowYesNoDialog` handler. On Linux, the "install udev rules" prompt
  (`MainWindowViewModel.InstallDependenciesAsync`) therefore throws
  `UnhandledInteractionException`, and `68-santroller.rules` is never installed. The
  original binary has this bug too, and upstream `main` still has it. With the patch,
  the Install/Skip prompt appears.

## What this does not rebuild

The 17 product UF2s are prebuilt firmware images from the old PlatformIO-based
Santroller firmware (v10.5.x era). The configurator writes its generated config into
the image at `0x100A2000` and `0x100A3000`. The firmware in this repository (CMake,
nanopb configs in `proto/`) is a different, newer firmware line. It can't produce
these images, and the v10.5.17 configurator can't talk to it. The UF2s are carried over
unchanged from the original binary.
