// Minimal protobuf wire format reader/writer for lossless edits.
//
// Renaming a device must not drop anything the tool's schema doesn't know (a newer firmware's fields,
// retired fields older configs still carry) or move the seller branding, which BrandingSummary expects to
// be the last bytes of the main config. So edits work on the encoded fields directly: everything not
// edited is copied byte for byte, in its original order.

export interface WireField {
  field: number;
  wireType: number;
  /** The whole encoded field: tag, (length,) value */
  raw: Uint8Array;
  /** For length delimited fields, the payload; otherwise empty */
  payload: Uint8Array;
}

export function readVarint(buf: Uint8Array, pos: number): [bigint, number] {
  let result = 0n;
  let shift = 0n;
  for (;;) {
    if (pos >= buf.length) throw new Error('truncated varint');
    const b = buf[pos++];
    result |= BigInt(b & 0x7f) << shift;
    shift += 7n;
    if (b < 0x80) return [result, pos];
    if (shift > 70n) throw new Error('varint too long');
  }
}

export function writeVarint(value: number | bigint): Uint8Array {
  let v = BigInt(value);
  if (v < 0n) v += 1n << 64n;
  const out: number[] = [];
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v) b |= 0x80;
    out.push(b);
  } while (v);
  return Uint8Array.from(out);
}

export function parseMessage(buf: Uint8Array): WireField[] {
  const fields: WireField[] = [];
  let pos = 0;
  while (pos < buf.length) {
    const start = pos;
    const [key, afterKey] = readVarint(buf, pos);
    pos = afterKey;
    const field = Number(key >> 3n);
    const wireType = Number(key & 7n);
    let payload: Uint8Array = new Uint8Array();
    switch (wireType) {
      case 0:
        pos = readVarint(buf, pos)[1];
        break;
      case 1:
        pos += 8;
        break;
      case 2: {
        const [len, afterLen] = readVarint(buf, pos);
        pos = afterLen + Number(len);
        payload = buf.subarray(afterLen, pos);
        break;
      }
      case 5:
        pos += 4;
        break;
      default:
        throw new Error(`unsupported wire type ${wireType} at byte ${start}`);
    }
    if (pos > buf.length || field === 0) throw new Error(`malformed field at byte ${start}`);
    fields.push({ field, wireType, raw: buf.subarray(start, pos), payload });
  }
  return fields;
}

export function concat(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let pos = 0;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}

export function lengthDelimited(field: number, payload: Uint8Array): Uint8Array {
  return concat([writeVarint((field << 3) | 2), writeVarint(payload.length), payload]);
}

export function stringField(field: number, text: string): Uint8Array {
  return lengthDelimited(field, new TextEncoder().encode(text));
}
