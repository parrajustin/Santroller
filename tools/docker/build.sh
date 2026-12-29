#!/usr/bin/env bash
# Builds the firmware and/or runs the host tests in Docker, then copies the firmware into the web configurator.
#
#   tools/docker/build.sh [firmware|tests|all] [PICO_BOARD]     (default: all, pico_w_compat)
#
# Outputs: build-fw/ (santroller_fota.uf2, santroller_fota_image.bin, ...), build-tests/, and
# configurator/web/public/firmware/ when node is installed.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
WHAT="${1:-all}"
BOARD="${2:-pico_w_compat}"
IMAGE=santroller-build

step() { echo; echo "==> $*"; }

step "Submodules"
git -C "$ROOT" submodule update --init --recursive --depth 1

step "Build image $IMAGE (first run downloads ~1 GB of packages)"
timeout 1800 docker build -t "$IMAGE" "$ROOT/tools/docker"

run() {
  timeout 3600 docker run --rm -u "$(id -u):$(id -g)" -e HOME=/tmp -v "$ROOT":/src -w /src "$IMAGE" bash -c "$1"
}

if [[ "$WHAT" == firmware || "$WHAT" == all ]]; then
  step "Firmware ($BOARD)"
  run "cmake -S . -B build-fw -G Ninja -DPICO_BOARD=$BOARD && cmake --build build-fw"
  ls -la "$ROOT"/build-fw/*.uf2 "$ROOT"/build-fw/santroller_fota_image.bin
  if command -v node >/dev/null; then
    step "Copy firmware into the web configurator"
    node "$ROOT/configurator/web/scripts/copy-firmware.mjs" "$ROOT/build-fw"
  fi
fi

if [[ "$WHAT" == tests || "$WHAT" == all ]]; then
  step "Host tests"
  run "cmake -S tests/host -B build-tests -G Ninja && cmake --build build-tests && ctest --test-dir build-tests --output-on-failure"
fi
echo; echo "done"
