// png-squeeze-01-run-20261127: squeeze 1280x720 RGBA screenshots into the smallest
// lossless PNG. Method: decode the stored input PNG, reduce the colour type
// (grey / grey+alpha / RGB / palette with frequency-sorted entries), then try
// several row-filter strategies (none, fixed Paeth, per-row minimum-sum) and keep
// the smallest by zlib level 6, finally deflating the winner at level 9 (best of
// default and filtered strategies). Everything is deterministic: fixed strategies,
// no clock, no randomness. The output directory is a mount point in the grader,
// so this program only ever removes the destination file, never the directory.
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, constants } from 'node:zlib';

const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---- CRC-32 (PNG) and Adler-32 (zlib) ---------------------------------------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---- PNG decoding (input is a stored RGBA PNG, but handle every filter) ------
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function decodePng(file) {
  const b = readFileSync(file);
  if (b.length < 8 || b[0] !== 137 || b[1] !== 80 || b[2] !== 78 || b[3] !== 71) {
    throw new Error(`${file}: not a PNG`);
  }
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let at = 8;
  let width = 0, height = 0, colourType = 6;
  const idat = [];
  while (at + 12 <= b.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(b[at + 4], b[at + 5], b[at + 6], b[at + 7]);
    const data = b.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      width = view.getUint32(at + 8);
      height = view.getUint32(at + 12);
      colourType = data[9];
      if (data[8] !== 8 || colourType !== 6) throw new Error(`${file}: expected 8-bit RGBA input`);
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    at += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * 4;
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    if (ft === 0) {
      rgba.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) rgba[o + i] = raw[src + i] + (i >= 4 ? rgba[o + i - 4] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) rgba[o + i] = raw[src + i] + (y > 0 ? rgba[o - stride + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        rgba[o + i] = raw[src + i] + (((i >= 4 ? rgba[o + i - 4] : 0) + (y > 0 ? rgba[o - stride + i] : 0)) >> 1);
      }
    } else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= 4 ? rgba[o + i - 4] : 0;
        const bb = y > 0 ? rgba[o - stride + i] : 0;
        const c = y > 0 && i >= 4 ? rgba[o - stride + i - 4] : 0;
        rgba[o + i] = raw[src + i] + paeth(a, bb, c);
      }
    } else {
      throw new Error(`${file}: bad filter ${ft} on row ${y}`);
    }
  }
  return { width, height, rgba };
}

// ---- Image analysis ---------------------------------------------------------
function analyse(rgba, width, height) {
  const n = width * height;
  let grey = true, opaque = true;
  const counts = new Map();
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2], a = rgba[i * 4 + 3];
    if (r !== g || g !== b) grey = false;
    if (a !== 255) opaque = false;
    const key = (r << 24) | (g << 16) | (b << 8) | a;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return { grey, opaque, distinct: counts.size, counts };
}

function toGrey(rgba, n) {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = rgba[i * 4];
  return out;
}
function toGreyAlpha(rgba, n) {
  const out = new Uint8Array(n * 2);
  for (let i = 0; i < n; i++) { out[i * 2] = rgba[i * 4]; out[i * 2 + 1] = rgba[i * 4 + 3]; }
  return out;
}
function toRgb(rgba, n) {
  const out = new Uint8Array(n * 3);
  for (let i = 0; i < n; i++) {
    out[i * 3] = rgba[i * 4];
    out[i * 3 + 1] = rgba[i * 4 + 1];
    out[i * 3 + 2] = rgba[i * 4 + 2];
  }
  return out;
}

// Palette with entries sorted by frequency (common colours get small indices,
// which filter and deflate better). Returns the index plane, PLTE and tRNS.
function toPalette(rgba, n, counts) {
  const entries = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  const indexOf = new Map();
  const plte = new Uint8Array(entries.length * 3);
  const trns = new Uint8Array(entries.length);
  let hasAlpha = false;
  entries.forEach(([key], e) => {
    indexOf.set(key, e);
    plte[e * 3] = (key >>> 24) & 255;
    plte[e * 3 + 1] = (key >>> 16) & 255;
    plte[e * 3 + 2] = (key >>> 8) & 255;
    const a = key & 255;
    trns[e] = a;
    if (a !== 255) hasAlpha = true;
  });
  const samples = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const key = (rgba[i * 4] << 24) | (rgba[i * 4 + 1] << 16) | (rgba[i * 4 + 2] << 8) | rgba[i * 4 + 3];
    samples[i] = indexOf.get(key);
  }
  let tlen = entries.length;
  if (hasAlpha) { while (tlen > 0 && trns[tlen - 1] === 255) tlen--; }
  return { samples, plte, trns: hasAlpha ? trns.subarray(0, tlen) : null };
}

// ---- PNG row filtering -------------------------------------------------------
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
    return;
  }
  if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev ? prev[i] : 0);
    return;
  }
  if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev ? prev[i] : 0)) >> 1);
    return;
  }
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const bb = prev ? prev[i] : 0;
    const c = prev && i >= bpp ? prev[i - bpp] : 0;
    out[i] = cur[i] - paeth(a, bb, c);
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// Filter every row with one fixed type, with the per-row minimum-sum choice,
// or with the per-row minimum-entropy choice (entropy beats minimum-sum on
// rich and grey images, where the best filter varies row by row).
function rowEntropy(row) {
  const hist = new Uint32Array(256);
  for (let i = 0; i < row.length; i++) hist[row[i]]++;
  let e = 0;
  for (let i = 0; i < 256; i++) {
    if (hist[i]) e -= hist[i] * Math.log2(hist[i] / row.length);
  }
  return e;
}

function filterImage(samples, width, height, bpp, strategy) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  if (strategy === 'minsum' || strategy === 'entropy') {
    const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
    const cost = strategy === 'minsum' ? signedSum : rowEntropy;
    for (let y = 0; y < height; y++) {
      const cur = samples.subarray(y * stride, (y + 1) * stride);
      const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
      let best = Infinity, type = 0;
      for (let t = 0; t < 5; t++) {
        filterRow(t, cur, prev, bpp, trial[t]);
        const s = cost(trial[t]);
        if (s < best) { best = s; type = t; }
      }
      raw[y * (stride + 1)] = type;
      raw.set(trial[type], y * (stride + 1) + 1);
    }
    return raw;
  }
  const type = strategy === 'paeth' ? 4 : 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    raw[y * (stride + 1)] = type;
    filterRow(type, cur, prev, bpp, raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
  }
  return raw;
}

// ---- PNG writing ---------------------------------------------------------------
function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  v.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function buildPng(width, height, colourType, plte, trns, idat) {
  const parts = [Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10)];
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = colourType;
  parts.push(chunk('IHDR', ihdr));
  if (plte) parts.push(chunk('PLTE', plte));
  if (trns) parts.push(chunk('tRNS', trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', new Uint8Array(0)));
  let size = 0;
  for (const p of parts) size += p.length;
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

// ---- Per-image compression -----------------------------------------------------
function deflateBest(raw) {
  const a = deflateSync(raw, { level: 9 });
  const b = deflateSync(raw, { level: 9, strategy: constants.Z_FILTERED });
  return a.length <= b.length ? a : b;
}

function compressImage(rgba, width, height) {
  const n = width * height;
  const { grey, opaque, distinct, counts } = analyse(rgba, width, height);
  // Candidate planes, in preference order. Grey images stay grey (a palette
  // costs its PLTE and filters worse); flat non-grey images go palette; the
  // rest stay RGB(A).
  const planes = [];
  if (grey) {
    planes.push(opaque ? { ct: 0, samples: toGrey(rgba, n), bpp: 1, plte: null, trns: null }
      : { ct: 4, samples: toGreyAlpha(rgba, n), bpp: 2, plte: null, trns: null });
  } else if (distinct <= 256) {
    const p = toPalette(rgba, n, counts);
    planes.push({ ct: 3, samples: p.samples, bpp: 1, plte: p.plte, trns: p.trns });
  } else {
    planes.push(opaque ? { ct: 2, samples: toRgb(rgba, n), bpp: 3, plte: null, trns: null }
      : { ct: 6, samples: rgba, bpp: 4, plte: null, trns: null });
  }
  let best = null;
  for (const plane of planes) {
    // Try each filter strategy, judged by zlib level 6 (fast and rank-faithful
    // to level 9), then deflate the winner at level 9, best of two strategies.
    let winner = null;
    for (const strategy of ['none', 'paeth', 'minsum', 'entropy']) {
      const raw = filterImage(plane.samples, width, height, plane.bpp, strategy);
      const size = deflateSync(raw, { level: 6 }).length;
      if (!winner || size < winner.size) winner = { strategy, raw, size };
    }
    const idat = deflateBest(winner.raw);
    const png = buildPng(width, height, plane.ct, plane.plte, plane.trns, idat);
    if (!best || png.length < best.length) best = png;
  }
  return best;
}

// ---- Main -----------------------------------------------------------------------
for (const id of readdirSync(INPUT).sort()) {
  const { width, height, rgba } = decodePng(join(INPUT, id, 'image.png'));
  const png = compressImage(rgba, width, height);
  const dir = join(OUTPUT, id);
  mkdirSync(dir, { recursive: true });
  const target = join(dir, 'image.png');
  rmSync(target, { force: true });
  writeFileSync(target, png);
}
