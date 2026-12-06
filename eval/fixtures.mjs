/**
 * Deterministic binary fixtures for evaluation, generated with node:zlib —
 * no image library. Two-tone PNGs give vision models something objectively
 * checkable (the left half is BLUE, the right half is YELLOW).
 */

import zlib from "node:zlib";

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buffer) {
  let crc = -1;
  for (const byte of buffer) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ byte) & 0xff];
  return (crc ^ -1) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.byteLength);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

/**
 * Build a PNG whose left half is `left` RGB and right half is `right` RGB.
 * @param {{ width?: number, height?: number, left?: [number,number,number], right?: [number,number,number] }} options
 */
export function twoTonePng({ width = 64, height = 64, left = [33, 90, 220], right = [240, 210, 30] } = {}) {
  const raw = Buffer.alloc(height * (1 + width * 3));
  let offset = 0;
  for (let y = 0; y < height; y += 1) {
    raw[offset] = 0; // filter: none
    offset += 1;
    for (let x = 0; x < width; x += 1) {
      const [r, g, b] = x < width / 2 ? left : right;
      raw[offset] = r; raw[offset + 1] = g; raw[offset + 2] = b;
      offset += 3;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 2;  // color type: truecolor RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

export const BLUE = [33, 90, 220];
export const YELLOW = [240, 210, 30];

export const IMAGE_FIXTURES = {
  twoTone: () => twoTonePng({ left: BLUE, right: YELLOW }),
  tiny: () => twoTonePng({ width: 2, height: 2 }),
};

export function buildImageFixture(name) {
  const factory = IMAGE_FIXTURES[name];
  if (!factory) throw new Error(`unknown image fixture "${name}" (available: ${Object.keys(IMAGE_FIXTURES).join(", ")})`);
  return factory();
}
