// png-squeeze: squeeze a 1280x720 RGBA screenshot into the smallest lossless PNG.
//
// Strategy: decode the stored PNG, then screen every exact representation the PNG
// format allows -- palette (by count and by luminance) when the image holds at most
// 256 colours, grey / grey+alpha / RGB / RGBA channel forms, a tRNS key when a single
// fully-transparent value can stand in for the alpha channel -- each under every
// filter choice (unfiltered, Paeth, minimum-sum, fewest-distinct-pairs and brute
// force per row, weighed by zlib with the 32 KiB written before it), and keep the
// smallest after zlib level 9. A filtered winner is then re-compressed once more by
// an optimal-parse deflate (hash-chain LZ77 keeping the longest and the closest
// match, shortest-path parsing under fixed then dynamic Huffman costs, one dynamic
// block per 512 KiB) and kept when that stream is smaller still. Deterministic: no
// clock, no environment input, fixed iteration order, Node's deterministic deflate.
import { constants, deflateSync, inflateSync } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const W = 1280;
const H = 720;

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------- CRC-32 (PNG) ----------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---------- PNG writer ----------
const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const ascii = (s: string) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks: [string, Uint8Array][]): Uint8Array {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  new DataView(d.buffer).setUint32(0, width);
  new DataView(d.buffer).setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------- PNG decoder (reads the stored type-6 PNGs, and any valid 8-bit PNG) ----------
function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function decodePng(bytes: Uint8Array): { width: number; height: number; rgba: Uint8Array } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = SIGNATURE.length;
  let width = 0;
  let height = 0;
  let colourType = 6;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      colourType = data[9];
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  const bpp = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colourType]!;
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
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
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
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
    const entries = palette!.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = palette![e * 3];
      rgba[d + 1] = palette![e * 3 + 1];
      rgba[d + 2] = palette![e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------- Filters ----------
function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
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

function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

function pairsOf(row: Uint8Array, seen: Uint32Array, stamp: number): number {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

// ---------- Image analysis ----------
type Colour = { rgba: [number, number, number, number]; word: number; count: number };

function wordsOf(rgba: Uint8Array): Uint32Array {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}

function analyse(rgba: Uint8Array): { opaque: boolean; grey: boolean; colours: Colour[] | null } {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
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
  const colours = many
    ? null
    : [...counts.keys()].map((c) => {
        const b = new Uint8Array(Uint32Array.of(c).buffer);
        return { rgba: [b[0], b[1], b[2], b[3]] as [number, number, number, number], word: c, count: counts.get(c)! };
      });
  return { opaque, grey, colours };
}

/** The one fully-transparent value the image may key by tRNS instead of an alpha channel. */
function transparentKey(rgba: Uint8Array, grey: boolean): number | null {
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

function samplesOf(rgba: Uint8Array, ct: number): Uint8Array {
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

// ---------- Palette forms ----------
function paletteOrder(colours: Colour[], order: string): Colour[] {
  const lum = (c: Colour) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba: Uint8Array, colours: Colour[], order: string): { plte: Uint8Array; trns: Uint8Array | null; indices: Uint8Array } {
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
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i])!;
  return { plte, trns, indices };
}

// ---------- Filtering: fixed / minsum / pairs / brute ----------
const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

type FilterChoice = number | 'minsum' | 'pairs' | 'brute';

function filtered(samples: Uint8Array, width: number, height: number, bpp: number, choice: FilterChoice, raw?: Uint8Array): Uint8Array {
  const stride = width * bpp;
  raw = raw ?? new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride + 1));
  for (let t = 0; t < 5; t++) trial[t][0] = t;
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
      let cost: number;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else {
        cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------- Screen: try every form x filter choice, keep the smallest at zlib 9 ----------
type Form = { colourType: number; bpp: number; samples: Uint8Array; plte: Uint8Array | null; trns: Uint8Array | null; filters: FilterChoice[] };

function formsOf(rgba: Uint8Array): Form[] {
  const { opaque, grey, colours } = analyse(rgba);
  const forms: Form[] = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', [0]],
      ['luminance', [0, 'minsum', 'brute']],
    ] as [string, FilterChoice[]][]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct]!;
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [0, 4, 'minsum', 'pairs', 'brute'] });
  return forms;
}

const chunkBytes = (form: Form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

const Z9 = { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY };
const Z9F = { level: 9, memLevel: 9, strategy: constants.Z_FILTERED };

// ---------- Optimal-parse deflate (zopfli-style, deterministic, work-bounded) ----------
// One dynamic-Huffman deflate block per 128 KiB of filtered data: hash-chain LZ77
// match finding, then shortest-path (optimal) parsing under a bit-cost model, first
// with fixed-Huffman costs and then with the code lengths of the first parse, and
// emission with canonical Huffman codes built from the final parse. No clock, no
// environment input: the same input always takes the same work and makes the same
// bytes. The stream is kept only when it is smaller than zlib's.

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

// length code (257..285) and extra bits of a match length 3..258; distance code (0..29) of a distance 1..32768.
// LEN_CODE is 16-bit: length codes reach 285, past a byte's range.
const LEN_CODE = new Uint16Array(259);
const LEN_EXT = new Uint8Array(259);
for (let i = 0; i < 29; i++) {
  const lo = LEN_BASE[i];
  const hi = i === 28 ? 258 : LEN_BASE[i + 1] - 1;
  for (let l = lo; l <= hi; l++) {
    LEN_CODE[l] = 257 + i;
    LEN_EXT[l] = LEN_EXTRA[i];
  }
}
const DIST_CODE = new Uint8Array(32769);
const DIST_EXT = new Uint8Array(32769);
for (let i = 0; i < 30; i++) {
  const lo = DIST_BASE[i];
  const hi = i === 29 ? 32768 : DIST_BASE[i + 1] - 1;
  for (let d = lo; d <= hi; d++) {
    DIST_CODE[d] = i;
    DIST_EXT[d] = DIST_EXTRA[i];
  }
}
// The candidate lengths of a match of length L: the longest length of each length-code bucket up to L.
const CAND: number[][] = [];
for (let l = 3; l <= 258; l++) {
  const list: number[] = [];
  for (let i = 0; i < 29; i++) {
    const hi = i === 28 ? 258 : LEN_BASE[i + 1] - 1;
    if (hi <= l) list.push(hi);
    else if (LEN_BASE[i] <= l) list.push(l);
  }
  CAND[l] = list;
}
// Fixed-Huffman bit lengths (RFC 1951): literals 0..143: 8, 144..255: 9, 256..279: 7, 280..287: 8; distances: 5.
const FIXED_LIT_BITS = new Uint8Array(288);
for (let i = 0; i < 288; i++) FIXED_LIT_BITS[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
const FIXED_DIST_BITS = new Uint8Array(30).fill(5);

const OPT_BLOCK = 524288; // bytes of filtered data per dynamic-Huffman block
const OPT_MAX_CHAIN = 128;
const OPT_NICE = 32;

function hash3(data: Uint8Array, i: number): number {
  return (((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) * 2654435761) >>> 17 & 0x7fff;
}

/**
 * Matches at every position: the longest (lens/dists) and the closest (lens2/dists2,
 * the first chain candidate with a match): the shortest-path parse needs both, since a
 * slightly shorter match at a much smaller distance is often the cheaper one.
 */
function findMatches(data: Uint8Array): { lens: Uint16Array; dists: Uint16Array; lens2: Uint16Array; dists2: Uint16Array } {
  const n = data.length;
  const lens = new Uint16Array(n);
  const dists = new Uint16Array(n);
  const lens2 = new Uint16Array(n);
  const dists2 = new Uint16Array(n);
  const head = new Int32Array(32768).fill(-1);
  const prev = new Int32Array(n);
  for (let i = 0; i + 3 <= n; i++) {
    const h = hash3(data, i);
    const maxLen = Math.min(258, n - i);
    let bestLen = 0;
    let bestDist = 0;
    let closeLen = 0;
    let closeDist = 0;
    let j = head[h];
    let chain = OPT_MAX_CHAIN;
    while (j >= 0 && chain-- > 0) {
      const d = i - j;
      if (d > 32768) break;
      if (bestLen >= 3 && data[j + bestLen] !== data[i + bestLen]) {
        j = prev[j];
        continue;
      }
      if (data[j] !== data[i] || data[j + 1] !== data[i + 1] || data[j + 2] !== data[i + 2]) {
        j = prev[j];
        continue;
      }
      let len = 3;
      while (len < maxLen && data[j + len] === data[i + len]) len++;
      if (closeLen === 0) {
        closeLen = len;
        closeDist = d;
      }
      if (len > bestLen) {
        bestLen = len;
        bestDist = d;
        if (len >= OPT_NICE) break;
        if (len >= 8 && chain > 32) chain = 32;
      }
      j = prev[j];
    }
    if (bestLen >= 3) {
      lens[i] = bestLen;
      dists[i] = bestDist;
    }
    if (closeLen >= 3 && closeDist !== bestDist) {
      lens2[i] = closeLen;
      dists2[i] = closeDist;
    }
    prev[i] = head[h];
    head[h] = i;
  }
  return { lens, dists, lens2, dists2 };
}

/**
 * Shortest-path parse of data under the given bit costs: returns choiceLen (0 for a
 * literal, else the match length ending there) and choiceDist, indexed by end position.
 */
function optimalParse(
  data: Uint8Array,
  lens: Uint16Array,
  dists: Uint16Array,
  litBits: Uint8Array,
  lenBits: Uint8Array,
  distBits: Uint8Array,
  lens2: Uint16Array | null = null,
  dists2: Uint16Array | null = null,
): { chLen: Int32Array; chDist: Int32Array } {
  const n = data.length;
  const lenCost = new Float64Array(259);
  for (let l = 3; l <= 258; l++) lenCost[l] = lenBits[LEN_CODE[l]] + LEN_EXT[l];
  const distCost = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) distCost[d] = distBits[DIST_CODE[d]] + DIST_EXT[d];
  const cost = new Float64Array(n + 1).fill(Infinity);
  const chLen = new Int32Array(n + 1);
  const chDist = new Int32Array(n + 1);
  cost[0] = 0;
  for (let i = 0; i < n; i++) {
    const ci = cost[i];
    if (ci === Infinity) continue;
    const lc = ci + litBits[data[i]];
    if (lc < cost[i + 1]) {
      cost[i + 1] = lc;
      chLen[i + 1] = 0;
    }
    for (let m = 0; m < 2; m++) {
      const L = m === 0 ? lens[i] : lens2 === null ? 0 : lens2[i];
      if (L < 3) continue;
      const D = m === 0 ? dists[i] : dists2![i];
      const dc = distCost[D];
      const cands = CAND[L];
      for (let k = 0; k < cands.length; k++) {
        const l = cands[k];
        const j = i + l;
        const c = ci + lenCost[l] + dc;
        if (c < cost[j]) {
          cost[j] = c;
          chLen[j] = l;
          chDist[j] = D;
        }
      }
    }
  }
  return { chLen, chDist };
}

/** Code lengths (at most maxBits) of a frequency table, by a heap Huffman tree with frequency halving to fit. */
function huffmanLengths(freq: Uint32Array, maxBits: number): Uint8Array {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  let used = 0;
  for (let i = 0; i < n; i++) if (freq[i] > 0) used++;
  if (used === 0) return lengths;
  if (used === 1) {
    for (let i = 0; i < n; i++) if (freq[i] > 0) lengths[i] = 1;
    return lengths;
  }
  let f = freq;
  for (let round = 0; round < 12; round++) {
    // Huffman tree by a binary heap over flat node storage: leaves hold a symbol,
    // inner nodes hold the indices of their two children.
    const all: { f: number; s: number; l: number; r: number }[] = [];
    const store = (node: { f: number; s: number; l: number; r: number }) => {
      all.push(node);
      return all.length - 1;
    };
    const h2: number[] = [];
    const push2 = (idx: number) => {
      h2.push(idx);
      let i = h2.length - 1;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (all[h2[p]].f < all[h2[i]].f || (all[h2[p]].f === all[h2[i]].f && all[h2[p]].s <= all[h2[i]].s)) break;
        [h2[p], h2[i]] = [h2[i], h2[p]];
        i = p;
      }
    };
    const pop2 = () => {
      const top = h2[0];
      const last = h2.pop()!;
      if (h2.length > 0) {
        h2[0] = last;
        let i = 0;
        for (;;) {
          const l = i * 2 + 1;
          const r = l + 1;
          let m = i;
          if (l < h2.length && (all[h2[l]].f < all[h2[m]].f || (all[h2[l]].f === all[h2[m]].f && all[h2[l]].s < all[h2[m]].s))) m = l;
          if (r < h2.length && (all[h2[r]].f < all[h2[m]].f || (all[h2[r]].f === all[h2[m]].f && all[h2[r]].s < all[h2[m]].s))) m = r;
          if (m === i) break;
          [h2[m], h2[i]] = [h2[i], h2[m]];
          i = m;
        }
      }
      return top;
    };
    for (let i = 0; i < n; i++) if (f[i] > 0) push2(store({ f: f[i], s: i, l: -1, r: -1 }));
    while (h2.length > 1) {
      const a = pop2();
      const b = pop2();
      push2(store({ f: all[a].f + all[b].f, s: -1, l: a, r: b }));
    }
    const root = h2[0];
    const depths = new Uint8Array(n);
    const walk = (idx: number, d: number) => {
      const node = all[idx];
      if (node.s >= 0) depths[node.s] = d;
      else {
        walk(node.l, d + 1);
        walk(node.r, d + 1);
      }
    };
    walk(root, 0);
    let max = 0;
    for (let i = 0; i < n; i++) if (depths[i] > max) max = depths[i];
    if (max <= maxBits) {
      for (let i = 0; i < n; i++) lengths[i] = depths[i];
      return lengths;
    }
    // Too deep: halve every nonzero frequency (at least 1) and try again.
    const next = new Uint32Array(n);
    for (let i = 0; i < n; i++) next[i] = f[i] > 0 ? Math.max(1, f[i] >> 1) : 0;
    f = next;
  }
  // Fallback: flat lengths (should not happen).
  for (let i = 0; i < n; i++) if (freq[i] > 0) lengths[i] = Math.min(maxBits, 8);
  return lengths;
}

/** Canonical Huffman codes for a length table. */
function canonicalCodes(lengths: Uint8Array): Uint32Array {
  const codes = new Uint32Array(lengths.length);
  const blCount = new Uint32Array(16);
  for (const l of lengths) if (l) blCount[l]++;
  let code = 0;
  const next = new Uint32Array(16);
  for (let bits = 1; bits <= 15; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    next[bits] = code;
  }
  for (let i = 0; i < lengths.length; i++) {
    const l = lengths[i];
    if (l) {
      codes[i] = next[l];
      next[l]++;
    }
  }
  return codes;
}

function reverseBits(code: number, len: number): number {
  let r = 0;
  for (let i = 0; i < len; i++) {
    r = (r << 1) | (code & 1);
    code >>>= 1;
  }
  return r;
}

class BitWriter {
  bytes: number[] = [];
  acc = 0;
  nbits = 0;
  writeBits(v: number, n: number): void {
    this.acc |= (v & ((1 << n) - 1)) << this.nbits;
    this.nbits += n;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  writeCode(code: number, len: number): void {
    this.writeBits(reverseBits(code, len), len);
  }
  align(): void {
    if (this.nbits > 0) {
      this.bytes.push(this.acc & 0xff);
      this.acc = 0;
      this.nbits = 0;
    }
  }
  result(): Uint8Array {
    return Uint8Array.from(this.bytes);
  }
}

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/**
 * One dynamic-Huffman deflate block of `data` (already parsed by chLen/chDist), written
 * into `bw`. `litFreq`/`distFreq` hold the parse's symbol frequencies.
 */
function emitBlock(
  bw: BitWriter,
  data: Uint8Array,
  chLen: Int32Array,
  chDist: Int32Array,
  last: boolean,
): void {
  // Collect the parse forward and its frequencies.
  const ops: { len: number; dist: number; lit: number }[] = [];
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  let j = data.length;
  const rev: { len: number; dist: number; lit: number }[] = [];
  while (j > 0) {
    if (chLen[j] === 0) {
      rev.push({ len: 0, dist: 0, lit: data[j - 1] });
      litFreq[data[j - 1]]++;
      j--;
    } else {
      const l = chLen[j];
      const d = chDist[j];
      rev.push({ len: l, dist: d, lit: -1 });
      litFreq[LEN_CODE[l]]++;
      distFreq[DIST_CODE[d]]++;
      j -= l;
    }
  }
  for (let i = rev.length - 1; i >= 0; i--) ops.push(rev[i]);
  litFreq[256] = 1;
  const litLengths = huffmanLengths(litFreq, 15);
  const distLengths = huffmanLengths(distFreq, 15);
  // A Huffman alphabet needs at least two codes: add a dummy where only one is used.
  const ensureTwo = (lengths: Uint8Array, freq: Uint32Array) => {
    let used = 0;
    let first = -1;
    for (let i = 0; i < lengths.length; i++) if (lengths[i] > 0) {
      used++;
      if (first < 0) first = i;
    }
    if (used === 1) {
      for (let i = 0; i < lengths.length; i++) {
        if (i !== first && freq[i] === 0) {
          lengths[i] = 1;
          break;
        }
      }
    }
  };
  ensureTwo(litLengths, litFreq);
  ensureTwo(distLengths, distFreq);
  let hlit = 288;
  while (hlit > 257 && litLengths[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLengths[hdist - 1] === 0) hdist--;
  const allLengths = new Uint8Array(hlit + hdist);
  allLengths.set(litLengths.subarray(0, hlit), 0);
  allLengths.set(distLengths.subarray(0, hdist), hlit);
  // RLE-encode the length sequence into code-length symbols.
  const clSyms: { sym: number; extra: number; extraBits: number }[] = [];
  let i = 0;
  while (i < allLengths.length) {
    const v = allLengths[i];
    if (v === 0) {
      let run = 0;
      while (i + run < allLengths.length && allLengths[i + run] === 0) run++;
      i += run;
      while (run >= 11) {
        const take = Math.min(run, 138);
        clSyms.push({ sym: 18, extra: take - 11, extraBits: 7 });
        run -= take;
      }
      if (run >= 3) clSyms.push({ sym: 17, extra: run - 3, extraBits: 3 });
      else for (let k = 0; k < run; k++) clSyms.push({ sym: 0, extra: 0, extraBits: 0 });
    } else {
      clSyms.push({ sym: v, extra: 0, extraBits: 0 });
      i++;
      let run = 0;
      while (i + run < allLengths.length && allLengths[i + run] === v) run++;
      i += run;
      while (run >= 3) {
        const take = Math.min(run, 6);
        clSyms.push({ sym: 16, extra: take - 3, extraBits: 2 });
        run -= take;
      }
      while (run-- > 0) clSyms.push({ sym: v, extra: 0, extraBits: 0 });
    }
  }
  const clFreq = new Uint32Array(19);
  for (const s of clSyms) clFreq[s.sym]++;
  const clLengths = huffmanLengths(clFreq, 7);
  // The code-length code needs at least two codes as well.
  let clUsed = 0;
  for (let s = 0; s < 19; s++) if (clLengths[s] > 0) clUsed++;
  if (clUsed === 1) {
    for (let s = 0; s < 19; s++) if (clLengths[s] === 0) {
      clLengths[s] = 1;
      break;
    }
  }
  let hclen = 19;
  while (hclen > 4 && clLengths[CL_ORDER[hclen - 1]] === 0) hclen--;
  const litCodes = canonicalCodes(litLengths);
  const distCodes = canonicalCodes(distLengths);
  const clCodes = canonicalCodes(clLengths);
  bw.writeBits(last ? 1 : 0, 1);
  bw.writeBits(2, 2); // dynamic Huffman
  bw.writeBits(hlit - 257, 5);
  bw.writeBits(hdist - 1, 5);
  bw.writeBits(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) bw.writeBits(clLengths[CL_ORDER[k]], 3);
  for (const s of clSyms) {
    bw.writeCode(clCodes[s.sym], clLengths[s.sym]);
    if (s.extraBits > 0) bw.writeBits(s.extra, s.extraBits);
  }
  for (const op of ops) {
    if (op.len === 0) {
      bw.writeCode(litCodes[op.lit], litLengths[op.lit]);
    } else {
      const lc = LEN_CODE[op.len];
      bw.writeCode(litCodes[lc], litLengths[lc]);
      if (LEN_EXT[op.len] > 0) bw.writeBits(op.len - LEN_BASE[lc - 257], LEN_EXT[op.len]);
      const dc = DIST_CODE[op.dist];
      bw.writeCode(distCodes[dc], distLengths[dc]);
      if (DIST_EXT[op.dist] > 0) bw.writeBits(op.dist - DIST_BASE[dc], DIST_EXT[op.dist]);
    }
  }
  bw.writeCode(litCodes[256], litLengths[256]);
  if (last) bw.align();
}

/** Adler-32 of bytes. */
function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; ) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

/** A whole zlib stream of `data` by the optimal parser, or null when it cannot run. */
function deflateOptimal(data: Uint8Array): Uint8Array | null {
  if (data.length === 0) return null;
  const bw = new BitWriter();
  const blocks = Math.max(1, Math.ceil(data.length / OPT_BLOCK));
  for (let b = 0; b < blocks; b++) {
    const from = b * OPT_BLOCK;
    const to = Math.min(data.length, from + OPT_BLOCK);
    const part = data.subarray(from, to);
    const { lens, dists, lens2, dists2 } = findMatches(part);
    // First parse under fixed-Huffman costs.
    let { chLen, chDist } = optimalParse(part, lens, dists, FIXED_LIT_BITS, FIXED_LIT_BITS, FIXED_DIST_BITS, lens2, dists2);
    // Frequencies of the first parse -> dynamic costs -> second parse.
    const litFreq = new Uint32Array(288);
    const distFreq = new Uint32Array(30);
    let j = part.length;
    while (j > 0) {
      if (chLen[j] === 0) {
        litFreq[part[j - 1]]++;
        j--;
      } else {
        litFreq[LEN_CODE[chLen[j]]]++;
        distFreq[DIST_CODE[chDist[j]]]++;
        j -= chLen[j];
      }
    }
    litFreq[256] = 1;
    const litBits = huffmanLengths(litFreq, 15);
    const distBits = huffmanLengths(distFreq, 15);
    ({ chLen, chDist } = optimalParse(part, lens, dists, litBits, litBits, distBits, lens2, dists2));
    emitBlock(bw, part, chLen, chDist, b === blocks - 1);
  }
  const payload = bw.result();
  const out = new Uint8Array(2 + payload.length + 4);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(payload, 2);
  new DataView(out.buffer).setUint32(2 + payload.length, adler32(data));
  return out;
}

type Winner = { form: Form; choice: FilterChoice; data: Uint8Array; zlib: Uint8Array; bytes: number };

function squeeze(rgba: Uint8Array, width: number, height: number): Winner {
  let best: Winner | null = null;
  let spare: Uint8Array | null = null;
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice, spare !== null && spare.length === size ? spare : new Uint8Array(size));
      spare = null;
      const zlib = deflateSync(data, Z9);
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        if (best !== null) spare = best.data;
        best = { form, choice, data, zlib: new Uint8Array(zlib.buffer, zlib.byteOffset, zlib.length), bytes };
      } else {
        spare = data;
      }
    }
  }
  // The winner once more under the filtered strategy; keep whichever stream is smaller.
  const alt = deflateSync(best!.data, Z9F);
  if (alt.length < best!.zlib.length) best!.zlib = new Uint8Array(alt.buffer, alt.byteOffset, alt.length);
  // And once more under the optimal parser, when the winner is actually filtered:
  // on unfiltered data zlib's greedy parse beats it, so it is not worth the work.
  // Keep the optimal stream only when it wins outright.
  if (best!.choice !== 0) {
    const opt = deflateOptimal(best!.data);
    if (opt !== null && opt.length < best!.zlib.length) best!.zlib = opt;
  }
  return best!;
}

function pngOfForm(width: number, height: number, form: Form, idat: Uint8Array): Uint8Array {
  const chunks: [string, Uint8Array][] = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const win = squeeze(image.rgba, image.width, image.height);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), pngOfForm(image.width, image.height, win.form, win.zlib));
}
