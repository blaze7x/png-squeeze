// Optimal-parsing deflate in the manner of zopfli, written for this entry.
//  1. match finder: hash chains over 3-byte keys; for each position the Pareto set of (length, distance) pairs
//     (each longer match at a larger distance); a position whose longest match is LONG or more keeps that one match and
//     the positions it covers search nothing (the long-repeat shortcut zopfli takes too).
//  2. parser: shortest path over the byte positions under a bit-cost model; the model starts from fixed estimates and
//     is refreshed from the previous parse's symbol statistics (entropy), `iterations` times.
//  3. blocks: the symbol stream is cut into small chunks and adjacent chunks are merged while that saves bits; each
//     block gets its own dynamic Huffman codes, length-limited to 15 bits.
// Deterministic: no clock, no randomness; all work is bounded by the inputs.
import { adler32 } from './png.mjs';

const WINDOW = 32768;
const MAX_MATCH = 258;
const MIN_MATCH = 3;
const HASH_BITS = 16;

// Length symbol tables (257..285).
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

const LEN_SYM = new Uint16Array(MAX_MATCH + 1); // length -> index 0..28
for (let s = 0; s < 29; s++) for (let l = LEN_BASE[s]; l < (s < 28 ? LEN_BASE[s + 1] : 259); l++) LEN_SYM[l] = s;
LEN_SYM[258] = 28;
const DIST_SYM = new Uint8Array(WINDOW + 1); // distance -> 0..29
for (let s = 0; s < 30; s++) for (let d = DIST_BASE[s]; d < (s < 29 ? DIST_BASE[s + 1] : WINDOW + 1); d++) DIST_SYM[d] = s;

/**
 * Matches for every position: flat arrays of Pareto (length, distance) pairs, `start[i]..start[i+1]`, each longer and
 * farther than the one before. Candidates:
 *   - hash chains (`maxChain` candidates a position) keyed on 4 bytes and on how far the data repeats with period
 *     `period` from here (zopfli's run trick, generalised to the pixel size): inside a long flat area every position
 *     would otherwise share one key and clog the chain, so the window far back is never reached;
 *   - the matches at distance 1 and `period` (read off the run tables, free);
 *   - the closest 3-byte match; the previous position's longest match, one shorter (`inherit`: positions inside a
 *     long match search only `inheritChain` candidates).
 * A position whose longest match is `long` or more keeps that one, and the positions it covers search nothing.
 */
export function findMatches(data, { maxChain = 64, long = 258, period = 1, inherit = 1 << 30, inheritChain = 8 } = {}) {
  const n = data.length;
  const head = new Int32Array(1 << HASH_BITS).fill(-1);
  const head3 = new Int32Array(1 << 16).fill(-1);
  const prev = new Int32Array(n);
  const start = new Uint32Array(n + 1);
  // run1[i]: how many j >= i in a row have data[j] === data[j + 1]; runP the same with period P.
  const run1 = new Uint16Array(n + 1);
  for (let i = n - 2; i >= 0; i--) run1[i] = data[i] === data[i + 1] ? Math.min(run1[i + 1] + 1, 65535) : 0;
  const P = period;
  let runP = run1;
  if (P !== 1) {
    runP = new Uint16Array(n + 1);
    for (let i = n - 1 - P; i >= 0; i--) runP[i] = data[i] === data[i + P] ? Math.min(runP[i + 1] + 1, 65535) : 0;
  }
  let cap = Math.max(1024, n);
  let lens = new Uint16Array(cap);
  let dists = new Uint16Array(cap);
  let count = 0;
  const grow = () => {
    cap *= 2;
    const nl = new Uint16Array(cap); nl.set(lens); lens = nl;
    const nd = new Uint16Array(cap); nd.set(dists); dists = nd;
  };
  const tL = new Uint16Array(MAX_MATCH + 16);
  const tD = new Uint16Array(MAX_MATCH + 16);
  let skipUntil = 0;
  let carryLen = 0;
  let carryDist = 0;
  for (let i = 0; i < n; i++) {
    start[i] = count;
    const inherited = carryLen - 1 >= inherit ? carryLen - 1 : 0;
    carryLen = 0;
    if (i + 4 > n) continue;
    const r = runP[i] > 255 ? 255 : runP[i];
    const h = (((((data[i] << 24) | (data[i + 1] << 16) | (data[i + 2] << 8) | data[i + 3]) ^ (r * 0x9e3779b1)) * 2654435761) >>> 0) >>> (32 - HASH_BITS);
    const h3 = ((data[i] << 8) | data[i + 1]) ^ (data[i + 2] << 4);
    if (i >= skipUntil) {
      const maxLen = Math.min(MAX_MATCH, n - i);
      let t = 0;
      // Free matches at distance 1 and P.
      let best = 3;
      if (i >= 1 && run1[i - 1] >= 3) { const l = Math.min(run1[i - 1], maxLen); tL[t] = l; tD[t] = 1; t++; if (l > best) best = l; }
      if (P !== 1 && i >= P && runP[i - P] >= 3) { const l = Math.min(runP[i - P], maxLen); tL[t] = l; tD[t] = P; t++; if (l > best) best = l; }
      if (best < maxLen) {
        let p = head[h];
        let chain = inherited ? inheritChain : maxChain;
        while (p >= 0 && i - p <= WINDOW && chain-- > 0) {
          if (data[p + best] === data[i + best]) {
            let l = 0;
            while (l < maxLen && data[p + l] === data[i + l]) l++;
            if (l > best) {
              tL[t] = l; tD[t] = i - p; t++;
              best = l;
              if (l === maxLen || t >= MAX_MATCH) break;
            }
          }
          p = prev[p];
        }
      }
      const p3 = head3[h3];
      if (p3 >= 0 && i - p3 <= WINDOW && data[p3] === data[i] && data[p3 + 1] === data[i + 1] && data[p3 + 2] === data[i + 2]) { tL[t] = 3; tD[t] = i - p3; t++; }
      if (inherited) { tL[t] = Math.min(inherited, maxLen); tD[t] = carryDist; t++; }
      // Sort by distance (insertion sort, few entries), then keep strictly increasing lengths.
      for (let x = 1; x < t; x++) {
        const l = tL[x], d = tD[x];
        let y = x - 1;
        while (y >= 0 && (tD[y] > d || (tD[y] === d && tL[y] < l))) { tL[y + 1] = tL[y]; tD[y + 1] = tD[y]; y--; }
        tL[y + 1] = l; tD[y + 1] = d;
      }
      if (count + t + 1 >= cap) grow();
      let top = 2;
      for (let x = 0; x < t; x++) {
        if (tL[x] > top) { lens[count] = tL[x]; dists[count] = tD[x]; count++; top = tL[x]; }
      }
      if (count > start[i]) {
        const L = lens[count - 1];
        if (L >= long) {
          lens[start[i]] = L; dists[start[i]] = dists[count - 1]; count = start[i] + 1;
          skipUntil = i + L;
        }
        carryLen = L;
        carryDist = dists[count - 1];
      }
    }
    prev[i] = head[h];
    head[h] = i;
    head3[h3] = i;
  }
  start[n] = count;
  return { start, lens, dists };
}

/** Bit costs from symbol counts: -log2 of the frequency, unused symbols a little over the rarest. */
function entropyCosts(counts) {
  let total = 0;
  for (const c of counts) total += c;
  const out = new Float64Array(counts.length);
  const lt = Math.log2(Math.max(total, 1));
  for (let s = 0; s < counts.length; s++) out[s] = counts[s] > 0 ? lt - Math.log2(counts[s]) : lt + 1;
  return out;
}

/** Parser buffers, reused across parses so memory stays flat (the sandbox has 512 MB). */
let SCRATCH = null;
function scratch(size) {
  if (SCRATCH === null || SCRATCH.cost.length < size) {
    SCRATCH = null;
    SCRATCH = { cost: new Float64Array(size), fromLen: new Uint16Array(size), fromDist: new Uint16Array(size) };
  }
  return SCRATCH;
}

/** Shortest path: returns symbols as {ll, dist} arrays (ll < 256 literal, else 256 + length). */
function parse(data, m, litLenCost, distCost, s0 = 0, e0 = data.length) {
  const n = e0 - s0;
  const lenCost = new Float64Array(MAX_MATCH + 1);
  for (let l = MIN_MATCH; l <= MAX_MATCH; l++) lenCost[l] = litLenCost[257 + LEN_SYM[l]] + LEN_EXTRA[LEN_SYM[l]];
  const dCost = new Float64Array(30);
  for (let s = 0; s < 30; s++) dCost[s] = distCost[s] + DIST_EXTRA[s];
  const { cost, fromLen, fromDist } = scratch(n + 1);
  cost.fill(Infinity, 0, n + 1);
  cost[0] = 0;
  const { start, lens, dists } = m;
  for (let i = 0; i < n; i++) {
    const c = cost[i];
    const cl = c + litLenCost[data[s0 + i]];
    if (cl < cost[i + 1]) {
      cost[i + 1] = cl;
      fromLen[i + 1] = 1;
    }
    let prevL = MIN_MATCH - 1;
    const room = n - i;
    for (let k = start[s0 + i], e = start[s0 + i + 1]; k < e && prevL < room; k++) {
      const L = Math.min(lens[k], room);
      const d = dists[k];
      const cd = c + dCost[DIST_SYM[d]];
      for (let l = prevL + 1; l <= L; l++) {
        const t = cd + lenCost[l];
        if (t < cost[i + l]) {
          cost[i + l] = t;
          fromLen[i + l] = l;
          fromDist[i + l] = d;
        }
      }
      prevL = L;
    }
  }
  // Trace back.
  let k = 0;
  for (let i = n; i > 0; i -= fromLen[i]) k++;
  const ll = new Uint16Array(k);
  const dist = new Uint16Array(k);
  for (let i = n; i > 0; ) {
    const l = fromLen[i];
    k--;
    if (l === 1) ll[k] = data[s0 + i - 1];
    else {
      ll[k] = 256 + l;
      dist[k] = fromDist[i];
    }
    i -= l;
  }
  return { ll, dist };
}

/** Symbol counts of symbols [a, b): litlen (286) and dist (30), EOB counted once. */
function histogram(sym, a, b, llc = new Uint32Array(286), dc = new Uint32Array(30)) {
  const { ll, dist } = sym;
  for (let k = a; k < b; k++) {
    const v = ll[k];
    if (v < 256) llc[v]++;
    else {
      llc[257 + LEN_SYM[v - 256]]++;
      dc[DIST_SYM[dist[k]]]++;
    }
  }
  return { llc, dc };
}

/** Length-limited Huffman code lengths (Kraft repair after clamping), at least two codes when any symbol is used. */
export function codeLengths(freqs, limit) {
  const n = freqs.length;
  const lengths = new Uint8Array(n);
  const used = [];
  for (let s = 0; s < n; s++) if (freqs[s] > 0) used.push(s);
  if (used.length === 0) return lengths;
  if (used.length === 1) {
    lengths[used[0]] = 1;
    lengths[used[0] === 0 ? 1 : 0] = 1;
    return lengths;
  }
  // Build the tree with two sorted queues (leaves by freq, then internal nodes).
  used.sort((a, b) => freqs[a] - freqs[b] || a - b);
  const m = used.length;
  const w = new Float64Array(2 * m);
  const parent = new Int32Array(2 * m);
  for (let k = 0; k < m; k++) w[k] = freqs[used[k]];
  let li = 0;
  let ni = m;
  let next = m;
  const pick = () => (li < m && (ni >= next || w[li] <= w[ni]) ? li++ : ni++);
  for (; next < 2 * m - 1; next++) {
    const a = pick();
    const b = pick();
    w[next] = w[a] + w[b];
    parent[a] = next;
    parent[b] = next;
  }
  const depth = new Int32Array(2 * m);
  depth[2 * m - 2] = 0;
  for (let k = 2 * m - 3; k >= 0; k--) depth[k] = depth[parent[k]] + 1;
  const blCount = new Int32Array(Math.max(limit, 32) + 1);
  for (let k = 0; k < m; k++) blCount[Math.min(depth[k], limit)]++;
  // Repair the Kraft sum after clamping (miniz's enforce-max-code-size).
  let total = 0;
  for (let b = 1; b <= limit; b++) total += blCount[b] * 2 ** (limit - b);
  while (total > 2 ** limit) {
    blCount[limit]--;
    for (let b = limit - 1; b > 0; b--) {
      if (blCount[b]) {
        blCount[b]--;
        blCount[b + 1] += 2;
        break;
      }
    }
    total--;
  }
  // Longest codes to the least frequent symbols.
  let k = 0;
  for (let bits = limit; bits >= 1; bits--) for (let c = blCount[bits]; c > 0; c--) lengths[used[k++]] = bits;
  return lengths;
}

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/** The run-length coded code lengths: [symbol, extra] pairs. */
function rleLengths(all) {
  const out = [];
  for (let i = 0; i < all.length; ) {
    const v = all[i];
    let r = 1;
    while (i + r < all.length && all[i + r] === v) r++;
    let left = r;
    if (v === 0) {
      while (left >= 11) { const t = Math.min(138, left); out.push(18, t - 11); left -= t; }
      if (left >= 3) { out.push(17, left - 3); left = 0; }
    } else {
      out.push(v, 0); left--;
      while (left >= 3) { const t = Math.min(6, left); out.push(16, t - 3); left -= t; }
    }
    while (left-- > 0) out.push(v, 0);
    i += r;
  }
  return out;
}

/** The dynamic block header for these code lengths: {hlit, hdist, hclen, clLens, rle, bits}. */
function header(llLens, dLens) {
  let hlit = 286;
  while (hlit > 257 && llLens[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && dLens[hdist - 1] === 0) hdist--;
  const all = new Uint8Array(hlit + hdist);
  all.set(llLens.subarray(0, hlit), 0);
  all.set(dLens.subarray(0, hdist), hlit);
  const rle = rleLengths(all);
  const clFreq = new Uint32Array(19);
  for (let k = 0; k < rle.length; k += 2) clFreq[rle[k]]++;
  const clLens = codeLengths(clFreq, 7);
  let hclen = 19;
  while (hclen > 4 && clLens[CL_ORDER[hclen - 1]] === 0) hclen--;
  let bits = 3 + 5 + 5 + 4 + 3 * hclen;
  for (let k = 0; k < rle.length; k += 2) {
    const s = rle[k];
    bits += clLens[s] + (s === 16 ? 2 : s === 17 ? 3 : s === 18 ? 7 : 0);
  }
  return { hlit, hdist, hclen, clLens, rle, bits };
}

/** Bits a dynamic block of these counts takes, and its code lengths. */
function blockCost(llc, dc) {
  const llf = llc.slice();
  llf[256] = 1;
  const llLens = codeLengths(llf, 15);
  let dLens = codeLengths(dc, 15);
  let any = false;
  for (const x of dLens) if (x) any = true;
  if (!any) { dLens = new Uint8Array(30); dLens[0] = 1; }
  const h = header(llLens, dLens);
  let bits = h.bits;
  for (let s = 0; s < 286; s++) if (llf[s]) bits += llf[s] * (llLens[s] + (s >= 257 ? LEN_EXTRA[s - 257] : 0));
  for (let s = 0; s < 30; s++) if (dc[s]) bits += dc[s] * (dLens[s] + DIST_EXTRA[s]);
  return { bits, llLens, dLens, h };
}

/** Block boundaries (symbol indices) by greedy merging of adjacent chunks while it saves bits. */
function splitBlocks(sym, chunk) {
  const n = sym.ll.length;
  let blocks = [];
  for (let a = 0; a < n; a += chunk) {
    const b = Math.min(n, a + chunk);
    const { llc, dc } = histogram(sym, a, b);
    blocks.push({ a, b, llc, dc, bits: blockCost(llc, dc).bits });
  }
  if (blocks.length === 0) blocks.push({ a: 0, b: 0, llc: new Uint32Array(286), dc: new Uint32Array(30), bits: 0 });
  const merged = (x, y) => {
    const llc = new Uint32Array(286);
    const dc = new Uint32Array(30);
    for (let s = 0; s < 286; s++) llc[s] = x.llc[s] + y.llc[s];
    for (let s = 0; s < 30; s++) dc[s] = x.dc[s] + y.dc[s];
    return { a: x.a, b: y.b, llc, dc, bits: blockCost(llc, dc).bits };
  };
  let gains = [];
  const cand = [];
  for (let k = 0; k + 1 < blocks.length; k++) cand.push(merged(blocks[k], blocks[k + 1]));
  for (;;) {
    let bestK = -1;
    let bestGain = 0;
    for (let k = 0; k < cand.length; k++) {
      const g = blocks[k].bits + blocks[k + 1].bits - cand[k].bits;
      if (g > bestGain) { bestGain = g; bestK = k; }
    }
    if (bestK < 0) break;
    blocks.splice(bestK, 2, cand[bestK]);
    cand.splice(bestK, 1);
    if (bestK > 0) cand[bestK - 1] = merged(blocks[bestK - 1], blocks[bestK]);
    if (bestK < blocks.length - 1) cand[bestK] = merged(blocks[bestK], blocks[bestK + 1]);
  }
  return blocks;
}

class BitWriter {
  constructor(size) { this.buf = new Uint8Array(size); this.pos = 0; this.acc = 0; this.n = 0; }
  bits(v, n) {
    this.acc |= v << this.n;
    this.n += n;
    while (this.n >= 8) {
      if (this.pos >= this.buf.length) { const b = new Uint8Array(this.buf.length * 2); b.set(this.buf); this.buf = b; }
      this.buf[this.pos++] = this.acc & 0xff;
      this.acc >>>= 8;
      this.n -= 8;
    }
  }
  flush() { if (this.n > 0) this.bits(0, 8 - this.n); return this.buf.subarray(0, this.pos); }
}

/** Canonical codes, bit-reversed for LSB-first writing. */
function codesOf(lengths) {
  const maxBits = 16;
  const blCount = new Uint16Array(maxBits + 1);
  for (const l of lengths) if (l) blCount[l]++;
  const next = new Uint16Array(maxBits + 1);
  let code = 0;
  for (let b = 1; b <= maxBits; b++) { code = (code + blCount[b - 1]) << 1; next[b] = code; }
  const codes = new Uint16Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) {
    const l = lengths[s];
    if (!l) continue;
    let c = next[l]++;
    let r = 0;
    for (let k = 0; k < l; k++) { r = (r << 1) | (c & 1); c >>= 1; }
    codes[s] = r;
  }
  return codes;
}

function writeBlock(w, sym, blk, last) {
  const { llLens, dLens, h } = blockCost(blk.llc, blk.dc);
  w.bits(last ? 1 : 0, 1);
  w.bits(2, 2);
  w.bits(h.hlit - 257, 5);
  w.bits(h.hdist - 1, 5);
  w.bits(h.hclen - 4, 4);
  for (let k = 0; k < h.hclen; k++) w.bits(h.clLens[CL_ORDER[k]], 3);
  const clCodes = codesOf(h.clLens);
  for (let k = 0; k < h.rle.length; k += 2) {
    const s = h.rle[k];
    w.bits(clCodes[s], h.clLens[s]);
    if (s === 16) w.bits(h.rle[k + 1], 2);
    else if (s === 17) w.bits(h.rle[k + 1], 3);
    else if (s === 18) w.bits(h.rle[k + 1], 7);
  }
  const llCodes = codesOf(llLens);
  const dCodes = codesOf(dLens);
  const { ll, dist } = sym;
  for (let k = blk.a; k < blk.b; k++) {
    const v = ll[k];
    if (v < 256) w.bits(llCodes[v], llLens[v]);
    else {
      const l = v - 256;
      const ls = LEN_SYM[l];
      w.bits(llCodes[257 + ls], llLens[257 + ls]);
      if (LEN_EXTRA[ls]) w.bits(l - LEN_BASE[ls], LEN_EXTRA[ls]);
      const d = dist[k];
      const ds = DIST_SYM[d];
      w.bits(dCodes[ds], dLens[ds]);
      if (DIST_EXTRA[ds]) w.bits(d - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  w.bits(llCodes[256], llLens[256]);
}

/** Byte offset where each symbol starts. */
function byteStarts(sym) {
  const pos = new Uint32Array(sym.ll.length + 1);
  for (let k = 0; k < sym.ll.length; k++) pos[k + 1] = pos[k] + (sym.ll[k] < 256 ? 1 : sym.ll[k] - 256);
  return pos;
}

/**
 * Block-local refinement (zopfli's per-block squeeze): each block's byte range is parsed again under a cost model
 * from its own statistics, `rounds` times; a block keeps its smallest parse. Returns {total, sym, blocks}.
 */
function refineBlocks(data, m, best, rounds) {
  const pos = byteStarts(best.sym);
  const parts = [];
  let total = 0;
  for (const b of best.blocks) {
    const s0 = pos[b.a];
    const e0 = pos[b.b];
    let cur = { sym: { ll: best.sym.ll.subarray(b.a, b.b), dist: best.sym.dist.subarray(b.a, b.b) }, llc: b.llc, dc: b.dc, bits: b.bits };
    let { llc, dc } = cur;
    for (let r = 0; r < rounds; r++) {
      const l2 = llc.slice();
      l2[256] = 1;
      const sym = parse(data, m, entropyCosts(l2), entropyCosts(dc), s0, e0);
      const h = histogram(sym, 0, sym.ll.length);
      const bits = blockCost(h.llc, h.dc).bits;
      if (bits < cur.bits) cur = { sym, llc: h.llc, dc: h.dc, bits };
      llc = h.llc;
      dc = h.dc;
    }
    parts.push(cur);
    total += cur.bits;
  }
  // Concatenate the parts into one symbol stream with block ranges.
  let n = 0;
  for (const p of parts) n += p.sym.ll.length;
  const ll = new Uint16Array(n);
  const dist = new Uint16Array(n);
  const blocks = [];
  let at = 0;
  for (const p of parts) {
    ll.set(p.sym.ll, at);
    dist.set(p.sym.dist, at);
    blocks.push({ a: at, b: at + p.sym.ll.length, llc: p.llc, dc: p.dc, bits: p.bits });
    at += p.sym.ll.length;
  }
  return { total, sym: { ll, dist }, blocks };
}

/** Initial bit-cost model: roughly the fixed Huffman code. */
function initialCosts() {
  const ll = new Float64Array(286);
  for (let s = 0; s < 286; s++) ll[s] = s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8;
  return { ll, d: new Float64Array(30).fill(5) };
}

/**
 * zlib stream of `data`. Options: iterations (cost-model refreshes), maxChain, long, chunks (initial block sizes in
 * symbols to try for the split). Returns the smallest stream over the iterations.
 */

/** Symbol counts of [a, b) added to (sign 1) or taken from (sign -1) the given histograms. */
function addRange(sym, a, b, llc, dc, sign) {
  const { ll, dist } = sym;
  for (let k = a; k < b; k++) {
    const v = ll[k];
    if (v < 256) llc[v] += sign;
    else {
      llc[257 + LEN_SYM[v - 256]] += sign;
      dc[DIST_SYM[dist[k]]] += sign;
    }
  }
}

/** The cheapest single boundary inside [a, b) on a grid of `parts` steps, or null when none beats `limit` bits. */
function bestSplit(sym, a, b, llc, dc, limit, parts) {
  const step = Math.max(16, Math.floor((b - a) / parts));
  if (b - a < 2 * step) return null;
  const lc = new Int32Array(286), ldc = new Int32Array(30);
  const rc = Int32Array.from(llc), rdc = Int32Array.from(dc);
  let best = null;
  let pos = a;
  for (let p = a + step; p <= b - step; p += step) {
    addRange(sym, pos, p, lc, ldc, 1);
    addRange(sym, pos, p, rc, rdc, -1);
    pos = p;
    const bits = blockCost(lc, ldc).bits + blockCost(rc, rdc).bits;
    if (bits < limit && (best === null || bits < best.bits)) best = { p, bits };
  }
  return best;
}

function blockOf(sym, a, b) {
  const { llc, dc } = histogram(sym, a, b);
  return { a, b, llc, dc, bits: blockCost(llc, dc).bits };
}

/**
 * Block-layout polish on a fixed symbol stream: split blocks where one boundary pays (recursively), then re-place each
 * boundary between two neighbours at its best grid point, merging them when one block is cheaper.
 */
function polishBlocks(sym, blocks, parts = 48) {
  const out = [];
  const stack = blocks.slice().reverse();
  while (stack.length) {
    const blk = stack.pop();
    const s = bestSplit(sym, blk.a, blk.b, blk.llc, blk.dc, blk.bits - 16, parts);
    if (s === null) { out.push(blk); continue; }
    stack.push(blockOf(sym, s.p, blk.b), blockOf(sym, blk.a, s.p));
  }
  for (let pass = 0; pass < 2; pass++) {
    for (let k = 0; k + 1 < out.length; k++) {
      const x = out[k], y = out[k + 1];
      const llc = new Uint32Array(286), dc = new Uint32Array(30);
      for (let t = 0; t < 286; t++) llc[t] = x.llc[t] + y.llc[t];
      for (let t = 0; t < 30; t++) dc[t] = x.dc[t] + y.dc[t];
      const whole = blockCost(llc, dc).bits;
      const now = x.bits + y.bits;
      if (whole <= now) { out.splice(k, 2, { a: x.a, b: y.b, llc, dc, bits: whole }); k--; continue; }
      const s = bestSplit(sym, x.a, y.b, llc, dc, now, parts * 2);
      if (s !== null && s.p !== x.b) out.splice(k, 2, blockOf(sym, x.a, s.p), blockOf(sym, s.p, y.b));
    }
  }
  let total = 0;
  for (const b of out) total += b.bits;
  return { blocks: out, total };
}

export function zdeflate(data, { iterations = 3, blockIterations = 0, rounds = 1, maxChain = 64, long = MAX_MATCH, period = 1, inherit = 1 << 30, inheritChain = 8, chunks = [1024, 2048, 4096], polish = false, matches = null } = {}) {
  const m = matches ?? findMatches(data, { maxChain, long, period, inherit, inheritChain });
  let costs = initialCosts();
  let best = null;
  for (let it = 0; it < iterations; it++) {
    const sym = parse(data, m, costs.ll, costs.d);
    for (const chunk of chunks) {
      const blocks = splitBlocks(sym, chunk);
      let total = 0;
      for (const b of blocks) total += b.bits;
      if (best === null || total < best.total) best = { total, sym, blocks };
    }
    const { llc, dc } = histogram(sym, 0, sym.ll.length);
    llc[256] = 1;
    costs = { ll: entropyCosts(llc), d: entropyCosts(dc) };
  }
  if (polish) { const pb = polishBlocks(best.sym, best.blocks); if (pb.total < best.total) best = { ...pb, sym: best.sym }; }
  for (let r = 0; r < rounds && blockIterations > 0 && best.blocks.length > 1; r++) {
    const refined = refineBlocks(data, m, best, blockIterations);
    if (refined.total >= best.total) break;
    best = refined;
    if (r + 1 < rounds) {
      // Split the refined stream again; keep the new split only when it is smaller.
      for (const chunk of chunks) {
        const blocks = splitBlocks(best.sym, chunk);
        let total = 0;
        for (const b of blocks) total += b.bits;
        if (total < best.total) best = { total, sym: best.sym, blocks };
      }
    }
  }
  if (polish) { const pb = polishBlocks(best.sym, best.blocks); if (pb.total < best.total) best = { ...pb, sym: best.sym }; }
  const w = new BitWriter((best.total >>> 3) + 1024);
  w.bits(0x78, 8);
  w.bits(0xda, 8);
  best.blocks.forEach((b, k) => writeBlock(w, best.sym, b, k === best.blocks.length - 1));
  const body = w.flush();
  const out = new Uint8Array(body.length + 4);
  out.set(body);
  const a = adler32(data);
  out[body.length] = a >>> 24;
  out[body.length + 1] = (a >>> 16) & 0xff;
  out[body.length + 2] = (a >>> 8) & 0xff;
  out[body.length + 3] = a & 0xff;
  return out;
}
