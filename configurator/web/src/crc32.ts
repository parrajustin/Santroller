// CRC32 exactly as lib/CRC32 (nibble table, reflected 0xEDB88320, init and final xor ~0).
// The firmware checks ConfigInfo.dataCrc with it, so returned as the signed 32 bit value protobufjs
// writes for an int32 field.
const TABLE = [
  0x00000000, 0x1db71064, 0x3b6e20c8, 0x26d930ac, 0x76dc4190, 0x6b6b51f4, 0x4db26158, 0x5005713c,
  0xedb88320, 0xf00f9344, 0xd6d6a3e8, 0xcb61b38c, 0x9b64c2b0, 0x86d3d2d4, 0xa00ae278, 0xbdbdf21c,
];

export function crc32(bytes: Uint8Array): number {
  let state = ~0;
  for (const data of bytes) {
    state = TABLE[(state ^ data) & 0x0f] ^ (state >>> 4);
    state = TABLE[(state ^ (data >>> 4)) & 0x0f] ^ (state >>> 4);
  }
  return ~state;
}
