<#
.SYNOPSIS
  Builds the firmware and/or runs the host tests in Docker on Windows, then bundles the firmware into the web
  configurator. Only Docker Desktop is needed: the submodules are checked out and everything is built inside the
  container (tools/docker/container-build.sh), in a Docker volume that keeps later builds incremental.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File tools\docker\build.ps1 firmware

.NOTES
  Outputs: build-fw\ (santroller_fota.uf2, santroller_fota_image.bin, ...) and configurator\web\public\firmware\.
#>
param(
  [ValidateSet('firmware', 'tests', 'all')] [string] $What = 'all',
  [string] $Board = 'pico_w_compat'
)
$ErrorActionPreference = 'Stop'
$Root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$Image = 'santroller-build'
$Volume = 'santroller-build-work'

if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
  throw 'docker was not found. Install Docker Desktop and start it, then run this again.'
}
docker info --format '{{.ServerVersion}}' *> $null
if ($LASTEXITCODE -ne 0) { throw 'Docker is not running. Start Docker Desktop and run this again.' }

Write-Host "==> Build image $Image (the first run downloads about 1 GB of packages)"
docker build -t $Image (Join-Path $Root 'tools\docker')
if ($LASTEXITCODE -ne 0) { throw "docker build failed ($LASTEXITCODE)" }

Write-Host '==> Build in the container'
# tr drops CRLF line endings a Windows checkout may have given the script
docker run --rm -v "${Volume}:/work" -v "${Root}:/src" -e "WHAT=$What" -e "BOARD=$Board" $Image `
  bash -c "tr -d '\r' < /src/tools/docker/container-build.sh | bash -s"
if ($LASTEXITCODE -ne 0) { throw "The build failed ($LASTEXITCODE)" }
Write-Host "Firmware: $(Join-Path $Root 'build-fw') and $(Join-Path $Root 'configurator\web\public\firmware')"
