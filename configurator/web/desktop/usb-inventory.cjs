'use strict';
// Logs every USB device Windows sees, and each one that appears or disappears while the app runs, so a log shows
// whether a controller (or its RPI-RP2 update drive) reached the PC at all, under which VID:PID, and which driver
// each interface got (eg WinUSB on the old firmware's config interface, xusb22 for Xbox mode, HidUsb, USBSTOR).
// The browser can only see devices the user picked, so this is the only place that sees everything.
//
// One PowerShell process polls Win32_PnPEntity every couple of seconds and prints the list when it changes; the
// launcher diffs it. Windows only; it does nothing elsewhere.
const { spawn } = require('node:child_process');

const POLL_SECONDS = 2;
const START_TIMEOUT_MS = 20000;

const SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$last = ''
while ($true) {
  $d = @(Get-CimInstance Win32_PnPEntity | Where-Object { $_.PNPDeviceID -match '^(USB|USBSTOR)\\\\' } |
    Select-Object Name, PNPDeviceID, Service, Status, PNPClass, Manufacturer, ConfigManagerErrorCode)
  $j = ConvertTo-Json -InputObject $d -Compress -Depth 2
  if ($j -ne $last) { [Console]::Out.WriteLine('DEVICES ' + $j); [Console]::Out.Flush(); $last = $j }
  Start-Sleep -Seconds ${POLL_SECONDS}
}
`;

/** VID:PID and interface from a PNP id like USB\\VID_1209&PID_2882&MI_02\\7&2A...; undefined parts are left out */
function describe(d) {
  const id = String(d.PNPDeviceID || '');
  const vid = /VID_([0-9A-F]{4})/i.exec(id);
  const pid = /PID_([0-9A-F]{4})/i.exec(id);
  const mi = /&MI_([0-9A-F]{2})/i.exec(id);
  const parts = [];
  if (vid && pid) parts.push(`${vid[1]}:${pid[1]}`.toLowerCase());
  if (mi) parts.push(`interface ${parseInt(mi[1], 16)}`);
  parts.push(`"${d.Name || '?'}"`);
  if (d.PNPClass) parts.push(`class ${d.PNPClass}`);
  parts.push(`driver ${d.Service || 'none'}`);
  if (d.Status && d.Status !== 'OK') parts.push(`status ${d.Status}`);
  if (d.ConfigManagerErrorCode) parts.push(`problem code ${d.ConfigManagerErrorCode}`);
  if (/^USBSTOR\\/i.test(id)) parts.push('(USB drive)');
  if (/RPI.*RP2|RP2.?BOOT|2E8A/i.test(id + ' ' + (d.Name || ''))) parts.push('<- RP2040/RP2350 update mode');
  parts.push(id);
  return parts.join(', ');
}

/** Parses one DEVICES line: a JSON array (or a single object, or null for none) */
function parseDevices(json) {
  const v = JSON.parse(json);
  const list = Array.isArray(v) ? v : v ? [v] : [];
  return new Map(list.filter((d) => d && d.PNPDeviceID).map((d) => [String(d.PNPDeviceID), d]));
}

/** Compares two device maps: [added, removed] */
function diffDevices(before, after) {
  const added = [...after.values()].filter((d) => !before.has(String(d.PNPDeviceID)));
  const removed = [...before.values()].filter((d) => !after.has(String(d.PNPDeviceID)));
  return [added, removed];
}

/**
 * Starts watching. `log(message, data?)` gets one line per device. Returns a stop function. `command` and `args`
 * can be replaced for testing.
 */
function watchUsbDevices(log, { command = 'powershell.exe', args, platform = process.platform } = {}) {
  if (platform !== 'win32' && !args) return () => undefined;
  const encoded = Buffer.from(SCRIPT, 'utf16le').toString('base64');
  let child;
  try {
    child = spawn(command, args || ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  } catch (err) {
    log(`USB devices: could not start PowerShell to list them (${err.message})`);
    return () => undefined;
  }
  let current;
  let buffer = '';
  const startTimer = setTimeout(() => {
    if (!current) log(`USB devices: no list from PowerShell after ${START_TIMEOUT_MS / 1000} s; still waiting`);
  }, START_TIMEOUT_MS);
  startTimer.unref?.();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line.startsWith('DEVICES ')) continue;
      let next;
      try {
        next = parseDevices(line.slice(8));
      } catch (err) {
        log(`USB devices: unreadable list (${err.message})`);
        continue;
      }
      if (!current) {
        clearTimeout(startTimer);
        log(`USB devices connected now: ${next.size} (devices and their interfaces)`);
        for (const d of next.values()) log(`USB device: ${describe(d)}`);
      } else {
        const [added, removed] = diffDevices(current, next);
        for (const d of added) log(`USB device plugged in: ${describe(d)}`);
        for (const d of removed) log(`USB device removed: ${describe(d)}`);
        for (const d of next.values()) {
          const old = current.get(String(d.PNPDeviceID));
          if (old && (old.Status !== d.Status || old.Service !== d.Service || old.ConfigManagerErrorCode !== d.ConfigManagerErrorCode)) {
            log(`USB device changed: ${describe(d)} (was driver ${old.Service || 'none'}, status ${old.Status || '?'})`);
          }
        }
      }
      current = next;
    }
  });
  let errText = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (c) => (errText = (errText + c).slice(-500)));
  child.on('error', (err) => log(`USB devices: PowerShell failed to start (${err.message}); USB devices won't be listed`));
  child.on('exit', (code) => {
    clearTimeout(startTimer);
    if (!stopped) log(`USB devices: PowerShell stopped (exit ${code})${errText ? `: ${errText.trim()}` : ''}; USB devices won't be listed any more`);
  });
  let stopped = false;
  return () => {
    stopped = true;
    try {
      child.kill();
    } catch {
      // already gone
    }
  };
}

module.exports = { watchUsbDevices, describe, parseDevices, diffDevices };
