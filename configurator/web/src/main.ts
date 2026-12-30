import './style.css';
import { loadPresets, makeConfigFile, parseConfigFile, type LoadedConfigFile } from './backup';
import { loadBranding, sellerBranding, type SellerBranding } from './branding';
import { SantrollerClient, type ConfigInfoData, type DeviceConfig, type HidLike } from './client';
import { decodeConfig, encodeConfig, unknownTopLevelFields, type ConfigObject } from './config-codec';
import type { LiveEvent } from './events';
import { FakeSantroller } from './fake-device';
import { checkOta, downloadFile, otaUpdate, requestOldControllerBootloader, writeUf2ToDrive } from './flash';
import { inputLabel, outputLabel, subtypeLabel, type Legend } from './labels';
import { applyNames, DEFAULT_BT_NAME, DEFAULT_MANUFACTURER, DEFAULT_USB_NAME, MAX_NAME_BYTES, NAME_COLORS, splitNameTag, validateName, withNameTag } from './names';
import { Config, root } from './proto';
import { addConfigToUf2, type FirmwareLayout } from './uf2-config';
import { LEVELS, captureGlobalErrors, clearLog, errorData, errorText, formatEntry, forwardLog, getEntries, getLevel, logText, logger, onLog, setLevel, type Level } from './log';
import { compatibilityView } from './ui/compatibility-view';
import { controllerList, describeHid, quickTest, type ControllerEntry } from './ui/controller-cards';
import { controllerHeader, setSaveState, sidebar, type Page, type SidebarController } from './ui/shell';
import { version as appVersion } from '../package.json';
import { card, field, h, region } from './ui/dom';
import { createDefault, messageForm } from './ui/schema-form';
import { liveView } from './ui/live-view';
import { askStep } from './ui/step-dialog';

// The config interface: HID_USAGE_PAGE_VENDOR (0xFF00), usage 1 (desc_hid_report_config)
const HID_FILTERS: HIDDeviceFilter[] = [{ usagePage: 0xff00, usage: 0x01 }];
/**
 * Logitech Unifying / Bolt / Lightspeed receivers expose the same vendor usage, so they show up in the picker
 * and refuse every report. Hidden by product id only: the controller itself can use Logitech's vendor id.
 */
const HID_EXCLUSIONS: HIDDeviceFilter[] = [0xc52b, 0xc52f, 0xc532, 0xc534, 0xc539, 0xc53a, 0xc53d, 0xc53f, 0xc541, 0xc545, 0xc547, 0xc548].map((productId) => ({ vendorId: 0x046d, productId }));
const NOT_LISTED_HELP =
  "Your controller isn't listed if it's still on the old (original Three Pieces) firmware: Connect controller only finds controllers on this firmware. Use Set up a controller → Erase and Configure to install it first.";
const RECONNECT_WINDOW_MS = 20000;
const CONFIG_CAPACITY = 32768 - 24;
const Mapping = root.lookupType('proto.Mapping');
const Led = root.lookupType('proto.Led');
const ProfileOpts = root.lookupType('proto.ProfileOpts');
const ProfileAssignment = root.lookupType('proto.ProfileAssignment');

captureGlobalErrors();
const log = logger('app');
const branding = loadBranding();
const presets = loadPresets();
const app = document.getElementById('app')!;
const sidebarEl = document.getElementById('sidebar')!;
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

type Tab = 'controller' | 'live' | 'buttons' | 'leds' | 'profiles' | 'devices' | 'settings' | 'firmware' | 'backup';

let session: Session | undefined;
let busy = false;
let tab: Tab = 'controller';
let page: Page = 'controllers';
let advanced = localStorage.getItem('advanced') === '1';
let legend: Legend = (localStorage.getItem('legend') as Legend) || 'xbox';
/** Open a controller as soon as it's plugged in (when none is open) */
let autoOpen = localStorage.getItem('autoOpen') === '1';
/** Show the quick test on the connected controller's card */
let quickTestOn = localStorage.getItem('quickTest') !== '0';
/** Plugged-in controllers this site may open without asking (navigator.hid.getDevices), for the home page */
let knownDevices: HIDDevice[] = [];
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
  const started = performance.now();
  log.debug(`${label} started`);
  try {
    const result = await fn();
    log.debug(`${label} finished in ${Math.round(performance.now() - started)} ms`);
    return result;
  } catch (e) {
    log.error(`${label} failed: ${errorText(e)}`, errorData(e));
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
  if (!session.dirty) log.debug('Config edited (unsaved changes)');
  session.dirty = true;
  updateDirtyBar();
}

async function loadFirmwareBundle() {
  try {
    const res = await fetch('firmware/manifest.json');
    if (res.ok) firmware = (await res.json()).boards ?? {};
    else log.warn(`No firmware bundled (firmware/manifest.json: ${res.status}). Build it with tools/docker/build.sh firmware.`);
  } catch (e) {
    log.warn(`No firmware bundled: ${errorText(e)}`);
    firmware = {};
  }
  if (Object.keys(firmware).length) log.info('Bundled firmware', firmware);
}

async function fetchBytes(path: string): Promise<Uint8Array> {
  log.debug(`Fetching ${path}`);
  const res = await fetch(path);
  if (res.ok) log.debug(`Fetched ${path}: ${res.headers.get('content-length') ?? '?'} bytes`);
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
    let version: Awaited<ReturnType<SantrollerClient['getVersion']>>;
    let board: Awaited<ReturnType<SantrollerClient['getType']>>;
    let read: Awaited<ReturnType<SantrollerClient['readConfig']>>;
    try {
      await client.open();
      version = await client.getVersion();
      board = await client.getType();
      read = await client.readConfig(progress('Reading config'));
    } catch (e) {
      // Stop the keepalive and let go of the device, or it keeps failing every 400 ms
      await client.abandon();
      const name = (device as Partial<HIDDevice>).productName || 'That device';
      if (e instanceof DOMException && e.name === 'NotAllowedError') {
        throw new Error(`"${name}" isn't a Santroller controller on this firmware (it refused the configurator's requests). ${NOT_LISTED_HELP}`);
      }
      throw e;
    }
    const { info, main, aux } = read;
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
    log.info(`Connected: ${currentName()}`, {
      board,
      version,
      info,
      profiles: profiles().map((p) => ({ uid: p.opts.uid, name: p.opts.name, subtype: p.opts.deviceToEmulate, mappings: p.mappings?.length ?? 0, leds: p.leds?.length ?? 0 })),
      devices: (session.config.devices ?? []).map((d: ConfigObject) => ({ id: d.deviceid, type: Object.keys(d).find((k) => k !== 'deviceid' && d[k] !== undefined) })),
    });
    if (session.unknownFields.length) log.warn(`The config has fields this configurator does not know (${session.unknownFields.join(', ')}); editing is off`);
    if ('vendorId' in device) lastDevice = { vendorId: (device as HIDDevice).vendorId, productId: (device as HIDDevice).productId };
    // A controller with nothing set up yet starts on its setup
    if (!profiles().length) tab = 'controller';
    setStatus(`Connected to ${currentName()}`, 1);
  });
}

/** Everything WebHID tells about a device, for the log */
function hidSummary(d: HIDDevice) {
  return {
    name: d.productName,
    id: `${d.vendorId.toString(16).padStart(4, '0')}:${d.productId.toString(16).padStart(4, '0')}`,
    opened: d.opened,
    collections: d.collections.map((c) => ({
      usagePage: `0x${(c.usagePage ?? 0).toString(16)}`,
      usage: `0x${(c.usage ?? 0).toString(16)}`,
      input: c.inputReports?.map((r) => r.reportId),
      output: c.outputReports?.map((r) => r.reportId),
      feature: c.featureReports?.map((r) => r.reportId),
    })),
  };
}

/** Everything WebUSB tells about a device, for the log */
function usbSummary(d: USBDevice) {
  return {
    name: d.productName,
    manufacturer: d.manufacturerName,
    serial: d.serialNumber,
    id: `${d.vendorId.toString(16).padStart(4, '0')}:${d.productId.toString(16).padStart(4, '0')}`,
    class: d.deviceClass,
    version: `${d.deviceVersionMajor}.${d.deviceVersionMinor}.${d.deviceVersionSubminor}`,
    interfaces: d.configuration?.interfaces.map((i) => ({ number: i.interfaceNumber, class: i.alternate.interfaceClass, subclass: i.alternate.interfaceSubclass, protocol: i.alternate.interfaceProtocol })),
  };
}

// USB devices the page may see (only ones picked before; the desktop app's console lists every device on the PC)
if ('usb' in navigator && !isDemo) {
  void navigator.usb.getDevices().then((devices) => log.info(`USB devices this site may already open: ${devices.length}`, devices.map(usbSummary)));
  navigator.usb.addEventListener('connect', (e) => log.info(`USB: "${e.device.productName}" connected (WebUSB)`, usbSummary(e.device)));
  navigator.usb.addEventListener('disconnect', (e) => log.info(`USB: "${e.device.productName}" disconnected (WebUSB)`, usbSummary(e.device)));
}

/**
 * For comparing with the desktop app's list of every USB device on the PC: a page can't list devices itself (it
 * only sees ones the user picked), so this opens an unfiltered picker and logs what the browser makes of the
 * device chosen. For WebUSB it also tries to open it, which shows whether Windows lets the browser use it (WinUSB)
 * or another driver holds it (HID, Xbox).
 */
async function inspectAnyUsbDevice() {
  if (!('usb' in navigator)) return log.warn('Device check: this browser has no WebUSB');
  log.info('Device check: opening the browser list of every USB device');
  let d: USBDevice;
  try {
    d = await navigator.usb.requestDevice({ filters: [] });
  } catch (e) {
    log.info(`Device check: no USB device picked (${(e as DOMException).name}): either cancelled, or the device wasn't in the browser's list`);
    return;
  }
  log.info(`Device check: picked USB device "${d.productName}"`, usbSummary(d));
  try {
    await d.open();
    if (d.configuration === null) await d.selectConfiguration(1);
    log.info('Device check: the browser can open it', usbSummary(d));
    for (const itf of d.configuration?.interfaces ?? []) {
      try {
        await d.claimInterface(itf.interfaceNumber);
        log.info(`Device check: interface ${itf.interfaceNumber} (class 0x${itf.alternate.interfaceClass.toString(16)}) can be used by the browser`);
        await d.releaseInterface(itf.interfaceNumber);
      } catch (e) {
        log.info(`Device check: interface ${itf.interfaceNumber} (class 0x${itf.alternate.interfaceClass.toString(16)}) can't be used by the browser: ${errorText(e)}`);
      }
    }
    await d.close();
  } catch (e) {
    log.warn(`Device check: the browser can't open "${d.productName}": ${errorText(e)} (Windows usually means another driver, such as HID or Xbox, holds it)`, errorData(e));
  }
}

async function inspectAnyHidDevice() {
  if (!('hid' in navigator)) return log.warn('Device check: this browser has no WebHID');
  log.info('Device check: opening the browser list of every HID device');
  const devices = await navigator.hid.requestDevice({ filters: [] });
  if (!devices.length) log.info("Device check: no HID device picked: either cancelled, or the device wasn't in the browser's list");
  for (const d of devices) log.info(`Device check: picked HID device "${d.productName}"`, hidSummary(d));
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
    log.error('WebHID is not available in this browser');
    alert('This browser cannot talk to USB controllers. Use Chrome or Edge on a computer.');
    return;
  }
  log.info('Asking the browser for a controller', HID_FILTERS);
  const devices = await navigator.hid.requestDevice({ filters: HID_FILTERS, exclusionFilters: HID_EXCLUSIONS } as HIDDeviceRequestOptions);
  log.info(devices.length ? `Picked ${devices.map((d) => `"${d.productName}" ${d.vendorId.toString(16)}:${d.productId.toString(16)}`).join(', ')}` : 'No controller picked');
  for (const d of devices) log.info('Picked HID device details', hidSummary(d));
  if (devices.length) await connect(devices[0]);
  else setStatus(`No controller picked. ${NOT_LISTED_HELP}`);
}

async function disconnect() {
  log.info('Disconnecting');
  stopWatching?.();
  stopWatching = undefined;
  const s = session;
  session = undefined;
  render();
  if (s) await s.client.close().catch(() => undefined);
  setStatus('Not connected');
}

/** A device's config interface (HID_FILTERS), and not one of the receivers HID_EXCLUSIONS hides */
function isConfigInterface(d: HIDDevice): boolean {
  if (HID_EXCLUSIONS.some((x) => x.vendorId === d.vendorId && x.productId === d.productId)) return false;
  return d.collections.some((c) => HID_FILTERS.some((f) => c.usagePage === f.usagePage && c.usage === f.usage));
}

async function refreshKnownDevices(): Promise<HIDDevice[]> {
  const devices = (await navigator.hid.getDevices()).filter(isConfigInterface);
  const changed = devices.length !== knownDevices.length || devices.some((d, i) => d !== knownDevices[i]);
  knownDevices = devices;
  if (changed) log.debug(`Plugged-in controllers this site may open: ${devices.length}`, devices.map(hidSummary));
  // The sidebar lists them while a controller is open; the home page too while none is
  if (changed) {
    if (session) renderSidebar();
    else render();
  }
  return devices;
}

if ('hid' in navigator && !isDemo) {
  navigator.hid.addEventListener('disconnect', (event) => {
    void refreshKnownDevices();
    log.info(`USB: "${event.device.productName}" disconnected`, { vendorId: event.device.vendorId, productId: event.device.productId, expectingRestart: Date.now() < reconnectUntil });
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
    log.info(`USB: "${d.productName}" connected`, { vendorId: d.vendorId, productId: d.productId, reconnecting: !session && Date.now() < reconnectUntil, autoOpen });
    void refreshKnownDevices();
    if (!session && Date.now() < reconnectUntil && (!lastDevice || d.vendorId === lastDevice.vendorId)) void connect(d);
    else if (!session && !busy && autoOpen && isConfigInterface(d)) {
      log.info(`Opening "${d.productName}" (open when plugged in is on)`);
      void connect(d);
    }
  });
  void navigator.hid.getDevices().then((devices) => {
    log.info(`HID devices this site may already open: ${devices.length}`, devices.map(hidSummary));
    if (devices.length === 1 && !session) void connect(devices[0]);
  });
  void refreshKnownDevices();
}

// ---------------------------------------------------------------- writing
async function writeConfig(config: DeviceConfig, label: string) {
  const s = session;
  if (!s) return;
  if (config.main.length + config.aux.length > CONFIG_CAPACITY) throw new Error(`The config is too big (${config.main.length + config.aux.length} of ${CONFIG_CAPACITY} bytes)`);
  log.info(`Writing config: ${label}`, { main: config.main.length, aux: config.aux.length });
  await s.client.writeConfig(config, progress('Writing'));
  setStatus('Saving to the controller…', 1);
  log.info('Saving the config to flash');
  reconnectUntil = Date.now() + RECONNECT_WINDOW_MS;
  await s.client.save();
  s.stored = config;
  s.config = decodeConfig(config.main);
  s.dirty = false;
  s.seller = sellerBranding(config.main);
  if (s.device.opened) {
    try {
      s.info = (await s.client.readConfig(undefined, true)).info;
      log.debug('Read back the saved config', s.info);
    } catch (e) {
      // restarting; the connect handler picks it back up
      log.debug(`Could not read back the saved config (${errorText(e)}): the controller is probably restarting`);
    }
  }
  setStatus(`Saved. ${label}`, 1);
}

function saveEdits() {
  const s = session;
  if (!s) return;
  void run('Saving…', async () => {
    let main: Uint8Array;
    try {
      main = encodeConfig(s.config);
    } catch (e) {
      log.error(`The edited config did not encode: ${errorText(e)}`, s.config);
      throw e;
    }
    log.debug(`Encoded the edited config: ${main.length} bytes`);
    await writeConfig({ main, aux: s.stored.aux }, 'Changes saved to the controller.');
  });
}

function discardEdits() {
  if (!session) return;
  log.info('Discarded unsaved changes');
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
  log.debug(`Live view of profile ${uid}`);
  stopWatching = await session.client.watchProfile(uid, (events: LiveEvent[]) => {
    for (const e of events) {
      if (e.button) live.set(e.button.id, { ...live.get(e.button.id), pressed: e.button.state });
      if (e.axis) live.set(e.axis.id, { ...live.get(e.axis.id), raw: e.axis.stateRaw, value: e.axis.state, pressed: e.axis.state > 32767 });
      const pin = (e as { pin?: { pin: number } }).pin;
      if (pin) log.info(`Pin detection found GPIO ${pin.pin}`);
      if (pin && pinListener) pinListener(pin.pin);
    }
    for (const l of liveListeners) l();
  });
}

// ---------------------------------------------------------------- rendering
function render() {
  document.getElementById('demo-badge')!.hidden = !isDemo;
  liveListeners = [];
  renderSidebar();
  if (!session) {
    stopWatching?.();
    stopWatching = undefined;
    watchedUid = undefined;
  }
  if (page === 'compatibility') {
    app.replaceChildren(compatibilityView());
    return;
  }
  if (page === 'log') {
    app.replaceChildren(h('div', { class: 'stack' }, remoteLogNotice(), debugLogCard()));
    return;
  }
  if (!session) {
    app.replaceChildren(home());
    return;
  }
  const s = session;
  const tabs: [Tab, string, boolean][] = [
    ['controller', 'Controller', true],
    ['live', 'Live view', profiles().length > 0],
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
    tabs.filter(([, , show]) => show).map(([t, label]) => h('button', { class: t === tab ? 'tab active' : 'tab', onclick: () => { log.debug(`Tab ${t}`); tab = t; render(); } }, label)),
    h('label', { class: 'advanced-toggle' }, h('input', { type: 'checkbox', checked: advanced, onchange: (e: Event) => { advanced = (e.target as HTMLInputElement).checked; localStorage.setItem('advanced', advanced ? '1' : '0'); render(); } }), 'Advanced'),
  );
  const view = {
    controller: controllerView,
    live: liveTabView,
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
  const header = controllerHeader({
    name: currentName(),
    subtitle: [s.board, `Firmware ${s.version.version}${s.version.build ? ` (build ${s.version.build})` : ''}`, profiles().length ? profiles().map((p) => subtypeLabel(p.opts.deviceToEmulate)).filter((x, i, all) => all.indexOf(x) === i).join(', ') : 'Not set up'].join(' · '),
    dirty: s.dirty,
    busy,
    onRestart: () => void run('Restarting…', async () => { reconnectUntil = Date.now() + RECONNECT_WINDOW_MS; await s.client.reboot(); }),
    onDisconnect: () => void disconnect(),
  });
  app.replaceChildren(header, nav, ...warnings, h('fieldset', { class: 'view', disabled: busy || s.unknownFields.length > 0 && tab !== 'firmware' && tab !== 'backup' }, view), dirtyBar());
  updateDirtyBar();
}

/** The sidebar: the open controller and the others plugged in, the pages, the version */
function renderSidebar() {
  const controllers: SidebarController[] = [];
  const s = session;
  if (s) controllers.push({ name: currentName(), detail: `${s.board} · ${(s.device as Partial<HIDDevice>).vendorId !== undefined ? 'USB' : 'Demo'}`, version: s.version.version, active: true });
  if (isDemo && !s) controllers.push({ name: 'Demo controller', detail: 'Simulated, no USB needed', active: false, open: () => void pickDevice() });
  for (const d of knownDevices) {
    if (s && d === s.device) continue;
    const { name, detail } = describeHid(d);
    // Opening another controller closes the one that's open (one at a time)
    controllers.push({ name, detail, active: false, open: () => void (async () => { if (session) await disconnect(); page = 'controllers'; await connect(d); })() });
  }
  sidebarEl.replaceChildren(sidebar({
    controllers,
    page,
    busy,
    version: appVersion,
    onPage: (p) => { log.debug(`Page ${p}`); page = p; render(); },
    onAdd: () => { page = 'controllers'; void pickDevice(); },
  }));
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
  setSaveState(!!session?.dirty);
}

function controllersCard() {
  const entries: ControllerEntry[] = isDemo
    ? [{ id: 'demo', name: 'Demo controller', detail: 'Simulated, no USB needed', open: () => void pickDevice() }]
    : knownDevices.map((d, i) => ({ id: String(i), ...describeHid(d), open: () => void connect(d) }));
  const list = controllerList({ entries, busy, onAdd: () => void pickDevice() });
  const toggle = (label: string, checked: boolean, set: (on: boolean) => void) =>
    h('label', { class: 'check' }, h('input', { type: 'checkbox', checked, onchange: (e: Event) => set((e.target as HTMLInputElement).checked) }), h('span', null, label));
  list.append(
    h('div', { class: 'controller-prefs' },
      toggle('Open a controller when it\'s plugged in', autoOpen, (on) => { autoOpen = on; localStorage.setItem('autoOpen', on ? '1' : '0'); log.info(`Open when plugged in: ${on ? 'on' : 'off'}`); }),
      toggle('Quick test on the controller\'s card', quickTestOn, (on) => { quickTestOn = on; localStorage.setItem('quickTest', on ? '1' : '0'); log.info(`Quick test: ${on ? 'on' : 'off'}`); }),
    ),
  );
  return list;
}

function home() {
  return h(
    'div',
    { class: 'stack' },
    controllersCard(),
    h(
      'section',
      { class: 'card hero' },
      h('img', { src: branding.logoUrl, alt: `${branding.vendor} logo` }),
      h('h2', null, `Welcome to the ${branding.toolName}!`),
      h('p', { class: 'muted' }, 'Plug your controller in over USB, then choose it in the list your browser shows. Works in Chrome or Edge on Windows, macOS, Linux and ChromeOS.'),
      h('p', { class: 'muted' }, "Not in the list? It's probably still on the old firmware: install this one with Erase and Configure below first."),
      h('div', { class: 'row center' }, h('button', { class: 'primary', disabled: busy, onclick: () => void pickDevice() }, 'Connect controller')),
      isDemo ? null : h('p', { class: 'muted' }, h('a', { href: '?demo' }, 'Try it without a controller')),
    ),
    usbHintNotice(),
    setupCard(undefined),
    remoteLogNotice(),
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
      'Overview',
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
      controllerQuickTest(),
    ),
    setupCard(s),
    renameCard(s),
  );
}

/** The quick test on the controller's card: its bindings light up as they're used, no need to open Live view */
function controllerQuickTest() {
  if (!quickTestOn || !profiles().length) return null;
  const profile = profiles()[selectedProfile] ?? profiles()[0];
  void watch(profile.opts.uid);
  return h('div', null, profilePicker(render), quickTest({ profile, live, legend, onLive: (l) => liveListeners.push(l) }));
}

/** Whether a product's settings, renamed, are exactly what the controller has: it was set up as that product with its own name */
function sameBytes(a: Uint8Array, b: Uint8Array) {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/** Pick a product and write it: "Erase and Configure" / "Reset to factory" from the old tool */
function setupCard(s: Session | undefined) {
  if (!presets.length) return null;
  const sections = [...new Set(presets.map((p) => p.section ?? p.name))];
  const current = s ? presets.find((p) => p.product && p.product === s.config.deviceName) ?? presets.find((p) => sameBytes(applyNames(p.main, { deviceName: s.config.deviceName ?? '', matchProfiles: true }), s.stored.main)) : undefined;
  let section = current?.section ?? sections[0];
  // The name it shows over USB and Bluetooth: the product's own unless one is typed (or it already has its own)
  const productOf = (p: LoadedConfigFile) => p.product ?? p.name;
  let typedName = s && s.config.deviceName && !presets.some((p) => productOf(p) === s.config.deviceName) ? s.config.deviceName : '';
  const r = region(() => {
    const variants = presets.filter((p) => (p.section ?? p.name) === section);
    const variantSelect = h('select', null, variants.map((p) => h('option', { value: String(presets.indexOf(p)), selected: p === current }, productOf(p))));
    const chosen = () => presets[Number(variantSelect.value)];
    const nameEl = h('input', { type: 'text', maxlength: MAX_NAME_BYTES, value: typedName || productOf(chosen()), autocomplete: 'off' });
    const errorEl = h('div', { class: 'error-text' });
    const actions: HTMLButtonElement[] = [];
    const name = () => nameEl.value.trim();
    const check = () => {
      const err = validateName(name());
      errorEl.textContent = err ?? '';
      for (const b of actions) b.disabled = busy || !!err;
    };
    nameEl.oninput = () => {
      typedName = nameEl.value === productOf(chosen()) ? '' : nameEl.value;
      check();
    };
    variantSelect.onchange = () => {
      if (!typedName) nameEl.value = productOf(chosen());
      check();
    };
    if (s) {
      actions.push(
        h('button', { class: 'primary', onclick: () => applyPreset(chosen(), name()) }, current ? 'Reset to factory' : 'Configure as this product'),
      );
    }
    actions.push(h('button', { class: s ? '' : 'primary', onclick: () => eraseAndConfigure(chosen(), name()) }, 'Erase and Configure (install firmware)'));
    check();
    return h(
      'div',
      null,
      field('Device type', h('select', { onchange: (e: Event) => { section = (e.target as HTMLSelectElement).value; r.refresh(); } }, sections.map((x) => h('option', { value: x, selected: x === section }, x)))),
      field('Device variant', variantSelect),
      field('Name', nameEl),
      h('p', { class: 'muted' }, 'What Windows, consoles and phones show over USB and Bluetooth, for example "Polybar Blue". Leave it as the product name if you only have one.'),
      errorEl,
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

/** The product's settings, named `name` over USB and Bluetooth (every profile gets it too, so both always match) */
function namedPreset(preset: LoadedConfigFile, name: string) {
  const main = applyNames(preset.main, { deviceName: name || (preset.product ?? preset.name), matchProfiles: true });
  log.info(`Product ${preset.product ?? preset.name} named "${name}" for USB and Bluetooth`, { main: main.length });
  return main;
}

function applyPreset(preset: LoadedConfigFile, name: string) {
  const s = session;
  if (!s || !confirm(`Replace this controller's settings with "${preset.product ?? preset.name}", named "${name}"?`)) return;
  log.info(`Applying preset ${preset.product ?? preset.name}`, { main: preset.main.length });
  const main = namedPreset(preset, name);
  void run('Writing product settings…', () => writeConfig({ main, aux: s.stored.aux }, `Set up as ${preset.product ?? preset.name}, named "${name}".`));
}

/** A step dialog was cancelled: say so instead of leaving the step's own status (eg "Preparing firmware…") up */
function cancelled() {
  log.info('Cancelled');
  setStatus('Cancelled. Nothing was changed.');
}

function eraseAndConfigure(preset: LoadedConfigFile, name: string) {
  void run('Preparing firmware…', async () => {
    const bundle = bundleFor(session?.board);
    log.info(`Erase and Configure as ${preset.product ?? preset.name}`, { bundle, connected: !!session });
    if (!bundle) throw new Error('No firmware is bundled with this configurator. Build it and run "npm run firmware" (see README).');
    const fw = await fetchBytes(`firmware/${bundle.uf2}`);
    const uf2 = addConfigToUf2(fw, namedPreset(preset, name), preset.aux, bundle);
    log.info(`Built the UF2: firmware ${fw.length} bytes + config, ${uf2.length} bytes total`);
    const filename = `${(name || preset.product || preset.name).replace(/[^A-Za-z0-9 _-]+/g, '').trim()}.uf2`;
    // Get the controller into its UF2 bootloader: this firmware over HID, the old firmware over WebUSB.
    // Each picker runs straight after a button in a step dialog: the firmware download above used up the
    // original click, and the browser refuses pickers without a recent one (SecurityError).
    if (session) {
      const go = await askStep('Install firmware', 'The controller restarts into update mode, then the firmware and settings are written.', [
        { label: 'Continue', value: true, primary: true },
        { label: 'Cancel', value: false },
      ]);
      if (!go) return cancelled();
      await session.client.bootloader();
      session = undefined;
    } else {
      const mode = await askStep(
        'Put the controller into update mode',
        'A new, blank board shows up as a drive called RPI-RP2 as soon as it is plugged in. Any other board does too if you hold its BOOT button while plugging it in. A controller on the old (original Three Pieces) firmware can instead be switched by the configurator: the browser lists every USB device, so pick the controller (it may be named after the product, Santroller, or the controller type it imitates).',
        [
          { label: 'New board, or already a drive (RPI-RP2)', value: 'drive' as const, primary: true },
          { label: 'Switch an old-firmware controller', value: 'old' as const },
          { label: 'Cancel', value: undefined },
        ],
      );
      if (!mode) return cancelled();
      if (mode === 'old') {
        setStatus('Pick the controller in the list of USB devices to switch it to update mode.', 0.3);
        let sent: Awaited<ReturnType<typeof requestOldControllerBootloader>> | 'failed';
        try {
          sent = await requestOldControllerBootloader();
        } catch (e) {
          // A device without the old firmware's config interface, or one Windows won't let the browser open
          log.warn(`Could not switch it to update mode: ${errorText(e)}`, errorData(e));
          const go = await askStep(
            "Couldn't switch it to update mode",
            `${(e as Error).message} Put it into update mode by hand instead: unplug it, then hold its BOOT button while plugging it back in, and continue once the RPI-RP2 drive appears.`,
            [
              { label: 'Continue', value: true, primary: true },
              { label: 'Cancel', value: false },
            ],
          );
          if (!go) return cancelled();
          sent = 'failed';
        }
        log.info(`Old-firmware update mode request: ${sent}`);
        if (sent === 'unsupported') alert('This browser cannot do that. Hold the BOOT button while plugging the controller in instead.');
        if (sent === 'cancelled') log.info('No device picked for update mode; carrying on in case it is already a drive');
      }
    }
    setStatus('Waiting for the update drive (RPI-RP2).', 0.5);
    const pick = await askStep(
      'Choose the update drive',
      'Wait until a drive called RPI-RP2 (or RP2350) appears, then click Choose drive and pick it in the folder window. If no drive appears, unplug the controller and plug it back in while holding its BOOT button.',
      [
        { label: 'Choose drive', value: true, primary: true },
        { label: 'Download the file instead', value: false },
      ],
    );
    const result = pick ? await writeUf2ToDrive(uf2, filename) : 'cancelled';
    log.info(`Writing to the drive: ${result}`);
    if (result === 'written') setStatus(`Installed. The controller restarts as "${name}".`, 1);
    else {
      downloadFile(uf2, filename);
      setStatus(`Downloaded ${filename}: copy it onto the RPI-RP2 drive to install it.`, 1);
    }
  });
}

function renameCard(s: Session) {
  const c = s.config;
  const nameEl = h('input', { type: 'text', maxlength: MAX_NAME_BYTES, value: c.deviceName || currentName(), list: 'product-names', autocomplete: 'off' });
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
  // Colour / number tags, for telling identical controllers apart ("Polybar Micro - USK - Red 2")
  const tagRow = h('div', { class: 'name-tags' });
  const drawTags = () => {
    const tag = splitNameTag(nameEl.value);
    const setTag = (next: { color?: string; number?: number }) => {
      nameEl.value = withNameTag(nameEl.value, next);
      log.debug(`Name tag: ${JSON.stringify(next)} -> "${nameEl.value}"`);
      update();
      drawTags();
    };
    tagRow.replaceChildren(
      h('div', { class: 'tag-chips' },
        NAME_COLORS.map((col) =>
          h('button', {
            class: `tag-chip${tag.color === col.name ? ' on' : ''}`,
            title: col.name,
            onclick: () => setTag({ color: tag.color === col.name ? undefined : col.name, number: tag.number }),
          }, h('span', { class: 'swatch', style: `background:${col.swatch}` }), col.name),
        ),
      ),
      h('div', { class: 'tag-chips' },
        [1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) =>
          h('button', { class: `tag-chip number${tag.number === n ? ' on' : ''}`, onclick: () => setTag({ color: tag.color, number: tag.number === n ? undefined : n }) }, String(n)),
        ),
        tag.color || tag.number ? h('button', { class: 'tag-chip', onclick: () => setTag({}) }, 'No tag') : null,
      ),
    );
  };
  nameEl.oninput = () => {
    update();
    drawTags();
  };
  manuEl.oninput = matchEl.onchange = update;
  button.onclick = () => {
    log.info(`Renaming to "${nameEl.value}"`, { manufacturer: manuEl.value || '(default)', matchProfiles: matchEl.checked });
    c.deviceName = nameEl.value;
    if (manuEl.value) c.manufacturerName = manuEl.value;
    else delete c.manufacturerName;
    if (matchEl.checked) for (const p of profiles()) p.opts.name = nameEl.value;
    saveEdits();
  };
  update();
  drawTags();
  return card(
    'Rename',
    h('p', { class: 'muted' }, 'The name Windows, consoles, phones and games show, over USB and Bluetooth.'),
    field('Name', nameEl),
    h('p', { class: 'muted' }, 'Several of the same controller? Add a colour or number to the name, then Rename and Save, so each one shows up as its own (for example "Polybar Micro - USK - Red").'),
    tagRow,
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
  log.info(`Detecting a pin (${analog ? 'analog' : 'digital'}) for ${outputLabel(m.mapping, 0)}`);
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

// ---------------------------------------------------------------- live view tab
function liveTabView() {
  const profile = profiles()[selectedProfile] ?? profiles()[0];
  void watch(profile.opts.uid);
  return h(
    'div',
    { class: 'stack' },
    profilePicker(render),
    liveView({ profile, live, legend, onLive: (l) => liveListeners.push(l) }),
  );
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
    log.info(`Updating firmware ${s.version.version} (build ${s.version.build}) -> ${bundle.version} (build ${bundle.build})`);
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
    log.info(`Reinstalling firmware ${bundle.version} from a UF2 with the current config (${uf2.length} bytes)`);
    const go = await askStep('Reinstall firmware', 'The controller restarts into update mode, then you choose its RPI-RP2 drive.', [
      { label: 'Continue', value: true, primary: true },
      { label: 'Cancel', value: false },
    ]);
    if (!go) return cancelled();
    await s.client.bootloader();
    session = undefined;
    const pick = await askStep('Choose the update drive', 'Wait until the drive called RPI-RP2 appears, then click Choose drive and pick it.', [
      { label: 'Choose drive', value: true, primary: true },
      { label: 'Download the file instead', value: false },
    ]);
    const result = pick ? await writeUf2ToDrive(uf2, 'santroller.uf2') : 'cancelled';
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
    debugLogCard(),
  );
}

/** The log, for debugging and bug reports. Also reachable before connecting (home page link). */
function debugLogCard() {
  const view = h('pre', { class: 'log-view' });
  const MAX_SHOWN = 400;
  const fill = () => {
    const all = getEntries();
    view.textContent = all.slice(-MAX_SHOWN).map(formatEntry).join('\n');
    view.scrollTop = view.scrollHeight;
  };
  fill();
  let pending = false;
  const stop = onLog(() => {
    if (!view.isConnected) {
      stop();
      return;
    }
    if (pending) return;
    pending = true;
    setTimeout(() => {
      pending = false;
      fill();
    }, 50);
  });
  const levelSelect = h('select', { onchange: () => { setLevel(levelSelect.value as Level); log.info(`Log level ${levelSelect.value}`); } },
    LEVELS.map((l) => h('option', { value: l, selected: l === getLevel() }, { trace: 'Trace (every USB report)', debug: 'Debug', info: 'Info', warn: 'Warnings', error: 'Errors' }[l])));
  const header = () => ({
    tool: branding.toolName,
    page: location.href,
    controller: session ? { name: currentName(), board: session.board, firmware: session.version, info: session.info } : 'not connected',
    bundledFirmware: firmware,
  });
  return card(
    'Debug log',
    h('p', { class: 'muted' }, 'What the configurator did, for finding problems. Choose Trace to log every USB report. Include the downloaded log when reporting a problem.'),
    h('div', { class: 'row' },
      field('Detail', levelSelect),
      h('button', { onclick: () => downloadFile(new TextEncoder().encode(logText(header())), `configurator-log-${new Date().toISOString().replace(/[:.]/g, '-')}.txt`) }, 'Download log'),
      h('button', { onclick: async () => { await navigator.clipboard.writeText(logText(header())); setStatus('Log copied', 1); } }, 'Copy'),
      h('button', { onclick: () => { clearLog(); fill(); } }, 'Clear'),
    ),
    remoteLogNotice(),
    h('div', { class: 'row' },
      h('span', { class: 'muted' }, 'Device check (logs how the browser sees a device):'),
      h('button', { class: 'small', onclick: () => void inspectAnyUsbDevice().catch((e) => log.error(`Device check failed: ${errorText(e)}`, errorData(e))) }, 'Pick any USB device'),
      h('button', { class: 'small', onclick: () => void inspectAnyHidDevice().catch((e) => log.error(`Device check failed: ${errorText(e)}`, errorData(e))) }, 'Pick any HID device'),
    ),
    view,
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
log.info(`${branding.toolName} started`, { page: location.href, demo: isDemo, webhid: 'hid' in navigator, webusb: 'usb' in navigator, fileSystemAccess: 'showDirectoryPicker' in window, logLevel: getLevel(), presets: presets.length });
void loadFirmwareBundle().then(render);
void connectDesktopLog();

/**
 * In the desktop app (desktop/launcher.cjs), send the log to it: it prints it in its console window and writes it
 * to a log file. Its --log option sets the level when the URL doesn't.
 */
async function connectDesktopLog() {
  try {
    const res = await fetch('/__launcher.json', { cache: 'no-store' });
    if (!res.ok || !(res.headers.get('content-type') ?? '').includes('json')) return;
    const launcher = (await res.json()) as { launcher?: boolean; logSink?: boolean; logLevel?: Level | null; logFile?: string | null; remoteLog?: RemoteLogStatus };
    if (!launcher.launcher && !launcher.logSink) return;
    if (launcher.logLevel && !new URLSearchParams(location.search).has('log')) setLevel(launcher.logLevel);
    forwardLog('/__log');
    if (launcher.launcher) {
      log.info(`Running in the desktop app: the log also goes to its console window${launcher.logFile ? ` and ${launcher.logFile}` : ''}`);
      watchUsbHint();
    }
    if (launcher.remoteLog?.available) {
      remoteLog = launcher.remoteLog;
      log.info(
        !remoteLog.enabled
          ? 'Not sending the log to support (turned off)'
          : remoteLog.mode === 'file'
            ? `The support server refused the log; saving it to ${remoteLog.savedTo} instead, session ${remoteLog.session}`
            : `Sending the log to support, session ${remoteLog.session}`,
      );
      render();
    }
  } catch {
    // a static host: no server takes the log
  }
}

/** What the desktop app's USB device list says about a connected controller (desktop/usb-inventory.cjs) */
interface UsbHint {
  mode?: string;
  switchable: boolean;
  text: string;
  device: string;
}
let usbHint: UsbHint | undefined;

/** Polls the desktop app for a hint about the controller it sees, eg the old firmware in Festival mode */
function watchUsbHint() {
  let last = '';
  const poll = async () => {
    try {
      const res = await fetch('/__usb-hint.json', { cache: 'no-store' });
      if (!res.ok) return;
      const { hint } = (await res.json()) as { hint: UsbHint | null };
      const key = hint ? `${hint.device}|${hint.text}` : '';
      if (key === last) return;
      last = key;
      usbHint = hint ?? undefined;
      if (hint) log.info(`USB hint from the desktop app: ${hint.text}`, { mode: hint.mode, device: hint.device });
      if (!session) render();
    } catch {
      // the app is closing
    }
  };
  void poll();
  setInterval(poll, 2000);
}

function usbHintNotice() {
  if (!usbHint) return null;
  return h('section', { class: `card usb-hint${usbHint.switchable ? ' ok' : ''}` }, h('strong', null, usbHint.switchable ? 'Controller found' : 'Controller found, but it needs replugging'), h('p', null, usbHint.text));
}

interface RemoteLogStatus {
  available: boolean;
  enabled?: boolean;
  session?: string;
  /** 'file' when the support server refused the log and it is saved to `savedTo` instead */
  mode?: 'remote' | 'file';
  savedTo?: string;
  /** the server refused the log credentials (eg revoked); this version won't try again */
  revoked?: boolean;
}
let remoteLog: RemoteLogStatus | undefined;

async function setRemoteLog(enabled: boolean) {
  try {
    const res = await fetch('/__remote-log', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled }) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    remoteLog = (await res.json()) as RemoteLogStatus;
    log.info(enabled ? 'Sending the log to support again' : 'Stopped sending the log to support');
  } catch (e) {
    log.error(`Could not change log sending: ${errorText(e)}`, errorData(e));
  }
  render();
}

/** The support session code and an on/off switch, while the log goes to support */
function remoteLogNotice() {
  if (!remoteLog?.available) return null;
  return h(
    'div',
    { class: 'support-log' },
    !remoteLog.enabled
      ? h('span', null, 'The log is not being sent to support.')
      : remoteLog.mode === 'file'
        ? h('span', null, 'The support server could not be reached, so your log is saved to ', h('code', null, remoteLog.savedTo ?? ''), '. Send that file to support with code ', h('strong', null, remoteLog.session ?? ''), remoteLog.revoked ? '. This version can no longer send logs; an update will fix that.' : '. It tries the server again when you restart the app.')
        : h('span', null, 'Your log is sent to support. Support code: ', h('strong', null, remoteLog.session ?? ''), ' (give them this code)'),
    h('button', { class: 'small', onclick: () => void setRemoteLog(!remoteLog?.enabled) }, remoteLog.enabled ? (remoteLog.mode === 'file' ? 'Stop saving' : 'Stop sending') : 'Send to support'),
  );
}
render();
