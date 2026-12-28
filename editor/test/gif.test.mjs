// node editor/test/gif.test.mjs — encodes a clip, decodes it with ffmpeg, compares pixels.
import { encodeGif } from '../js/gif.js';
import { execFileSync } from 'node:child_process';
import { writeFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const W = 96, H = 64, N = 12;
const frames = [];
for (let f = 0; f < N; f++) {
  const px = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const o = (y * W + x) * 4;
    const inBox = x > 10 + f * 5 && x < 30 + f * 5 && y > 20 && y < 44;
    px[o] = inBox ? 230 : (x * 255) / W;
    px[o + 1] = inBox ? 60 : (y * 255) / H;
    px[o + 2] = inBox ? 40 : 120 + Math.sin((x + y) / 9) * 60;
    px[o + 3] = 255;
  }
  frames.push(px);
}

const dir = mkdtempSync(join(tmpdir(), 'gif-'));
let worst = 0;
for (const dither of [false, true]) {
  const bytes = await encodeGif(frames, W, H, { fps: 15, dither });
  const file = join(dir, `t${dither ? 1 : 0}.gif`);
  writeFileSync(file, bytes);
  const raw = join(dir, 'out.rgb');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', file, '-f', 'rawvideo', '-pix_fmt', 'rgb24', raw]);
  const got = readFileSync(raw);
  if (got.length !== W * H * 3 * N) throw new Error(`decoded ${got.length / (W * H * 3)} frames, wanted ${N}`);
  let sum = 0;
  for (let f = 0; f < N; f++) for (let i = 0; i < W * H; i++) {
    for (let k = 0; k < 3; k++) {
      const e = Math.abs(got[f * W * H * 3 + i * 3 + k] - frames[f][i * 4 + k]);
      sum += e;
      if (e > worst) worst = e;
    }
  }
  const mean = sum / (N * W * H * 3);
  console.log(`dither=${dither} bytes=${bytes.length} mean error=${mean.toFixed(2)} worst=${worst}`);
  if (mean > 8) throw new Error('decoded frames differ too much from the source');
}

// A long noisy clip forces the LZW table to fill and reset many times.
const big = [];
let seed = 7;
const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
for (let f = 0; f < 3; f++) {
  const px = new Uint8ClampedArray(320 * 240 * 4);
  for (let i = 0; i < px.length; i += 4) { px[i] = rnd() * 255; px[i + 1] = rnd() * 255; px[i + 2] = rnd() * 255; px[i + 3] = 255; }
  big.push(px);
}
const noisy = await encodeGif(big, 320, 240, { dither: false });
const nf = join(dir, 'noisy.gif');
writeFileSync(nf, noisy);
const n = execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v:0', '-show_entries', 'stream=nb_read_frames,width,height', '-of', 'csv=p=0', nf]).toString().trim();
console.log('noisy clip:', n, noisy.length, 'bytes');
if (n !== '320,240,3') throw new Error('noisy clip did not decode cleanly');
console.log('ok');
