#!/usr/bin/env python3
"""Collects the decoded old product configs into the web configurator's legacy/products.json.

  python3 make_products.py <unpacked branding dir> <out products.json>

<unpacked branding dir> is what `branding.py unpack` wrote, after running legacy-dump on its *.config.pb files
(which writes a *.config.old.json next to each). The web configurator's `npm run presets` converts the result.
"""
import json
import os
import sys

KEEP = ['DeviceType', 'XInputOnWindows', 'LedType', 'LedMosi', 'LedSck', 'LedCount', 'LedBrightnessOn',
        'LedBrightnessOff', 'Debounce', 'HasAccel', 'AccelSda', 'AccelScl', 'UsbHostDp', 'IsBluetoothTx',
        'Variant', 'Ps3OnRpcs3', 'AdxlFilter']
DROP = {'ChildOfCombined', 'LedIndexPeripheral', 'OutputEnabled', 'OutputPin', 'OutputInverted',
        'OutputPeripheral', 'LedIndexMpr121', 'Peripheral'}


def clean(o):
    if isinstance(o, dict):
        out = {k: clean(v) for k, v in o.items() if k not in DROP and k != '$type'}
        if '$type' in o:
            out['kind'] = o['$type'].replace('Serialized', '')
        return out
    if isinstance(o, list):
        return [clean(x) for x in o]
    return o


def main(src, dest):
    meta = json.load(open(os.path.join(src, 'branding.json')))
    products = []
    sections = meta['sections']
    for si, sec in enumerate(sections):
        for ci, c in enumerate(sec['configurations']):
            path = os.path.join(src, c['config'].replace('.config.pb', '.config.old.json'))
            d = json.load(open(path))
            products.append({
                'section': sec['name'],
                'product': c['product'],
                'board': c['product'].split(' - ', 1)[1],
                'settings': {k: d[k] for k in KEEP},
                'bindings': clean(d['Bindings']),
            })
            print(f"[section {si + 1}/{len(sections)}] {c['product']}", flush=True)
    with open(dest, 'w') as fh:
        json.dump(products, fh, indent=1)
    print(f'wrote {len(products)} products to {dest}')


if __name__ == '__main__':
    if len(sys.argv) != 3:
        print(__doc__)
        sys.exit(2)
    main(sys.argv[1], sys.argv[2])
