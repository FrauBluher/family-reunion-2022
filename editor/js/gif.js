// Animated GIF encoder with no dependencies.
// One shared palette (median cut), optional ordered dither, and frames stored as
// differences from the one before, which is what keeps a short clip small.

const TRANSPARENT = 255;          // palette slot kept free for "same as previous frame"
const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];

const bin = (r, g, b) => ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);

// Count colours over every frame in a 5-5-5 histogram.
export function histogram(frames) {
  const counts = new Uint32Array(32768);
  for (const px of frames) {
    for (let i = 0; i < px.length; i += 4) counts[bin(px[i], px[i + 1], px[i + 2])]++;
  }
  return counts;
}

// Median cut over the histogram. Returns up to `max` colours as [r, g, b] triples.
export function buildPalette(counts, max = 255) {
  const used = [];
  for (let i = 0; i < 32768; i++) if (counts[i]) used.push(i);
  if (!used.length) return [[0, 0, 0]];
  const order = Uint16Array.from(used);
  const chan = [(c) => c >> 10, (c) => (c >> 5) & 31, (c) => c & 31];

  const measure = (lo, hi) => {
    const min = [31, 31, 31], maxv = [0, 0, 0];
    let n = 0;
    for (let i = lo; i < hi; i++) {
      const c = order[i];
      n += counts[c];
      for (let k = 0; k < 3; k++) {
        const v = chan[k](c);
        if (v < min[k]) min[k] = v;
        if (v > maxv[k]) maxv[k] = v;
      }
    }
    const range = [maxv[0] - min[0], maxv[1] - min[1], maxv[2] - min[2]];
    // Green counts for more, as the eye sees it best.
    const weighted = [range[0] * 2, range[1] * 3, range[2]];
    const axis = weighted.indexOf(Math.max(...weighted));
    return { lo, hi, n, axis, score: hi - lo > 1 ? range[axis] * range[axis] * Math.sqrt(n) : 0 };
  };

  const boxes = [measure(0, order.length)];
  while (boxes.length < max) {
    let pick = -1, best = 0;
    for (let i = 0; i < boxes.length; i++) if (boxes[i].score > best) { best = boxes[i].score; pick = i; }
    if (pick < 0) break;
    const box = boxes[pick];
    const get = chan[box.axis];
    order.subarray(box.lo, box.hi).sort((a, b) => get(a) - get(b));
    let acc = 0, cut = box.lo + 1;
    for (let i = box.lo; i < box.hi - 1; i++) {
      acc += counts[order[i]];
      cut = i + 1;
      if (acc >= box.n / 2) break;
    }
    boxes.splice(pick, 1, measure(box.lo, cut), measure(cut, box.hi));
  }

  return boxes.map(({ lo, hi }) => {
    let r = 0, g = 0, b = 0, n = 0;
    for (let i = lo; i < hi; i++) {
      const c = order[i], w = counts[c];
      r += ((c >> 10) * 8 + 4) * w;
      g += (((c >> 5) & 31) * 8 + 4) * w;
      b += ((c & 31) * 8 + 4) * w;
      n += w;
    }
    return [Math.round(r / n), Math.round(g / n), Math.round(b / n)];
  });
}

// Nearest palette entry for each of the 32768 histogram cells.
export function buildLookup(palette) {
  const lut = new Uint8Array(32768);
  const n = palette.length;
  for (let c = 0; c < 32768; c++) {
    const r = (c >> 10) * 8 + 4, g = ((c >> 5) & 31) * 8 + 4, b = (c & 31) * 8 + 4;
    let best = 0, bestD = Infinity;
    for (let i = 0; i < n; i++) {
      const p = palette[i];
      const dr = r - p[0], dg = g - p[1], db = b - p[2];
      const d = 2 * dr * dr + 4 * dg * dg + db * db;
      if (d < bestD) { bestD = d; best = i; }
    }
    lut[c] = best;
  }
  return lut;
}

class Bytes {
  constructor() { this.buf = new Uint8Array(1 << 16); this.len = 0; }
  need(n) {
    if (this.len + n <= this.buf.length) return;
    const next = new Uint8Array(Math.max(this.buf.length * 2, this.len + n));
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
  }
  byte(v) { this.need(1); this.buf[this.len++] = v; }
  word(v) { this.need(2); this.buf[this.len++] = v & 255; this.buf[this.len++] = (v >> 8) & 255; }
  text(s) { for (let i = 0; i < s.length; i++) this.byte(s.charCodeAt(i)); }
  done() { return this.buf.slice(0, this.len); }
}

// GIF's variable-width LZW, written as 255-byte sub-blocks.
function lzw(indices, out) {
  const MIN = 8, CLEAR = 256, END = 257;
  out.byte(MIN);
  const SIZE = 8192, MASK = SIZE - 1;
  const keys = new Int32Array(SIZE), vals = new Int16Array(SIZE);
  keys.fill(-1);

  const block = new Uint8Array(255);
  let blockLen = 0, cur = 0, shift = 0, width = MIN + 1, next = END + 1;
  const flushBlock = () => {
    if (!blockLen) return;
    out.byte(blockLen);
    out.need(blockLen);
    out.buf.set(block.subarray(0, blockLen), out.len);
    out.len += blockLen;
    blockLen = 0;
  };
  const emit = (code) => {
    cur |= code << shift;
    shift += width;
    while (shift >= 8) {
      block[blockLen++] = cur & 255;
      if (blockLen === 255) flushBlock();
      cur >>>= 8;
      shift -= 8;
    }
  };

  emit(CLEAR);
  let prefix = indices[0];
  for (let i = 1; i < indices.length; i++) {
    const k = indices[i];
    const key = (prefix << 8) | k;
    let slot = (key * 0x9e3779b1 >>> 19) & MASK;
    while (keys[slot] !== -1 && keys[slot] !== key) slot = (slot + 1) & MASK;
    if (keys[slot] === key) { prefix = vals[slot]; continue; }
    emit(prefix);
    if (next === 4096) {
      emit(CLEAR);
      keys.fill(-1);
      next = END + 1;
      width = MIN + 1;
    } else {
      if (next >= (1 << width)) width++;
      keys[slot] = key;
      vals[slot] = next++;
    }
    prefix = k;
  }
  emit(prefix);
  emit(END);
  if (shift > 0) { block[blockLen++] = cur & 255; if (blockLen === 255) flushBlock(); }
  flushBlock();
  out.byte(0);
}

// frames: RGBA pixel arrays (Uint8ClampedArray), all width x height.
// Returns the bytes of a looping GIF.
export async function encodeGif(frames, width, height, opts = {}) {
  const { fps = 15, dither = true, tolerance = 9, colors = 255, onProgress } = opts;
  // Fewer colours make a smaller, flatter-looking file. Slot 255 stays free for "unchanged".
  const palette = buildPalette(histogram(frames), Math.min(255, Math.max(2, colors)));
  const lut = buildLookup(palette);
  const amp = dither ? 20 : 0;
  const count = width * height;

  const out = new Bytes();
  out.text('GIF89a');
  out.word(width); out.word(height);
  out.byte(0xf7); out.byte(0); out.byte(0);
  for (let i = 0; i < 256; i++) {
    const p = palette[i] || [0, 0, 0];
    out.byte(p[0]); out.byte(p[1]); out.byte(p[2]);
  }
  out.byte(0x21); out.byte(0xff); out.byte(11); out.text('NETSCAPE2.0');
  out.byte(3); out.byte(1); out.word(0); out.byte(0);

  const shown = new Uint8Array(count);          // palette index on screen at each pixel
  const last = new Uint8ClampedArray(count * 3); // source colour when that pixel was last written
  const indices = new Uint8Array(count);

  for (let f = 0; f < frames.length; f++) {
    const px = frames[f];
    const first = f === 0;
    for (let y = 0, i = 0; y < height; y++) {
      for (let x = 0; x < width; x++, i++) {
        const o = i * 4, l = i * 3;
        const r = px[o], g = px[o + 1], b = px[o + 2];
        if (!first && Math.abs(r - last[l]) + Math.abs(g - last[l + 1]) + Math.abs(b - last[l + 2]) <= tolerance) {
          indices[i] = TRANSPARENT;
          continue;
        }
        const d = amp ? (BAYER[(y & 3) * 4 + (x & 3)] / 16 - 0.47) * amp : 0;
        const rr = r + d, gg = g + d, bb = b + d;
        const idx = lut[bin(rr < 0 ? 0 : rr > 255 ? 255 : rr, gg < 0 ? 0 : gg > 255 ? 255 : gg, bb < 0 ? 0 : bb > 255 ? 255 : bb)];
        last[l] = r; last[l + 1] = g; last[l + 2] = b;
        if (!first && idx === shown[i]) { indices[i] = TRANSPARENT; continue; }
        shown[i] = idx;
        indices[i] = idx;
      }
    }
    const delay = Math.round(((f + 1) * 100) / fps) - Math.round((f * 100) / fps);
    out.byte(0x21); out.byte(0xf9); out.byte(4);
    out.byte(first ? 0x04 : 0x05);              // keep the frame in place; later frames have transparency
    out.word(Math.max(2, delay));
    out.byte(TRANSPARENT); out.byte(0);
    out.byte(0x2c); out.word(0); out.word(0); out.word(width); out.word(height); out.byte(0);
    lzw(indices, out);
    if (onProgress) await onProgress(f + 1, frames.length);
  }
  out.byte(0x3b);
  return out.done();
}
