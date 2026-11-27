// png-squeeze-01-run-20261127: squeeze 1280x720 RGBA screenshots into the
// smallest lossless PNG. One program, run as `node /bot/main.ts`, reads
// /input/<id>/image.png and writes /output/<id>/image.png for i001..i008.
//
// How it wins bytes:
//  * Colour-type reduction: palette (<=256 colours), grey, grey+alpha,
//    RGB, RGBA, plus a tRNS key when every non-opaque pixel is one exact
//    transparent value. A palette image is a third of its RGBA size.
//  * Filter screening: every fixed filter, per-row minimum-sum, fewest
//    distinct byte pairs, and per-row brute force (each filter weighed by a
//    real deflate of the row after its 32 KiB context). The winner is the
//    smallest under zlib level 6, PLTE/tRNS chunk costs included.
//  * A from-scratch optimal-parsing deflate (hash-chain match finding with
//    per-distance-class best matches, dynamic-programming parse, two cost
//    iterations, package-merge length-limited Huffman, 512 KiB blocks),
//    with zlib level 9 as a fallback: the smaller stream wins.
// Everything is deterministic: no clock, no randomness, no environment
// reads beyond the input/output directories. Work budgets are a fixed
// function of the data's size, so two runs write identical bytes.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const WIDTH = 1280;
const HEIGHT = 720;

// ---------------------------------------------------------------------------
// CRC-32 (PNG's ISO 3309) and Adler-32 (zlib's checksum).
// ---------------------------------------------------------------------------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------------------------------------------------------------------------
// PNG reading: 8-bit, non-interlaced, colour types 0, 2, 3, 4, 6, chunks
// IHDR, PLTE, tRNS, IDAT, IEND only. Returns RGBA bytes, top row first.
// ---------------------------------------------------------------------------
const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const CHUNK_TYPES = ['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND'];

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function decodePng(bytes) {
  if (!(bytes instanceof Uint8Array)) throw new Error('input is not bytes');
  if (bytes.length < 8 || SIGNATURE.some((v, i) => bytes[i] !== v)) throw new Error('input is not a PNG');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null, palette = null, trns = null;
  const idat = [];
  let idatDone = false, ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    if (at + 12 > bytes.length) throw new Error('cut-off chunk');
    const len = view.getUint32(at);
    if (len > 0x7fffffff || at + 12 + len > bytes.length) throw new Error('chunk overruns file');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error(type + ' fails its CRC');
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (!CHUNK_TYPES.includes(type)) throw new Error('unread chunk ' + type);
    if (header === null && type !== 'IHDR') throw new Error('first chunk is not IHDR');
    if (type !== 'IDAT' && idat.length > 0) idatDone = true;
    if (type === 'IHDR') {
      if (header !== null) throw new Error('IHDR twice');
      if (len !== 13) throw new Error('IHDR is not 13 bytes');
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9], compression: data[10], filter: data[11], interlace: data[12] };
      if (header.width === 0 || header.height === 0) throw new Error('zero size');
      if (header.depth !== 8) throw new Error('bit depth is not 8');
      if (!Object.hasOwn(CHANNELS, header.colourType)) throw new Error('bad colour type');
      if (header.compression !== 0 || header.filter !== 0 || header.interlace !== 0) throw new Error('bad compression/filter/interlace');
    } else if (type === 'PLTE') {
      if (palette !== null) throw new Error('PLTE twice');
      if (header.colourType !== 3) throw new Error('PLTE without colour type 3');
      if (idat.length > 0) throw new Error('PLTE after IDAT');
      if (len === 0 || len % 3 !== 0 || len > 768) throw new Error('bad PLTE');
      palette = data;
    } else if (type === 'tRNS') {
      if (trns !== null) throw new Error('tRNS twice');
      if (idat.length > 0) throw new Error('tRNS after IDAT');
      const ct = header.colourType;
      if (ct === 3) {
        if (palette === null) throw new Error('tRNS before PLTE');
        if (len > palette.length / 3) throw new Error('tRNS longer than palette');
      } else if (ct === 0 || ct === 2) {
        if (len !== (ct === 0 ? 2 : 6)) throw new Error('bad tRNS length');
        for (let i = 0; i < len; i += 2) if (data[i] !== 0) throw new Error('tRNS sample over 255');
      } else throw new Error('tRNS with colour type ' + ct);
      trns = data;
    } else if (type === 'IDAT') {
      if (idatDone) throw new Error('IDAT chunks not in a row');
      if (header.colourType === 3 && palette === null) throw new Error('IDAT before PLTE');
      idat.push(data);
    } else {
      if (len !== 0) throw new Error('IEND is not empty');
      ended = true;
    }
  }
  if (!ended) throw new Error('no IEND');
  if (idat.length === 0) throw new Error('no IDAT');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  let raw;
  try {
    raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  } catch (e) {
    throw new Error('IDAT does not inflate: ' + String(e && e.message).split('\n')[0]);
  }
  if (raw.length !== expected) throw new Error('IDAT inflates to the wrong size');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) throw new Error('row ' + y + ' has filter ' + ft);
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error('palette index out of range');
      rgba[d] = lut[e * 4]; rgba[d + 1] = lut[e * 4 + 1]; rgba[d + 2] = lut[e * 4 + 2]; rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// PNG writing: only IHDR, PLTE, tRNS, IDAT, IEND, bit depth 8.
// ---------------------------------------------------------------------------
function pngOf(chunks) {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  new DataView(d.buffer).setUint32(0, width);
  new DataView(d.buffer).setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------------------------------------------------------------------
// Filtering: the five PNG row filters, the minimum-sum heuristic, the
// fewest-distinct-pairs heuristic, and per-row brute force.
// ---------------------------------------------------------------------------
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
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

function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}

const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

function filtered(samples, width, height, bpp, choice, raw = new Uint8Array(height * (width * bpp + 1))) {
  const stride = width * bpp;
  // Trial rows hold their filter byte at [0], so the brute-force cost
  // weighs exactly what the stream will hold: filter byte plus data.
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------------------------------------------------------------------------
// Image analysis: opaque? grey? at most 256 colours? one transparent key?
// ---------------------------------------------------------------------------
// The image's pixels as 32-bit words (a copy when its bytes do not start
// on a word boundary, so the view never throws on an unaligned buffer).
function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}

function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
  return { opaque, grey, colours };
}

function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

const SCREEN = Object.freeze({ level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY });

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [['count', [0]], ['luminance', [0, 'minsum', 'brute']]]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'] });
  return forms;
}

const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// The screen's winner for an image: its form, filter choice and filtered
// data, weighed by zlib level 6, PLTE/tRNS chunk costs included.
function screen(rgba, width, height) {
  let best = null;
  let spare = null;
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice, spare !== null && spare.length === size ? spare : new Uint8Array(size));
      spare = null;
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        if (best !== null) spare = best.data;
        best = { form, choice, data, bytes };
      } else spare = data;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// Optimal-parsing deflate: hash-chain match finding, dynamic-programming
// parse, package-merge length-limited Huffman, dynamic blocks.
// ---------------------------------------------------------------------------
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

const LEN_CODE = new Uint8Array(259);
for (let c = 0; c < 29; c++) for (let l = LEN_BASE[c]; l < (c === 28 ? 259 : LEN_BASE[c + 1]); l++) LEN_CODE[l] = c;
const DIST_CODE = new Uint8Array(32769);
for (let c = 0; c < 30; c++) for (let d = DIST_BASE[c]; d < (c === 29 ? 32769 : DIST_BASE[c + 1]); d++) DIST_CODE[d] = c;

// Candidate match lengths for a longest match of m: every length-code
// boundary up to m, plus m itself. Only lengths where the code changes (or
// the longest) can win, so the DP never needs the rest.
const CAND = [];
for (let m = 3; m <= 258; m++) {
  const list = [];
  for (const b of LEN_BASE) { if (b > m) break; list.push(b); }
  if (list[list.length - 1] !== m) list.push(m);
  CAND[m] = list;
}

// Length-limited Huffman code lengths from frequencies, by package-merge:
// the exact length-limited optimum. A symbol's length is how many of the
// final 2n-2 packages contain it.
function buildLengths(freq, maxBits) {
  const n = freq.length;
  const len = new Uint8Array(n);
  const syms = [];
  for (let s = 0; s < n; s++) if (freq[s] > 0) syms.push(s);
  if (syms.length === 0) return len;
  if (syms.length === 1) { len[syms[0]] = 1; return len; }
  const order = syms.slice().sort((a, b) => freq[a] - freq[b] || a - b);
  const nsyms = order.length;
  let cur = order.map((s) => ({ w: freq[s], syms: [s] }));
  const single = cur;
  for (let level = 1; level < maxBits; level++) {
    const packaged = [];
    for (let i = 0; i + 1 < cur.length; i += 2) {
      packaged.push({ w: cur[i].w + cur[i + 1].w, syms: cur[i].syms.concat(cur[i + 1].syms) });
    }
    if (cur.length % 2 === 1) packaged.push(cur[cur.length - 1]);
    const merged = [];
    let a = 0, b = 0;
    const cap = 2 * nsyms - 2;
    while (merged.length < cap && (a < packaged.length || b < single.length)) {
      if (b >= single.length || (a < packaged.length && packaged[a].w <= single[b].w)) merged.push(packaged[a++]);
      else merged.push(single[b++]);
    }
    cur = merged;
  }
  for (const item of cur) for (const s of item.syms) len[s]++;
  return len;
}

function canonicalCodes(len) {
  const n = len.length;
  const codes = new Uint16Array(n);
  const blCount = new Int32Array(16);
  for (let s = 0; s < n; s++) if (len[s] > 0) blCount[len[s]]++;
  const next = new Int32Array(16);
  let code = 0;
  for (let b = 1; b <= 15; b++) { code = (code + blCount[b - 1]) << 1; next[b] = code; }
  for (let s = 0; s < n; s++) if (len[s] > 0) codes[s] = next[len[s]]++;
  return { codes, lens: len };
}

function reverseBits(code, n) {
  let r = 0;
  for (let i = 0; i < n; i++) { r = (r << 1) | (code & 1); code >>= 1; }
  return r;
}

// Deflate packs Huffman codes most-significant-bit first and every other
// field least-significant-bit first, into bytes least-significant-bit first.
class BitWriter {
  constructor(cap) {
    this.out = new Uint8Array(cap);
    this.at = 0;
    this.bitbuf = 0;
    this.bitcnt = 0;
  }
  grow(need) {
    if (this.at + 8 + need > this.out.length) {
      const nb = new Uint8Array(Math.max(this.out.length * 2, this.at + need + 1024));
      nb.set(this.out.subarray(0, this.at));
      this.out = nb;
    }
  }
  code(code, n) {
    const rev = reverseBits(code, n);
    this.bitbuf |= rev << this.bitcnt;
    this.bitcnt += n;
    while (this.bitcnt >= 8) {
      this.grow(1);
      this.out[this.at++] = this.bitbuf & 0xff;
      this.bitbuf >>>= 8;
      this.bitcnt -= 8;
    }
  }
  bits(value, n) {
    this.bitbuf |= value << this.bitcnt;
    this.bitcnt += n;
    while (this.bitcnt >= 8) {
      this.grow(1);
      this.out[this.at++] = this.bitbuf & 0xff;
      this.bitbuf >>>= 8;
      this.bitcnt -= 8;
    }
  }
  align() {
    if (this.bitcnt > 0) {
      this.grow(1);
      this.out[this.at++] = this.bitbuf & 0xff;
      this.bitbuf = 0;
      this.bitcnt = 0;
    }
  }
  bytes() { return this.out.subarray(0, this.at); }
}

// Hash chains over 3-byte sequences, 32 KiB window. For every position the
// longest match, the closest match, and the longest match in each distance
// class (<=256, <=2048, <=32768): the DP weighs a shorter nearby match
// against a longer far one, so one distance per position is not enough.
// The walk stops early once a good match is found (the remaining budget is
// quartered) or the best has not improved for a while; both keep the work
// bounded on the 60-second wall while barely costing bytes.
function findMatches(data, chainCap, opts) {
  const n = data.length;
  const bestLen = new Uint16Array(n);
  const bestDist = new Uint16Array(n);
  const closeLen = new Uint16Array(n);
  const closeDist = new Uint16Array(n);
  const clsLen = [new Uint16Array(n), new Uint16Array(n), new Uint16Array(n)];
  const clsDist = [new Uint16Array(n), new Uint16Array(n), new Uint16Array(n)];
  const head = new Int32Array(262144).fill(-1);
  const prev = new Int32Array(n);
  const goodCut = opts.goodCut;
  const stagCut = opts.stagCut;
  for (let i = 0; i + 2 < n; i++) {
    const x = (data[i] << 16) | (data[i + 1] << 8) | data[i + 2];
    const h = (Math.imul(x, 2654435761) >>> 14) & 0x3ffff;
    let cand = head[h];
    head[h] = i;
    prev[i] = cand;
    if (cand < 0) continue;
    const limit = i - 32768;
    if (cand < limit) continue;
    let best = 0, bd = 0, cl = 0, cd = 0;
    let steps = 0;
    let cap = chainCap;
    let lastImprove = 0;
    const maxl = Math.min(258, n - i);
    while (cand >= limit && steps < cap) {
      steps++;
      if (best < maxl && data[cand + best] === data[i + best]) {
        let l = 0;
        while (l < maxl && data[cand + l] === data[i + l]) l++;
        if (l >= 3) {
          const d = i - cand;
          if (cd === 0) { cl = l; cd = d; }
          if (l > best) {
            best = l; bd = d; lastImprove = steps;
            if (l >= 258) break;
            if (l >= goodCut) cap = steps + ((cap - steps) >> 2);
          }
          const ci = d <= 256 ? 0 : d <= 2048 ? 1 : 2;
          if (l > clsLen[ci][i]) { clsLen[ci][i] = l; clsDist[ci][i] = d; }
        }
      }
      if (stagCut > 0 && best >= 3 && steps - lastImprove >= stagCut) break;
      cand = prev[cand];
    }
    bestLen[i] = best; bestDist[i] = bd; closeLen[i] = cl; closeDist[i] = cd;
  }
  return { bestLen, bestDist, closeLen, closeDist, clsLen, clsDist };
}

function costTables(litLen, distLen) {
  const litC = new Int32Array(288);
  for (let s = 0; s < 288; s++) litC[s] = litLen[s];
  const lenC = new Int32Array(259);
  for (let l = 3; l <= 258; l++) {
    const c = LEN_CODE[l];
    lenC[l] = litLen[257 + c] + LEN_EXTRA[c];
  }
  const distC = new Int32Array(32769);
  for (let d = 1; d <= 32768; d++) {
    const c = DIST_CODE[d];
    distC[d] = distLen[c] + DIST_EXTRA[c];
  }
  return { litC, lenC, distC };
}

const FIXED_LIT_LEN = (() => {
  const l = new Uint8Array(288);
  for (let s = 0; s < 144; s++) l[s] = 8;
  for (let s = 144; s < 256; s++) l[s] = 9;
  for (let s = 256; s < 280; s++) l[s] = 7;
  for (let s = 280; s < 288; s++) l[s] = 8;
  return l;
})();
const FIXED_DIST_LEN = new Uint8Array(30).fill(5);

// Optimal parse: dp[i] is the cheapest bit cost of the prefix ending at i.
// Transitions are a literal, or a match of any candidate length at any of
// the position's recorded distances. Costs are whole bits, so the DP is
// exact integer arithmetic; positions are visited in order, so dp[i] is
// final when reached.
function parseOptimal(data, m, litC, lenC, distC) {
  const n = data.length;
  const INF = 1 << 29;
  const dp = new Int32Array(n + 1).fill(INF);
  const chLen = new Uint16Array(n + 1);
  const chDist = new Uint16Array(n + 1);
  dp[0] = 0;
  const { bestLen, bestDist, closeLen, closeDist, clsLen, clsDist } = m;
  const tryMatch = (i, cur, L, d) => {
    const base = cur + distC[d];
    const cands = CAND[L];
    for (let k = 0; k < cands.length; k++) {
      const len = cands[k];
      const c = base + lenC[len];
      const j = i + len;
      if (c < dp[j]) { dp[j] = c; chLen[j] = len; chDist[j] = d; }
    }
  };
  for (let i = 0; i < n; i++) {
    const cur = dp[i];
    if (cur >= INF) continue;
    const nl = cur + litC[data[i]];
    if (nl < dp[i + 1]) { dp[i + 1] = nl; chLen[i + 1] = 0; chDist[i + 1] = 0; }
    let d0 = 0, d1 = 0, d2 = 0, d3 = 0, nd = 0;
    if (bestLen[i] >= 3) { tryMatch(i, cur, bestLen[i], bestDist[i]); d0 = bestDist[i]; nd = 1; }
    if (closeLen[i] >= 3 && closeDist[i] !== d0) { tryMatch(i, cur, closeLen[i], closeDist[i]); d1 = closeDist[i]; nd = 2; }
    for (let c = 0; c < 3; c++) {
      const L = clsLen[c][i];
      const d = clsDist[c][i];
      if (L >= 3 && d > 0 && d !== d0 && d !== d1 && d !== d2 && d !== d3) {
        tryMatch(i, cur, L, d);
        if (nd === 2) { d2 = d; nd = 3; }
        else if (nd === 3) { d3 = d; nd = 4; }
        else if (nd === 1) { d1 = d; nd = 2; }
        else if (nd === 0) { d0 = d; nd = 1; }
      }
    }
  }
  const lits = [];
  const lens = [];
  const dists = [];
  let j = n;
  while (j > 0) {
    const L = chLen[j];
    if (L === 0) { lits.push(data[j - 1]); lens.push(0); dists.push(0); j -= 1; }
    else { lits.push(-1); lens.push(L); dists.push(chDist[j]); j -= L; }
  }
  lits.reverse(); lens.reverse(); dists.reverse();
  return { lits: Int16Array.from(lits), lens: Uint16Array.from(lens), dists: Uint16Array.from(dists), count: lits.length };
}

function tokenFreqs(tok) {
  const litF = new Int32Array(286);
  const distF = new Int32Array(30);
  for (let t = 0; t < tok.count; t++) {
    if (tok.lens[t] === 0) litF[tok.lits[t]]++;
    else {
      litF[257 + LEN_CODE[tok.lens[t]]]++;
      distF[DIST_CODE[tok.dists[t]]]++;
    }
  }
  litF[256]++;
  return { litF, distF };
}

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function rleLengths(lens) {
  const syms = [];
  const extras = [];
  let i = 0;
  const n = lens.length;
  while (i < n) {
    const v = lens[i];
    if (v === 0) {
      let run = 1;
      while (i + run < n && lens[i + run] === 0) run++;
      i += run;
      while (run >= 11) { const take = Math.min(run, 138); syms.push(18); extras.push(take - 11); run -= take; }
      if (run >= 3) { syms.push(17); extras.push(run - 3); run = 0; }
      while (run-- > 0) { syms.push(0); extras.push(0); }
    } else {
      syms.push(v); extras.push(0);
      i++;
      let run = 0;
      while (i + run < n && lens[i + run] === v) run++;
      i += run;
      while (run >= 3) { const take = Math.min(run, 6); syms.push(16); extras.push(take - 3); run -= take; }
      while (run-- > 0) { syms.push(v); extras.push(0); }
    }
  }
  return { syms, extras };
}

function emitDynamicHeader(w, litLen, distLen) {
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const all = new Uint8Array(286 + 30);
  all.set(litLen.subarray(0, 286), 0);
  all.set(distLen.subarray(0, hdist), 286);
  const seq = all.subarray(0, 286 + hdist);
  let total = seq.length;
  while (total > 257 && seq[total - 1] === 0) total--;
  const { syms, extras } = rleLengths(seq.subarray(0, total));
  const clF = new Int32Array(19);
  for (const s of syms) clF[s]++;
  let used = 0;
  for (let s = 0; s < 19; s++) if (clF[s] > 0) used++;
  if (used < 2) { for (let s = 0; s < 19; s++) if (clF[s] === 0) { clF[s] = 1; break; } }
  const clLen = buildLengths(clF, 7);
  const clCode = canonicalCodes(clLen);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  w.bits(29, 5); // HLIT = 286 - 257
  w.bits(hdist - 1, 5);
  w.bits(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.bits(clLen[CL_ORDER[k]], 3);
  for (let k = 0; k < syms.length; k++) {
    const s = syms[k];
    w.code(clCode.codes[s], clLen[s]);
    if (s === 16) w.bits(extras[k], 2);
    else if (s === 17) w.bits(extras[k], 3);
    else if (s === 18) w.bits(extras[k], 7);
  }
}

function emitTokens(w, tok, from, to, litCode, litLen, distCode, distLen) {
  for (let t = from; t < to; t++) {
    if (tok.lens[t] === 0) {
      const s = tok.lits[t];
      w.code(litCode.codes[s], litLen[s]);
    } else {
      const L = tok.lens[t];
      const lc = LEN_CODE[L];
      w.code(litCode.codes[257 + lc], litLen[257 + lc]);
      if (LEN_EXTRA[lc] > 0) w.bits(L - LEN_BASE[lc], LEN_EXTRA[lc]);
      const d = tok.dists[t];
      const dc = DIST_CODE[d];
      w.code(distCode.codes[dc], distLen[dc]);
      if (DIST_EXTRA[dc] > 0) w.bits(d - DIST_BASE[dc], DIST_EXTRA[dc]);
    }
  }
  w.code(litCode.codes[256], litLen[256]);
}

function emitDynamicBlock(w, tok, from, to, last) {
  const litF = new Int32Array(286);
  const distF = new Int32Array(30);
  for (let t = from; t < to; t++) {
    if (tok.lens[t] === 0) litF[tok.lits[t]]++;
    else { litF[257 + LEN_CODE[tok.lens[t]]]++; distF[DIST_CODE[tok.dists[t]]]++; }
  }
  litF[256] = 1;
  let litSyms = 0, distSyms = 0;
  for (let s = 0; s < 286; s++) if (litF[s] > 0) litSyms++;
  for (let s = 0; s < 30; s++) if (distF[s] > 0) distSyms++;
  if (litSyms < 2) { for (let s = 0; s < 286; s++) if (litF[s] === 0) { litF[s] = 1; break; } }
  if (distSyms < 2) { for (let s = 0; s < 30; s++) if (distF[s] === 0) { distF[s] = 1; break; } }
  const litLen = buildLengths(litF, 15);
  const distLen = buildLengths(distF, 15);
  const litCode = canonicalCodes(litLen);
  const distCode = canonicalCodes(distLen);
  w.bits(last ? 1 : 0, 1);
  w.bits(2, 2);
  emitDynamicHeader(w, litLen, distLen);
  emitTokens(w, tok, from, to, litCode, litLen, distCode, distLen);
}

// The whole optimal deflate of `data`, as a zlib stream. Two DP passes:
// fixed-Huffman costs first, then costs from the first pass's own tokens.
function deflateOptimal(data, chainCap, goodCut, stagCut) {
  const m = findMatches(data, chainCap, { goodCut, stagCut });
  let ct = costTables(FIXED_LIT_LEN, FIXED_DIST_LEN);
  let tok = parseOptimal(data, m, ct.litC, ct.lenC, ct.distC);
  const f = tokenFreqs(tok);
  ct = costTables(buildLengths(f.litF, 15), buildLengths(f.distF, 15));
  tok = parseOptimal(data, m, ct.litC, ct.lenC, ct.distC);
  const BLOCK = 524288;
  const bounds = [0];
  let rawAt = 0;
  let nextCut = BLOCK;
  for (let t = 0; t < tok.count; t++) {
    rawAt += tok.lens[t] === 0 ? 1 : tok.lens[t];
    if (rawAt >= nextCut && t + 1 < tok.count) { bounds.push(t + 1); nextCut += BLOCK; }
  }
  bounds.push(tok.count);
  const w = new BitWriter(data.length + 65536);
  w.out[w.at++] = 0x78;
  w.out[w.at++] = 0x9c;
  for (let b = 0; b + 1 < bounds.length; b++) {
    emitDynamicBlock(w, tok, bounds[b], bounds[b + 1], b === bounds.length - 2);
  }
  w.align();
  const ad = adler32(data);
  w.grow(4);
  w.out[w.at++] = (ad >>> 24) & 0xff;
  w.out[w.at++] = (ad >>> 16) & 0xff;
  w.out[w.at++] = (ad >>> 8) & 0xff;
  w.out[w.at++] = ad & 0xff;
  return w.bytes();
}

// ---------------------------------------------------------------------------
// Main: every instance in the input directory, in sorted order.
// ---------------------------------------------------------------------------
for (const id of readdirSync(INPUT).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(INPUT, id, 'image.png'))));
  if (image.width !== WIDTH || image.height !== HEIGHT) throw new Error(id + ' is not ' + WIDTH + 'x' + HEIGHT);
  const best = screen(image.rgba, image.width, image.height);
  const size = best.data.length;
  const chainCap = size > 2000000 ? 256 : 384;
  const stagCut = size <= 1048576 ? 128 : 64;
  const own = deflateOptimal(best.data, chainCap, 64, stagCut);
  const z9 = deflateSync(best.data, { level: 9, memLevel: 9 });
  const idat = own.length <= z9.length ? own : z9;
  mkdirSync(join(OUTPUT, id), { recursive: true });
  writeFileSync(join(OUTPUT, id, 'image.png'), pngOfForm(image.width, image.height, best.form, idat));
}
