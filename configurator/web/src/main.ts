import './style.css';
import { loadPresets, makeConfigFile, parseConfigFile, type LoadedConfigFile } from './backup';
import { loadBranding, sellerBranding, type SellerBranding } from './branding';
import { SantrollerClient, type ConfigInfoData, type DeviceConfig, type HidLike } from './client';
import { decodeConfig, encodeConfig, unknownTopLevelFields, type ConfigObject } from './config-codec';
import type { LiveEvent } from './events';
import { FakeSantroller } from './fake-device';
import { checkOta, downloadFile, otaUpdate, requestOldControllerBootloader, writeUf2ToDrive } from './flash';
import { inputLabel, outputLabel, subtypeLabel, type Legend } from './labels';
import { DEFAULT_BT_NAME, DEFAULT_MANUFACTURER, DEFAULT_USB_NAME, MAX_NAME_BYTES, validateName } from './names';
import { Config, root } from './proto';
import { addConfigToUf2, type FirmwareLayout } from './uf2-config';
import { card, field, h, region } from './ui/dom';
import { createDefault, messageForm } from './ui/schema-form';

// The config interface: HID_USAGE_PAGE_VENDOR (0xFF00), usage 1 (desc_hid_report_config)
const HID_FILTERS: HIDDeviceFilter[] = [{ usagePage: 0xff00, usage: 0x01 }];
const RECONNECT_WINDOW_MS = 20000;
const CONFIG_CAPACITY = 32768 - 24;
const Mapping = root.lookupType('proto.Mapping');
const Led = root.lookupType('proto.Led');
const ProfileOpts = root.lookupType('proto.ProfileOpts');
const ProfileAssignment = root.lookupType('proto.ProfileAssignment');

const branding = loadBranding();
const presets = loadPresets();
const app = document.getElementById('app')!;
const statusText = document.getElementById('status-text')!;
const statusBar = document.getElementById('status-bar')!;
const isDemo = new URLSearchParams(location.search).has('demo');

interface FirmwareBundle extends FirmwareLayout {
  version: string;
  build: number;
  uf2: string;
  ota: string;
}

interface Session {
  client: SantrollerClient;
  device: HidLike;
  version: { version: string; build: number };
  board: string;
  info: ConfigInfoData;
  /** The config as the controller has it */
  stored: DeviceConfig;
  /** The config being edited */
  config: ConfigObject;
  dirty: boolean;
  /** Fields from a newer schema that editing would drop: editing is then off */
  unknownFields: number[];
  seller?: SellerBranding;
}

type Tab = 'controller' | 'buttons' | 'leds' | 'profiles' | 'devices' | 'settings' | 'firmware' | 'backup';

let session: Session | undefined;
let busy = false;
let tab: Tab = 'controller';
let advanced = localStorage.getItem('advanced') === '1';
let legend: Legend = (localStorage.getItem('legend') as Legend) || 'xbox';
let reconnectUntil = 0;
let lastDevice: { vendorId: number; productId: number } | undefined;
let firmware: Record<string, FirmwareBundle> = {};
let stopWatching: (() => void) | undefined;
const live = new Map<number, { pressed?: boolean; raw?: number; value?: number }>();
let liveListeners: (() => void)[] = [];
let pinListener: ((pin: number) => void) | undefined;

// ---------------------------------------------------------------- helpers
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

function markDirty() {
  if (!session) return;
  session.dirty = true;
  updateDirtyBar();
}

async function loadFirmwareBundle() {
  try {
    const res = await fetch('firmware/manifest.json');
    if (res.ok) firmware = (await res.json()).boards ?? {};
  } catch {
    firmware = {};
  }
}

async function fetchBytes(path: string): Promise<Uint8Array> {
  const res = await fetch(path);
  if (!res.ok) throw new Error(`Could not load ${path} (${res.status}). Run "npm run firmware" after building the firmware.`);
  return new Uint8Array(await res.arrayBuffer());
}

/** The firmware build for a controller: its own board, or the generic RP2040 build every Three Pieces board uses */
function bundleFor(board?: string): FirmwareBundle | undefined {
  return (board && firmware[board]) || firmware.pico_w_compat || Object.values(firmware)[0];
}

function profiles(): ConfigObject[] {
  return (session?.config.profiles ?? []) as ConfigObject[];
}

// ---------------------------------------------------------------- connection
async function connect(device: HidLike) {
  await run('Connecting…', async () => {
    const client = new SantrollerClient(device);
    await client.open();
    const version = await client.getVersion();
    const board = await client.getType();
    const { info, main, aux } = await client.readConfig(progress('Reading config'));
    session = {
      client,
      device,
      version,
      board,
      info,
      stored: { main, aux },
      config: decodeConfig(main),
      dirty: false,
      unknownFields: unknownTopLevelFields(main),
      seller: sellerBranding(main),
    };
    if ('vendorId' in device) lastDevice = { vendorId: (device as HIDDevice).vendorId, productId: (device as HIDDevice).productId };
    // A controller with nothing set up yet starts on its setup
    if (!profiles().length) tab = 'controller';
    setStatus(`Connected to ${currentName()}`, 1);
  });
}

async function pickDevice() {
  if (isDemo) {
    // A simulated controller set up as one of the products (?demo=blank for one with nothing set up)
    const blank = new URLSearchParams(location.search).get('demo') === 'blank';
    const preset = presets.find((p) => p.product === 'Polybar Mini - KB2040') ?? presets[0];
    const fake = blank || !preset ? new FakeSantroller() : new FakeSantroller(preset.main, preset.aux);
    fake.board = 'pico_w_compat';
    return connect(fake);
  }
  if (!('hid' in navigator)) {
    alert('This browser cannot talk to USB controllers. Use Chrome or Edge on a computer.');
    return;
  }
  const devices = await navigator.hid.requestDevice({ filters: HID_FILTERS });
  if (devices.length) await connect(devices[0]);
}

async function disconnect() {
  stopWatching?.();
  stopWatching = undefined;
  const s = session;
  session = undefined;
  render();
  if (s) await s.client.close().catch(() => undefined);
  setStatus('Not connected');
}

if ('hid' in navigator && !isDemo) {
  navigator.hid.addEventListener('disconnect', (event) => {
    if (session && event.device === session.device) {
      session.client.stopKeepalive();
      stopWatching = undefined;
      session = undefined;
      setStatus(Date.now() < reconnectUntil ? 'Controller restarting, waiting for it to come back…' : 'Controller unplugged');
      render();
    }
  });
  navigator.hid.addEventListener('connect', (event) => {
    // After a save or update the controller restarts and can come back under a new name: pick it back up
    const d = event.device;
    if (!session && Date.now() < reconnectUntil && (!lastDevice || d.vendorId === lastDevice.vendorId)) void connect(d);
  });
  void navigator.hid.getDevices().then((devices) => {
    if (devices.length === 1 && !session) void connect(devices[0]);
  });
}

// ---------------------------------------------------------------- writing
async function writeConfig(config: DeviceConfig, label: string) {
  const s = session;
  if (!s) return;
  if (config.main.length + config.aux.length > CONFIG_CAPACITY) throw new Error(`The config is too big (${config.main.length + config.aux.length} of ${CONFIG_CAPACITY} bytes)`);
  await s.client.writeConfig(config, progress('Writing'));
  setStatus('Saving to the controller…', 1);
  reconnectUntil = Date.now() + RECONNECT_WINDOW_MS;
  await s.client.save();
  s.stored = config;
  s.config = decodeConfig(config.main);
  s.dirty = false;
  s.seller = sellerBranding(config.main);
  if (s.device.opened) {
    try {
      s.info = (await s.client.readConfig(undefined, true)).info;
    } catch {
      // restarting; the connect handler picks it back up
    }
  }
  setStatus(`Saved. ${label}`, 1);
}

function saveEdits() {
  const s = session;
  if (!s) return;
  void run('Saving…', async () => {
    const main = encodeConfig(s.config);
    await writeConfig({ main, aux: s.stored.aux }, 'Changes saved to the controller.');
  });
}

function discardEdits() {
  if (!session) return;
  session.config = decodeConfig(session.stored.main);
  session.dirty = false;
  render();
}

// ---------------------------------------------------------------- names
function currentName(): string {
  const c = session?.config;
  if (!c) return branding.toolName;
  return c.deviceName || (profiles().length === 1 ? profiles()[0].opts.name : '') || DEFAULT_USB_NAME;
}

function effective() {
  const c = session!.config;
  const usb = new Set<string>();
  const bt = new Set<string>();
  for (const p of profiles()) {
    usb.add(p.opts.name || c.deviceName || DEFAULT_USB_NAME);
    bt.add(p.opts.name || c.deviceName || DEFAULT_BT_NAME);
  }
  usb.add(c.deviceName || DEFAULT_USB_NAME);
  bt.add(c.deviceName || DEFAULT_BT_NAME);
  return { usb: [...usb], bt: [...bt] };
}

// ---------------------------------------------------------------- live inputs
let watchedUid: number | undefined;

async function watch(uid: number) {
  if (stopWatching && watchedUid === uid) return;
  stopWatching?.();
  stopWatching = undefined;
  live.clear();
  watchedUid = uid;
  if (!session) return;
  stopWatching = await session.client.watchProfile(uid, (events: LiveEvent[]) => {
    for (const e of events) {
      if (e.button) live.set(e.button.id, { ...live.get(e.button.id), pressed: e.button.state });
      if (e.axis) live.set(e.axis.id, { ...live.get(e.axis.id), raw: e.axis.stateRaw, value: e.axis.state, pressed: e.axis.state > 32767 });
      const pin = (e as { pin?: { pin: number } }).pin;
      if (pin && pinListener) pinListener(pin.pin);
    }
    for (const l of liveListeners) l();
  });
}

// ---------------------------------------------------------------- rendering
function render() {
  document.getElementById('demo-badge')!.hidden = !isDemo;
  liveListeners = [];
  if (!session) {
    stopWatching?.();
    stopWatching = undefined;
    watchedUid = undefined;
    app.replaceChildren(home());
    return;
  }
  const s = session;
  const tabs: [Tab, string, boolean][] = [
    ['controller', 'Controller', true],
    ['buttons', 'Buttons', profiles().length > 0],
    ['leds', 'LEDs', profiles().length > 0],
    ['profiles', 'Profiles', advanced],
    ['devices', 'Devices', advanced],
    ['settings', 'Settings', true],
    ['firmware', 'Firmware', true],
    ['backup', 'Backup', true],
  ];
  if (!tabs.some(([t, , show]) => t === tab && show)) tab = 'controller';
  const nav = h(
    'nav',
    { class: 'tabs' },
    tabs.filter(([, , show]) => show).map(([t, label]) => h('button', { class: t === tab ? 'tab active' : 'tab', onclick: () => { tab = t; render(); } }, label)),
    h('label', { class: 'advanced-toggle' }, h('input', { type: 'checkbox', checked: advanced, onchange: (e: Event) => { advanced = (e.target as HTMLInputElement).checked; localStorage.setItem('advanced', advanced ? '1' : '0'); render(); } }), 'Advanced'),
  );
  const view = {
    controller: controllerView,
    buttons: buttonsView,
    leds: ledsView,
    profiles: profilesView,
    devices: devicesView,
    settings: settingsView,
    firmware: firmwareView,
    backup: backupView,
  }[tab]();
  const warnings: Node[] = [];
  if (s.unknownFields.length)
    warnings.push(h('div', { class: 'warn bad' }, 'This config was made by a newer configurator or firmware: it has settings this tool does not know. Editing is off so nothing is lost; update the configurator.'));
  if (s.info.inUseByOtherTool) warnings.push(h('div', { class: 'warn bad' }, 'Another configurator has this controller open.'));
  app.replaceChildren(nav, ...warnings, h('fieldset', { class: 'view', disabled: busy || s.unknownFields.length > 0 && tab !== 'firmware' && tab !== 'backup' }, view), dirtyBar());
  updateDirtyBar();
}

function dirtyBar() {
  return h(
    'div',
    { class: 'dirty-bar', id: 'dirty-bar', hidden: true },
    h('span', null, 'You have unsaved changes'),
    h('button', { onclick: discardEdits }, 'Discard'),
    h('button', { class: 'primary', onclick: saveEdits }, 'Save to controller'),
  );
}

function updateDirtyBar() {
  const bar = document.getElementById('dirty-bar');
  if (bar) bar.hidden = !session?.dirty;
}

function home() {
  return h(
    'div',
    { class: 'stack' },
    h(
      'section',
      { class: 'card hero' },
      h('img', { src: branding.logoUrl, alt: `${branding.vendor} logo` }),
      h('h2', null, `Welcome to the ${branding.toolName}!`),
      h('p', { class: 'muted' }, 'Plug your controller in over USB, then choose it in the list your browser shows. Works in Chrome or Edge on Windows, macOS, Linux and ChromeOS.'),
      h('div', { class: 'row center' }, h('button', { class: 'primary', disabled: busy, onclick: () => void pickDevice() }, 'Connect controller')),
      isDemo ? null : h('p', { class: 'muted' }, h('a', { href: '?demo' }, 'Try it without a controller')),
    ),
    setupCard(undefined),
  );
}

// ---------------------------------------------------------------- controller tab: info, setup, rename
function controllerView() {
  const s = session!;
  const eff = effective();
  const bundle = bundleFor(s.board);
  const outdated = bundle && s.version.version !== bundle.version && s.version.build < bundle.build;
  return h(
    'div',
    { class: 'stack' },
    card(
      currentName(),
      s.seller ? h('p', { class: 'muted' }, `Configured by ${s.seller.name}`) : null,
      h('dl', { class: 'facts' },
        h('dt', null, 'USB name'), h('dd', null, eff.usb.join(' / ')),
        h('dt', null, 'Bluetooth name'), h('dd', null, eff.bt.join(' / ')),
        h('dt', null, 'Board'), h('dd', null, s.board),
        h('dt', null, 'Firmware'), h('dd', null, `${s.version.version}${s.version.build ? ` (build ${s.version.build})` : ''}`),
        h('dt', null, 'Profiles'), h('dd', null, profiles().map((p) => `${p.opts.name || '(unnamed)'} (${subtypeLabel(p.opts.deviceToEmulate)})`).join(', ') || 'Not set up'),
        h('dt', null, 'Config'), h('dd', null, `${s.stored.main.length + s.stored.aux.length} of ${CONFIG_CAPACITY} bytes`),
      ),
      outdated ? h('div', { class: 'warn' }, `Firmware ${bundle!.version} (build ${bundle!.build}) is available. `, h('button', { class: 'small', onclick: () => { tab = 'firmware'; render(); } }, 'Update')) : null,
      s.info.needsUf2Update ? h('div', { class: 'warn bad' }, 'This controller needs its firmware reinstalled from a UF2 (see Firmware).') : null,
    ),
    setupCard(s),
    renameCard(s),
  );
}

/** Pick a product and write it: "Erase and Configure" / "Reset to factory" from the old tool */
function setupCard(s: Session | undefined) {
  if (!presets.length) return null;
  const sections = [...new Set(presets.map((p) => p.section ?? p.name))];
  const current = s ? presets.find((p) => p.product && p.product === s.config.deviceName) : undefined;
  let section = current?.section ?? sections[0];
  const r = region(() => {
    const variants = presets.filter((p) => (p.section ?? p.name) === section);
    const variantSelect = h('select', null, variants.map((p) => h('option', { value: String(presets.indexOf(p)), selected: p === current }, p.product ?? p.name)));
    const chosen = () => presets[Number(variantSelect.value)];
    const actions: Node[] = [];
    if (s) {
      actions.push(
        h('button', { class: 'primary', disabled: busy, onclick: () => applyPreset(chosen()) }, current ? 'Reset to factory' : 'Configure as this product'),
      );
    }
    actions.push(h('button', { class: s ? '' : 'primary', disabled: busy, onclick: () => eraseAndConfigure(chosen()) }, 'Erase and Configure (install firmware)'));
    return h(
      'div',
      null,
      field('Device type', h('select', { onchange: (e: Event) => { section = (e.target as HTMLSelectElement).value; r.refresh(); } }, sections.map((x) => h('option', { value: x, selected: x === section }, x)))),
      field('Device variant', variantSelect),
      h('div', { class: 'row' }, actions),
    );
  });
  return card(
    s ? 'Product' : 'Set up a controller',
    h('p', { class: 'muted' }, s
      ? 'Write a product\'s settings to this controller. Its Bluetooth pairings are kept.'
      : 'Installs this configurator\'s firmware with the product\'s settings, for a new controller or one still running the old firmware.'),
    r.el,
  );
}

function applyPreset(preset: LoadedConfigFile) {
  const s = session;
  if (!s || !confirm(`Replace this controller's settings with "${preset.product ?? preset.name}"?`)) return;
  void run('Writing product settings…', () => writeConfig({ main: preset.main, aux: s.stored.aux }, `Set up as ${preset.product ?? preset.name}.`));
}

function eraseAndConfigure(preset: LoadedConfigFile) {
  void run('Preparing firmware…', async () => {
    const bundle = bundleFor(session?.board);
    if (!bundle) throw new Error('No firmware is bundled with this configurator. Build it and run "npm run firmware" (see README).');
    const fw = await fetchBytes(`firmware/${bundle.uf2}`);
    const uf2 = addConfigToUf2(fw, preset.main, preset.aux, bundle);
    const filename = `${(preset.product ?? preset.name).replace(/[^A-Za-z0-9 _-]+/g, '').trim()}.uf2`;
    // Get the controller into its UF2 bootloader: this firmware over HID, the old firmware over WebUSB
    if (session) {
      if (!confirm('The controller restarts into update mode, then the firmware and settings are written. Continue?')) return;
      await session.client.bootloader();
      session = undefined;
    } else if (confirm('Is the controller plugged in and running the old firmware? OK puts it into update mode now. Cancel if it is already showing as a drive (RPI-RP2), or to do that by holding its BOOT button while plugging it in.')) {
      const sent = await requestOldControllerBootloader();
      if (sent === 'unsupported') alert('This browser cannot do that. Hold the BOOT button while plugging the controller in instead.');
    }
    setStatus('Waiting for the update drive. Choose the RPI-RP2 drive in the next window.', 0.5);
    alert('Next, choose the drive called RPI-RP2 (or RP2350) when your browser asks for a folder.');
    const result = await writeUf2ToDrive(uf2, filename);
    if (result === 'written') setStatus(`Installed. The controller restarts as ${preset.product ?? preset.name}.`, 1);
    else {
      downloadFile(uf2, filename);
      setStatus(`Downloaded ${filename}: copy it onto the RPI-RP2 drive to install it.`, 1);
    }
  });
}

function renameCard(s: Session) {
  const c = s.config;
  const nameEl = h('input', { type: 'text', maxlength: MAX_NAME_BYTES, value: c.deviceName ?? '', list: 'product-names', autocomplete: 'off' });
  const manuEl = h('input', { type: 'text', maxlength: MAX_NAME_BYTES, value: c.manufacturerName ?? '', placeholder: DEFAULT_MANUFACTURER, autocomplete: 'off' });
  const matchEl = h('input', { type: 'checkbox', checked: true });
  const errorEl = h('div', { class: 'error-text' });
  const preview = h('div', { class: 'preview' });
  const button = h('button', { class: 'primary' }, 'Rename');
  const names = [...new Set([...branding.productNames, ...presets.map((p) => p.product ?? p.name)])];
  const update = () => {
    const err = validateName(nameEl.value) ?? validateName(manuEl.value, { allowEmpty: true });
    errorEl.textContent = nameEl.value ? err ?? '' : '';
    button.disabled = !!err;
    const others = profiles().filter((p) => p.opts.name && p.opts.name !== nameEl.value).map((p) => p.opts.name);
    preview.textContent = err ? '' : matchEl.checked || !others.length
      ? `USB and Bluetooth: ${nameEl.value}`
      : `USB / Bluetooth show the profile name (${others.join(', ')}) while that profile runs, ${nameEl.value} otherwise`;
  };
  nameEl.oninput = manuEl.oninput = matchEl.onchange = update;
  button.onclick = () => {
    c.deviceName = nameEl.value;
    if (manuEl.value) c.manufacturerName = manuEl.value;
    else delete c.manufacturerName;
    if (matchEl.checked) for (const p of profiles()) p.opts.name = nameEl.value;
    saveEdits();
  };
  update();
  return card(
    'Rename',
    h('p', { class: 'muted' }, 'The name Windows, consoles, phones and games show, over USB and Bluetooth.'),
    field('Name', nameEl),
    h('datalist', { id: 'product-names' }, names.map((n) => h('option', { value: n }))),
    field('Manufacturer (USB only)', manuEl),
    h('label', { class: 'check' }, matchEl, h('span', null, 'Use this name for every profile too, so USB and Bluetooth always show it')),
    errorEl,
    preview,
    h('div', { class: 'row' }, button, branding.vendor ? h('button', { onclick: () => { manuEl.value = branding.vendor.slice(0, MAX_NAME_BYTES); update(); } }, `Manufacturer: ${branding.vendor}`) : null),
  );
}

// ---------------------------------------------------------------- buttons tab: bindings with live inputs
let selectedProfile = 0;

function profilePicker(onPick: () => void) {
  const list = profiles();
  if (selectedProfile >= list.length) selectedProfile = 0;
  if (list.length < 2) return null;
  return field('Profile', h('select', { onchange: (e: Event) => { selectedProfile = Number((e.target as HTMLSelectElement).value); onPick(); } }, list.map((p, i) => h('option', { value: String(i), selected: i === selectedProfile }, `${p.opts.name || 'Profile ' + (i + 1)} (${subtypeLabel(p.opts.deviceToEmulate)})`))));
}

function buttonsView() {
  const s = session!;
  const profile = profiles()[selectedProfile] ?? profiles()[0];
  void watch(profile.opts.uid);
  const legendSelect = h('select', { onchange: (e: Event) => { legend = (e.target as HTMLSelectElement).value as Legend; localStorage.setItem('legend', legend); render(); } },
    (['xbox', 'playstation', 'switch'] as Legend[]).map((l) => h('option', { value: l, selected: l === legend }, { xbox: 'Xbox', playstation: 'PlayStation', switch: 'Switch' }[l])));
  const mappings: ConfigObject[] = (profile.mappings ??= []);
  const list = region((refresh) => h('div', { class: 'bindings' }, mappings.map((m, i) => bindingRow(profile, m, i, refresh))));
  return h(
    'div',
    { class: 'stack' },
    card(
      'Buttons',
      h('div', { class: 'row' }, profilePicker(render), field('Button names', legendSelect)),
      h('p', { class: 'muted' }, 'Press buttons on the controller to see them light up here.'),
      list.el,
      advanced
        ? h('div', { class: 'row' }, h('button', { onclick: () => { mappings.push({ mapping: { gamepadButton: 1 }, input: { gpio: { pin: 0, pinMode: 2, analog: false } } }); markDirty(); list.refresh(); } }, 'Add binding'))
        : null,
    ),
    s.config.profiles?.length ? null : card('Not set up', h('p', null, 'Set the controller up as a product on the Controller tab first.')),
  );
}

function isAxis(m: ConfigObject) {
  return Object.keys(m.mapping ?? {}).some((k) => /Axis$/.test(k)) && m.pressed === undefined;
}

function bindingRow(profile: ConfigObject, m: ConfigObject, index: number, refreshList: () => void) {
  const subtype = profile.opts.deviceToEmulate;
  const axis = isAxis(m);
  const indicator = h('span', { class: 'live' });
  const raw = h('span', { class: 'live-raw muted' });
  const updateLive = () => {
    const v = live.get(index);
    indicator.classList.toggle('on', !!v?.pressed);
    if (axis) {
      const value = v?.value ?? 0;
      indicator.style.setProperty('--fill', `${Math.round((value / 65535) * 100)}%`);
      raw.textContent = v?.raw !== undefined ? `raw ${v.raw}` : '';
    }
  };
  liveListeners.push(updateLive);
  updateLive();
  if (axis) indicator.classList.add('bar');
  const details: Node[] = [];
  if (axis) {
    const num = (key: string, label: string) =>
      field(label, h('input', { type: 'number', value: m[key] ?? '', min: 0, max: 65535, oninput: (e: Event) => { const v = (e.target as HTMLInputElement).value; if (v === '') delete m[key]; else m[key] = Number(v); markDirty(); } }));
    const capture = (key: string) => () => {
      const v = live.get(index)?.raw;
      if (v === undefined) return alert('Move the control first, so its value shows.');
      m[key] = v;
      markDirty();
      refreshList();
    };
    details.push(
      h('div', { class: 'row' }, num('min', 'Minimum'), num('max', 'Maximum'), num('center', 'Center'), num('deadzone', 'Deadzone')),
      h('div', { class: 'row' },
        h('button', { class: 'small', onclick: capture('min') }, 'Set minimum from current'),
        h('button', { class: 'small', onclick: capture('max') }, 'Set maximum from current'),
        h('button', { class: 'small', onclick: capture('center') }, 'Set center from current'),
        h('button', { class: 'small', onclick: () => { [m.min, m.max] = [m.max ?? 65535, m.min ?? 0]; markDirty(); refreshList(); } }, 'Invert'),
      ),
    );
  } else {
    const ms = m.debounce100us !== undefined ? m.debounce100us / 10 : m.debounce ?? 0;
    details.push(field('Debounce (ms)', h('input', { type: 'number', min: 0, max: 100, step: 0.1, value: ms, oninput: (e: Event) => { m.debounce100us = Math.round(Number((e.target as HTMLInputElement).value) * 10); delete m.debounce; markDirty(); } })));
  }
  if (advanced) {
    const editor = h('div', { class: 'advanced-editor', hidden: true }, messageForm(Mapping, m, { onChange: () => { markDirty(); label.textContent = outputLabel(m.mapping, subtype, legend); source.textContent = inputLabel(m.input); } }));
    details.push(
      h('div', { class: 'row' },
        h('button', { class: 'small', onclick: () => { editor.hidden = !editor.hidden; } }, 'Edit input and output'),
        h('button', { class: 'small', onclick: () => detectInto(m, refreshList) }, 'Detect pin'),
        h('button', { class: 'small', onclick: () => { profile.mappings.splice(index, 1); markDirty(); refreshList(); } }, 'Remove'),
      ),
      editor,
    );
  }
  const label = h('strong', null, outputLabel(m.mapping, subtype, legend));
  const source = h('span', { class: 'muted' }, inputLabel(m.input));
  return h('details', { class: 'binding' }, h('summary', null, indicator, label, source, raw), h('div', { class: 'binding-body' }, details));
}

function detectInto(m: ConfigObject, refreshList: () => void) {
  const s = session;
  if (!s) return;
  const analog = !!m.input?.gpio?.analog;
  setStatus(`Press (or move) the control now… (10 seconds)`, 0.5);
  pinListener = (pin) => {
    pinListener = undefined;
    m.input = { gpio: { pin, pinMode: analog ? 3 : 2, analog } };
    markDirty();
    refreshList();
    setStatus(`Found GPIO ${pin}`, 1);
  };
  void s.client.detectPin(analog);
}

// ---------------------------------------------------------------- LEDs tab
function hex(r = 0, g = 0, b = 0) {
  return '#' + [r, g, b].map((x) => Math.max(0, Math.min(255, x)).toString(16).padStart(2, '0')).join('');
}

function ledsView() {
  const profile = profiles()[selectedProfile] ?? profiles()[0];
  const leds: ConfigObject[] = (profile.leds ??= []);
  const list = region((refresh) =>
    h('div', { class: 'stack' },
      leds.length ? null : h('p', { class: 'muted' }, 'This profile has no LEDs.'),
      leds.map((led, i) => ledRow(profile, led, i, refresh)),
      advanced ? h('div', { class: 'row' }, h('button', { onclick: () => { leds.push(createDefault(Led)); markDirty(); refresh(); } }, 'Add LED')) : null,
    ),
  );
  return card('LEDs', profilePicker(render), list.el);
}

function ledRow(profile: ConfigObject, led: ConfigObject, index: number, refreshList: () => void) {
  const rgb = led.device?.rgb;
  const input = led.mapping?.inputMapping?.input;
  const target = input ? (profile.mappings ?? []).find((m: ConfigObject) => JSON.stringify(m.input) === JSON.stringify(input)) : undefined;
  const title = target ? outputLabel(target.mapping, profile.opts.deviceToEmulate, legend) : input ? inputLabel(input) : `LED ${index + 1}`;
  const parts: Node[] = [];
  if (rgb) {
    const colour = (prefix: 'start' | 'end', label: string) =>
      field(label, h('input', { type: 'color', value: hex(rgb[`${prefix}R`], rgb[`${prefix}G`], rgb[`${prefix}B`]), oninput: (e: Event) => {
        const v = (e.target as HTMLInputElement).value;
        rgb[`${prefix}R`] = parseInt(v.slice(1, 3), 16);
        rgb[`${prefix}G`] = parseInt(v.slice(3, 5), 16);
        rgb[`${prefix}B`] = parseInt(v.slice(5, 7), 16);
        if (prefix === 'start') rgb.hasStart = true;
        markDirty();
      } }));
    parts.push(
      h('div', { class: 'row' },
        colour('start', input ? 'Released' : 'Off'),
        colour('end', input ? 'Pressed' : 'On'),
        field('Brightness', h('input', { type: 'range', min: 0, max: 255, value: rgb.endW ?? 255, oninput: (e: Event) => { rgb.startW = rgb.endW = Number((e.target as HTMLInputElement).value); markDirty(); } })),
      ),
      h('p', { class: 'muted' }, `LED ${(rgb.activeLed ?? []).map((x: number) => x + 1).join(', ')}`),
    );
  }
  if (advanced || !rgb) {
    parts.push(h('details', null, h('summary', null, 'All LED settings'), messageForm(Led, led, { onChange: markDirty })));
    if (advanced) parts.push(h('button', { class: 'small', onclick: () => { profile.leds.splice(index, 1); markDirty(); refreshList(); } }, 'Remove'));
  }
  return h('div', { class: 'led' }, h('h3', null, title), parts);
}

// ---------------------------------------------------------------- advanced: profiles, devices
function profilesView() {
  const list = region((refresh) =>
    h('div', { class: 'stack' },
      profiles().map((p, i) =>
        card(
          `${p.opts.name || 'Profile ' + (i + 1)} (${subtypeLabel(p.opts.deviceToEmulate)})`,
          h('p', { class: 'muted' }, 'Profiles are tried in order: the first whose assignments all match runs. A profile earlier in the list that takes the local inputs wins over later ones.'),
          h('details', { open: true }, h('summary', null, 'Options'), messageForm(ProfileOpts, p.opts, { onChange: markDirty })),
          h('details', null, h('summary', null, 'When it runs (assignments)'),
            h('div', { class: 'stack' }, (p.assignments ??= []).map((a: ConfigObject, j: number) =>
              h('div', { class: 'form-item' }, h('h4', null, `Rule ${j + 1}`), messageForm(ProfileAssignment, a, { onChange: markDirty }),
                h('button', { class: 'small', onclick: () => { p.assignments.splice(j, 1); markDirty(); refresh(); } }, 'Remove rule'))),
              h('button', { class: 'small', onclick: () => { p.assignments.push({ assignments: [] }); markDirty(); refresh(); } }, 'Add rule'))),
          h('div', { class: 'row' },
            h('button', { class: 'small', disabled: i === 0, onclick: () => { const ps = session!.config.profiles; [ps[i - 1], ps[i]] = [ps[i], ps[i - 1]]; markDirty(); refresh(); } }, 'Move up'),
            h('button', { class: 'small', onclick: () => { const copy = structuredClone(p); copy.opts.uid = nextUid(); session!.config.profiles.splice(i + 1, 0, copy); markDirty(); refresh(); } }, 'Duplicate'),
            h('button', { class: 'small', onclick: () => { if (confirm('Delete this profile?')) { session!.config.profiles.splice(i, 1); markDirty(); refresh(); } } }, 'Delete'),
          ),
        ),
      ),
      h('button', { onclick: () => {
        const p = createDefault(root.lookupType('proto.Profile'));
        p.opts = { ...createDefault(ProfileOpts), uid: nextUid(), name: currentName(), faceButtonMappingMode: 1, deviceToEmulate: 1, deviceSlotIdVersion: 1 };
        p.assignments = [{ assignments: [{ consoleType: {} }, { localInputs: {} }] }];
        (session!.config.profiles ??= []).push(p);
        markDirty();
        refresh();
      } }, 'Add profile'),
    ),
  );
  return list.el;
}

function nextUid() {
  return Math.max(0, ...profiles().map((p) => p.opts.uid)) + 1;
}

function devicesView() {
  const c = session!.config;
  c.devices ??= [];
  const hide = Object.keys(Config.fields).filter((f) => f !== 'devices');
  return card('Devices', h('p', { class: 'muted' }, 'Hardware attached to the board: LED strips, accelerometers, Wii / PS2 / USB host inputs, Bluetooth, displays and more. Each has an id that inputs and LEDs refer to.'), messageForm(Config, c, { onChange: markDirty, hide }));
}

// ---------------------------------------------------------------- settings, firmware, backup
function settingsView() {
  const c = session!.config;
  const hide = ['devices', 'profiles', 'guiConfig', 'brandingSummary', 'deviceName', 'manufacturerName'];
  return h(
    'div',
    { class: 'stack' },
    card('Controller settings', h('p', { class: 'muted' }, 'Settings for the whole controller. Leave a setting on "default" to use the firmware\'s.'), messageForm(Config, c, { onChange: markDirty, hide })),
    advanced
      ? card('Seller branding and labels', h('p', { class: 'muted' }, 'Labels and seller branding the configurator shows. The firmware ignores these.'), messageForm(Config, c, { onChange: markDirty, hide: Object.keys(Config.fields).filter((f) => f !== 'guiConfig') }))
      : null,
  );
}

function firmwareView() {
  const s = session!;
  const bundle = bundleFor(s.board);
  const ota = checkOta(s.info);
  return h(
    'div',
    { class: 'stack' },
    card(
      'Firmware',
      h('dl', { class: 'facts' },
        h('dt', null, 'On the controller'), h('dd', null, `${s.version.version}${s.version.build ? ` (build ${s.version.build})` : ''}`),
        h('dt', null, 'In this configurator'), h('dd', null, bundle ? `${bundle.version} (build ${bundle.build})` : 'none (run "npm run firmware")'),
      ),
      ota.ok ? null : h('div', { class: 'warn' }, ota.reason),
      h('div', { class: 'row' },
        h('button', { class: 'primary', disabled: !bundle || !ota.ok, onclick: () => updateOverUsb(bundle!) }, 'Update firmware'),
        h('button', { disabled: !bundle, onclick: () => reinstallUf2(bundle!) }, 'Reinstall from UF2 (keeps settings)'),
      ),
      h('p', { class: 'muted' }, 'Updating keeps the controller\'s settings. Reinstalling from a UF2 is for controllers that need it, and puts the current settings back with the firmware.'),
    ),
    card(
      'Restart',
      h('div', { class: 'row' },
        h('button', { onclick: () => void run('Restarting…', async () => { reconnectUntil = Date.now() + RECONNECT_WINDOW_MS; await s.client.reboot(); }) }, 'Restart controller'),
        h('button', { onclick: () => { if (confirm('Restart into update mode? The controller shows up as a drive.')) void run('Entering update mode…', async () => { await s.client.bootloader(); session = undefined; setStatus('In update mode: copy a .uf2 onto the RPI-RP2 drive', 1); }); } }, 'Update mode (UF2 drive)'),
        h('button', { onclick: () => void disconnect() }, 'Disconnect'),
      ),
    ),
  );
}

function updateOverUsb(bundle: FirmwareBundle) {
  const s = session;
  if (!s) return;
  void run('Updating firmware…', async () => {
    const image = await fetchBytes(`firmware/${bundle.ota}`);
    reconnectUntil = Date.now() + 60000;
    await otaUpdate(s.client, image, progress('Uploading firmware'), { info: s.info });
    session = undefined;
    setStatus('Firmware installed. The controller is restarting…', 1);
  });
}

function reinstallUf2(bundle: FirmwareBundle) {
  const s = session;
  if (!s) return;
  void run('Preparing firmware…', async () => {
    const fw = await fetchBytes(`firmware/${bundle.uf2}`);
    const uf2 = addConfigToUf2(fw, s.stored.main, s.stored.aux, bundle);
    if (!confirm('The controller restarts into update mode. Then choose the RPI-RP2 drive when your browser asks for a folder.')) return;
    await s.client.bootloader();
    session = undefined;
    const result = await writeUf2ToDrive(uf2, 'santroller.uf2');
    if (result !== 'written') {
      downloadFile(uf2, 'santroller.uf2');
      setStatus('Downloaded santroller.uf2: copy it onto the RPI-RP2 drive.', 1);
    } else setStatus('Firmware reinstalled.', 1);
  });
}

function backupView() {
  const s = session!;
  const input = h('input', { type: 'file', accept: '.json,application/json', hidden: true });
  input.onchange = async () => {
    const f = input.files?.[0];
    if (!f) return;
    try {
      const backup = parseConfigFile(await f.text());
      if (!confirm(`Replace this controller's settings with the backup "${backup.name}"?`)) return;
      void run('Restoring…', () => writeConfig({ main: backup.main, aux: backup.aux }, `Restored "${backup.name}".`));
    } catch (e) {
      alert((e as Error).message);
    }
  };
  let json = '';
  try {
    json = JSON.stringify(Config.toObject(Config.decode(s.stored.main), { enums: String, bytes: String }), null, 2);
  } catch (e) {
    json = `Could not decode: ${(e as Error).message}`;
  }
  return h(
    'div',
    { class: 'stack' },
    card('Backup', h('p', { class: 'muted' }, 'Save this controller\'s settings to a file, or put saved settings back.'),
      h('div', { class: 'row' },
        h('button', { onclick: () => {
          const file = makeConfigFile(s.stored, { ...s.version, board: s.board });
          const safe = file.name.replace(/[^A-Za-z0-9 _-]+/g, '').trim() || 'controller';
          downloadFile(new TextEncoder().encode(JSON.stringify(file, null, 2)), `${safe} backup.json`);
        } }, 'Download backup'),
        h('button', { onclick: () => input.click() }, 'Restore from file…'),
        input,
      ),
    ),
    advanced ? card('Config as JSON', h('details', null, h('summary', null, 'Show'), h('pre', null, json))) : null,
  );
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
void loadFirmwareBundle().then(render);
render();
