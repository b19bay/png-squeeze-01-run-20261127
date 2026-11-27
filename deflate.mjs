// deflate.mjs — this entry's own optimal-parsing DEFLATE compressor, written
/** The longest match DEFLATE can encode. */
const MAX_MATCH = 258;
/** The shortest match worth encoding. */
const MIN_MATCH = 3;
/** The window a match may reach back over. */
const WINDOW = 32768;
/** Input bytes per dynamic-Huffman block: 256 KiB balances table cost against
 * adaptation to local statistics (measured best on the practice set). */
const BLOCK_SIZE = 262144;
/** How many hash-chain candidates a position may weigh: 64 keeps the
 * optimal parse affordable inside the 60-second wall for the whole set
 * (a deeper chain finds longer matches, but the run's slowest images are
 * the ones the parser touches, and the wall is fixed). */
const CHAIN_LIMIT = 64;
/** A match this long stops the chain walk early. */
const GOOD_MATCH = 128;
/** Hash-table bits (64K entries). */
const HASH_BITS = 16;
/** The unreachable cost in the parse (costs are whole bits, so an int fits). */
const INF_COST = 1000000000;

/** Length codes 257-285: [base length, extra bits] by code index. */
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
/** Distance codes 0-29: [base distance, extra bits] by code index. */
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
/** The length code of a match length. */
export function lengthCodeOf(len) {
  for (let c = LEN_BASE.length - 1; c >= 0; c--) if (len >= LEN_BASE[c]) return c;
  return 0;
}
/** The distance code of a match distance. */
export function distanceCodeOf(dist) {
  for (let c = DIST_BASE.length - 1; c >= 0; c--) if (dist >= DIST_BASE[c]) return c;
  return 0;
}

/** The fixed-Huffman bit cost of a literal/length symbol (RFC 1951 section 3.2.6). */
const FIXED_LIT = new Uint8Array(288);
for (let s = 0; s < 288; s++) FIXED_LIT[s] = s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8;
/** The fixed-Huffman bit cost of a distance symbol: 5 bits each. */
const FIXED_DIST = 5;

/** Adler-32 of `data` (RFC 1950). */
export function adler32(data) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length; i++) {
    a = (a + data[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

/** A bit writer: bits go out least-significant-bit first, as DEFLATE orders them. */
export class BitWriter {
  constructor() {
    this.bytes = [];
    this.acc = 0;
    this.nbits = 0;
  }

  write(value, count) {
    this.acc |= (value & ((1 << count) - 1)) << this.nbits;
    this.nbits += count;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }

  /** Write a Huffman code: its bits go out most-significant first, unlike the
   * plain numeric fields, which go out least-significant first. */
  writeCode(code, count) {
    let rev = 0;
    for (let i = 0; i < count; i++) rev = (rev << 1) | ((code >> i) & 1);
    this.write(rev, count);
  }

  /** The finished bytes, padded with zero bits to a byte boundary. */
  finish() {
    if (this.nbits > 0) this.bytes.push(this.acc & 0xff);
    return Uint8Array.from(this.bytes);
  }
}

/**
 * Optimal length-limited Huffman code lengths for `counts` (frequencies,
 * 0 = unused) and a maximum length of `maxBits`. A single used symbol gets
 * length 1. Method: build the unlimited Huffman tree with a heap, then, if
 * any length exceeds the limit, apply zlib's overflow adjustment to the
 * length counts (move one leaf down, drop one overflowing leaf, twice per
 * overflow pair) and reassign the lengths to the symbols by frequency.
 * Returns a Uint8Array of lengths.
 */
export function huffmanLengths(counts, maxBits) {
  const n = counts.length;
  const lengths = new Uint8Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (counts[i] > 0) syms.push(i);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) {
    lengths[syms[0]] = 1;
    return lengths;
  }
  // The Huffman tree: nodes are {w, sym, left, right}; leaves carry a symbol.
  const nodes = syms.map((s) => ({ w: counts[s], sym: s, left: -1, right: -1 }));
  // A small binary heap by weight (ties: leaves before parents, then by symbol).
  const heap = [...nodes.keys()];
  const less = (a, b) => {
    const na = nodes[a];
    const nb = nodes[b];
    if (na.w !== nb.w) return na.w < nb.w;
    if ((na.sym !== -1) !== (nb.sym !== -1)) return na.sym !== -1;
    return (na.sym === -1 ? -1 : na.sym) < (nb.sym === -1 ? -1 : nb.sym);
  };
  const heapify = () => {
    for (let i = Math.floor(heap.length / 2) - 1; i >= 0; i--) {
      let at = i;
      for (;;) {
        const l = at * 2 + 1;
        const r = l + 1;
        let m = at;
        if (l < heap.length && less(heap[l], heap[m])) m = l;
        if (r < heap.length && less(heap[r], heap[m])) m = r;
        if (m === at) break;
        [heap[at], heap[m]] = [heap[m], heap[at]];
        at = m;
      }
    }
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let at = 0;
      for (;;) {
        const l = at * 2 + 1;
        const r = l + 1;
        let m = at;
        if (l < heap.length && less(heap[l], heap[m])) m = l;
        if (r < heap.length && less(heap[r], heap[m])) m = r;
        if (m === at) break;
        [heap[at], heap[m]] = [heap[m], heap[at]];
        at = m;
      }
    }
    return top;
  };
  const push = (node) => {
    heap.push(node);
    let at = heap.length - 1;
    while (at > 0) {
      const parent = (at - 1) >> 1;
      if (!less(heap[at], heap[parent])) break;
      [heap[at], heap[parent]] = [heap[parent], heap[at]];
      at = parent;
    }
  };
  heapify();
  while (heap.length > 1) {
    const a = pop();
    const b = pop();
    nodes.push({ w: nodes[a].w + nodes[b].w, sym: -1, left: a, right: b });
    push(nodes.length - 1);
  }
  const root = heap[0];
  const depth = new Uint16Array(nodes.length); // a Huffman depth can reach n-1, past a byte
  const walk = (node, d) => {
    depth[node] = d;
    if (nodes[node].left !== -1) {
      walk(nodes[node].left, d + 1);
      walk(nodes[node].right, d + 1);
    }
  };
  walk(root, 0);
  // Cap the lengths at the limit, counting the overflowing symbols in the
  // limit bucket (zlib's gen_bitlen does exactly this). Leaves are nodes
  // 0..syms.length-1, in the same order as syms, so depth[i] is the depth
  // of symbol syms[i] — not depth[syms[i]].
  const blCount = new Uint32Array(maxBits + 1);
  let overflow = 0;
  for (let i = 0; i < syms.length; i++) {
    const d = depth[i];
    const l = d > maxBits ? maxBits : d;
    if (d > maxBits) overflow++;
    blCount[l]++;
  }
  if (overflow > 0) {
    // Move one leaf down and drop one overflowing leaf, twice per overflow
    // pair, until no length exceeds the limit.
    while (overflow > 0) {
      let bits = maxBits - 1;
      while (bits > 0 && blCount[bits] === 0) bits--;
      if (bits === 0) break; // cannot happen: a Huffman tree always has a short leaf
      blCount[bits]--;
      blCount[bits + 1] += 2;
      blCount[maxBits]--;
      overflow -= 2;
    }
  }
  // Reassign the lengths to the symbols by frequency: the most frequent
  // symbols take the shortest lengths.
  const byFreq = [...syms].sort((a, b) => counts[b] - counts[a] || a - b);
  let at = 0;
  for (let l = 1; l <= maxBits; l++) {
    for (let k = 0; k < blCount[l]; k++) {
      if (at < byFreq.length) lengths[byFreq[at++]] = l;
    }
  }
  return lengths;
}

/** Canonical Huffman codes from code lengths: {codes, lengths} indexed by symbol. */
export function canonicalCodes(lengths) {
  const maxLen = Math.max(0, ...lengths);
  const blCount = new Uint32Array(maxLen + 1);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Uint32Array(maxLen + 1);
  let code = 0;
  for (let l = 1; l <= maxLen; l++) {
    code = (code + blCount[l - 1]) << 1;
    nextCode[l] = code;
  }
  const codes = new Uint32Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) {
    const l = lengths[s];
    if (l > 0) codes[s] = nextCode[l]++;
  }
  return { codes, lengths };
}

/** The hash of the three bytes at `i` (a 15-bit table index). */
function hashAt(data, i) {
  return (((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & ((1 << HASH_BITS) - 1)) >>> 0;
}

/** How many bytes match between `data` at `a` and at `b`, at most `max`. */
function matchLength(data, a, b, max) {
  let len = 0;
  // Four bytes at a time; the tail is finished byte by byte.
  const limit = max - 3;
  while (len < limit) {
    if (data[a + len] !== data[b + len]
      || data[a + len + 1] !== data[b + len + 1]
      || data[a + len + 2] !== data[b + len + 2]
      || data[a + len + 3] !== data[b + len + 3]) break;
    len += 4;
  }
  while (len < max && data[a + len] === data[b + len]) len++;
  return len;
}

/**
 * The cheapest LZ77 sequence for a block of `data`: an array of tokens,
 * each a literal byte (a number) or {len, dist}. Forward dynamic
 * programming under a cost model; at each position it weighs the literal
 * and the Pareto frontier of the matches its hash chain finds (no other
 * match is both longer and closer than a frontier match). The cost model
 * is {lit, dist}: bit costs per literal/length symbol (288) and per
 * distance symbol (30); it defaults to the fixed Huffman costs.
 */
export function parseBlock(data, model = null) {
  const litCost = model === null ? FIXED_LIT : model.lit;
  const distCost = model === null ? null : model.dist;
  const n = data.length;
  const cost = new Int32Array(n + 1).fill(INF_COST);
  const prevLen = new Int32Array(n + 1);
  const prevDist = new Int32Array(n + 1);
  cost[0] = 0;
  const head = new Int32Array(1 << HASH_BITS).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  // The frontier, reused across positions: pairs of (len, dist).
  const frontier = new Int32Array(16);
  for (let i = 0; i < n; i++) {
    const c = cost[i];
    if (c === INF_COST) continue;
    // The literal.
    const lit = c + litCost[data[i]];
    if (lit < cost[i + 1]) {
      cost[i + 1] = lit;
      prevLen[i + 1] = 0;
    }
    if (i + MIN_MATCH > n) continue;
    // The matches at this position, from its hash chain.
    const h = hashAt(data, i);
    let p = head[h];
    let steps = 0;
    let nFrontier = 0;
    const maxLen = Math.min(MAX_MATCH, n - i);
    while (p !== -1 && steps < CHAIN_LIMIT) {
      const dist = i - p;
      if (dist > WINDOW) break;
      const len = matchLength(data, i, p, maxLen);
      if (len >= MIN_MATCH) {
        let dominated = false;
        for (let k = nFrontier - 1; k >= 0; k--) {
          const fl = frontier[k * 2];
          const fd = frontier[k * 2 + 1];
          if (fl >= len && fd <= dist) {
            dominated = true;
            break;
          }
          if (len >= fl && dist <= fd) {
            nFrontier--;
            frontier[k * 2] = frontier[nFrontier * 2];
            frontier[k * 2 + 1] = frontier[nFrontier * 2 + 1];
          }
        }
        if (!dominated && nFrontier < 8) {
          frontier[nFrontier * 2] = len;
          frontier[nFrontier * 2 + 1] = dist;
          nFrontier++;
        }
        if (len >= GOOD_MATCH) break;
      }
      p = prev[p];
      steps++;
    }
    for (let k = 0; k < nFrontier; k++) {
      const len = frontier[k * 2];
      const dist = frontier[k * 2 + 1];
      const lc = lengthCodeOf(len);
      const dc = distanceCodeOf(dist);
      const dcCost = distCost === null ? FIXED_DIST : distCost[dc];
      const mc = c + litCost[257 + lc] + LEN_EXTRA[lc] + dcCost + DIST_EXTRA[dc];
      if (mc < cost[i + len]) {
        cost[i + len] = mc;
        prevLen[i + len] = len;
        prevDist[i + len] = dist;
      }
    }
    // This position joins the chain for later positions.
    prev[i] = head[h];
    head[h] = i;
  }
  // Walk the choices back from the end.
  const tokens = [];
  let i = n;
  while (i > 0) {
    const len = prevLen[i];
    if (len === 0) {
      tokens.push(data[i - 1]);
      i -= 1;
    } else {
      tokens.push({ len, dist: prevDist[i] });
      i -= len;
    }
  }
  tokens.reverse();
  return tokens;
}

/** The order the code-length code's 19 symbols are written in (RFC 1951). */
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/**
 * Run-length encode a sequence of code lengths into [symbol, extraValue]
 * pairs (symbols 0-18; 16 repeats the previous length, 17/18 repeat zero).
 */
function rleLengths(lengths) {
  const out = [];
  let i = 0;
  while (i < lengths.length) {
    const v = lengths[i];
    let run = 1;
    while (i + run < lengths.length && lengths[i + run] === v) run++;
    if (v === 0) {
      let left = run;
      while (left >= 11) {
        const take = Math.min(left, 138);
        out.push([18, take - 11]);
        left -= take;
      }
      if (left >= 3) {
        out.push([17, left - 3]);
        left = 0;
      }
      while (left > 0) {
        out.push([0, 0]);
        left--;
      }
    } else {
      out.push([v, 0]);
      let left = run - 1;
      while (left >= 3) {
        const take = Math.min(left, 6);
        out.push([16, take - 3]);
        left -= take;
      }
      while (left > 0) {
        out.push([v, 0]);
        left--;
      }
    }
    i += run;
  }
  return out;
}

/** The extra-bit counts of the code-length symbols 16, 17, 18. */
const CL_EXTRA = { 16: 2, 17: 3, 18: 7 };

/** Write one dynamic-Huffman block's tokens to `w`; `final` marks the last block. */
function writeDynamicBlock(w, tokens, final) {
  const litCounts = new Uint32Array(288);
  const distCounts = new Uint32Array(30);
  for (const t of tokens) {
    if (typeof t === 'number') litCounts[t]++;
    else {
      litCounts[257 + lengthCodeOf(t.len)]++;
      distCounts[distanceCodeOf(t.dist)]++;
    }
  }
  litCounts[256]++; // the end-of-block marker
  const litLens = huffmanLengths(litCounts, 15);
  const distLens = huffmanLengths(distCounts, 15);
  // HLIT/HDIST cover up to the last used code, at least 257 / 1 codes.
  let hlit = 288;
  while (hlit > 257 && litLens[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLens[hdist - 1] === 0) hdist--;
  const seq = [...litLens.slice(0, hlit), ...distLens.slice(0, hdist)];
  const rle = rleLengths(seq);
  const clCounts = new Uint32Array(19);
  for (const [sym] of rle) clCounts[sym]++;
  const clLens = huffmanLengths(clCounts, 7);
  // HCLEN covers up to the last used code-length symbol in CL_ORDER, at least 4.
  let hclen = 19;
  while (hclen > 4 && clLens[CL_ORDER[hclen - 1]] === 0) hclen--;
  const clCodes = canonicalCodes(clLens);
  const litCodes = canonicalCodes(litLens);
  const distCodes = canonicalCodes(distLens);

  w.write(final ? 1 : 0, 1);
  w.write(2, 2); // dynamic Huffman
  w.write(hlit - 257, 5);
  w.write(hdist - 1, 5);
  w.write(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.write(clLens[CL_ORDER[k]], 3);
  for (const [sym, extra] of rle) {
    w.writeCode(clCodes.codes[sym], clCodes.lengths[sym]);
    if (CL_EXTRA[sym] !== undefined) w.write(extra, CL_EXTRA[sym]);
  }
  for (const t of tokens) {
    if (typeof t === 'number') {
      w.writeCode(litCodes.codes[t], litCodes.lengths[t]);
    } else {
      const lc = lengthCodeOf(t.len);
      w.writeCode(litCodes.codes[257 + lc], litCodes.lengths[257 + lc]);
      if (LEN_EXTRA[lc] > 0) w.write(t.len - LEN_BASE[lc], LEN_EXTRA[lc]);
      const dc = distanceCodeOf(t.dist);
      w.writeCode(distCodes.codes[dc], distCodes.lengths[dc]);
      if (DIST_EXTRA[dc] > 0) w.write(t.dist - DIST_BASE[dc], DIST_EXTRA[dc]);
    }
  }
  w.writeCode(litCodes.codes[256], litCodes.lengths[256]);
}

/** Write one fixed-Huffman block's tokens to `w` (used when a block has no matches). */
function writeFixedBlock(w, tokens, final) {
  w.write(final ? 1 : 0, 1);
  w.write(1, 2); // fixed Huffman
  for (const t of tokens) {
    if (typeof t === 'number') {
      const s = t;
      if (s < 144) w.writeCode(0x30 + s, 8);
      else w.writeCode(0x190 + (s - 144), 9);
    }
  }
  w.writeCode(0, 7); // end of block, symbol 256 in the fixed code
}

/**
 * The zlib stream of `data`, compressed by optimal parsing: the data is cut
 * into fixed blocks, each block is parsed by dynamic programming and written
 * with its own optimal Huffman codes. A block whose parse finds no match is
 * written fixed-Huffman instead.
 */
export function deflateOptimal(data) {
  const w = new BitWriter();
  const blocks = Math.max(1, Math.ceil(data.length / BLOCK_SIZE));
  for (let b = 0; b < blocks; b++) {
    const part = data.subarray(b * BLOCK_SIZE, Math.min(data.length, (b + 1) * BLOCK_SIZE));
    const tokens = parseBlock(part);
    const hasMatch = tokens.some((t) => typeof t !== 'number');
    if (hasMatch) writeDynamicBlock(w, tokens, b === blocks - 1);
    else writeFixedBlock(w, tokens, b === blocks - 1);
  }
  const body = w.finish();
  const out = new Uint8Array(2 + body.length + 4);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(body, 2);
  const adler = adler32(data);
  out[out.length - 4] = (adler >>> 24) & 0xff;
  out[out.length - 3] = (adler >>> 16) & 0xff;
  out[out.length - 2] = (adler >>> 8) & 0xff;
  out[out.length - 1] = adler & 0xff;
  return out;
}
