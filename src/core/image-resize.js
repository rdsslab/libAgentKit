/**
 * Issue #17: tope de resolución de adjuntos de imagen, en el cliente.
 *
 * Medición del integrador (lfm3-omni:2b, CPU-only): fotos ≥2 MP (1080×1920)
 * degeneran el texto del modelo o abortan el provider; la misma foto reducida
 * a ≤0.9 MP (720×1280) se describe correctamente. El kit no puede re-codificar
 * JPEG sin dependencias externas, así que la política es escalonada:
 *
 *   1. parseo de dimensiones SIN dependencias (PNG IHDR / marcadores SOF de
 *      JPEG) — sirve para decidir la política en ambos formatos;
 *   2. reescalador PNG integrado (node:zlib: inflate → unfilter → box filter
 *      → filter 0 → deflate), proporciones preservadas;
 *   3. hook `attachmentImageResizer` del host (ffmpeg/sharp/…) para formatos
 *      que el núcleo no puede re-codificar;
 *   4. si no se puede reducir: se entrega tal cual + warning — el kit nunca
 *      pierde el adjunto del usuario en silencio.
 *
 * Todo lo que no se entiende (interlaced, 16-bit, corrupto, >12 MP) devuelve
 * null: en duda, no se toca (misma postura que el resto del núcleo).
 */

import { inflateSync, deflateSync } from "node:zlib";

/** PNG demasiado grande para decodificar en memoria (~48 MB de píxeles RGBA). */
const MAX_DECODE_PIXELS = 12_000_000;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
/** colorType PNG → canales (8 bits). Solo los no indexados: paletas (3) fuera. */
const PNG_COLOR_CHANNELS = { 0: 1, 2: 3, 4: 2, 6: 4 };

function readUint32BE(bytes, offset) {
  return bytes[offset] * 2 ** 24 + bytes[offset + 1] * 2 ** 16 + bytes[offset + 2] * 2 ** 8 + bytes[offset + 3];
}

function readUint16BE(bytes, offset) {
  return bytes[offset] * 2 ** 8 + bytes[offset + 1];
}

function isPng(bytes) {
  return bytes.length >= 24 && PNG_SIGNATURE.every((b, i) => bytes[i] === b);
}

/**
 * Compara el type de un chunk PNG sin `toString("latin1")`: en Uint8Array ese
 * método IGNORA la codificación (Buffer sí la honra) y devolvía los decimales
 * unidos por comas. Comparación por código de carácter: funciona con ambos.
 */
function chunkTypeIs(bytes, offset, type) {
  for (let i = 0; i < type.length; i += 1) {
    if (bytes[offset + i] !== type.charCodeAt(i)) return false;
  }
  return true;
}

/**
 * Dimensiones de una imagen sin decodificarla.
 * @returns {{ format: "png"|"jpeg", width: number, height: number }|null}
 */
export function imageDimensions(bytes) {
  if (!(bytes instanceof Uint8Array)) return null;
  if (isPng(bytes)) {
    if (!chunkTypeIs(bytes, 12, "IHDR")) return null;
    const width = readUint32BE(bytes, 16);
    const height = readUint32BE(bytes, 20);
    return width > 0 && height > 0 && width < 2 ** 24 && height < 2 ** 24
      ? { format: "png", width, height }
      : null;
  }
  if (bytes.length > 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    // JPEG: recorrer segmentos hasta un SOF; altura/anombre van tras precision.
    let i = 2;
    while (i + 1 < bytes.length) {
      if (bytes[i] !== 0xff) { i += 1; continue; }
      let marker = bytes[i + 1];
      i += 2;
      if (marker === 0xff) { i -= 1; continue; } // rellenos 0xFF
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) continue; // sin payload
      if (i + 2 > bytes.length) return null;
      const length = readUint16BE(bytes, i);
      if (length < 2 || i + length > bytes.length) return null;
      const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isSof) {
        const height = readUint16BE(bytes, i + 3);
        const width = readUint16BE(bytes, i + 5);
        return width > 0 && height > 0 ? { format: "jpeg", width, height } : null;
      }
      i += length;
    }
    return null;
  }
  return null;
}

// ---------------------------------------------------------------------------
// CRC32 (tabla estándar PNG; node:zlib solo lo expone desde 20.15 y el floor
// del paquete es 20.11).
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes, start = 0, end = bytes.length) {
  let c = 0xffffffff;
  for (let i = start; i < end; i += 1) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function concatBytes(chunks) {
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.length; }
  return out;
}

// ---------------------------------------------------------------------------
// Decode PNG (8-bit, no interlaced, colorType 0/2/4/6)
// ---------------------------------------------------------------------------

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Decodifica un PNG a píxeles crudos (filter 0 por línea, sin interlace).
 * @returns {{width:number,height:number,colorType:number,channels:number,pixels:Uint8Array}|null}
 *          null si el formato no es suportado o está corrupto.
 */
export function decodePng(bytes) {
  if (!isPng(bytes)) return null;
  let i = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idat = [];
  while (i + 12 <= bytes.length) {
    const length = readUint32BE(bytes, i);
    const dataStart = i + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.length) return null;
    if (chunkTypeIs(bytes, i + 4, "IHDR")) {
      width = readUint32BE(bytes, dataStart);
      height = readUint32BE(bytes, dataStart + 4);
      bitDepth = bytes[dataStart + 8];
      colorType = bytes[dataStart + 9];
      interlace = bytes[dataStart + 12];
    } else if (chunkTypeIs(bytes, i + 4, "IDAT")) {
      idat.push(bytes.subarray(dataStart, dataEnd));
    } else if (chunkTypeIs(bytes, i + 4, "IEND")) {
      break;
    }
    i = dataEnd + 4;
  }
  if (!(width > 0 && height > 0) || bitDepth !== 8 || interlace !== 0) return null;
  const channels = PNG_COLOR_CHANNELS[colorType];
  if (!channels) return null;
  if (width * height > MAX_DECODE_PIXELS) return null;

  let raw;
  try {
    raw = new Uint8Array(inflateSync(Buffer.from(concatBytes(idat))));
  } catch {
    return null;
  }
  const stride = width * channels;
  if (raw.length < (stride + 1) * height) return null;
  const pixels = new Uint8Array(stride * height);
  let prev = new Uint8Array(stride);
  let pos = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = raw[pos];
    pos += 1;
    const cur = new Uint8Array(stride);
    for (let x = 0; x < stride; x += 1) {
      const left = x >= channels ? cur[x - channels] : 0;
      const up = prev[x];
      const upLeft = x >= channels ? prev[x - channels] : 0;
      let value = raw[pos + x];
      if (filter === 1) value += left;
      else if (filter === 2) value += up;
      else if (filter === 3) value += Math.floor((left + up) / 2);
      else if (filter === 4) value += paeth(left, up, upLeft);
      cur[x] = value & 0xff;
    }
    pixels.set(cur, y * stride);
    prev = cur;
    pos += stride;
  }
  return { width, height, colorType, channels, pixels };
}

// ---------------------------------------------------------------------------
// Encode PNG (filter 0, 8-bit)
// ---------------------------------------------------------------------------

function pngChunk(type, data) {
  const chunk = new Uint8Array(12 + data.length);
  chunk[0] = (data.length >>> 24) & 0xff;
  chunk[1] = (data.length >>> 16) & 0xff;
  chunk[2] = (data.length >>> 8) & 0xff;
  chunk[3] = data.length & 0xff;
  chunk.set(Buffer.from(type, "latin1"), 4);
  chunk.set(data, 8);
  const crc = crc32(chunk, 4, 8 + data.length);
  chunk[8 + data.length] = (crc >>> 24) & 0xff;
  chunk[9 + data.length] = (crc >>> 16) & 0xff;
  chunk[10 + data.length] = (crc >>> 8) & 0xff;
  chunk[11 + data.length] = crc & 0xff;
  return chunk;
}

export function encodePng({ width, height, colorType, pixels }) {
  const channels = PNG_COLOR_CHANNELS[colorType];
  if (!channels) throw new TypeError(`encodePng: colorType no soportado: ${colorType}`);
  const stride = width * channels;
  const raw = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0; // filter: None
    raw.set(pixels.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  const ihdr = new Uint8Array(13);
  ihdr[0] = (width >>> 24) & 0xff; ihdr[1] = (width >>> 16) & 0xff; ihdr[2] = (width >>> 8) & 0xff; ihdr[3] = width & 0xff;
  ihdr[4] = (height >>> 24) & 0xff; ihdr[5] = (height >>> 16) & 0xff; ihdr[6] = (height >>> 8) & 0xff; ihdr[7] = height & 0xff;
  ihdr[8] = 8; // bit depth
  ihdr[9] = colorType;
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace: none
  const sig = new Uint8Array(PNG_SIGNATURE);
  return concatBytes([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", new Uint8Array(deflateSync(Buffer.from(raw)))),
    pngChunk("IEND", new Uint8Array(0)),
  ]);
}

// ---------------------------------------------------------------------------
// Downscale (box/area average, proporciones preservadas)
// ---------------------------------------------------------------------------

/**
 * Reduce un PNG para que su lado mayor quede ≤ maxEdge (proporciones
 * preservadas, promedio por bloques de cobertura fraccionaria).
 * @returns {{ bytes: Uint8Array, width: number, height: number }|null}
 *          null si no hace falta reducir o el PNG no es procesable.
 */
export function downscalePng(bytes, maxEdge) {
  if (!Number.isInteger(maxEdge) || maxEdge <= 0) return null;
  const decoded = decodePng(bytes);
  if (!decoded) return null;
  const { width, height, colorType, channels, pixels } = decoded;
  const longest = Math.max(width, height);
  if (longest <= maxEdge) return null;
  const scale = maxEdge / longest;
  const outW = Math.max(1, Math.round(width * scale));
  const outH = Math.max(1, Math.round(height * scale));
  const out = new Uint8Array(outW * outH * channels);
  const xRatio = width / outW;
  const yRatio = height / outH;
  // 1.23.1 (opt): un único acumulador reutilizado (zerofill por píxel) — antes
  // se asignaba un Float64Array POR PÍSEL de salida: millones de asignaciones
  // en una fuente de 12 MP, todo presión de GC en una CPU como la de referencia.
  const acc = new Float64Array(channels);
  for (let oy = 0; oy < outH; oy += 1) {
    const sy0 = oy * yRatio;
    const sy1 = sy0 + yRatio;
    const iy0 = Math.floor(sy0);
    const iy1 = Math.min(height, Math.ceil(sy1));
    for (let ox = 0; ox < outW; ox += 1) {
      const sx0 = ox * xRatio;
      const sx1 = sx0 + xRatio;
      const ix0 = Math.floor(sx0);
      const ix1 = Math.min(width, Math.ceil(sx1));
      acc.fill(0);
      let total = 0;
      for (let sy = iy0; sy < iy1; sy += 1) {
        const wy = Math.min(sy1, sy + 1) - Math.max(sy0, sy);
        if (wy <= 0) continue;
        for (let sx = ix0; sx < ix1; sx += 1) {
          const wx = Math.min(sx1, sx + 1) - Math.max(sx0, sx);
          const weight = wx * wy;
          if (weight <= 0) continue;
          const srcIdx = (sy * width + sx) * channels;
          for (let c = 0; c < channels; c += 1) acc[c] += pixels[srcIdx + c] * weight;
          total += weight;
        }
      }
      const dstIdx = (oy * outW + ox) * channels;
      for (let c = 0; c < channels; c += 1) {
        out[dstIdx + c] = total > 0 ? Math.round(acc[c] / total) : 0;
      }
    }
  }
  return { bytes: encodePng({ width: outW, height: outH, colorType, pixels: out }), width: outW, height: outH };
}