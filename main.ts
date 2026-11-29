// Lossless PNG compressor for the make.fun "png-squeeze" bounty.
//
// Reads each instance's stored PNG (1280x720 RGBA, colour type 6, unfiltered
// rows, stored zlib blocks) from $MAKEFUN_INPUT_DIR/<id>/image.png and writes the
// smallest valid PNG it can to $MAKEFUN_OUTPUT_DIR/<id>/image.png.
//
// Strategy per image:
//   1. Decode the stored PNG (inflate its single IDAT stream; the rows are
//      unfiltered, so the samples are the row bytes after their filter byte).
//   2. Classify: every pixel opaque? every pixel grey? how many distinct
//      colours (<= 256)? This decides which representations are worth trying.
//   3. Build candidate representations:
//        - palette (colour type 3, +tRNS when any alpha is not 255), ordered by
//          colour count or by luminance;
//        - grey (type 0, +tRNS key when all transparency is one grey value), or
//          grey+alpha (type 4);
//        - RGB (type 2, +tRNS key similarly) or RGBA (type 6).
//   4. Filter each candidate's sample rows under several strategies: every row
//      one fixed filter (None/Sub/Up/Average/Paeth) or the minimum-sum heuristic
//      per row. Compress every filtered stream with zlib level 9 and keep the
//      smallest (weighting the bytes the PLTE/tRNS chunks cost).
//   5. Write the winner as a PNG with only IHDR, PLTE, tRNS, IDAT, IEND, each
//      with a correct CRC.
//
// The work is a fixed, deterministic function of the image bytes: no clock, no
// environment, no network, and two runs write identical outputs.

import { deflateSync, inflateSync } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

// ---------- PNG framing ----------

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

/** A complete PNG file for `chunks`, each [type, data]. */
function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  out.set(SIGNATURE, 0);
  const view = new DataView(out.buffer);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

/** IHDR data: width, height, bit depth 8, colour type, methods 0, no interlace. */
function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------- Input decoding ----------

/** Decode a stored colour-type-6 PNG into its RGBA bytes. */
function decodeStored(bytes) {
  if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) throw new Error('not a PNG');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = -1;
  let idat = null;
  let ended = false;
  while (at < bytes.length) {
    if (at + 12 > bytes.length) throw new Error('chunk cut short');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const dataAt = at + 8;
    at += 12 + len;
    if (type === 'IHDR') {
      width = view.getUint32(dataAt);
      height = view.getUint32(dataAt + 4);
      colourType = bytes[dataAt + 9];
      if (bytes[dataAt + 8] !== 8 || colourType !== 6) throw new Error('unexpected bit depth or colour type');
    } else if (type === 'IDAT') {
      idat = bytes.subarray(dataAt, dataAt + len);
    } else if (type === 'IEND') {
      ended = true;
      break;
    }
  }
  if (!ended || idat === null) throw new Error('stored PNG incomplete');
  const raw = inflateSync(idat);
  const stride = width * 4;
  const expected = height * (stride + 1);
  if (raw.length !== expected) throw new Error(`raw ${raw.length} != ${expected}`);
  const rgba = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    if (raw[y * (stride + 1)] !== 0) throw new Error('unfiltered row expected');
    rgba.set(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)), y * stride);
  }
  return { rgba, width, height };
}

// ---------- Analysis ----------

/** Classify the image: opacity, greyness and distinct-colour count (<= 256) and frequencies. */
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || g !== b) grey = false;
    if (!many) {
      const c = ((r << 8 | g) << 8 | b) * 256 + a;
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.entries()].map(([w, count]) => {
    const r = (w >>> 24) & 0xff;
    const g = (w >>> 16) & 0xff;
    const b = (w >>> 8) & 0xff;
    const a = w & 0xff;
    return { w, r, g, b, a, count };
  });
  return { opaque, grey, colours };
}

/** The one grey/RGB value every transparent pixel holds (and none opaque): null if none. */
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

/** The image's samples in colour type 0/2/4/6 from RGBA. */
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// ---------- Palette ----------

const LUM = (c) => 299 * c.r + 587 * c.g + 114 * c.b;

/**
 * Build a palette representation. Transparent entries (alpha != 255) come first,
 * by alpha, so tRNS is short; the rest follow by `order`.
 */
function paletteForm(rgba, colours, order) {
  const byOrder = order === 'luminance' ? (x, y) => LUM(x) - LUM(y) || x.w - y.w : (x, y) => y.count - x.count || x.w - y.w;
  const entries = [...colours].sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    return byOrder(x, y);
  });
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  const index = new Map();
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
    index.set(c.w, i);
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const c = ((rgba[d] << 8 | rgba[d + 1]) << 8 | rgba[d + 2]) * 256 + rgba[d + 3];
    indices[i] = index.get(c);
  }
  return { plte, trns, indices };
}

// ---------- Filtering ----------

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** The bytes of row `cur` (stride samples; `prev` above or null) filtered by `type` into `out`. */
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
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

/** The minimum-sum cost of a filtered row's bytes as signed bytes. */
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

/** Filter `samples`: a fixed type for every row, or 'minsum' per row. */
function filterImage(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trials = [null, null, null, null, null].map(() => new Uint8Array(stride));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    let type = choice;
    if (choice === 'minsum') {
      let best = Infinity;
      for (let t = 0; t < 5; t++) {
        filterRow(t, cur, prev, bpp, trials[t]);
        const s = signedSum(trials[t]);
        if (s < best) {
          best = s;
          type = t;
        }
      }
      raw.set(trials[type], at + 1);
    } else {
      filterRow(type, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
    }
    raw[at] = type;
  }
  return raw;
}

// ---------- The compressor ----------

const LEVEL = 9;

/** Compress one candidate form+filter choice; returns {bytes, colourType, plte, trns, idat, samples?}. */
function tryForm(width, height, form, choice) {
  const { samples, bpp, colourType, plte, trns } = form;
  const data = filterImage(samples, width, height, bpp, choice);
  const idat = deflateSync(data, { level: LEVEL, memLevel: 9, chunkSize: 64 * 1024 });
  const overhead = (plte === null ? 0 : 12 + plte.length) + (trns === null ? 0 : 12 + trns.length);
  return { bytes: idat.length + overhead + 33, colourType, plte, trns, idat };
}

function compressImage(rgba, width, height) {
  const { opaque, grey, colours } = analyse(rgba);

  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance']) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ kind: 'palette', colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns });
    }
    if (!grey) return compressForms(width, height, forms);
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
  forms.push({ kind: 'channels', colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  return compressForms(width, height, forms);
}

function compressForms(width, height, forms) {
  const candidates = [];
  for (const form of forms) {
    if (form.kind === 'palette') {
      // A palette's indices compress best with few rows distorted; try unfiltered,
      // the fixed filters that respect bpp 1, and per-row minimum sum.
      for (const choice of [0, 1, 2, 4, 'minsum']) candidates.push(tryForm(width, height, form, choice));
    } else {
      for (const choice of [0, 1, 2, 4, 'minsum']) candidates.push(tryForm(width, height, form, choice));
    }
  }
  let best = null;
  for (const c of candidates) if (best === null || c.bytes < best.bytes) best = c;
  return best;
}

function pngOfResult(width, height, best) {
  const chunks = [['IHDR', ihdrOf(width, height, best.colourType)]];
  if (best.plte !== null) chunks.push(['PLTE', best.plte]);
  if (best.trns !== null) chunks.push(['tRNS', best.trns]);
  chunks.push(['IDAT', best.idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------- Main ----------

for (const id of readdirSync(I).sort()) {
  const { rgba, width, height } = decodeStored(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const best = compressImage(rgba, width, height);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), pngOfResult(width, height, best));
}
