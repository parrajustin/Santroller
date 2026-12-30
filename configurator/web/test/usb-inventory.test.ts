import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { watchUsbDevices, describe: describeDevice, parseDevices, diffDevices, linuxSnapshot, macSnapshot, santrollerHint } = require('../desktop/usb-inventory.cjs');

const controller = { Name: 'Polybar Micro', PNPDeviceID: 'USB\\VID_1209&PID_2882\\ABC', Service: 'usbccgp', Status: 'OK', PNPClass: 'USB' };
const configItf = { Name: 'Santroller', PNPDeviceID: 'USB\\VID_1209&PID_2882&MI_02\\7&1', Service: 'WINUSB', Status: 'OK', PNPClass: 'USBDevice' };
const bootDrive = { Name: 'RPI RP2 USB Device', PNPDeviceID: 'USBSTOR\\DISK&VEN_RPI&PROD_RP2&REV_3\\E0C9', Service: 'disk', Status: 'OK', PNPClass: 'DiskDrive' };
const one = (raw: object) => [...parseDevices(JSON.stringify([raw])).values()][0];

describe('USB device list', () => {
  it('describes Windows ids, interfaces, drivers and the update drive', () => {
    expect(describeDevice(one(configItf))).toContain('1209:2882, interface 2, "Santroller", class USBDevice, driver WINUSB');
    expect(describeDevice(one(bootDrive))).toContain('(USB drive)');
    expect(describeDevice(one(bootDrive))).toContain('update mode');
    expect(describeDevice(one({ ...controller, Status: 'Error', ConfigManagerErrorCode: 28, Service: null }))).toContain('driver none, status Error, problem code 28');
  });

  it('parses Windows arrays, single objects and empty lists, and diffs them', () => {
    expect(parseDevices(JSON.stringify([controller, configItf])).size).toBe(2);
    expect(parseDevices(JSON.stringify(controller)).size).toBe(1);
    expect(parseDevices('null').size).toBe(0);
    const [added, removed] = diffDevices(parseDevices(JSON.stringify([controller, configItf])), parseDevices(JSON.stringify([bootDrive])));
    expect(added.map((d: { name: string }) => d.name)).toEqual(['RPI RP2 USB Device']);
    expect(removed).toHaveLength(2);
  });

  it('logs the first list, then plug-ins and removals, from the Windows watcher process', async () => {
    // Stands in for the PowerShell loop: the controller, then it restarting as the update drive
    const script = `
      const out = (l) => console.log('DEVICES ' + JSON.stringify(l));
      out(${JSON.stringify([controller, configItf])});
      setTimeout(() => out(${JSON.stringify([bootDrive])}), 100);
      setTimeout(() => {}, 5000);`;
    const lines: string[] = [];
    const stop = watchUsbDevices((m: string) => lines.push(m), { command: process.execPath, args: ['-e', script] });
    try {
      for (let i = 0; i < 50 && !lines.some((l) => l.includes('plugged in')); i++) await new Promise((r) => setTimeout(r, 50));
    } finally {
      stop();
    }
    expect(lines[0]).toBe('USB devices connected now: 2 (devices and their interfaces)');
    expect(lines.filter((l) => l.startsWith('USB device: '))).toHaveLength(2);
    expect(lines.some((l) => l.startsWith('USB device plugged in: ') && l.includes('RPI RP2'))).toBe(true);
    expect(lines.filter((l) => l.startsWith('USB device removed: '))).toHaveLength(2);
  });

  it('reads Linux devices and interfaces from sysfs', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sysfs-'));
    try {
      const mk = (name: string, files: Record<string, string>, driver?: string) => {
        const dir = path.join(root, name);
        fs.mkdirSync(dir);
        for (const [f, v] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), v + '\n');
        if (driver) fs.symlinkSync(path.join(root, 'drivers', driver), path.join(dir, 'driver'));
      };
      fs.mkdirSync(path.join(root, 'drivers'));
      mk('3-7', { idVendor: '2e8a', idProduct: '0003', manufacturer: 'Raspberry Pi', product: 'RP2 Boot', bDeviceClass: '00' }, 'usb');
      mk('3-7:1.0', { bInterfaceClass: '08' }, 'usb-storage');
      mk('3-7:1.1', { bInterfaceClass: 'ff' });
      mk('not-a-device', {});
      const snap = linuxSnapshot(root);
      expect([...snap.keys()]).toEqual(['usb:3-7', 'usb:3-7:1.0', 'usb:3-7:1.1']);
      const storage = describeDevice(snap.get('usb:3-7:1.0'));
      expect(storage).toContain('2e8a:0003, interface 0, "Raspberry Pi RP2 Boot", class Mass storage (0x08), driver usb-storage, (USB drive)');
      expect(storage).toContain('update mode');
      expect(describeDevice(snap.get('usb:3-7:1.1'))).toContain('class Vendor specific (0xff), driver none');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('reads macOS devices from system_profiler, including mounted drives', () => {
    const json = {
      SPUSBDataType: [
        {
          _name: 'USB31Bus',
          _items: [
            { _name: 'Polybar Micro', vendor_id: '0x1209', product_id: '0x2882', location_id: '0x01100000 / 1', serial_num: 'X1' },
            { _name: 'USB Hub', vendor_id: '0x05e3  (Genesys Logic, Inc.)', product_id: '0x0610', location_id: '0x01200000 / 2', _items: [
              { _name: 'RP2 Boot', vendor_id: '0x2e8a', product_id: '0x0003', location_id: '0x01210000 / 3', Media: [{ volumes: [{ _name: 'RPI-RP2', mount_point: '/Volumes/RPI-RP2' }] }] },
            ] },
          ],
        },
      ],
    };
    const snap = macSnapshot(json);
    expect(snap.size).toBe(3);
    const lines = [...snap.values()].map(describeDevice);
    expect(lines[0]).toContain('1209:2882, "Polybar Micro"');
    expect(lines[1]).toContain('05e3:0610, "Genesys Logic, Inc. USB Hub"');
    expect(lines[2]).toContain('(USB drive /Volumes/RPI-RP2)');
    expect(lines[2]).toContain('update mode');
  });

  it('reads the old firmware\'s mode from its serial and says what to do', () => {
    const festival = one({ Name: 'USB Input Device', PNPDeviceID: 'USB\\VID_1209&PID_2882\\E6642815E36987273:31', Service: 'HidUsb', Status: 'OK', PNPClass: 'HIDClass' });
    expect(festival.serial).toBe('E6642815E36987273:31');
    const h = santrollerHint(festival);
    expect(h).toMatchObject({ mode: 'Keyboard / Festival', switchable: false });
    expect(h.text).toContain('orange fret');
    expect(santrollerHint(one({ ...controller, PNPDeviceID: 'USB\\VID_1209&PID_2882\\E6642815E3698727931' }))).toMatchObject({ mode: 'Windows', switchable: true });
    expect(santrollerHint(one(configItf))).toBeUndefined();
    expect(santrollerHint(one({ Name: 'RP2 Boot', PNPDeviceID: 'USB\\VID_2E8A&PID_0003\\E0C9125B0D9B', Service: 'usbccgp', Status: 'OK', PNPClass: 'USB' }))).toMatchObject({ mode: 'update' });
    // Windows-made instance ids aren't serials
    expect(one({ ...controller, PNPDeviceID: 'USB\\VID_1209&PID_2882\\7&2A1B&0&1' }).serial).toBeUndefined();
  });

  it('tells onHint when the old firmware comes and goes', async () => {
    const festival = { Name: 'USB Input Device', PNPDeviceID: 'USB\\VID_1209&PID_2882\\E6642815E36987273:31', Service: 'HidUsb', Status: 'OK', PNPClass: 'HIDClass' };
    const script = `
      const out = (l) => console.log('DEVICES ' + JSON.stringify(l));
      out([]);
      setTimeout(() => out(${JSON.stringify([festival])}), 50);
      setTimeout(() => out([]), 150);
      setTimeout(() => {}, 5000);`;
    const hints: (string | undefined)[] = [];
    const lines: string[] = [];
    const stop = watchUsbDevices((m: string) => lines.push(m), { command: process.execPath, args: ['-e', script], onHint: (h: { mode: string } | undefined) => hints.push(h?.mode) });
    try {
      for (let i = 0; i < 60 && hints.length < 2; i++) await new Promise((r) => setTimeout(r, 50));
    } finally {
      stop();
    }
    expect(hints).toEqual(['Keyboard / Festival', undefined]);
    expect(lines.some((l) => l.startsWith('Old Santroller firmware: Keyboard / Festival mode (serial E6642815E36987273:31)'))).toBe(true);
  });

  it('does nothing on other platforms', () => {
    const lines: string[] = [];
    watchUsbDevices((m: string) => lines.push(m), { platform: 'aix' })();
    expect(lines).toEqual([]);
  });

  it('watches this Linux machine', () => {
    if (process.platform !== 'linux') return;
    const lines: string[] = [];
    watchUsbDevices((m: string) => lines.push(m))();
    expect(lines[0]).toMatch(/^USB devices connected now: \d+/);
  });
});
