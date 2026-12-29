// A stand-in for a controller, following the firmware's config interface closely enough to test the tool
// without hardware: ConfigStorage's footer, upload and CRC rules (src/config/config_storage.cpp) and
// HIDConfigDevice's report handling (src/emulation/usb/hid_config_device.cpp). Used by the tests and by
// the app's demo mode (?demo).
import { crc32 } from './crc32';
import type { HidLike } from './client';
import { CONFIG_MAGIC } from './client';
import { Command, ConfigInfo, GetActiveProfiles, ReportId } from './proto';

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
  private upload: { footer: Footer; data: Uint8Array } | undefined;
  private readPos = 0;
  private readCached = true;

  constructor(main = new Uint8Array(), aux = new Uint8Array()) {
    const data = new Uint8Array([...main, ...aux]);
    const image = {
      data,
      footer: { dataSize: data.length, dataCrc: crc32(data), mainSize: main.length, auxSize: aux.length, magic: CONFIG_MAGIC },
    };
    this.saved = image;
    this.cached = image;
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
    switch (id) {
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
}
