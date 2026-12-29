// A stand-in for a controller, following the firmware's config interface closely enough to test the tool
// without hardware: ConfigStorage's footer, upload and CRC rules (src/config/config_storage.cpp) and
// HIDConfigDevice's report handling (src/emulation/usb/hid_config_device.cpp). Used by the tests and by
// the app's demo mode (?demo). Firmware updates follow HIDConfigDevice's ReportIdUpdateFirmware /
// ReportIdUploadFirmware handling and pico_fota_bootloader's write and SHA-256 rules.
import { crc32 } from './crc32';
import type { HidLike } from './client';
import { CONFIG_MAGIC } from './client';
import { Command, Config, ConfigInfo, GetActiveProfiles, ReportId, root } from './proto';

const EventList = root.lookupType('proto.EventList');

const FirmwareUpdate = root.lookupType('proto.FirmwareUpdate');

interface Footer {
  dataSize: number;
  dataCrc: number;
  mainSize: number;
  auxSize: number;
  magic: number;
}

interface Image {
  data: Uint8Array;
  footer: Footer;
}

const MAX_DATA_SIZE = 16 * 1024 - 24;
// hid_config_device.cpp's firmware upload constants, and the download slot (__FLASH_SWAP_SPACE_LENGTH)
const FW_REPORT_SIZE = 63;
const FW_ALIGNMENT = 256;
const FW_BLOCK_SIZE = 4096;
const FW_SLOT_SIZE = 1024 * 1024;

interface FirmwareUpdateState {
  firmwareSize: number;
  offset: number;
  chunkOffset: number;
  chunkSize: number;
  deviceId?: number;
  radioFirmware?: boolean;
}

/** A report the firmware refused: over USB the control transfer stalls, which WebHID reports as an error */
function refused(why: string): Error {
  return new Error(`report refused (${why})`);
}

export class FakeSantroller implements HidLike {
  opened = false;
  productName = 'Santroller';
  version = 'demo0000';
  build = 3600;
  board = 'pico';
  /** what's in flash */
  saved: Image;
  /** the running config (EEPROM.writeCache) */
  cached: Image;
  readonly log: string[] = [];
  saves = 0;
  /** Extra ConfigInfo fields, eg streamedFirmwareUpload or bootloaderOutdated */
  infoOverrides: Record<string, unknown> = {};
  /** The firmware installed by the last OTA update that passed its SHA-256 check */
  installedFirmware: Uint8Array | undefined;
  /** When the last upload report is acknowledged before the reboot (otherwise it fails, as the device goes) */
  ackBeforeReboot = false;
  /** For tests: drop the nth output report (counting from 0), like a lost bluetooth packet */
  dropOutputReport: ((n: number) => boolean) | undefined;
  private outputReports = 0;
  private fwState: FirmwareUpdateState | undefined;
  private fwBlock: Uint8Array | undefined;
  private fwSlot = new Uint8Array();
  private updatingFirmware = false;
  private upload: { footer: Footer; data: Uint8Array } | undefined;
  private readPos = 0;
  private readCached = true;

  constructor(main: Uint8Array = new Uint8Array(), aux: Uint8Array = new Uint8Array()) {
    const data = new Uint8Array([...main, ...aux]);
    const image = {
      data,
      footer: { dataSize: data.length, dataCrc: crc32(data), mainSize: main.length, auxSize: aux.length, magic: CONFIG_MAGIC },
    };
    this.saved = image;
    this.cached = image;
  }

  private listeners = new Set<(event: { reportId: number; data: DataView }) => void>();
  private liveTimer: ReturnType<typeof setInterval> | undefined;

  addEventListener(_type: 'inputreport', listener: (event: { reportId: number; data: DataView }) => void) {
    this.listeners.add(listener);
  }

  removeEventListener(_type: 'inputreport', listener: (event: { reportId: number; data: DataView }) => void) {
    this.listeners.delete(listener);
    if (!this.listeners.size) clearInterval(this.liveTimer);
  }

  /** Sends events the way HIDConfigDevice does: an EventList, length delimited, in a ReportIdConfig input report */
  emit(events: Record<string, unknown>[]) {
    const bytes = EventList.encodeDelimited(EventList.fromObject({ event: events })).finish();
    const data = new DataView(new Uint8Array(bytes).buffer);
    for (const l of this.listeners) l({ reportId: ReportId.ReportIdConfig, data });
  }

  /** Demo mode's live inputs: presses each digital mapping in turn and sweeps the analog ones */
  private startLiveDemo(uid: number) {
    clearInterval(this.liveTimer);
    let profile: { mappings?: { input?: Record<string, { analog?: boolean }> }[] } | undefined;
    try {
      const config = Config.toObject(Config.decode(this.cached.data.subarray(0, this.cached.footer.mainSize))) as {
        profiles?: { opts: { uid: number }; mappings?: { input?: Record<string, { analog?: boolean }> }[] }[];
      };
      profile = config.profiles?.find((p) => p.opts.uid === uid);
    } catch {
      return;
    }
    const mappings = profile?.mappings ?? [];
    let tick = 0;
    this.liveTimer = setInterval(() => {
      tick++;
      const events: Record<string, unknown>[] = [];
      mappings.forEach((m, id) => {
        const analog = m.input?.gpio?.analog || 'accelerometer' in (m.input ?? {}) || 'usbAxis' in (m.input ?? {});
        if (analog) {
          const raw = Math.round(32767 + 30000 * Math.sin(tick / 6 + id));
          events.push({ axis: { id, stateRaw: raw, state: raw } });
        } else {
          const pressed = Math.floor(tick / 3) % Math.max(mappings.length, 1) === id;
          events.push({ button: { id, stateRaw: pressed, state: pressed } });
        }
      });
      this.emit(events);
    }, 150);
  }

  async open() {
    this.opened = true;
  }

  async close() {
    this.opened = false;
  }

  private info(image: Image, chunk: number): Uint8Array {
    return ConfigInfo.encodeDelimited(
      ConfigInfo.create({
        ...image.footer,
        configChunkSize: chunk,
        firmwareVerification: true,
        gpioCount: 30,
        needsUf2Update: false,
        flashTooSmallForOta: false,
        bootloaderOutdated: false,
        ...this.infoOverrides,
      }),
    ).finish();
  }

  async receiveFeatureReport(id: number): Promise<DataView> {
    if (!this.opened) throw new Error('device not open');
    const chunk = 63;
    let body: Uint8Array = new Uint8Array();
    switch (id) {
      case ReportId.ReportIdConfigInfo:
      case ReportId.ReportIdConfigInfoSaved:
        this.readCached = id === ReportId.ReportIdConfigInfo;
        this.readPos = 0;
        body = this.info(this.readCached ? this.cached : this.saved, chunk);
        break;
      case ReportId.ReportIdConfig: {
        const image = this.readCached ? this.cached : this.saved;
        body = image.data.slice(this.readPos, Math.min(this.readPos + chunk, image.footer.dataSize));
        this.readPos += body.length;
        break;
      }
      case ReportId.ReportIdGetVersion: {
        const v = new TextEncoder().encode(this.version);
        body = new Uint8Array(v.length + 6);
        body.set(v);
        new DataView(body.buffer).setUint32(v.length + 2, this.build, true);
        break;
      }
      case ReportId.ReportIdGetType:
        body = new TextEncoder().encode(this.board + '\0');
        break;
      case ReportId.ReportIdGetActiveProfiles:
        body = GetActiveProfiles.encodeDelimited(GetActiveProfiles.create({ profiles: [] })).finish();
        break;
      default:
        throw new Error(`report ${id} not answered`);
    }
    const out = new Uint8Array(64);
    out[0] = id;
    out.set(body.subarray(0, 63), 1);
    return new DataView(out.buffer);
  }

  async sendFeatureReport(id: number, source: BufferSource): Promise<void> {
    if (!this.opened) throw new Error('device not open');
    const data = source instanceof Uint8Array ? source : new Uint8Array(source as ArrayBuffer);
    if (
      this.updatingFirmware &&
      ![ReportId.ReportIdUpdateFirmware, ReportId.ReportIdUploadFirmware, ReportId.ReportIdKeepalive, ReportId.ReportIdBootloader].includes(id)
    ) {
      this.log.push(`report ${id} refused in fw update`);
      throw refused('firmware update in progress');
    }
    switch (id) {
      case ReportId.ReportIdUpdateFirmware:
        return this.startFirmwareUpdate(data);
      case ReportId.ReportIdUploadFirmware:
        return this.uploadFirmware(data);
      case ReportId.ReportIdKeepalive:
        return;
      case ReportId.ReportIdConfigInfo: {
        // ConfigStorage::write_info
        const info = ConfigInfo.toObject(ConfigInfo.decodeDelimited(data)) as Footer;
        const fits = info.dataSize <= MAX_DATA_SIZE && info.mainSize + info.auxSize === info.dataSize;
        if (info.magic >>> 0 !== CONFIG_MAGIC || !fits) {
          this.log.push('info rejected');
          return;
        }
        this.readPos = 0;
        this.upload = info.dataSize ? { footer: { ...info, magic: info.magic >>> 0 }, data: new Uint8Array(info.dataSize) } : undefined;
        if (!info.dataSize) this.cached = { data: new Uint8Array(), footer: { ...info, magic: CONFIG_MAGIC } };
        return;
      }
      case ReportId.ReportIdConfig: {
        // ConfigStorage::write_chunk, with start advanced by the whole report each time
        const up = this.upload;
        if (!up || this.readPos >= up.footer.dataSize) {
          this.log.push('chunk rejected');
          return;
        }
        const length = Math.min(data.length, up.footer.dataSize - this.readPos);
        up.data.set(data.subarray(0, length), this.readPos);
        this.readPos += data.length;
        if (this.readPos < up.footer.dataSize) return;
        this.upload = undefined;
        if (crc32(up.data) !== up.footer.dataCrc) {
          this.log.push('crc mismatch, upload dropped');
          return;
        }
        this.cached = { data: up.data, footer: up.footer };
        this.log.push('config uploaded');
        return;
      }
      case ReportId.ReportIdCommand: {
        const cmd = Command.toObject(Command.decodeDelimited(data)) as Record<string, unknown>;
        if (cmd.save) {
          this.saved = this.cached;
          this.saves++;
          this.log.push('saved');
        } else if (cmd.setProfile) {
          this.startLiveDemo((cmd.setProfile as { profileId: number }).profileId);
          this.log.push('command setProfile');
        } else if (cmd.detectPin) {
          // As if the next button pressed was on GPIO 15
          setTimeout(() => this.emit([{ pin: { pin: 15 } }]), 800);
          this.log.push('command detectPin');
        } else {
          this.log.push(`command ${Object.keys(cmd).join(',')}`);
        }
        return;
      }
      case ReportId.ReportIdBootloader:
        this.log.push('bootloader');
        this.opened = false;
        return;
      default:
        this.log.push(`report ${id} ignored`);
    }
  }

  /** WebHID output reports: only firmware data, sent this way for streamed (bluetooth) uploads */
  async sendReport(id: number, source: BufferSource): Promise<void> {
    if (!this.opened) throw new Error('device not open');
    const data = source instanceof Uint8Array ? source : new Uint8Array(source as ArrayBuffer);
    const n = this.outputReports++;
    if (this.dropOutputReport?.(n)) {
      this.log.push(`output report ${n} lost`);
      return;
    }
    if (id !== ReportId.ReportIdUploadFirmware) {
      this.log.push(`output report ${id} ignored`);
      return;
    }
    try {
      await this.uploadFirmware(data);
    } catch (e) {
      // Nothing acknowledges an output report, so a refusal goes unnoticed by the tool
      if (!this.opened) return;
      this.log.push(`output report refused: ${(e as Error).message}`);
    }
  }

  private finishFirmwareUpdate() {
    this.updatingFirmware = false;
    this.fwBlock = undefined;
  }

  // HIDConfigDevice::handle_set_report, ReportIdUpdateFirmware
  private startFirmwareUpdate(data: Uint8Array) {
    let decoded: FirmwareUpdateState | undefined;
    // decode_firmware_update: tolerates one stray byte before the message
    for (let skip = 0; skip < 2 && !decoded; skip++) {
      try {
        decoded = FirmwareUpdate.toObject(FirmwareUpdate.decodeDelimited(data.subarray(skip))) as FirmwareUpdateState;
      } catch {
        // try the next offset
      }
    }
    if (!decoded) {
      this.finishFirmwareUpdate();
      throw refused('fw update decode fail');
    }
    const d = decoded;
    if (d.firmwareSize <= 0 || d.offset < 0 || d.offset >= d.firmwareSize || d.chunkOffset !== 0 || d.chunkSize <= 0 || d.chunkSize > FW_REPORT_SIZE) {
      this.finishFirmwareUpdate();
      throw refused('invalid fw update metadata');
    }
    if (d.radioFirmware) {
      this.finishFirmwareUpdate();
      throw refused('radio firmware not simulated');
    }
    if (this.infoOverrides.bootloaderOutdated || this.infoOverrides.flashTooSmallForOta) {
      this.finishFirmwareUpdate();
      throw refused('OTA refused');
    }
    // Between blocks, the offset has to be where the upload is up to
    if (this.updatingFirmware && d.offset > 0 && d.offset !== this.fwState?.offset) {
      this.log.push(`fw update at ${d.offset}, expected ${this.fwState?.offset}`);
      throw refused('wrong offset');
    }
    this.fwState = { ...d };
    this.fwBlock ??= new Uint8Array(FW_BLOCK_SIZE);
    this.updatingFirmware = true;
    if (d.offset === 0) {
      this.fwBlock.fill(0);
      // pfb_initialize_download_slot (sectors are erased as they are written)
      this.fwSlot = new Uint8Array(FW_SLOT_SIZE).fill(0xff);
      this.log.push(`fw update start ${d.firmwareSize}`);
    }
  }

  // HIDConfigDevice::handle_set_report, ReportIdUploadFirmware
  private async uploadFirmware(data: Uint8Array) {
    const state = this.fwState;
    const block = this.fwBlock;
    if (!this.updatingFirmware || !state || !block) throw refused('fw update data before meta');
    const uploadedBefore = state.offset + state.chunkOffset;
    if (state.chunkOffset >= FW_BLOCK_SIZE || uploadedBefore >= state.firmwareSize) {
      this.finishFirmwareUpdate();
      throw refused('fw update data past end');
    }
    const toCopy = Math.min(data.length, state.chunkSize, FW_BLOCK_SIZE - state.chunkOffset, state.firmwareSize - uploadedBefore);
    block.set(data.subarray(0, toCopy), state.chunkOffset);
    state.chunkOffset += toCopy;
    const uploaded = state.offset + state.chunkOffset;
    const end = uploaded >= state.firmwareSize;
    if (state.chunkOffset !== FW_BLOCK_SIZE && !end) return;
    const writeSize = end ? Math.ceil(state.chunkOffset / FW_ALIGNMENT) * FW_ALIGNMENT : FW_BLOCK_SIZE;
    // pfb_write_to_flash_aligned_256_bytes
    if (writeSize % FW_ALIGNMENT || state.offset % FW_ALIGNMENT || state.offset + writeSize > FW_SLOT_SIZE) {
      this.log.push(`fw write fail ${state.offset}`);
      this.finishFirmwareUpdate();
      throw refused('flash write failed');
    }
    this.fwSlot.set(block.subarray(0, writeSize), state.offset);
    if (!end) {
      state.offset = uploaded;
      state.chunkOffset = 0;
      block.fill(0);
      return;
    }
    const size = state.firmwareSize;
    this.finishFirmwareUpdate();
    if (!(await this.firmwareSha256Ok(size))) {
      this.log.push('sha fail');
      throw refused('sha fail');
    }
    // pfb_mark_download_slot_as_valid, pfb_perform_update: the watchdog reboots it into the new firmware
    this.installedFirmware = this.fwSlot.slice(0, size);
    this.log.push('fw update installed, rebooting');
    this.opened = false;
    if (!this.ackBeforeReboot) throw new Error('device disconnected');
  }

  // pfb_firmware_sha256_check
  private async firmwareSha256Ok(size: number): Promise<boolean> {
    if (size % FW_ALIGNMENT || size <= FW_ALIGNMENT || size > FW_SLOT_SIZE) return false;
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', this.fwSlot.slice(0, size - FW_ALIGNMENT)));
    const stored = this.fwSlot.subarray(size - 32, size);
    return digest.every((b, i) => b === stored[i]);
  }
}
