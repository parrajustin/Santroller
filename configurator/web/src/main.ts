import './style.css';
import { loadPresets, makeConfigFile, parseConfigFile, type ConfigFile } from './backup';
import { loadBranding, sellerBranding, type SellerBranding } from './branding';
import { SantrollerClient, type ConfigInfoData, type DeviceConfig, type HidLike } from './client';
import { FakeSantroller } from './fake-device';
import {
  DEFAULT_MANUFACTURER,
  MAX_NAME_BYTES,
  applyNames,
  effectiveNames,
  readNames,
  validateName,
  type DeviceNames,
} from './names';
import { Config, ConfigInfo } from './proto';
import demoData from '../../../tests/host/config/fixtures/representative.data.bin?url';
import demoInfo from '../../../tests/host/config/fixtures/representative.info.bin?url';

// The config interface: HID_USAGE_PAGE_VENDOR (0xFF00), usage 1 (desc_hid_report_config)
const HID_FILTERS: HIDDeviceFilter[] = [{ usagePage: 0xff00, usage: 0x01 }];
const RECONNECT_WINDOW_MS = 20000;

const branding = loadBranding();
const presets = loadPresets();
const app = document.getElementById('app')!;
const statusText = document.getElementById('status-text')!;
const statusBar = document.getElementById('status-bar')!;
const isDemo = new URLSearchParams(location.search).has('demo');

interface Connected {
  client: SantrollerClient;
  device: HidLike;
  version: { version: string; build: number };
  board: string;
  info: ConfigInfoData;
  config: DeviceConfig;
  names: DeviceNames;
  seller?: SellerBranding;
}

let current: Connected | undefined;
let busy = false;
let reconnectUntil = 0;
let lastDevice: { vendorId: number; productId: number } | undefined;

// ---------------------------------------------------------------- helpers
function esc(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function setStatus(text: string, fraction?: number) {
  statusText.textContent = text;
  statusBar.style.width = fraction === undefined ? '0' : `${Math.round(fraction * 100)}%`;
}

function progress(label: string) {
  return (done: number, total: number) => setStatus(`${label} ${done} / ${total} bytes`, total ? done / total : 1);
}

async function run<T>(label: string, fn: () => Promise<T>): Promise<T | undefined> {
  if (busy) return undefined;
  busy = true;
  render();
  setStatus(label, 0);
  try {
    return await fn();
  } catch (e) {
    console.error(e);
    setStatus(`Error: ${(e as Error).message}`);
    alert((e as Error).message);
    return undefined;
  } finally {
    busy = false;
    render();
  }
}

function download(filename: string, text: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ---------------------------------------------------------------- connection
async function connect(device: HidLike) {
  await run('Connecting…', async () => {
    const client = new SantrollerClient(device);
    await client.open();
    const version = await client.getVersion();
    const board = await client.getType();
    const { info, main, aux } = await client.readConfig(progress('Reading config'));
    current = { client, device, version, board, info, config: { main, aux }, names: readNames(main), seller: sellerBranding(main) };
    if ('vendorId' in device) lastDevice = { vendorId: (device as HIDDevice).vendorId, productId: (device as HIDDevice).productId };
    setStatus(`Connected to ${effectiveNames(current.names).usb[0]}`, 1);
  });
}

async function pickDevice() {
  if (isDemo) {
    // The official tool's representative fixture (tests/host/config/fixtures), on a simulated controller
    const [data, info] = await Promise.all([demoData, demoInfo].map((u) => fetch(u).then((r) => r.arrayBuffer())));
    const { mainSize } = ConfigInfo.toObject(ConfigInfo.decodeDelimited(new Uint8Array(info))) as { mainSize: number };
    const bytes = new Uint8Array(data);
    return connect(new FakeSantroller(bytes.slice(0, mainSize), bytes.slice(mainSize)));
  }
  if (!('hid' in navigator)) {
    alert('This browser cannot talk to USB controllers. Use Chrome or Edge on a computer.');
    return;
  }
  const devices = await navigator.hid.requestDevice({ filters: HID_FILTERS });
  if (devices.length) await connect(devices[0]);
}

async function disconnect() {
  const c = current;
  current = undefined;
  render();
  if (c) await c.client.close().catch(() => undefined);
  setStatus('Not connected');
}

if ('hid' in navigator && !isDemo) {
  navigator.hid.addEventListener('disconnect', (event) => {
    if (current && event.device === current.device) {
      current.client.stopKeepalive();
      current = undefined;
      setStatus(Date.now() < reconnectUntil ? 'Controller restarting, waiting for it to come back…' : 'Controller unplugged');
      render();
    }
  });
  navigator.hid.addEventListener('connect', (event) => {
    // After a save the controller reloads and can re-enumerate under its new name: pick it back up
    const d = event.device;
    if (!current && Date.now() < reconnectUntil && lastDevice && d.vendorId === lastDevice.vendorId) {
      void connect(d);
    }
  });
  // A controller this site was allowed before connects without asking again
  void navigator.hid.getDevices().then((devices) => {
    if (devices.length === 1 && !current) void connect(devices[0]);
  });
}

// ---------------------------------------------------------------- writing
async function writeAndSave(config: DeviceConfig, label: string) {
  const c = current;
  if (!c) return;
  await run(label, async () => {
    await c.client.writeConfig(config, progress('Writing'));
    setStatus('Saving to the controller…', 1);
    reconnectUntil = Date.now() + RECONNECT_WINDOW_MS;
    await c.client.save();
    c.config = config;
    c.names = readNames(config.main);
    c.seller = sellerBranding(config.main);
    // Not every save re-enumerates; check what was stored if it's still here
    if (c.device.opened) {
      try {
        const saved = await c.client.readConfig(undefined, true);
        c.info = saved.info;
      } catch {
        // gone for a re-enumeration; the connect handler picks it up
      }
    }
    setStatus(`Saved. ${label}`, 1);
  });
}

// ---------------------------------------------------------------- rendering
function render() {
  document.getElementById('demo-badge')!.hidden = !isDemo;
  if (!current) {
    app.innerHTML = `
      <section class="card hero">
        <img src="${branding.logoUrl}" alt="${esc(branding.vendor)} logo" />
        <h2>Connect your controller</h2>
        <p class="muted">Plug it in over USB, then choose it in the list your browser shows.<br />
        Works in Chrome or Edge on Windows, macOS, Linux and ChromeOS.</p>
        <div class="row" style="justify-content:center">
          <button class="primary" id="connect" ${busy ? 'disabled' : ''}>Connect controller</button>
        </div>
        ${isDemo ? '' : '<p class="muted"><a href="?demo">Try it without a controller</a></p>'}
      </section>`;
    document.getElementById('connect')!.onclick = () => void pickDevice();
    return;
  }
  const c = current;
  const eff = effectiveNames(c.names);
  app.innerHTML = [deviceCard(c, eff), renameCard(c), presetCard(), backupCard(), advancedCard(c)].join('');
  bindRename(c);
  bindPresets(c);
  bindBackup(c);
  bindAdvanced(c);
}

function deviceCard(c: Connected, eff: ReturnType<typeof effectiveNames>) {
  const warnings: string[] = [];
  if (c.info.needsUf2Update) warnings.push('This controller needs a firmware update from a UF2 file (use "Firmware update mode" below).');
  if (c.info.bootloaderOutdated) warnings.push("The controller's bootloader is out of date; update it with a UF2.");
  if (c.info.inUseByOtherTool) warnings.push('Another configurator has this controller open.');
  return `
    <section class="card">
      <h2>${esc(eff.usb[0])}</h2>
      ${c.seller ? `<p class="muted">Configured by ${esc(c.seller.name)}</p>` : ''}
      <dl class="facts">
        <dt>USB name</dt><dd>${eff.usb.map(esc).join(' / ')}</dd>
        <dt>Bluetooth name</dt><dd>${eff.bluetooth.map(esc).join(' / ')}</dd>
        <dt>Manufacturer</dt><dd>${esc(eff.manufacturer)}</dd>
        <dt>Board</dt><dd>${esc(c.board)}</dd>
        <dt>Firmware</dt><dd>${esc(c.version.version)}${c.version.build ? ` (build ${c.version.build})` : ''}</dd>
        <dt>Profiles</dt><dd>${c.names.profiles.length ? c.names.profiles.map((p) => esc(p.name || '(unnamed)')).join(', ') : 'none'}</dd>
        <dt>Config</dt><dd>${c.info.dataSize} bytes</dd>
      </dl>
      ${warnings.map((w) => `<div class="warn bad">${esc(w)}</div>`).join('')}
    </section>`;
}

function renameCard(c: Connected) {
  const name = c.names.deviceName || (c.names.profiles.length === 1 ? c.names.profiles[0].name : '');
  const overriding = c.names.profiles.filter((p) => p.name && p.name !== c.names.deviceName);
  return `
    <section class="card">
      <h2>Rename controller</h2>
      <p class="muted">The name Windows, consoles, phones and games show, over USB and Bluetooth.</p>
      <label for="name">Name</label>
      <input type="text" id="name" maxlength="${MAX_NAME_BYTES}" value="${esc(name)}" list="product-names" autocomplete="off" />
      <datalist id="product-names">${branding.productNames.map((n) => `<option value="${esc(n)}"></option>`).join('')}</datalist>
      <div class="error-text" id="name-error"></div>
      <label for="manufacturer">Manufacturer <span class="muted">(USB only)</span></label>
      <input type="text" id="manufacturer" maxlength="${MAX_NAME_BYTES}" value="${esc(c.names.manufacturerName)}" placeholder="${esc(DEFAULT_MANUFACTURER)}" autocomplete="off" />
      <div class="error-text" id="manufacturer-error"></div>
      <label class="check"><input type="checkbox" id="match" checked />
        <span>Use this name for every profile too, so USB and Bluetooth always show it
        ${overriding.length ? `<br /><span class="muted">Profiles named ${overriding.map((p) => `"${esc(p.name)}"`).join(', ')} show that name instead otherwise.</span>` : ''}</span>
      </label>
      <div class="preview" id="name-preview"></div>
      <div class="row">
        <button class="primary" id="rename" ${busy ? 'disabled' : ''}>Rename and save</button>
        ${branding.vendor ? `<button id="use-vendor" ${busy ? 'disabled' : ''}>Manufacturer: ${esc(branding.vendor)}</button>` : ''}
      </div>
    </section>`;
}

function bindRename(c: Connected) {
  const nameEl = document.getElementById('name') as HTMLInputElement;
  const manuEl = document.getElementById('manufacturer') as HTMLInputElement;
  const matchEl = document.getElementById('match') as HTMLInputElement;
  const button = document.getElementById('rename') as HTMLButtonElement;
  const update = () => {
    const nameErr = validateName(nameEl.value);
    const manuErr = validateName(manuEl.value, { allowEmpty: true });
    document.getElementById('name-error')!.textContent = nameEl.value || nameEl.matches(':focus') ? nameErr ?? '' : '';
    document.getElementById('manufacturer-error')!.textContent = manuErr ?? '';
    button.disabled = busy || !!nameErr || !!manuErr;
    if (nameErr) {
      document.getElementById('name-preview')!.textContent = '';
      return;
    }
    const preview = effectiveNames(
      readNames(applyNames(c.config.main, { deviceName: nameEl.value, manufacturerName: manuEl.value, matchProfiles: matchEl.checked })),
    );
    document.getElementById('name-preview')!.innerHTML = `
      USB: <strong>${preview.usb.map(esc).join(' / ')}</strong> ·
      Bluetooth: <strong>${preview.bluetooth.map(esc).join(' / ')}</strong>
      ${preview.matches ? '' : '<br /><span class="muted">USB and Bluetooth can show different names, depending on the profile running.</span>'}`;
  };
  nameEl.oninput = manuEl.oninput = matchEl.onchange = update;
  update();
  const vendorButton = document.getElementById('use-vendor');
  if (vendorButton)
    vendorButton.onclick = () => {
      manuEl.value = branding.vendor.slice(0, MAX_NAME_BYTES);
      update();
    };
  button.onclick = () => {
    const main = applyNames(c.config.main, { deviceName: nameEl.value, manufacturerName: manuEl.value, matchProfiles: matchEl.checked });
    void writeAndSave({ main, aux: c.config.aux }, `Renamed to "${nameEl.value}".`);
  };
}

function presetCard() {
  if (!presets.length) return '';
  return `
    <section class="card">
      <h2>Presets</h2>
      <p class="muted">Sets the controller up as one of these products. Its Bluetooth pairings are kept.</p>
      <div class="presets">
        ${presets.map((p, i) => `<button data-preset="${i}" ${busy ? 'disabled' : ''}>${esc(p.name)}</button>`).join('')}
      </div>
    </section>`;
}

function bindPresets(c: Connected) {
  document.querySelectorAll<HTMLButtonElement>('[data-preset]').forEach((b) => {
    b.onclick = () => {
      const preset = presets[Number(b.dataset.preset)];
      if (!confirm(`Replace this controller's settings with "${preset.name}"?`)) return;
      const main = applyNames(preset.main, { deviceName: preset.name, matchProfiles: true });
      // The controller's own pairings and cycle states, not the preset's
      void writeAndSave({ main, aux: c.config.aux }, `Preset "${preset.name}" written.`);
    };
  });
}

function backupCard() {
  return `
    <section class="card">
      <h2>Backup</h2>
      <p class="muted">Save this controller's settings to a file, or put saved settings back.</p>
      <div class="row">
        <button id="backup" ${busy ? 'disabled' : ''}>Download backup</button>
        <button id="restore" ${busy ? 'disabled' : ''}>Restore from file…</button>
        <input type="file" id="restore-file" accept=".json,application/json" hidden />
      </div>
    </section>`;
}

function bindBackup(c: Connected) {
  document.getElementById('backup')!.onclick = () => {
    const file: ConfigFile = makeConfigFile(c.config, { ...c.version, board: c.board });
    const safe = file.name.replace(/[^A-Za-z0-9 _-]+/g, '').trim() || 'controller';
    download(`${safe} backup.json`, JSON.stringify(file, null, 2));
  };
  const input = document.getElementById('restore-file') as HTMLInputElement;
  document.getElementById('restore')!.onclick = () => input.click();
  input.onchange = async () => {
    const f = input.files?.[0];
    if (!f) return;
    try {
      const backup = parseConfigFile(await f.text());
      if (!confirm(`Replace this controller's settings with the backup "${backup.name}"?`)) return;
      void writeAndSave({ main: backup.main, aux: backup.aux }, `Restored "${backup.name}".`);
    } catch (e) {
      alert((e as Error).message);
    }
  };
}

function advancedCard(c: Connected) {
  let json = '';
  try {
    json = JSON.stringify(Config.toObject(Config.decode(c.config.main), { enums: String, bytes: String }), null, 2);
  } catch (e) {
    json = `Could not decode: ${(e as Error).message}`;
  }
  return `
    <section class="card">
      <h2>Advanced</h2>
      <div class="row">
        <button id="reload" ${busy ? 'disabled' : ''}>Read again</button>
        <button id="reboot" ${busy ? 'disabled' : ''}>Restart controller</button>
        <button id="bootloader" ${busy ? 'disabled' : ''}>Firmware update mode (UF2)</button>
        <button id="disconnect" ${busy ? 'disabled' : ''}>Disconnect</button>
      </div>
      <details><summary class="muted">Config as JSON (read only)</summary><pre>${esc(json)}</pre></details>
    </section>`;
}

function bindAdvanced(c: Connected) {
  document.getElementById('reload')!.onclick = () =>
    void run('Reading config…', async () => {
      const { info, main, aux } = await c.client.readConfig(progress('Reading config'));
      Object.assign(c, { info, config: { main, aux }, names: readNames(main), seller: sellerBranding(main) });
      setStatus('Config read', 1);
    });
  document.getElementById('reboot')!.onclick = () =>
    void run('Restarting…', async () => {
      reconnectUntil = Date.now() + RECONNECT_WINDOW_MS;
      await c.client.reboot();
      setStatus('Restart sent', 1);
    });
  document.getElementById('bootloader')!.onclick = () => {
    if (!confirm('Restart into firmware update mode? The controller shows up as a drive; copy a firmware .uf2 onto it.')) return;
    void run('Entering firmware update mode…', async () => {
      await c.client.bootloader();
      current = undefined;
      setStatus('In firmware update mode: copy the .uf2 onto the drive that appeared', 1);
    });
  };
  document.getElementById('disconnect')!.onclick = () => void disconnect();
}

// ---------------------------------------------------------------- start
document.title = branding.toolName;
document.getElementById('tool-name')!.textContent = branding.toolName;
(document.getElementById('logo') as HTMLImageElement).src = branding.logoUrl;
(document.getElementById('favicon') as HTMLLinkElement).href = branding.iconUrl;
const rootStyle = document.documentElement.style;
rootStyle.setProperty('--primary', branding.colors.primary);
rootStyle.setProperty('--warning', branding.colors.warning);
rootStyle.setProperty('--error', branding.colors.error);
render();
