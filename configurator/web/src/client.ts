// Talks to the firmware's config interface (src/emulation/usb/hid_config_device.cpp) over HID feature reports.
//
//   read:  GET ConfigInfo (0x23), then GET Config (0x22) repeatedly; each returns the next configChunkSize bytes
//   write: SET ConfigInfo (size, CRC, main/aux split, magic), then SET Config with the data in 63 byte reports.
//          The device checks the CRC, then runs the new config from its cache (not yet saved)
//   save:  SET Command (0x27) with Command.save, which commits the cache to flash and reloads
//   keepalive: SET Keepalive (0x25) at least every second, or the device treats the tool as gone
import { crc32 } from './crc32';
import { Command, ConfigInfo, GetActiveProfiles, ReportId } from './proto';
import { decodeEvents, type LiveEvent } from './events';
import { errorData, errorText, hex, logger, traceEnabled } from './log';
import { concat, writeVarint } from './wire';

/** The parts of WebHID's HIDDevice this uses, so a simulated device can stand in. */
export interface HidLike {
  readonly opened: boolean;
  readonly productName: string;
  open(): Promise<void>;
  close(): Promise<void>;
  sendFeatureReport(reportId: number, data: BufferSource): Promise<void>;
  /** Like Chrome's WebHID: the first byte is the report id */
  receiveFeatureReport(reportId: number): Promise<DataView>;
  /** WebHID input reports: event.data has no report id */
  addEventListener?(type: 'inputreport', listener: (event: { reportId: number; data: DataView }) => void): void;
  removeEventListener?(type: 'inputreport', listener: (event: { reportId: number; data: DataView }) => void): void;
}

export const CONFIG_MAGIC = 0xd2f1e365;
/** Every config report is declared as 63 bytes in desc_hid_report_config */
export const REPORT_SIZE = 63;
const KEEPALIVE_MS = 400;

export interface ConfigInfoData {
  dataSize: number;
  dataCrc: number;
  mainSize: number;
  auxSize: number;
  magic: number;
  configChunkSize?: number;
  needsUf2Update?: boolean;
  bootloaderOutdated?: boolean;
  inUseByOtherTool?: boolean;
  gpioCount?: number;
  firmwareVerification?: boolean;
  [key: string]: unknown;
}

export interface DeviceConfig {
  main: Uint8Array;
  aux: Uint8Array;
}

export type Progress = (done: number, total: number) => void;

/**
 * The length delimited ConfigInfo for an upload, byte for byte what the official tool sends (and what
 * tests/host/config/configurator_fixture_test.cpp checks). magic is an int32 field holding 0xd2f1e365: the
 * official tool's protobufjs wrote it as a 5 byte varint, newer protobufjs sign-extends it to 10, so it is
 * written by hand.
 */
export function encodeConfigInfo(dataSize: number, dataCrc: number, mainSize: number, auxSize: number): Uint8Array {
  // int32 fields: negative values (the CRC usually) sign-extend to 10 bytes, like protobufjs always did
  const fields: [string, number][] = [
    ['dataSize', dataSize],
    ['dataCrc', dataCrc | 0],
    ['mainSize', mainSize],
    ['auxSize', auxSize],
    ['magic', CONFIG_MAGIC],
  ];
  const body = concat(fields.flatMap(([name, value]) => [writeVarint(ConfigInfo.fields[name].id << 3), writeVarint(value)]));
  return concat([writeVarint(body.length), body]);
}

function pad(data: Uint8Array, size = REPORT_SIZE): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(Math.max(size, data.length));
  out.set(data);
  return out;
}

function bytesOf(view: DataView): Uint8Array {
  return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
}

const log = logger('hid');

// The config interface's report ids (0x22 - 0x33) by number, for logs. ReportId has aliases (PS3 / PS4 ids
// reuse numbers), so the config names win.
const REPORT_NAMES = new Map<number, string>(
  Object.entries(ReportId)
    .filter(([name, id]) => name.startsWith('ReportId') && id >= 0x22 && id <= 0x33)
    .map(([name, id]) => [id, name.replace(/^ReportId/, '')]),
);

export function reportName(id: number): string {
  return `${REPORT_NAMES.get(id) ?? 'report'} (0x${id.toString(16).padStart(2, '0')})`;
}

export class SantrollerClient {
  private queue: Promise<unknown> = Promise.resolve();
  private keepaliveTimer: ReturnType<typeof setInterval> | undefined;

  constructor(readonly device: HidLike) {}

  /** HID transfers one at a time: keepalives would otherwise land in the middle of a read */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /**
   * Runs fn with the HID transfers to itself (keepalives wait), for multi-report exchanges outside this
   * class, like a firmware upload. getReport strips the report id as the other reads here do.
   */
  transaction<T>(
    fn: (io: { get: (id: number) => Promise<Uint8Array>; set: (id: number, data: Uint8Array, size?: number) => Promise<void>; device: HidLike }) => Promise<T>,
  ): Promise<T> {
    return this.exclusive(() => fn({ get: (id) => this.getReport(id), set: (id, data, size) => this.setReport(id, data, size), device: this.device }));
  }

  private async getReport(id: number): Promise<Uint8Array> {
    let view: DataView;
    try {
      view = await this.device.receiveFeatureReport(id);
    } catch (e) {
      log.error(`GET ${reportName(id)} failed: ${errorText(e)}`, errorData(e));
      throw e;
    }
    const bytes = bytesOf(view);
    if (traceEnabled()) log.trace(`GET ${reportName(id)} -> ${bytes.length} bytes: ${hex(bytes)}`);
    // Chrome puts the report id first; drop it
    return bytes[0] === id ? bytes.subarray(1) : bytes;
  }

  private async setReport(id: number, data: Uint8Array, size = REPORT_SIZE): Promise<void> {
    const report = pad(data, size);
    // Keepalives go out every 400 ms; logging each one would drown everything else
    if (traceEnabled() && id !== ReportId.ReportIdKeepalive) log.trace(`SET ${reportName(id)} ${data.length} bytes (${report.length} sent): ${hex(data)}`);
    try {
      await this.device.sendFeatureReport(id, report);
    } catch (e) {
      log.error(`SET ${reportName(id)} failed: ${errorText(e)}`, { ...(errorData(e) as object), data: hex(data) });
      throw e;
    }
  }

  async open(): Promise<void> {
    const d = this.device as HidLike & Partial<HIDDevice>;
    log.info(`Opening "${d.productName}"`, { vendorId: d.vendorId, productId: d.productId, alreadyOpen: d.opened });
    if (!this.device.opened) await this.device.open();
    this.startKeepalive();
  }

  async close(): Promise<void> {
    log.info('Closing the connection');
    this.stopKeepalive();
    try {
      await this.command({ disconnect: {} });
    } catch (e) {
      log.debug(`Disconnect command not sent (${errorText(e)}), the controller is probably gone already`);
    }
    if (this.device.opened) await this.device.close();
  }

  private keepaliveFailures = 0;

  startKeepalive() {
    if (this.keepaliveTimer) return;
    log.debug(`Keepalive every ${KEEPALIVE_MS} ms`);
    const tick = () =>
      this.exclusive(() => this.setReport(ReportId.ReportIdKeepalive, new Uint8Array(1), 1)).then(
        () => {
          if (this.keepaliveFailures) log.info(`Keepalive working again after ${this.keepaliveFailures} failures`);
          this.keepaliveFailures = 0;
        },
        (e) => {
          // Only the first of a run of failures, the rest say the same thing
          if (!this.keepaliveFailures++) log.warn(`Keepalive failed: ${errorText(e)}. The controller drops the tool after a second without one.`);
        },
      );
    void tick();
    this.keepaliveTimer = setInterval(tick, KEEPALIVE_MS);
  }

  stopKeepalive() {
    if (this.keepaliveTimer) log.debug('Keepalive stopped');
    clearInterval(this.keepaliveTimer);
    this.keepaliveTimer = undefined;
  }

  /** Firmware git hash and build number (0 when built without git history) */
  getVersion(): Promise<{ version: string; build: number }> {
    return this.exclusive(async () => {
      const data = await this.getReport(ReportId.ReportIdGetVersion);
      let end = data.indexOf(0);
      if (end < 0) end = data.length;
      const version = new TextDecoder().decode(data.subarray(0, end));
      // the string, its NUL, one zero byte, then the build number little endian
      const at = end + 2;
      const build = data.length >= at + 4 ? new DataView(data.buffer, data.byteOffset + at, 4).getUint32(0, true) : 0;
      log.info(`Firmware version ${version}, build ${build}`);
      return { version, build };
    });
  }

  /** The board the firmware was built for (PICO_BOARD) */
  getType(): Promise<string> {
    return this.exclusive(async () => {
      const data = await this.getReport(ReportId.ReportIdGetType);
      const end = data.indexOf(0);
      const board = new TextDecoder().decode(data.subarray(0, end < 0 ? data.length : end));
      log.info(`Board ${board}`);
      return board;
    });
  }

  getActiveProfiles(): Promise<number[]> {
    return this.exclusive(async () => {
      const data = await this.getReport(ReportId.ReportIdGetActiveProfiles);
      const msg = GetActiveProfiles.toObject(GetActiveProfiles.decodeDelimited(data)) as { profiles?: number[] };
      log.debug('Active profiles', msg);
      return msg.profiles ?? [];
    });
  }

  private async readInfo(saved: boolean): Promise<ConfigInfoData> {
    const data = await this.getReport(saved ? ReportId.ReportIdConfigInfoSaved : ReportId.ReportIdConfigInfo);
    let info: ConfigInfoData;
    try {
      info = ConfigInfo.toObject(ConfigInfo.decodeDelimited(data), { defaults: false }) as ConfigInfoData;
    } catch (e) {
      log.error(`${saved ? 'Saved config' : 'Config'} info did not decode: ${errorText(e)}`, { bytes: hex(data) });
      throw e;
    }
    info.magic = info.magic >>> 0;
    log.debug(`${saved ? 'Saved config' : 'Config'} info`, info);
    if (info.magic !== CONFIG_MAGIC && info.dataSize) log.warn(`Config magic is 0x${info.magic.toString(16)}, expected 0x${CONFIG_MAGIC.toString(16)}`);
    return info;
  }

  /** The running config's info. Also starts the config read stream again from the beginning. */
  readConfigInfo(saved = false): Promise<ConfigInfoData> {
    return this.exclusive(() => this.readInfo(saved));
  }

  /** Reads the whole config (running, or as saved in flash) and checks it against the device's CRC */
  readConfig(onProgress?: Progress, saved = false): Promise<DeviceConfig & { info: ConfigInfoData }> {
    return this.exclusive(async () => {
      const info = await this.readInfo(saved);
      if (info.inUseByOtherTool) {
        log.warn('Another configurator has the controller open (inUseByOtherTool)');
        throw new Error('Another configurator has this controller open. Close it and try again.');
      }
      const started = performance.now();
      log.info(`Reading ${saved ? 'saved' : 'running'} config: ${info.dataSize} bytes (main ${info.mainSize}, aux ${info.auxSize}) in chunks of ${info.configChunkSize || REPORT_SIZE}`);
      const chunk = info.configChunkSize || REPORT_SIZE;
      const data = new Uint8Array(info.dataSize);
      let have = 0;
      onProgress?.(0, info.dataSize);
      while (have < info.dataSize) {
        const report = await this.getReport(ReportId.ReportIdConfig);
        const take = Math.min(chunk, report.length, info.dataSize - have);
        if (take <= 0) {
          log.error(`Config read stopped at ${have} of ${info.dataSize} bytes: the controller returned an empty report`);
          throw new Error(`Config read stopped at ${have} of ${info.dataSize} bytes`);
        }
        data.set(report.subarray(0, take), have);
        have += take;
        onProgress?.(have, info.dataSize);
      }
      if (info.dataSize && crc32(data) !== info.dataCrc) {
        log.error(`Config CRC mismatch: read 0x${(crc32(data) >>> 0).toString(16)}, controller says 0x${(info.dataCrc >>> 0).toString(16)}`);
        throw new Error('Config read back with a bad CRC, try again');
      }
      log.info(`Read the config in ${Math.round(performance.now() - started)} ms, CRC ok`);
      return {
        info,
        main: data.slice(0, info.mainSize),
        aux: data.slice(info.mainSize, info.mainSize + info.auxSize),
      };
    });
  }

  /** Uploads a config. The device runs it straight away but keeps it only until it is saved (see save()). */
  writeConfig(config: DeviceConfig, onProgress?: Progress): Promise<void> {
    return this.exclusive(async () => {
      const data = concat([config.main, config.aux]);
      const info = encodeConfigInfo(data.length, crc32(data), config.main.length, config.aux.length);
      const started = performance.now();
      log.info(`Uploading config: ${data.length} bytes (main ${config.main.length}, aux ${config.aux.length}), CRC 0x${(crc32(data) >>> 0).toString(16)}, ${Math.ceil(data.length / REPORT_SIZE)} reports`);
      await this.setReport(ReportId.ReportIdConfigInfo, info);
      onProgress?.(0, data.length);
      for (let at = 0; at < data.length; at += REPORT_SIZE) {
        await this.setReport(ReportId.ReportIdConfig, data.subarray(at, at + REPORT_SIZE));
        onProgress?.(Math.min(at + REPORT_SIZE, data.length), data.length);
      }
      // A bad CRC leaves the old config in place, so check the device took this one
      const now = await this.readInfo(false);
      if (now.dataSize !== data.length || now.dataCrc !== crc32(data)) {
        log.error('The controller did not take the upload', { sent: { size: data.length, crc: crc32(data) >>> 0 }, controllerHas: { size: now.dataSize, crc: now.dataCrc >>> 0 } });
        throw new Error('The controller did not accept the config (CRC mismatch). Nothing was changed.');
      }
      log.info(`Config uploaded and running in ${Math.round(performance.now() - started)} ms (not saved until the save command)`);
    });
  }

  command(command: Record<string, unknown>): Promise<void> {
    log.debug(`Command ${Object.keys(command).join(', ')}`, command);
    return this.exclusive(() =>
      this.setReport(ReportId.ReportIdCommand, Command.encodeDelimited(Command.create(command)).finish()),
    );
  }

  /** Commits the running config to flash. The device reloads, and may re-enumerate with its new name. */
  save(): Promise<void> {
    return this.command({ save: {} });
  }

  reboot(): Promise<void> {
    return this.command({ reboot: {} });
  }

  /** Restarts into the RP2040/RP2350 UF2 bootloader (shows up as a drive for firmware.uf2) */
  /**
   * Live inputs: shows the profile with this uid to the tool (the firmware builds it even when it isn't the
   * active one) and calls onEvents with its button / axis events. Returns a function that stops listening.
   */
  async watchProfile(uid: number, onEvents: (events: LiveEvent[]) => void): Promise<() => void> {
    let count = 0;
    const listener = (event: { reportId: number; data: DataView }) => {
      if (event.reportId !== ReportId.ReportIdConfig) {
        log.trace(`Input report ${reportName(event.reportId)} ignored`);
        return;
      }
      const bytes = new Uint8Array(event.data.buffer, event.data.byteOffset, event.data.byteLength);
      const events = decodeEvents(bytes);
      if (traceEnabled()) log.trace(`Events report: ${events.length} events`, events);
      if (!events.length && bytes.some((b) => b)) log.warn(`An events report did not decode: ${hex(bytes)}`);
      if (events.length && count++ === 0) log.debug(`First live events for profile ${uid}`, events);
      for (const e of events) {
        const other = Object.keys(e).find((k) => k !== 'button' && k !== 'axis' && k !== 'led' && e[k] !== undefined && e[k] !== null);
        if (other) log.debug(`Event ${other}`, e[other]);
      }
      if (events.length) onEvents(events);
    };
    log.info(`Watching live inputs of profile ${uid}`);
    if (!this.device.addEventListener) log.warn('This device has no input reports, so live inputs will not show');
    this.device.addEventListener?.('inputreport', listener);
    await this.command({ setProfile: { profileId: uid } });
    // ReportIdLoaded makes the firmware send every input's state once (HIDConfigDevice just_loaded)
    await this.exclusive(() => this.setReport(ReportId.ReportIdLoaded, new Uint8Array(1), 1));
    return () => {
      log.debug(`Stopped watching profile ${uid} after ${count} event reports`);
      this.device.removeEventListener?.('inputreport', listener);
    };
  }

  /** After a failed connect: stop the keepalive and close the device without talking to it */
  async abandon(): Promise<void> {
    log.info('Giving up on this device');
    this.stopKeepalive();
    const d = this.device as HidLike & Partial<HIDDevice>;
    try {
      if (d.opened && typeof d.close === 'function') await d.close();
    } catch (e) {
      log.debug(`Closing the device failed (${errorText(e)})`);
    }
  }

  /** Watches for the pin that changes next (10 seconds), for finding which GPIO a button is wired to */
  detectPin(analog: boolean): Promise<void> {
    return this.command({ detectPin: { detectType: analog ? 2 : 1 } });
  }

  bootloader(): Promise<void> {
    log.info('Restarting the controller into its UF2 bootloader');
    this.stopKeepalive();
    return this.exclusive(() => this.setReport(ReportId.ReportIdBootloader, new Uint8Array(1), 1));
  }
}
