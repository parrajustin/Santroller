#!/usr/bin/env bash
# Runs inside the santroller-build container (tools/docker/build.sh / build.ps1 start it). The repo is mounted at
# /src and a Docker volume at /work. The source is copied into the volume and built there, not on the mount:
#   - Windows checkouts can have CRLF line endings and submodule symlinks turned into plain files, so the
#     submodules are checked out here by Linux git instead
#   - builds on a mounted Windows or macOS folder are slow; the volume also keeps builds incremental
# Only the results are copied back to /src: build-fw/ and configurator/web/public/firmware/.
#
# Environment: WHAT (firmware | tests | all), BOARD (PICO_BOARD), HOST_UID / HOST_GID (owner for the copied
# results, on Linux and macOS)
set -euo pipefail
WHAT="${WHAT:-all}"
BOARD="${BOARD:-pico_w_compat}"
SRC=/src
WORK=/work/src

step() { echo; echo "==> $*"; }

step "Copying the source into the build volume"
mkdir -p "$WORK"
# The submodules are excluded: they're checked out below. Build folders and other generated files too.
rsync -a --delete \
  --exclude '/build*/' --exclude 'node_modules/' --exclude '/configurator/web/dist/' \
  --exclude '/configurator/web/public/firmware/' --exclude '/configurator/three-pieces/.build/' \
  --exclude '/configurator/three-pieces/dist/' \
  --exclude '/lib/btstack/' --exclude '/lib/dmx/' --exclude '/lib/pico_fota_bootloader/' \
  --exclude '/lib/pico_pio_usb/' --exclude '/lib/tinyusb/' --exclude '/lib/uzlib/' \
  "$SRC/" "$WORK/"
echo "copied $(du -sh "$WORK" | cut -f1)"

step "Submodules"
cd "$WORK"
git config core.autocrlf false
git config core.symlinks true
# A Windows checkout's submodule folders were left out above, so these are fresh Linux checkouts
git submodule sync --recursive >/dev/null
timeout 1200 git submodule update --init --recursive --depth 1
git submodule status

# Only what was copied back, and never fatal: Docker Desktop's shared folders map owners already, and some
# filesystems refuse chown
give_back() {
  if [[ -n "${HOST_UID:-}" ]]; then chown "$HOST_UID:${HOST_GID:-$HOST_UID}" "$@" 2>/dev/null || true; fi
}

if [[ "$WHAT" == firmware || "$WHAT" == all ]]; then
  step "Firmware ($BOARD)"
  cmake -S "$WORK" -B /work/build-fw -G Ninja -DPICO_BOARD="$BOARD"
  cmake --build /work/build-fw
  step "Copying the firmware back to the repo"
  mkdir -p "$SRC/build-fw"
  give_back "$SRC/build-fw"
  for f in santroller_fota.uf2 santroller_fota_image.bin santroller.uf2 santroller_app_only.uf2 santroller_layout.json commit.hash; do
    cp -v "/work/build-fw/$f" "$SRC/build-fw/$f"
    give_back "$SRC/build-fw/$f"
  done
  # The commit count is the firmware's build number; count it in the volume's copy of the repo
  node "$SRC/configurator/web/scripts/copy-firmware.mjs" "$SRC/build-fw" --repo "$WORK"
  give_back "$SRC/configurator/web/public/firmware" "$SRC"/configurator/web/public/firmware/*
fi

if [[ "$WHAT" == tests || "$WHAT" == all ]]; then
  step "Host tests"
  cmake -S "$WORK/tests/host" -B /work/build-tests -G Ninja
  cmake --build /work/build-tests
  ctest --test-dir /work/build-tests --output-on-failure
fi
echo
echo "done"
