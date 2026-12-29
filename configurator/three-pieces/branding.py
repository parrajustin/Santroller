#!/usr/bin/env python3
"""Extract, edit and re-attach the branding blob of a Santroller "Branded" configurator.

A branded configurator (e.g. "Three Pieces Configurator") is the stock upstream
SantrollerConfiguratorBranded single-file executable with a protobuf-net blob
appended to the end:

    [ .NET single-file executable ][ varint len ][ SerialisedBrandedConfigurationStore ][ int32 LE: offset of varint ]

The configurator reads it back in BrandedConfigurationStore.LoadBranding().
Message layouts mirror santroller-configurator/Configuration/Serialization/*.cs
and Utils/Uf2Block.cs from upstream SantrollerConfigurator v10.5.17.

Subcommands:
  extract <binary> <branding.bin>      copy the appended blob out of a branded executable
  unpack  <branding.bin> <dir>         blob -> branding.json + logo/icon PNGs + per-product .uf2/.config.pb
  pack    <dir> <branding.bin>         reverse of unpack
  append  <base-exe> <branding.bin> <out-exe>   attach a blob to a freshly built base executable
"""
import json
import os
import re
import struct
import sys

UF2_MAGIC0, UF2_MAGIC1, UF2_MAGIC_END = 0x0A324655, 0x9E5D5157, 0x0AB16F30


# ---------------------------------------------------------------- protobuf wire helpers
def read_varint(buf, i):
    result = shift = 0
    while True:
        b = buf[i]
        i += 1
        result |= (b & 0x7F) << shift
        shift += 7
        if b < 0x80:
            return result, i


def write_varint(n):
    out = bytearray()
    while True:
        b = n & 0x7F
        n >>= 7
        if n:
            out.append(b | 0x80)
        else:
            out.append(b)
            return bytes(out)


def parse(buf):
    """Yield (field, wiretype, value) for one message, in wire order."""
    i = 0
    while i < len(buf):
        key, i = read_varint(buf, i)
        field, wt = key >> 3, key & 7
        if wt == 0:
            val, i = read_varint(buf, i)
        elif wt == 2:
            ln, i = read_varint(buf, i)
            val = bytes(buf[i:i + ln])
            i += ln
        elif wt == 5:
            val = bytes(buf[i:i + 4]); i += 4
        elif wt == 1:
            val = bytes(buf[i:i + 8]); i += 8
        else:
            raise ValueError(f"unsupported wire type {wt} at {i}")
        yield field, wt, val


def enc_varint_field(field, value):
    return write_varint(field << 3) + write_varint(value)


def enc_bytes_field(field, data):
    return write_varint((field << 3) | 2) + write_varint(len(data)) + data


def expect_only(fields, allowed, where):
    for f, wt, _ in fields:
        if f not in allowed:
            raise ValueError(f"{where}: unknown field {f} (wire type {wt}); refusing a lossy unpack")


# ---------------------------------------------------------------- Avalonia Color (A, R, G, B auto-tuple)
def dec_color(buf):
    vals = {1: 0, 2: 0, 3: 0, 4: 0}
    fields = list(parse(buf))
    expect_only(fields, vals.keys(), "Color")
    for f, _, v in fields:
        vals[f] = v
    return "#%02X%02X%02X%02X" % (vals[1], vals[2], vals[3], vals[4])


def enc_color(text):
    m = re.fullmatch(r"#([0-9A-Fa-f]{8})", text)
    if not m:
        raise ValueError(f"colour {text!r} must be #AARRGGBB")
    a, r, g, b = bytes.fromhex(m.group(1))
    return b"".join(enc_varint_field(i, v) for i, v in enumerate((a, r, g, b), 1))


# ---------------------------------------------------------------- Uf2Block <-> standard 512-byte UF2 block
UF2_FIELDS = ["magicStart0", "magicStart1", "flags", "targetAddr", "payloadSize",
              "blockNo", "numBlocks", "familyId"]


def dec_uf2_block(buf):
    vals = dict.fromkeys(range(1, 11), 0)
    vals[9] = b""
    fields = list(parse(buf))
    expect_only(fields, vals.keys(), "Uf2Block")
    for f, _, v in fields:
        vals[f] = v
    data = vals[9]
    if len(data) != 476:
        raise ValueError(f"Uf2Block data is {len(data)} bytes, expected 476")
    return struct.pack("<8I", *(vals[i] for i in range(1, 9))) + data + struct.pack("<I", vals[10])


def enc_uf2_block(raw):
    head = struct.unpack("<8I", raw[:32])
    data, (end,) = raw[32:508], struct.unpack("<I", raw[508:512])
    out = bytearray()
    for i, v in enumerate(head, 1):
        if v:  # protobuf-net omits zero-valued members
            out += enc_varint_field(i, v)
    out += enc_bytes_field(9, data)
    if end:
        out += enc_varint_field(10, end)
    return bytes(out)


# ---------------------------------------------------------------- unpack / pack
def slug(text):
    return re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-") or "unnamed"


def unpack_configuration(buf, outdir, stem):
    """SerialisedBrandedConfiguration: 1 VendorName, 2 ProductName, 3 SerializedConfiguration, 4 Uf2Block[]"""
    fields = list(parse(buf))
    expect_only(fields, {1, 2, 3, 4}, "SerialisedBrandedConfiguration")
    order = [f for f, _, _ in fields]
    if order != sorted(order):
        raise ValueError("SerialisedBrandedConfiguration fields out of order")
    vendor = product = ""
    config = None
    blocks = []
    for f, _, v in fields:
        if f == 1:
            vendor = v.decode()
        elif f == 2:
            product = v.decode()
        elif f == 3:
            config = v
        elif f == 4:
            blocks.append(dec_uf2_block(v))
    entry = {"vendor": vendor, "product": product}
    if config is not None:
        entry["config"] = stem + ".config.pb"
        with open(os.path.join(outdir, entry["config"]), "wb") as fh:
            fh.write(config)
    entry["firmware"] = stem + ".uf2"
    with open(os.path.join(outdir, entry["firmware"]), "wb") as fh:
        fh.write(b"".join(blocks))
    return entry


def pack_configuration(entry, srcdir):
    out = bytearray()
    out += enc_bytes_field(1, entry["vendor"].encode())
    out += enc_bytes_field(2, entry["product"].encode())
    if entry.get("config"):
        with open(os.path.join(srcdir, entry["config"]), "rb") as fh:
            out += enc_bytes_field(3, fh.read())
    with open(os.path.join(srcdir, entry["firmware"]), "rb") as fh:
        uf2 = fh.read()
    if len(uf2) % 512:
        raise ValueError(f"{entry['firmware']}: size is not a multiple of 512")
    for off in range(0, len(uf2), 512):
        raw = uf2[off:off + 512]
        m0, m1 = struct.unpack("<2I", raw[:8])
        if (m0, m1) != (UF2_MAGIC0, UF2_MAGIC1):
            raise ValueError(f"{entry['firmware']}: bad UF2 magic in block {off // 512}")
        out += enc_bytes_field(4, enc_uf2_block(raw))
    return bytes(out)


def unpack(blob_path, outdir):
    blob = open(blob_path, "rb").read()
    length, start = read_varint(blob, 0)
    store = blob[start:start + length]
    if start + length != len(blob):
        raise ValueError("trailing bytes after the length-prefixed store")
    os.makedirs(outdir, exist_ok=True)
    fields = list(parse(store))
    expect_only(fields, {1, 4, 5, 6, 7, 8, 9, 10}, "SerialisedBrandedConfigurationStore")
    meta = {"field_order": [f for f, _, _ in fields], "sections": [], "old_configurations": []}
    colours = {5: "warning_color", 6: "primary_color", 7: "error_color"}
    total = sum(1 for f, _, _ in fields if f in (4, 10))
    done = 0
    for f, _, v in fields:
        if f == 1:
            meta["tool_name"] = v.decode()
        elif f in colours:
            meta[colours[f]] = dec_color(v)
        elif f in (8, 9):
            name = "logo.png" if f == 8 else "icon.png"
            meta["logo" if f == 8 else "icon"] = name
            with open(os.path.join(outdir, name), "wb") as fh:
                fh.write(v)
        elif f == 4:
            done += 1
            entry = unpack_configuration(v, outdir, f"old-{len(meta['old_configurations'])}")
            meta["old_configurations"].append(entry)
            print(f"[{done}/{total}] {entry['product']}", flush=True)
        elif f == 10:
            done += 1
            sec_fields = list(parse(v))
            expect_only(sec_fields, {1, 2}, "SerialisedBrandedConfigurationSection")
            section = {"name": "", "configurations": []}
            for g, _, w in sec_fields:
                if g == 1:
                    section["name"] = w.decode()
            secdir = slug(section["name"])
            os.makedirs(os.path.join(outdir, secdir), exist_ok=True)
            for g, _, w in sec_fields:
                if g != 2:
                    continue
                probe = dict((k, x) for k, _, x in parse(w) if k in (2,))
                product = probe.get(2, b"").decode()
                base = slug(product.split(" - ", 1)[-1].replace("+", " plus").replace("-", " minus"))
                stem, n = os.path.join(secdir, base), 2
                while any(c.get("firmware") == stem + ".uf2" for c in section["configurations"]):
                    stem, n = os.path.join(secdir, f"{base}-{n}"), n + 1
                section["configurations"].append(unpack_configuration(w, outdir, stem))
            meta["sections"].append(section)
            print(f"[{done}/{total}] section {section['name']}: "
                  f"{len(section['configurations'])} products", flush=True)
    if not meta["old_configurations"]:
        del meta["old_configurations"]
    with open(os.path.join(outdir, "branding.json"), "w") as fh:
        json.dump(meta, fh, indent=2)
        fh.write("\n")
    # Prove the unpack is lossless before anyone edits it.
    if pack_bytes(outdir) != blob:
        raise SystemExit("round-trip mismatch: pack(unpack(blob)) != blob; please report")
    print(f"unpacked to {outdir} (round-trip verified byte-identical)")


def pack_bytes(srcdir):
    meta = json.load(open(os.path.join(srcdir, "branding.json")))
    order = meta.get("field_order", [1, 5, 6, 7, 8, 9, 4, 10])
    out = bytearray()
    for f in dict.fromkeys(order):  # each field number once, in recorded order
        if f == 1:
            out += enc_bytes_field(1, meta["tool_name"].encode())
        elif f in (5, 6, 7):
            key = {5: "warning_color", 6: "primary_color", 7: "error_color"}[f]
            out += enc_bytes_field(f, enc_color(meta[key]))
        elif f in (8, 9):
            path = meta.get("logo" if f == 8 else "icon")
            if path:
                out += enc_bytes_field(f, open(os.path.join(srcdir, path), "rb").read())
        elif f == 4:
            for entry in meta.get("old_configurations", []):
                out += enc_bytes_field(4, pack_configuration(entry, srcdir))
        elif f == 10:
            for section in meta["sections"]:
                sec = enc_bytes_field(1, section["name"].encode())
                for entry in section["configurations"]:
                    sec += enc_bytes_field(2, pack_configuration(entry, srcdir))
                out += enc_bytes_field(10, sec)
    return write_varint(len(out)) + bytes(out)


def pack(srcdir, blob_path):
    data = pack_bytes(srcdir)
    with open(blob_path, "wb") as fh:
        fh.write(data)
    print(f"wrote {blob_path} ({len(data)} bytes)")


# ---------------------------------------------------------------- extract / append
def extract(binary, blob_path):
    with open(binary, "rb") as fh:
        fh.seek(-4, os.SEEK_END)
        size = fh.tell() + 4
        (offset,) = struct.unpack("<i", fh.read(4))
        if not 0 < offset < size - 4:
            raise SystemExit(f"{binary}: trailer offset {offset} is not valid; not a branded build?")
        fh.seek(offset)
        blob = fh.read(size - 4 - offset)
    length, start = read_varint(blob, 0)
    if start + length != len(blob):
        raise SystemExit(f"{binary}: appended data is not a single length-prefixed message")
    with open(blob_path, "wb") as fh:
        fh.write(blob)
    print(f"extracted {len(blob)} bytes of branding from offset {offset} -> {blob_path}")


def append(base_exe, blob_path, out_exe):
    base = open(base_exe, "rb").read()
    blob = open(blob_path, "rb").read()
    with open(out_exe, "wb") as fh:
        fh.write(base)
        fh.write(blob)
        fh.write(struct.pack("<i", len(base)))
    os.chmod(out_exe, 0o755)
    print(f"wrote {out_exe} ({len(base)} + {len(blob)} + 4 bytes)")


def main(argv):
    cmds = {"extract": (extract, 2), "unpack": (unpack, 2), "pack": (pack, 2), "append": (append, 3)}
    if len(argv) < 2 or argv[1] not in cmds or len(argv) - 2 != cmds[argv[1]][1]:
        print(__doc__)
        return 2
    cmds[argv[1]][0](*argv[2:])
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
