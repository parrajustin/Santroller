import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { watchUsbDevices, describe: describeDevice, parseDevices, diffDevices } = require('../desktop/usb-inventory.cjs');

const controller = { Name: 'Polybar Micro', PNPDeviceID: 'USB\\VID_1209&PID_2882\\ABC', Service: 'usbccgp', Status: 'OK', PNPClass: 'USB' };
const configItf = { Name: 'Santroller', PNPDeviceID: 'USB\\VID_1209&PID_2882&MI_02\\7&1', Service: 'WINUSB', Status: 'OK', PNPClass: 'USBDevice' };
const bootDrive = { Name: 'RPI RP2 USB Device', PNPDeviceID: 'USBSTOR\\DISK&VEN_RPI&PROD_RP2&REV_3\\E0C9', Service: 'disk', Status: 'OK', PNPClass: 'DiskDrive' };

describe('USB device list', () => {
  it('describes ids, interfaces, drivers and the update drive', () => {
    expect(describeDevice(configItf)).toContain('1209:2882, interface 2, "Santroller", class USBDevice, driver WINUSB');
    expect(describeDevice(bootDrive)).toContain('(USB drive)');
    expect(describeDevice(bootDrive)).toContain('update mode');
    expect(describeDevice({ ...controller, Status: 'Error', ConfigManagerErrorCode: 28, Service: null })).toContain('driver none, status Error, problem code 28');
  });

  it('parses arrays, single objects and empty lists, and diffs them', () => {
    expect(parseDevices(JSON.stringify([controller, configItf])).size).toBe(2);
    expect(parseDevices(JSON.stringify(controller)).size).toBe(1);
    expect(parseDevices('null').size).toBe(0);
    const [added, removed] = diffDevices(parseDevices(JSON.stringify([controller, configItf])), parseDevices(JSON.stringify([bootDrive])));
    expect(added.map((d: { Name: string }) => d.Name)).toEqual(['RPI RP2 USB Device']);
    expect(removed).toHaveLength(2);
  });

  it('logs the first list, then plug-ins and removals, from the watcher process', async () => {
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

  it('does nothing outside Windows', () => {
    const lines: string[] = [];
    watchUsbDevices((m: string) => lines.push(m), { platform: 'linux' })();
    expect(lines).toEqual([]);
  });
});
