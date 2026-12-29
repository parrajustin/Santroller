#!/usr/bin/env bash
# Rebuild "Three Pieces Configurator" from source.
#
# The shipped binary is upstream SantrollerConfigurator's "Branded" app (v10.5.17,
# commit b716c1e) published as a linux-x64 single file, with a branding blob appended.
# This script rebuilds the base executable from that exact upstream commit and
# re-attaches the branding (see branding.py and README.md).
#
# Usage:
#   ./build.sh [--branding-dir DIR | --from-binary FILE] [--rid linux-x64] [--out FILE] [--no-patches]
#
#   --no-patches         build upstream exactly as shipped (skip patches/*.patch)
#   --branding-dir DIR   pack branding from an unpacked directory (branding.py unpack)
#   --from-binary FILE   take the branding blob from an existing branded executable
#                        (default: the original Three Pieces binary at the repo root)
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$HERE/../.." && pwd)"
UPSTREAM_URL="https://github.com/Santroller/SantrollerConfigurator"
UPSTREAM_SHA="b716c1e3d6fa9d3652d0a79714f8f7be733ce173" # tag v10.5.17
BUILD_DIR="$HERE/.build"
SRC="$BUILD_DIR/upstream"
RID="linux-x64"
BRANDING_DIR=""
FROM_BINARY="$REPO_ROOT/Three Pieces Configurator - v0.3 Linux-64"
OUT=""
APPLY_PATCHES=1

while [[ $# -gt 0 ]]; do
  case "$1" in
    --no-patches)   APPLY_PATCHES=0; shift ;;
    --branding-dir) BRANDING_DIR="$2"; FROM_BINARY=""; shift 2 ;;
    --from-binary)  FROM_BINARY="$2"; BRANDING_DIR=""; shift 2 ;;
    --rid)          RID="$2"; shift 2 ;;
    --out)          OUT="$2"; shift 2 ;;
    -h|--help)      sed -n "2,18p" "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
OUT="${OUT:-$HERE/dist/Three Pieces Configurator - $RID}"

step() { echo; echo "==> [$1/4] $2"; }

step 1 "Fetching upstream SantrollerConfigurator @ ${UPSTREAM_SHA:0:7}"
if [[ ! -d "$SRC/.git" ]]; then
  mkdir -p "$BUILD_DIR"
  timeout 900 git clone --progress "$UPSTREAM_URL" "$SRC"
fi
if ! git -C "$SRC" cat-file -e "$UPSTREAM_SHA^{commit}" 2>/dev/null; then
  timeout 900 git -C "$SRC" fetch --progress --tags origin
fi
# GitVersion needs real history, tags and a named branch (it fails on a detached HEAD).
git -C "$SRC" fetch -q --tags origin 2>/dev/null || true
git -C "$SRC" checkout -q -f -B main "$UPSTREAM_SHA"
git -C "$SRC" clean -q -fd -- Branded santroller-configurator
echo "upstream at $(git -C "$SRC" describe --tags --always) ($(git -C "$SRC" rev-parse --short HEAD))"
if [[ "$APPLY_PATCHES" == 1 ]]; then
  for p in "$HERE"/patches/*.patch; do
    [[ -e "$p" ]] || continue
    echo "applying $(basename "$p")"
    git -C "$SRC" apply "$p"
  done
else
  echo "skipping patches (--no-patches): building upstream exactly as shipped"
fi

step 2 "Publishing SantrollerConfiguratorBranded ($RID, self-contained single file)"
PUBLISH_DIR="$BUILD_DIR/publish-$RID"
rm -rf "$PUBLISH_DIR"
( cd "$SRC/Branded" && timeout 1800 dotnet publish -c Release -r "$RID" \
    -p:PublishSingleFile=true -p:DebugType=None -p:DebugSymbols=false \
    --self-contained true -o "$PUBLISH_DIR" -clp:NoSummary )
BASE_EXE="$PUBLISH_DIR/SantrollerConfiguratorBranded"
[[ "$RID" == win-* ]] && BASE_EXE="$BASE_EXE.exe"
[[ -f "$BASE_EXE" ]] || { echo "publish did not produce $BASE_EXE" >&2; exit 1; }
echo "base executable: $BASE_EXE ($(stat -c%s "$BASE_EXE") bytes)"

step 3 "Preparing branding blob"
BLOB="$BUILD_DIR/branding.bin"
if [[ -n "$BRANDING_DIR" ]]; then
  python3 -I "$HERE/branding.py" pack "$BRANDING_DIR" "$BLOB"
else
  [[ -f "$FROM_BINARY" ]] || { echo "no branding source: $FROM_BINARY not found (use --branding-dir)" >&2; exit 1; }
  python3 -I "$HERE/branding.py" extract "$FROM_BINARY" "$BLOB"
fi

step 4 "Attaching branding"
mkdir -p "$(dirname "$OUT")"
python3 -I "$HERE/branding.py" append "$BASE_EXE" "$BLOB" "$OUT"
echo
echo "done: $OUT"
