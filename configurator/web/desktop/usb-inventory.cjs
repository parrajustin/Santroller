'use strict';
// Logs every USB device the computer sees, and each one that appears, disappears or changes driver while the app
// runs, so a log shows whether a controller (or its RPI-RP2 update drive) reached the computer at all, under which
// VID:PID, and which driver each interface got (eg WinUSB on the old firmware's config interface, xusb22 for Xbox
// mode, HidUsb, USBSTOR; usbhid / usb-storage on Linux). The browser only sees devices the user picked, so this is
// the only place that sees everything.
//
//   Windows: one PowerShell process polls Win32_PnPEntity and prints the list when it changes
//   Linux:   reads /sys/bus/usb/devices directly
//   macOS:   polls system_profiler (SPUSBDataType, or SPUSBHostDataType on newer macOS)
//
// Every platform produces the same records: { id, name, vid?, pid?, iface?, cls?, driver?, status?, problem?,
// drive?, extra? }, diffed and described the same way.
const { spawn, execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const WINDOWS_POLL_SECONDS = 2;
const LINUX_POLL_MS = 2000;
const MAC_POLL_MS = 3000;
const MAC_TIMEOUT_MS = 20000;
const START_TIMEOUT_MS = 20000;

// ---------------------------------------------------------------- describing and diffing
const hex4 = (v) => (v === undefined || v === null || v === '' ? undefined : String(v).replace(/^0x/i, '').toLowerCase().padStart(4, '0'));

function describe(d) {
  const parts = [];
  if (d.vid && d.pid) parts.push(`${d.vid}:${d.pid}`);
  if (d.iface !== undefined) parts.push(`interface ${d.iface}`);
  parts.push(`"${d.name || '?'}"`);
  if (d.cls) parts.push(`class ${d.cls}`);
  parts.push(`driver ${d.driver || 'none'}`);
  if (d.status && d.status !== 'OK') parts.push(`status ${d.status}`);
  if (d.problem) parts.push(`problem code ${d.problem}`);
  if (d.drive) parts.push(`(USB drive${typeof d.drive === 'string' ? ` ${d.drive}` : ''})`);
  if (d.extra) parts.push(d.extra);
  if (d.vid === '2e8a' || /RPI.?RP2|RP2.?BOOT|RP2350/i.test(`${d.id} ${d.name}`)) parts.push('<- RP2040/RP2350 update mode');
  parts.push(d.id);
  return parts.join(', ');
}

function diffDevices(before, after) {
  const added = [...after.values()].filter((d) => !before.has(d.id));
  const removed = [...before.values()].filter((d) => !after.has(d.id));
  const changed = [...after.values()].filter((d) => {
    const old = before.get(d.id);
    return old && (old.status !== d.status || old.driver !== d.driver || old.problem !== d.problem);
  });
  return [added, removed, changed];
}

/** Logs the first snapshot in full, then the differences */
function makeReporter(log) {
  let current;
  return (next) => {
    if (!current) {
      log(`USB devices connected now: ${next.size} (devices and their interfaces)`);
      for (const d of next.values()) log(`USB device: ${describe(d)}`);
    } else {
      const [added, removed, changed] = diffDevices(current, next);
      for (const d of added) log(`USB device plugged in: ${describe(d)}`);
      for (const d of removed) log(`USB device removed: ${describe(d)}`);
      for (const d of changed) {
        const old = current.get(d.id);
        log(`USB device changed: ${describe(d)} (was driver ${old.driver || 'none'}, status ${old.status || '?'})`);
      }
    }
    current = next;
  };
}

// ---------------------------------------------------------------- Windows
const WINDOWS_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$last = ''
while ($true) {
  $d = @(Get-CimInstance Win32_PnPEntity | Where-Object { $_.PNPDeviceID -match '^(USB|USBSTOR)\\\\' } |
    Select-Object Name, PNPDeviceID, Service, Status, PNPClass, Manufacturer, ConfigManagerErrorCode)
  $j = ConvertTo-Json -InputObject $d -Compress -Depth 2
  if ($j -ne $last) { [Console]::Out.WriteLine('DEVICES ' + $j); [Console]::Out.Flush(); $last = $j }
  Start-Sleep -Seconds ${WINDOWS_POLL_SECONDS}
}
`;

/** One Win32_PnPEntity record, eg PNPDeviceID USB\\VID_1209&PID_2882&MI_02\\7&2A... */
function fromWindows(w) {
  const id = String(w.PNPDeviceID || '');
  const vid = /VID_([0-9A-F]{4})/i.exec(id);
  const pid = /PID_([0-9A-F]{4})/i.exec(id);
  const mi = /&MI_([0-9A-F]{2})/i.exec(id);
  return {
    id,
    name: w.Name,
    vid: vid ? vid[1].toLowerCase() : undefined,
    pid: pid ? pid[1].toLowerCase() : undefined,
    iface: mi ? parseInt(mi[1], 16) : undefined,
    cls: w.PNPClass || undefined,
    driver: w.Service || undefined,
    status: w.Status || undefined,
    problem: w.ConfigManagerErrorCode || undefined,
    drive: /^USBSTOR\\/i.test(id) || undefined,
  };
}

/** Parses one DEVICES line: a JSON array (or a single object, or null for none) */
function parseDevices(json) {
  const v = JSON.parse(json);
  const list = Array.isArray(v) ? v : v ? [v] : [];
  return new Map(list.filter((d) => d && d.PNPDeviceID).map((d) => [String(d.PNPDeviceID), fromWindows(d)]));
}

function watchWindows(log, report, { command = 'powershell.exe', args } = {}) {
  const encoded = Buffer.from(WINDOWS_SCRIPT, 'utf16le').toString('base64');
  let child;
  try {
    child = spawn(command, args || ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  } catch (err) {
    log(`USB devices: could not start PowerShell to list them (${err.message})`);
    return () => undefined;
  }
  let got = false;
  let stopped = false;
  let buffer = '';
  const startTimer = setTimeout(() => {
    if (!got) log(`USB devices: no list from PowerShell after ${START_TIMEOUT_MS / 1000} s; still waiting`);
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
      try {
        report(parseDevices(line.slice(8)));
        got = true;
        clearTimeout(startTimer);
      } catch (err) {
        log(`USB devices: unreadable list (${err.message})`);
      }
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
  return () => {
    stopped = true;
    try {
      child.kill();
    } catch {
      // already gone
    }
  };
}

// ---------------------------------------------------------------- Linux
const USB_CLASSES = { 0x01: 'Audio', 0x02: 'CDC', 0x03: 'HID', 0x05: 'Physical', 0x06: 'Image', 0x07: 'Printer', 0x08: 'Mass storage', 0x09: 'Hub', 0x0a: 'CDC data', 0x0b: 'Smart card', 0x0e: 'Video', 0x0f: 'Healthcare', 0x10: 'Audio/video', 0xe0: 'Wireless', 0xef: 'Misc', 0xfe: 'App specific', 0xff: 'Vendor specific' };
const className = (v) => {
  const n = parseInt(v, 16);
  return Number.isNaN(n) ? undefined : USB_CLASSES[n] ? `${USB_CLASSES[n]} (0x${n.toString(16).padStart(2, '0')})` : `0x${n.toString(16).padStart(2, '0')}`;
};

/** /sys/bus/usb/devices: "3-7" are devices, "3-7:1.0" their interfaces, "usb3" root hubs */
function linuxSnapshot(root = '/sys/bus/usb/devices') {
  const read = (dir, f) => {
    try {
      return fs.readFileSync(path.join(dir, f), 'utf8').trim();
    } catch {
      return undefined;
    }
  };
  const driverOf = (dir) => {
    try {
      return path.basename(fs.readlinkSync(path.join(dir, 'driver')));
    } catch {
      return undefined;
    }
  };
  const out = new Map();
  let entries = [];
  try {
    entries = fs.readdirSync(root);
  } catch {
    return out;
  }
  for (const e of entries.sort()) {
    const dir = path.join(root, e);
    const m = /^(\d+-[\d.]+|usb\d+)(?::\d+\.(\d+))?$/.exec(e);
    if (!m) continue;
    // A root hub's interfaces ("1-0:1.0") belong to "usb1"
    const parentName = /^(\d+)-0$/.test(m[1]) ? `usb${m[1].split('-')[0]}` : m[1];
    const parent = m[2] === undefined ? dir : path.join(root, parentName);
    const vid = hex4(read(parent, 'idVendor'));
    const pid = hex4(read(parent, 'idProduct'));
    const name = [read(parent, 'manufacturer'), read(parent, 'product')].filter(Boolean).join(' ') || undefined;
    if (m[2] === undefined) {
      out.set(`usb:${e}`, { id: `usb:${e}`, name, vid, pid, cls: className(read(dir, 'bDeviceClass')), driver: driverOf(dir) });
    } else {
      const block = fs.existsSync(path.join(dir, 'host0')) || /^usb-storage|uas$/.test(driverOf(dir) || '');
      out.set(`usb:${e}`, { id: `usb:${e}`, name, vid, pid, iface: parseInt(m[2], 10), cls: className(read(dir, 'bInterfaceClass')), driver: driverOf(dir), drive: block || undefined });
    }
  }
  return out;
}

function watchLinux(log, report, { root } = {}) {
  let timer;
  let stopped = false;
  const tick = () => {
    if (stopped) return;
    try {
      report(linuxSnapshot(root));
    } catch (err) {
      log(`USB devices: could not read ${root || '/sys/bus/usb/devices'} (${err.message})`);
    }
    timer = setTimeout(tick, LINUX_POLL_MS);
    timer.unref?.();
  };
  tick();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

// ---------------------------------------------------------------- macOS
/** system_profiler's USB tree: buses and hubs with _items, devices with vendor_id / product_id */
function macSnapshot(json) {
  const out = new Map();
  const walk = (items, trail) => {
    for (const it of items || []) {
      const vid = hex4(/0x([0-9a-f]+)/i.exec(String(it.vendor_id ?? it.USBDeviceKeyVendorID ?? ''))?.[1]);
      const pid = hex4(/0x([0-9a-f]+)/i.exec(String(it.product_id ?? it.USBDeviceKeyProductID ?? ''))?.[1]);
      const loc = it.location_id ?? it.USBKeyLocationID ?? '';
      const name = it._name || it.USBDeviceKeyProductName;
      if (vid || pid) {
        const id = `usb:${String(loc).split(' ')[0] || `${trail}/${name}`}`;
        const volumes = (it.Media || []).flatMap((m) => m.volumes || []).map((v) => v.mount_point || v._name).filter(Boolean);
        const vendor = String(it.vendor_id || '').replace(/^0x[0-9a-f]+\s*/i, '').replace(/[()]/g, '').trim() || it.manufacturer || it.USBDeviceKeyVendorName;
        out.set(id, {
          id,
          name: [vendor && !String(name).includes(vendor) ? vendor : '', name].filter(Boolean).join(' '),
          vid,
          pid,
          cls: it.Media ? 'Mass storage' : undefined,
          driver: undefined,
          drive: volumes.length ? volumes.join(' ') : it.Media ? true : undefined,
          extra: it.serial_num ? `serial ${it.serial_num}` : undefined,
        });
      }
      walk(it._items, `${trail}/${name}`);
    }
  };
  for (const key of Object.keys(json || {})) walk(json[key], key);
  return out;
}

function watchMac(log, report) {
  let timer;
  let stopped = false;
  let type = 'SPUSBDataType';
  let warned = false;
  const tick = () => {
    if (stopped) return;
    execFile('system_profiler', [type, '-json'], { timeout: MAC_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024 }, (err, stdout) => {
      if (stopped) return;
      let snapshot;
      if (!err) {
        try {
          snapshot = macSnapshot(JSON.parse(stdout));
        } catch (e) {
          err = e;
        }
      }
      // Newer macOS moved USB to SPUSBHostDataType: an empty or failed list switches over once
      if ((err || !snapshot.size) && type === 'SPUSBDataType') {
        type = 'SPUSBHostDataType';
        timer = setTimeout(tick, 0);
        return;
      }
      if (err) {
        if (!warned) log(`USB devices: system_profiler failed (${err.message}); retrying`);
        warned = true;
      } else report(snapshot);
      timer = setTimeout(tick, MAC_POLL_MS);
      timer.unref?.();
    });
  };
  tick();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

/**
 * Starts watching. `log(message)` gets one line per device. Returns a stop function. Options are for tests:
 * `command`/`args` replace PowerShell, `root` replaces /sys/bus/usb/devices, `platform` replaces process.platform.
 */
function watchUsbDevices(log, opts = {}) {
  const platform = opts.platform || (opts.args ? 'win32' : process.platform);
  const report = makeReporter(log);
  if (platform === 'win32') return watchWindows(log, report, opts);
  if (platform === 'linux') return watchLinux(log, report, opts);
  if (platform === 'darwin') return watchMac(log, report);
  return () => undefined;
}

module.exports = { watchUsbDevices, describe, parseDevices, diffDevices, linuxSnapshot, macSnapshot };
