// Getting firmware onto a controller, three ways:
//
// 1. OTA over the config interface, for controllers already running this repo's firmware
//    (src/emulation/usb/hid_config_device.cpp, HIDConfigDevice::handle_set_report):
//      SET UpdateFirmware (0x30, 63 byte feature): FirmwareUpdate {firmwareSize, offset, chunkOffset 0, chunkSize 63},
//        length delimited. offset 0 starts an update (initialises the download slot); offset > 0 must be where
//        the device is up to (the start of the next 4096 byte block), else it is refused.
//      SET UploadFirmware (0x31, 63 bytes, a feature report, or an output report when ConfigInfo has
//        streamedFirmwareUpload, ie over bluetooth): image data. The device copies at most chunkSize bytes, and
//        never past the end of its 4096 byte block, so reports are split at block boundaries.
//      Each full block (and the last, padded with zeros to 256) is written to the download slot. After the last
//      one the device checks the image's SHA-256 trailer, then reboots into the bootloader, which swaps it in.
//      A failed check or write stalls that report and the device stays on its old firmware.
// 2. Asking a controller still on the old v10.5.x firmware to jump to its UF2 bootloader, over WebUSB.
// 3. Writing a UF2 to the RP2040 / RP2350 BOOTSEL drive (File System Access API), or downloading it.
import type { ConfigInfoData, SantrollerClient } from './client';
import { REPORT_SIZE } from './client';
import { ReportId, root } from './proto';
import { errorData, errorText, logger } from './log';

const log = logger('flash');

export const FirmwareUpdate = root.lookupType('proto.FirmwareUpdate');

/** firmware_write_block_size: the device buffers this much, then writes it to flash */
export const OTA_BLOCK_SIZE = 4096;
/** firmware_write_alignment / PFB_ALIGN_SIZE: images are a whole number of these, the last being the trailer */
export const OTA_ALIGNMENT = 256;
/** firmware_upload_report_size: both firmware reports are 63 bytes, so each carries up to 63 bytes of image */
export const OTA_CHUNK_SIZE = 63;
/** The device abandons an update after firmware_update_stall_ms (10s) without a report */
const REPORT_TIMEOUT_MS = 8000;
/** Retries for a block that didn't all arrive (streamed uploads), or a start refused while the config saves */
const MAX_TRIES = 4;
const SHA256_SIZE = 32;

export type Progress = (done: number, total: number) => void;
export type Check = { ok: true } | { ok: false; reason: string };

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Rejects with `message` if `promise` hasn't settled within `ms` */
function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function errorName(e: unknown): string {
  return e instanceof Error || (typeof DOMException !== 'undefined' && e instanceof DOMException) ? e.name : '';
}

// ---------------------------------------------------------------------------------------------------------
// 1. OTA

/**
 * Whether this controller can take an OTA update, from its ConfigInfo (copy_config_info in
 * src/config/config.cpp). When it can't, the reason says why; most need a one-time UF2 install.
 */
export function checkOta(info: ConfigInfoData): Check {
  if (info.inUseByOtherTool === true) {
    return { ok: false, reason: 'Another configurator has this controller open. Close it and try again.' };
  }
  if (info.bootloaderOutdated === true) {
    return {
      ok: false,
      reason: "The controller's bootloader has an older flash layout, so it refuses OTA updates. Install the UF2 once (it replaces the bootloader too).",
    };
  }
  if (info.flashTooSmallForOta === true) {
    return {
      ok: false,
      reason: "The controller's flash chip is smaller than this firmware is laid out for, so an OTA update would overwrite the running firmware. Update it with the UF2 instead.",
    };
  }
  if (info.firmwareVerification !== true) {
    return {
      ok: false,
      reason: "The controller's firmware doesn't check OTA images (it predates SHA-256 verification). Install the UF2 once, then later updates can go over OTA.",
    };
  }
  if (info.slowBootStage === true) {
    return {
      ok: false,
      reason: "The controller's bootloader uses a slow flash boot stage that OTA updates don't replace. Install the UF2 once to fix it.",
    };
  }
  if (info.needsUf2Update === true) {
    return { ok: false, reason: 'The controller needs a one-time UF2 update before it can take OTA updates.' };
  }
  return { ok: true };
}

async function sha256(data: Uint8Array): Promise<Uint8Array> {
  // copy, as subtle.digest wants an ArrayBuffer-backed view
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(data)));
}

/**
 * Appends the OTA trailer to an app binary, as lib/pico_fota_bootloader/scripts/sha256_append.py does:
 * 224 zero bytes, then the SHA-256 of everything before them. The binary must already be a whole number of
 * 256 byte pages (the app linker script pads it so).
 */
export async function addOtaTrailer(app: Uint8Array): Promise<Uint8Array> {
  const out = new Uint8Array(app.length + OTA_ALIGNMENT);
  out.set(app);
  out.set(await sha256(app), out.length - SHA256_SIZE);
  return out;
}

/**
 * Checks an OTA image (santroller_fota_image.bin): a whole number of 256 byte pages, the last being the
 * trailer of 224 zero bytes and the SHA-256 of the preceding bytes. This is what pfb_firmware_sha256_check
 * checks on the device after the upload, so a bad image is caught before anything is written.
 */
export async function checkOtaImage(image: Uint8Array): Promise<Check> {
  const view = new DataView(image.buffer, image.byteOffset, image.byteLength);
  if (image.length >= 8 && view.getUint32(0, true) === UF2_MAGIC_START0 && view.getUint32(4, true) === UF2_MAGIC_START1) {
    return { ok: false, reason: 'This is a UF2 file. OTA updates take santroller_fota_image.bin; a UF2 goes on the BOOTSEL drive instead.' };
  }
  if (image.length >= 4 && view.getUint32(0, false) === 0x7f454c46) {
    return { ok: false, reason: 'This is an ELF file. OTA updates take santroller_fota_image.bin from the build.' };
  }
  if (image.length <= OTA_ALIGNMENT || image.length % OTA_ALIGNMENT) {
    return {
      ok: false,
      reason: `Not an OTA image: it is ${image.length} bytes, not a whole number of 256 byte pages with a SHA-256 trailer. Use santroller_fota_image.bin from the build.`,
    };
  }
  const trailer = image.subarray(image.length - OTA_ALIGNMENT);
  if (trailer.subarray(0, OTA_ALIGNMENT - SHA256_SIZE).some((b) => b !== 0)) {
    return {
      ok: false,
      reason: 'Not an OTA image: it has no SHA-256 trailer (a raw app binary?). Use santroller_fota_image.bin from the build.',
    };
  }
  const digest = await sha256(image.subarray(0, image.length - OTA_ALIGNMENT));
  const expected = trailer.subarray(OTA_ALIGNMENT - SHA256_SIZE);
  if (digest.some((b, i) => b !== expected[i])) {
    return { ok: false, reason: "The image's SHA-256 trailer doesn't match its contents, so the file is corrupt or incomplete." };
  }
  return { ok: true };
}

/** The FirmwareUpdate report (0x30) that starts the upload at `offset` (0, or the start of a block) */
export function encodeFirmwareUpdate(firmwareSize: number, offset: number): Uint8Array {
  return FirmwareUpdate.encodeDelimited(
    FirmwareUpdate.create({ firmwareSize, offset, chunkOffset: 0, chunkSize: OTA_CHUNK_SIZE }),
  ).finish();
}

/** WebHID output reports, which a streamed (bluetooth) upload sends image data as */
interface OutputCapable {
  sendReport(reportId: number, data: BufferSource): Promise<void>;
}

function hasOutputReports(device: unknown): device is OutputCapable {
  return typeof (device as Partial<OutputCapable>).sendReport === 'function';
}

function pad(data: Uint8Array, size = REPORT_SIZE): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(size);
  out.set(data);
  return out;
}

/** Whether the controller still answers. After the last report it has either rebooted (success) or not */
async function stillThere(client: SantrollerClient): Promise<boolean> {
  try {
    await withTimeout(client.readConfigInfo(), 3000, 'no answer');
    return true;
  } catch {
    return false;
  }
}

export interface OtaOptions {
  /** Skip reading ConfigInfo and checkOta, eg when the caller has just done so. */
  info?: ConfigInfoData;
  /** How long to give the device to write the last block, check the image and reboot before checking it
   * went (default 300ms, 2s for streamed uploads) */
  settleMs?: number;
}

/**
 * Updates a controller running this repo's firmware over its config interface with `image`, an OTA image
 * with a SHA-256 trailer (santroller_fota_image.bin). Resolves once the controller has accepted the image:
 * it then reboots, so the HID connection is gone and the caller should reconnect after a few seconds.
 * Rejects, with the controller still on its old firmware, if checkOta or checkOtaImage refuse, or if the
 * controller refuses the upload or the image.
 */
export async function otaUpdate(client: SantrollerClient, image: Uint8Array, onProgress?: Progress, options: OtaOptions = {}): Promise<void> {
  log.info(`OTA update: ${image.length} byte image`);
  const imageCheck = await checkOtaImage(image);
  if (!imageCheck.ok) {
    log.error(`OTA image refused: ${imageCheck.reason}`);
    throw new Error(imageCheck.reason);
  }
  log.debug('OTA image trailer and SHA-256 ok');
  const info = options.info ?? (await client.readConfigInfo());
  const deviceCheck = checkOta(info);
  if (!deviceCheck.ok) {
    log.warn(`Controller can't take an OTA update: ${deviceCheck.reason}`, info);
    throw new Error(deviceCheck.reason);
  }
  const streamed = info.streamedFirmwareUpload === true;
  const started = performance.now();
  log.info(`Uploading ${Math.ceil(image.length / OTA_BLOCK_SIZE)} blocks of ${OTA_BLOCK_SIZE} bytes${streamed ? ' as output reports (streamed, bluetooth)' : ' as feature reports'}`);
  if (streamed && !hasOutputReports(client.device)) {
    throw new Error('This connection needs output reports for firmware uploads, which it does not support.');
  }

  const size = image.length;
  const blocks = Math.ceil(size / OTA_BLOCK_SIZE);
  const tries = new Map<number, number>();
  const tryAgain = (block: number) => {
    const n = (tries.get(block) ?? 0) + 1;
    tries.set(block, n);
    return n < MAX_TRIES;
  };
  onProgress?.(0, size);

  let block = 0;
  for (;;) {
    const start = block * OTA_BLOCK_SIZE;
    const end = Math.min(start + OTA_BLOCK_SIZE, size);
    const last = block === blocks - 1;
    const outcome = await client.transaction(async (io) => {
      // Starts the block. For a streamed upload this also checks the previous block all arrived (and waits for
      // it to be written): it is refused unless the device is up to this offset
      try {
        await withTimeout(io.set(ReportId.ReportIdUpdateFirmware, encodeFirmwareUpdate(size, start)), REPORT_TIMEOUT_MS, 'timed out');
      } catch (e) {
        log.warn(`Block ${block + 1}/${blocks} at offset ${start} refused: ${errorText(e)}`);
        return 'refused' as const;
      }
      log.debug(`Block ${block + 1}/${blocks}: bytes ${start}-${end - 1}`);
      for (let at = start; at < end; at += OTA_CHUNK_SIZE) {
        // Never across a block boundary: the device drops whatever is past the end of its block
        const chunk = image.subarray(at, Math.min(at + OTA_CHUNK_SIZE, end));
        const final = at + chunk.length === size;
        const send = streamed
          ? (client.device as unknown as OutputCapable).sendReport(ReportId.ReportIdUploadFirmware, pad(chunk, OTA_CHUNK_SIZE))
          : io.set(ReportId.ReportIdUploadFirmware, chunk, OTA_CHUNK_SIZE);
        try {
          await withTimeout(send, REPORT_TIMEOUT_MS, 'timed out');
        } catch (e) {
          // The last report makes the device check the image and reboot, which can fail the transfer
          if (final) {
            log.debug(`Last report ended with ${errorText(e)}, as the controller checks the image and reboots`);
            return 'sent' as const;
          }
          log.error(`Upload stopped at byte ${at} of ${size}: ${errorText(e)}`, errorData(e));
          throw new Error(
            `The controller stopped the update at byte ${at} of ${size} (a flash write failed, or the upload stalled). It is still on its old firmware. (${(e as Error).message})`,
          );
        }
      }
      return last ? ('sent' as const) : ('next' as const);
    });

    if (outcome === 'refused') {
      if (block === 0) {
        // Refused while the config is being written or reloaded; anything else is refused every time
        if (tryAgain(0)) {
          log.info(`Controller busy, starting the update again in 500 ms (try ${tries.get(0)} of ${MAX_TRIES})`);
          await sleep(500);
          continue;
        }
        throw new Error('The controller refused to start the update. Make sure no config is being saved, or update it with the UF2.');
      }
      if (streamed && tryAgain(block - 1)) {
        // Some of the previous block's output reports were lost: send it again
        log.warn(`Block ${block} did not all arrive, sending it again (try ${tries.get(block - 1)} of ${MAX_TRIES})`);
        block--;
        continue;
      }
      throw new Error(`The controller stopped the update at byte ${start} of ${size}. It is still on its old firmware.`);
    }
    if (outcome === 'next') {
      onProgress?.(end, size);
      block++;
      continue;
    }

    // The device writes the last block, checks the SHA-256 and reboots, or stays on its old firmware
    await sleep(options.settleMs ?? (streamed ? 2000 : 300));
    log.debug('All blocks sent, checking whether the controller rebooted into the new firmware');
    if (!(await stillThere(client))) {
      onProgress?.(size, size);
      client.stopKeepalive();
      log.info(`Firmware accepted after ${Math.round(performance.now() - started)} ms; the controller is rebooting`);
      return;
    }
    log.warn('The controller is still answering after the last block, so it did not take the image');
    // Over bluetooth the last output reports may have been lost; otherwise the device rejected the image
    if (streamed && tryAgain(block)) continue;
    throw new Error(
      'The controller rejected the firmware image (its SHA-256 check or the flash write failed). It is still on its old firmware.',
    );
  }
}

// ---------------------------------------------------------------------------------------------------------
// 2. Old firmware (v10.5.x) bootloader jump

/** pid.codes VID the old Santroller firmware enumerates with (PIDs include 0x2882) */
export const OLD_FIRMWARE_VID = 0x1209;
/** The old firmware's CommandJumpBootloader request */
export const OLD_COMMAND_JUMP_BOOTLOADER = 0x31;
/** The old firmware's vendor (WinUSB) config interface */
export const OLD_CONFIG_INTERFACE = 2;

/**
 * Asks a controller running the OLD Santroller firmware (v10.5.x) to reboot into its UF2 bootloader, with the
 * class control request the old configurator sent: OUT, recipient interface 2, bRequest 0x31, wValue 0,
 * wIndex 2, no data. Shows the browser's WebUSB device picker. 'sent' means the request went out (the device
 * reboots, so a stall or disconnect right after counts too); the BOOTSEL drive should appear shortly.
 */
export async function requestOldControllerBootloader(): Promise<'sent' | 'cancelled' | 'unsupported'> {
  const usb = typeof navigator !== 'undefined' ? navigator.usb : undefined;
  if (!usb) {
    log.warn('WebUSB is not available in this browser, so the old firmware cannot be asked to enter update mode');
    return 'unsupported';
  }
  log.info('Asking an old-firmware controller to enter update mode over WebUSB (listing every USB device)');
  let device: USBDevice;
  try {
    // Every USB device: depending on its mode the old firmware enumerates under ids other than 1209, so a
    // filter can hide the controller. A wrong pick is harmless, as interface 2 is checked before sending.
    device = await usb.requestDevice({ filters: [] });
  } catch (e) {
    log.info(errorName(e) === 'SecurityError' ? 'The browser refused the WebUSB picker (SecurityError): it needs a recent click' : `No WebUSB device picked (${errorName(e)})`);
    if (errorName(e) === 'NotFoundError') return 'cancelled';
    if (errorName(e) === 'SecurityError') return 'unsupported';
    throw e;
  }
  log.info(`Picked "${device.productName}" ${device.vendorId.toString(16).padStart(4, '0')}:${device.productId.toString(16).padStart(4, '0')}`, { vendorId: device.vendorId, productId: device.productId, manufacturer: device.manufacturerName, serial: device.serialNumber });
  try {
    await withTimeout(device.open(), 5000, 'Opening the controller over WebUSB timed out.');
    if (device.configuration === null) await withTimeout(device.selectConfiguration(1), 5000, 'Selecting the USB configuration timed out.');
    const itf = device.configuration?.interfaces.find((i) => i.interfaceNumber === OLD_CONFIG_INTERFACE);
    log.info('USB interfaces', device.configuration?.interfaces.map((i) => ({ number: i.interfaceNumber, class: i.alternate.interfaceClass, subclass: i.alternate.interfaceSubclass, claimed: i.claimed })));
    if (!itf || itf.alternate.interfaceClass !== 0xff) {
      log.error('No vendor config interface 2: not the old firmware');
      throw new Error(
        "This controller doesn't look like it runs the old Santroller firmware (it has no vendor config interface 2). If it runs this firmware, connect it normally and use Firmware update mode.",
      );
    }
    try {
      await withTimeout(device.claimInterface(OLD_CONFIG_INTERFACE), 5000, 'timed out');
    } catch (e) {
      log.error(`Claiming interface 2 failed: ${errorText(e)}`, errorData(e));
      throw new Error(`Couldn't claim the controller's config interface. Close any other configurator using it and try again. (${(e as Error).message})`);
    }
    try {
      await withTimeout(
        device.controlTransferOut({
          requestType: 'class',
          recipient: 'interface',
          request: OLD_COMMAND_JUMP_BOOTLOADER,
          value: 0,
          index: OLD_CONFIG_INTERFACE,
        }),
        3000,
        'timed out',
      );
      log.debug('Bootloader request sent');
    } catch (e) {
      // The device reboots as it handles the request, so the transfer can stall, time out or lose the device
      log.debug(`Bootloader request ended with ${errorText(e)}, as expected while the controller reboots`);
    }
    log.info('The controller should now show up as the RPI-RP2 drive');
    return 'sent';
  } finally {
    try {
      if (device.opened) await withTimeout(device.close(), 2000, 'timed out');
    } catch {
      // already gone
    }
  }
}

// ---------------------------------------------------------------------------------------------------------
// 3. UF2 files and the BOOTSEL drive

export const UF2_MAGIC_START0 = 0x0a324655;
export const UF2_MAGIC_START1 = 0x9e5d5157;
export const UF2_MAGIC_END = 0x0ab16f30;
export const UF2_BLOCK_SIZE = 512;
const UF2_FLAG_NOT_MAIN_FLASH = 0x00000001;
const UF2_FLAG_FAMILY_ID = 0x00002000;
const UF2_MAX_PAYLOAD = 476;

export const UF2_FAMILIES: Record<number, string> = {
  0xe48bff56: 'RP2040',
  0xe48bff57: 'absolute',
  0xe48bff58: 'data',
  0xe48bff59: 'RP2350 (Arm, secure)',
  0xe48bff5a: 'RP2350 (RISC-V)',
  0xe48bff5b: 'RP2350 (Arm, non-secure)',
};

export interface Uf2Info {
  blocks: number;
  /** In the order they first appear */
  familyIds: number[];
  /** Bytes of flash it writes (payloads of blocks not flagged as not for main flash) */
  sizeBytes: number;
}

export function uf2FamilyName(id: number): string {
  return UF2_FAMILIES[id] ?? `0x${id.toString(16).padStart(8, '0')}`;
}

/** Parses a UF2 file's 512 byte blocks. Throws if it is malformed. */
export function uf2Info(uf2: Uint8Array): Uf2Info {
  if (!uf2.length || uf2.length % UF2_BLOCK_SIZE) {
    throw new Error(`Not a UF2 file: ${uf2.length} bytes is not a whole number of 512 byte blocks.`);
  }
  const view = new DataView(uf2.buffer, uf2.byteOffset, uf2.byteLength);
  const familyIds: number[] = [];
  // Each family is its own run of blocks (an RP2350 UF2 can start with an 'absolute' block), numbered 0..n-1
  const runs = new Map<number, { total: number; seen: Set<number> }>();
  let sizeBytes = 0;
  const blocks = uf2.length / UF2_BLOCK_SIZE;
  for (let i = 0; i < blocks; i++) {
    const at = i * UF2_BLOCK_SIZE;
    const u32 = (offset: number) => view.getUint32(at + offset, true);
    if (u32(0) !== UF2_MAGIC_START0 || u32(4) !== UF2_MAGIC_START1 || u32(UF2_BLOCK_SIZE - 4) !== UF2_MAGIC_END) {
      throw new Error(`Not a valid UF2 file: block ${i} has bad magic numbers.`);
    }
    const flags = u32(8);
    const payloadSize = u32(16);
    const blockNo = u32(20);
    const numBlocks = u32(24);
    if (payloadSize > UF2_MAX_PAYLOAD) throw new Error(`Not a valid UF2 file: block ${i} has a ${payloadSize} byte payload.`);
    if (!numBlocks || blockNo >= numBlocks) throw new Error(`Not a valid UF2 file: block ${i} is numbered ${blockNo} of ${numBlocks}.`);
    const family = flags & UF2_FLAG_FAMILY_ID ? u32(28) : 0;
    if (flags & UF2_FLAG_FAMILY_ID && !familyIds.includes(family)) familyIds.push(family);
    let run = runs.get(family);
    if (!run) runs.set(family, (run = { total: numBlocks, seen: new Set() }));
    if (run.total !== numBlocks) throw new Error(`Not a valid UF2 file: block ${i} says ${numBlocks} blocks, earlier ones ${run.total}.`);
    if (run.seen.has(blockNo)) throw new Error(`Not a valid UF2 file: block number ${blockNo} appears twice.`);
    run.seen.add(blockNo);
    if (!(flags & UF2_FLAG_NOT_MAIN_FLASH)) sizeBytes += payloadSize;
  }
  for (const [family, run] of runs) {
    if (run.seen.size !== run.total) {
      throw new Error(`Incomplete UF2 file: ${run.seen.size} of ${run.total} blocks${family ? ` for ${uf2FamilyName(family)}` : ''}.`);
    }
  }
  return { blocks, familyIds, sizeBytes };
}

/** The parts of the File System Access API used here; not every TypeScript DOM lib declares them */
type DirectoryPicker = (options?: { mode?: 'read' | 'readwrite'; id?: string }) => Promise<FileSystemDirectoryHandle>;

/**
 * Writes a UF2 to an RP2040 / RP2350 in BOOTSEL mode: asks the user to pick its drive (RPI-RP2 or RP2350),
 * checks it holds INFO_UF2.TXT, and writes `filename`. The board reboots as soon as it has the whole file and
 * the drive disappears, so an error closing the file after the full write still counts as written.
 */
export async function writeUf2ToDrive(uf2: Uint8Array, filename = 'firmware.uf2'): Promise<'written' | 'cancelled' | 'unsupported'> {
  const picker = (globalThis as { showDirectoryPicker?: DirectoryPicker }).showDirectoryPicker;
  if (typeof picker !== 'function') {
    log.warn('This browser cannot write to drives (no File System Access API); the UF2 will be downloaded instead');
    return 'unsupported';
  }
  log.info(`Writing ${filename} (${uf2.length} bytes) to the BOOTSEL drive: asking for the drive`);
  let dir: FileSystemDirectoryHandle;
  try {
    dir = await picker({ mode: 'readwrite', id: 'uf2-drive' });
  } catch (e) {
    log.info(errorName(e) === 'SecurityError' ? 'The browser refused the folder picker (SecurityError): it needs a recent click' : `No drive picked (${errorName(e)})`);
    if (errorName(e) === 'AbortError') return 'cancelled';
    if (errorName(e) === 'SecurityError') return 'unsupported';
    throw e;
  }
  try {
    await dir.getFileHandle('INFO_UF2.TXT');
  } catch {
    log.error(`"${dir.name}" has no INFO_UF2.TXT, so it is not a UF2 bootloader drive`);
    throw new Error(
      `"${dir.name}" isn't a UF2 bootloader drive (it has no INFO_UF2.TXT). Pick the RPI-RP2 or RP2350 drive that appears when the controller is in firmware update mode.`,
    );
  }
  log.debug(`"${dir.name}" is a UF2 drive, writing`);
  const file = await dir.getFileHandle(filename, { create: true });
  const writable = await file.createWritable();
  try {
    await writable.write(new Uint8Array(uf2));
  } catch (e) {
    try {
      await writable.abort();
    } catch {
      // the drive may already be gone
    }
    log.error(`Writing ${filename} failed: ${errorText(e)}`, errorData(e));
    throw new Error(`Writing ${filename} to the drive failed: ${(e as Error).message}`);
  }
  try {
    await withTimeout(writable.close(), 60000, 'timed out');
  } catch (e) {
    // All of it was handed over; the board reboots once it has the last block, taking the drive with it
    log.debug(`Closing the file ended with ${errorText(e)}, as the board reboots once it has the whole file`);
  }
  log.info(`${filename} written; the board installs it and restarts`);
  return 'written';
}

/** Saves `data` as a download, for browsers without the File System Access API */
export function downloadFile(data: Uint8Array, filename: string): void {
  log.info(`Downloading ${filename} (${data.length} bytes)`);
  const url = URL.createObjectURL(new Blob([new Uint8Array(data)], { type: 'application/octet-stream' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.style.display = 'none';
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
