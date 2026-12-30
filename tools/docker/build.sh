#!/usr/bin/env bash
# Builds the firmware and/or runs the host tests in Docker, then bundles the firmware into the web configurator.
# Works on Linux, macOS and Windows (Git Bash); on Windows PowerShell use tools/docker/build.ps1. Only Docker is
# needed on the host: the submodules are checked out and everything is built inside the container
# (tools/docker/container-build.sh), in a Docker volume that keeps later builds incremental.
#
#   tools/docker/build.sh [firmware|tests|all] [PICO_BOARD]     (default: all, pico_w_compat)
#
# Outputs: build-fw/ (santroller_fota.uf2, santroller_fota_image.bin, ...) and configurator/web/public/firmware/.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
WHAT="${1:-all}"
BOARD="${2:-pico_w_compat}"
IMAGE=santroller-build
VOLUME=santroller-build-work

case "$WHAT" in firmware | tests | all) ;; *) echo "usage: $0 [firmware|tests|all] [PICO_BOARD]" >&2; exit 2 ;; esac

# GNU timeout, or gtimeout from Homebrew's coreutils on macOS; without either, no time limit
with_timeout() {
  local secs="$1"
  shift
  if command -v timeout >/dev/null && timeout --version >/dev/null 2>&1; then timeout "$secs" "$@"
  elif command -v gtimeout >/dev/null; then gtimeout "$secs" "$@"
  else "$@"; fi
}

MOUNT="$ROOT"
OWNER=()
case "$(uname -s)" in
  MINGW* | MSYS* | CYGWIN*)
    # Git Bash would rewrite /src and /work into Windows paths, and docker.exe wants a Windows path to mount
    export MSYS_NO_PATHCONV=1
    MOUNT="$(cygpath -w "$ROOT")"
    ;;
  *)
    # The container runs as root; give the results back to whoever ran this
    OWNER=(-e "HOST_UID=$(id -u)" -e "HOST_GID=$(id -g)")
    ;;
esac

echo "==> Build image $IMAGE (the first run downloads about 1 GB of packages)"
with_timeout 1800 docker build -t "$IMAGE" "$ROOT/tools/docker"

echo "==> Build in the container"
# tr drops CRLF line endings a Windows checkout may have given the script
with_timeout 3600 docker run --rm -v "$VOLUME:/work" -v "$MOUNT:/src" -e "WHAT=$WHAT" -e "BOARD=$BOARD" "${OWNER[@]}" \
  "$IMAGE" bash -c "tr -d '\r' < /src/tools/docker/container-build.sh | bash -s"
