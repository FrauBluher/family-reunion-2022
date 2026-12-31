// Turning raw photos and videos into the files the page shows:
// a cropped, resized JPEG for a photo; a trimmed, cropped H.264 video or GIF for a video.

import { h, sheet, slug, fmtBytes, fmtTime, clamp, toast } from './util.js';
import { createCropper } from './cropper.js';
import { encodeGif } from './gif.js';

export const DEFAULTS = {
  photo: { maxW: 1600, maxH: 1200, quality: 0.82 },
  clip: { width: 500, fps: 15, maxSeconds: 12 },
};
// A photo is shrunk to fit a 4:3 box this wide.
const PHOTO_SIZES = [['Small', 800], ['Medium', 1200], ['Standard', 1600], ['Large', 2400]];
const GIF_COLOURS = [['Full colour', 255], ['128 colours', 128], ['64 colours', 64], ['32 colours', 32]];
// Bits per pixel per frame for a clip saved as video, and the matching x264 quality on the laptop.
const VIDEO_QUALITY = [['Small file', 0.05], ['Balanced', 0.1], ['Sharp', 0.22]];
const CRF = { 0.05: 29, 0.1: 25, 0.22: 20 };
// What this browser can record, most widely playable first. MP4 plays on every phone; WebM needs a recent iPhone.
const VIDEO_TYPES = ['video/mp4;codecs=avc1.42E01E', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];
export function videoType() {
  if (typeof MediaRecorder === 'undefined' || !HTMLCanvasElement.prototype.captureStream) return null;
  return VIDEO_TYPES.find((t) => MediaRecorder.isTypeSupported(t)) || null;
}
// How fast a clip plays against the video it was cut from. The speed is part of the saved file.
const SPEEDS = [['¼ speed', 0.25], ['½ speed', 0.5], ['Normal speed', 1], ['2× faster', 2], ['4× faster', 4], ['8× faster', 8]];
const FULL = { x: 0, y: 0, w: 1, h: 1 };
const SHAPES = [['Free', null], ['Original', 'orig'], ['Square', 1], ['4:3', 4 / 3], ['3:4', 3 / 4], ['16:9', 16 / 9]];

export const kindOf = (blob, name = '') =>
  (blob.type || '').startsWith('video/') || /\.(mp4|mov|m4v|webm|mkv|3gp)$/i.test(name) ? 'video' : 'image';

// Phones store a sideways photo plus a note saying "turn me". Browsers are meant to apply the note
// when decoding; this 2 × 1 JPEG marked "turn a quarter" shows whether the one running does.
const PROBE = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAAAAAAD/4QAiRXhpZgAATU0AKgAAAAgAAQESAAMAAAABAAYAAAAAAAD/2wBDABQODxIPDRQSEBIXFRQYHjIhHhwcHj0sLiQySUBMS0dARkVQWnNiUFVtVkVGZIhlbXd7gYKBTmCNl4x9lnN+gXz/wAALCAABAAIBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAAP/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AP//Z';
let turnsPhotos;
export function browserTurnsPhotos() {
  turnsPhotos ||= fetch(PROBE).then((r) => r.blob()).then((b) => createImageBitmap(b)).then((b) => b.height > b.width).catch(() => true);
  return turnsPhotos;
}

// The "turn me" note (EXIF orientation, 1–8) of a JPEG; 1 when there is none.
export async function exifOrientation(blob) {
  const v = new DataView(await blob.slice(0, 256 * 1024).arrayBuffer());
  if (v.byteLength < 4 || v.getUint16(0) !== 0xffd8) return 1;
  let i = 2;
  while (i + 4 <= v.byteLength && v.getUint8(i) === 0xff) {
    const marker = v.getUint8(i + 1);
    if (marker === 0xda) break;
    const size = v.getUint16(i + 2);
    if (marker === 0xe1 && i + 18 <= v.byteLength && v.getUint32(i + 4) === 0x45786966) {
      const t = i + 10;
      const little = v.getUint16(t) === 0x4949;
      const ifd = t + v.getUint32(t + 4, little);
      if (ifd + 2 > v.byteLength) return 1;
      const count = v.getUint16(ifd, little);
      for (let k = 0; k < count && ifd + 14 + k * 12 <= v.byteLength; k++) {
        if (v.getUint16(ifd + 2 + k * 12, little) === 0x0112) return v.getUint16(ifd + 10 + k * 12, little);
      }
      return 1;
    }
    i += 2 + size;
  }
  return 1;
}

// Draw a decoded photo the right way up, for a browser that did not.
export function upright(bmp, orientation) {
  const w = bmp.width, hh = bmp.height;
  const turn = { 2: [-1, 0, 0, 1, w, 0], 3: [-1, 0, 0, -1, w, hh], 4: [1, 0, 0, -1, 0, hh], 5: [0, 1, 1, 0, 0, 0], 6: [0, 1, -1, 0, hh, 0], 7: [0, -1, -1, 0, hh, w], 8: [0, -1, 1, 0, 0, w] }[orientation];
  if (!turn) return bmp;
  const canvas = document.createElement('canvas');
  canvas.width = orientation >= 5 ? hh : w;
  canvas.height = orientation >= 5 ? w : hh;
  const ctx = canvas.getContext('2d');
  ctx.setTransform(...turn);
  ctx.drawImage(bmp, 0, 0);
  return canvas;
}

async function decodeImage(blob) {
  let bmp;
  try {
    bmp = await createImageBitmap(blob);
  } catch {
    throw new Error('This browser cannot open that picture (HEIC photos need to be exported as JPEG first).');
  }
  return (await browserTurnsPhotos()) ? bmp : upright(bmp, await exifOrientation(blob));
}

// Crop, turn and shrink a photo. Re-encoding also drops the camera's metadata, location included.
export async function bakeImage(blob, params = {}) {
  const { crop = FULL, rotate = 0, maxW = DEFAULTS.photo.maxW, maxH = DEFAULTS.photo.maxH, quality = DEFAULTS.photo.quality } = params;
  const bmp = await decodeImage(blob);
  const turned = rotate % 180 !== 0;
  const rw = turned ? bmp.height : bmp.width, rh = turned ? bmp.width : bmp.height;
  const cx = crop.x * rw, cy = crop.y * rh, cw = crop.w * rw, ch = crop.h * rh;
  const s = Math.min(1, maxW / cw, maxH / ch);
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(cw * s));
  canvas.height = Math.max(1, Math.round(ch * s));
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.imageSmoothingQuality = 'high';
  ctx.scale(s, s);
  ctx.translate(-cx, -cy);
  if (rotate === 90) ctx.translate(rw, 0);
  if (rotate === 180) ctx.translate(rw, rh);
  if (rotate === 270) ctx.translate(0, rh);
  ctx.rotate((rotate * Math.PI) / 180);
  ctx.drawImage(bmp, 0, 0);
  bmp.close?.();
  const out = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
  if (!out) throw new Error('The picture could not be saved as a JPEG.');
  return { blob: out, width: canvas.width, height: canvas.height };
}

// blob: the video itself, or the address it plays from.
export async function openVideo(blob) {
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.src = typeof blob === 'string' ? blob : URL.createObjectURL(blob);
  await new Promise((resolve, reject) => {
    video.addEventListener('loadeddata', resolve, { once: true });
    video.addEventListener('error', () => reject(new Error('This browser cannot play that video. Try it in the browser of the phone that took it.')), { once: true });
  });
  if (!Number.isFinite(video.duration)) {           // recordings without a stored length
    video.currentTime = 1e7;
    await new Promise((resolve) => video.addEventListener('durationchange', resolve, { once: true }));
    video.currentTime = 0;
  }
  return video;
}

// A still from a video, for showing it in a list: a small JPEG and the video's length in seconds.
export async function videoPoster(blob, width = 320) {
  const video = await openVideo(blob);
  try {
    const duration = Number.isFinite(video.duration) ? video.duration : 0;
    await seek(video, Math.min(1, duration / 4));   // a little way in: first frames are often black
    const scale = Math.min(1, width / video.videoWidth);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
    canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
    canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
    const still = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.7));
    if (!still) throw new Error('No picture could be taken from that video.');
    return { blob: still, duration };
  } finally {
    URL.revokeObjectURL(video.src);
    video.removeAttribute('src');
    video.load();
  }
}

// Can this browser really show the video's picture? Some play a phone's HEVC or HDR video as plain
// black, or not at all. Looks at three moments; anything brighter than black means yes.
// Is this video HEVC, as most phones record? Browsers differ in what they make of it: the right picture,
// black, or coloured noise that no check of the pixels can tell from a real picture. The file names its
// own format in its index, which sits at the very start or the very end.
export async function isHevc(media) {
  const PART = 2 << 20;
  const parts = [];
  if (typeof media === 'string') {
    for (const range of [`bytes=0-${PART - 1}`, `bytes=-${PART}`]) {
      const res = await fetch(media, { headers: { Range: range }, cache: 'no-store' });
      if (res.ok) parts.push(await res.arrayBuffer());
    }
  } else parts.push(await media.slice(0, PART).arrayBuffer(), await media.slice(-PART).arrayBuffer());
  return parts.some((part) => /hvc1|hev1|dvh1|dvhe/.test(new TextDecoder('latin1').decode(part)));
}

export async function playable(media) {
  let video;
  try { video = await openVideo(media); } catch { return false; }
  try {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 32;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    for (const part of [0.15, 0.5, 0.85]) {
      await Promise.race([seek(video, (video.duration || 0) * part), new Promise((resolve) => setTimeout(resolve, 5000))]);
      ctx.drawImage(video, 0, 0, 32, 32);
      const px = ctx.getImageData(0, 0, 32, 32).data;
      for (let i = 0; i < px.length; i += 4) if (px[i] > 24 || px[i + 1] > 24 || px[i + 2] > 24) return true;
    }
    return false;
  } catch { return false; } finally {
    if (typeof media !== 'string') URL.revokeObjectURL(video.src);
    video.removeAttribute('src');
    video.load();
  }
}

// A tiny, blurred stand-in for a picture or a clip: a JPEG a few pixels across, as a data: address
// short enough to sit in the page itself. The browser stretches it smooth until the real one arrives.
export async function placeholder(blob, isVideo, size = 20) {
  let media, w, h, video;
  if (isVideo) {
    video = await openVideo(blob);
    await seek(video, 0);
    [media, w, h] = [video, video.videoWidth, video.videoHeight];
  } else {
    media = await createImageBitmap(blob);
    [w, h] = [media.width, media.height];
  }
  const scale = size / Math.max(w, h);
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(w * scale));
  canvas.height = Math.max(1, Math.round(h * scale));
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(media, 0, 0, canvas.width, canvas.height);
  if (video) { URL.revokeObjectURL(video.src); video.removeAttribute('src'); video.load(); } else media.close?.();
  return canvas.toDataURL('image/jpeg', 0.5);
}

function seek(video, t) {
  return new Promise((resolve) => {
    if (Math.abs(video.currentTime - t) < 0.0005 && video.readyState >= 2 && !video.seeking) return resolve();
    video.addEventListener('seeked', () => requestAnimationFrame(resolve), { once: true });
    video.currentTime = t;
  });
}

export function clipSize(video, params) {
  const crop = params.crop || FULL;
  const sw = crop.w * video.videoWidth, sh = crop.h * video.videoHeight;
  let width = Math.round(Math.min(params.width || DEFAULTS.clip.width, sw));
  let height = Math.max(2, Math.round((width * sh) / sw));
  if (params.format === 'video') { width -= width % 2; height -= height % 2; }   // video sizes must be even
  const seconds = (params.end - params.start) / (params.speed || 1);   // how long the clip plays
  return { width, height, seconds, frames: Math.max(1, Math.round(seconds * (params.fps || DEFAULTS.clip.fps))) };
}

// Play the frames onto a canvas at their real pace while the browser records it.
async function recordFrames(frames, width, height, fps, type, bitsPerSecond, onProgress) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  const put = (i) => ctx.putImageData(new ImageData(frames[i], width, height), 0, 0);
  put(0);
  const stream = canvas.captureStream();          // a frame each time the canvas is drawn on
  const recorder = new MediaRecorder(stream, { mimeType: type, videoBitsPerSecond: bitsPerSecond });
  const chunks = [];
  recorder.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
  const stopped = new Promise((resolve, reject) => {
    recorder.onstop = resolve;
    recorder.onerror = (e) => reject(e.error || new Error('This browser could not record the clip as video. Choose GIF instead.'));
  });
  recorder.start();
  const began = performance.now();
  for (let i = 0; i < frames.length; i++) {
    put(i);
    onProgress(`Recording frame ${i + 1} of ${frames.length}`, 0.5 + (i + 1) / frames.length / 2);
    await new Promise((r) => setTimeout(r, Math.max(0, began + ((i + 1) * 1000) / fps - performance.now())));
  }
  recorder.stop();
  await stopped;
  stream.getTracks().forEach((t) => t.stop());
  const blob = new Blob(chunks, { type: type.split(';')[0] });
  if (!blob.size) throw new Error('This browser recorded nothing. Choose GIF instead.');
  return blob;
}

// Step through the chosen stretch of a video, then write it as a looping GIF or a small silent video.
// cut: how to have the laptop make the video, where there is one.
export async function bakeClip(video, params, onProgress = () => {}, cut = null) {
  const crop = params.crop || FULL;
  if (params.format === 'video' && cut) {
    const { width, height, frames } = clipSize(video, params);
    onProgress('The laptop is making the clip…', undefined);
    const blob = await cut({ start: params.start, end: params.end, ...crop, width, height, fps: params.fps || DEFAULTS.clip.fps, speed: params.speed || 1, crf: CRF[params.quality] || CRF[0.1] });
    return { blob, width, height, frames, ext: 'mp4' };
  }
  const fps = params.fps || DEFAULTS.clip.fps;
  const speed = params.speed || 1;
  const { width, height, frames: count } = clipSize(video, params);
  if (count * width * height > 48e6) throw new Error('That clip is too long at this size. Shorten it or make it narrower.');
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  const sx = crop.x * video.videoWidth, sy = crop.y * video.videoHeight;
  const sw = crop.w * video.videoWidth, sh = crop.h * video.videoHeight;
  video.pause();
  const frames = [];
  let lit = false;
  for (let i = 0; i < count; i++) {
    await seek(video, Math.min(params.start + (i * speed) / fps, video.duration - 0.001));
    ctx.drawImage(video, sx, sy, sw, sh, 0, 0, width, height);
    frames.push(ctx.getImageData(0, 0, width, height).data);
    const px = frames[i];
    for (let k = 0; !lit && k < px.length; k += 4 * 97) lit = px[k] > 24 || px[k + 1] > 24 || px[k + 2] > 24;
    onProgress(`Reading frame ${i + 1} of ${count}`, (i + 1) / count / 2);
  }
  if (!lit) throw new Error('Every frame came out black: this browser cannot read the picture of this video. Cut the clip on the phone that took it.');
  if (params.format === 'video') {
    const type = videoType();
    if (!type) throw new Error('This browser cannot save clips as video. Choose GIF instead.');
    const bits = Math.max(120000, Math.round(width * height * fps * (params.quality || VIDEO_QUALITY[1][1])));
    const blob = await recordFrames(frames, width, height, fps, type, bits, onProgress);
    return { blob, width, height, frames: count, ext: type.includes('mp4') ? 'mp4' : 'webm' };
  }
  const bytes = await encodeGif(frames, width, height, {
    fps,
    dither: params.dither !== false,
    colors: params.colors || 255,
    onProgress: async (done, total) => {
      onProgress(`Writing frame ${done} of ${total}`, 0.5 + done / total / 2);
      if (done % 4 === 0) await new Promise((r) => setTimeout(r));
    },
  });
  return { blob: new Blob([bytes], { type: 'image/gif' }), width, height, frames: count, ext: 'gif' };
}

const nameField = (name, locked) => h('label.field', {}, h('span', {}, 'File name'),
  h('input', { type: 'text', value: name, disabled: locked, autocapitalize: 'none', spellcheck: false, name: 'name' }));

function shapeButtons(cropper, original) {
  const row = h('div.chips', { role: 'group', 'aria-label': 'Crop shape' });
  SHAPES.forEach(([label, shape], i) => {
    row.append(h('button.chip', {
      type: 'button',
      'aria-pressed': String(i === 0),
      onclick: (e) => {
        row.querySelectorAll('.chip').forEach((c) => c.setAttribute('aria-pressed', 'false'));
        e.currentTarget.setAttribute('aria-pressed', 'true');
        cropper.setShape(shape === 'orig' ? original() : shape);
      },
    }, label));
  });
  return row;
}

// Photo editor: crop, turn, choose the saved size and quality, and see the result before using it.
// Resolves { blob, name, params } or undefined when cancelled.
export async function editImage({ blob, name, params = {}, nameLocked = false }) {
  const bmp = await decodeImage(blob);
  let rotate = params.rotate || 0;
  return sheet('Edit photo', (close) => {
    const canvas = h('canvas');
    const stage = h('div.crop-stage', {}, canvas);
    const turnedSize = () => (rotate % 180 ? [bmp.height, bmp.width] : [bmp.width, bmp.height]);
    const paint = () => {
      const [rw, rh] = turnedSize();
      const s = Math.min(1, 1400 / Math.max(rw, rh));
      canvas.width = Math.round(rw * s);
      canvas.height = Math.round(rh * s);
      const ctx = canvas.getContext('2d');
      ctx.scale(s, s);
      if (rotate === 90) ctx.translate(rw, 0);
      if (rotate === 180) ctx.translate(rw, rh);
      if (rotate === 270) ctx.translate(0, rh);
      ctx.rotate((rotate * Math.PI) / 180);
      ctx.drawImage(bmp, 0, 0);
    };
    paint();

    const startSize = PHOTO_SIZES.some(([, w]) => w === params.maxW) ? params.maxW : DEFAULTS.photo.maxW;
    const size = h('select', { name: 'size', 'aria-label': 'Size' },
      ...PHOTO_SIZES.map(([label, w]) => h('option', { value: w, selected: w === startSize }, `${label}: up to ${w} × ${w * 0.75}`)));
    const quality = h('input', { type: 'range', name: 'quality', min: 40, max: 95, step: 1, value: Math.round((params.quality || DEFAULTS.photo.quality) * 100), 'aria-label': 'Quality' });
    const qualityNow = h('span');
    const info = h('p.hint', { role: 'status' });
    const result = h('img', { alt: 'The photo as it will be saved' });
    const resultBox = h('div.result', {}, result);
    let cropper;
    const current = () => ({ ...params, crop: cropper.rect, rotate, maxW: Number(size.value), maxH: Number(size.value) * 0.75, quality: Number(quality.value) / 100 });

    // Make the real file a moment after the last change, and show it with its size.
    let latest = null, timer, run = 0;
    const preview = () => {
      qualityNow.textContent = quality.value;
      clearTimeout(timer);
      timer = setTimeout(async () => {
        const mine = ++run, next = current();
        info.textContent = 'Working…';
        try {
          const out = await bakeImage(blob, next);
          if (mine !== run) return;
          latest = { key: JSON.stringify(next), out };
          if (result.src) URL.revokeObjectURL(result.src);
          result.src = URL.createObjectURL(out.blob);
          info.textContent = `Saves as ${out.width} × ${out.height} pixels · ${fmtBytes(out.blob.size)}`;
        } catch (err) { if (mine === run) info.textContent = err.message; }
      }, 250);
    };
    cropper = createCropper(stage, { rect: params.crop || FULL, mediaAspect: canvas.width / canvas.height, onChange: preview });
    size.addEventListener('change', preview);
    quality.addEventListener('input', preview);
    preview();

    const nameInput = nameField(name, nameLocked);
    const use = h('button.primary', {
      type: 'button',
      onclick: async () => {
        use.disabled = true;
        clearTimeout(timer);
        run++;
        const next = current();
        try {
          const out = latest && latest.key === JSON.stringify(next) ? latest.out : await bakeImage(blob, next);
          close({ blob: out.blob, name: slug(nameInput.querySelector('input').value), params: next });
        } catch (err) { toast(err.message, 'error'); use.disabled = false; }
      },
    }, 'Use photo');
    return [
      h('div.stage-wrap', {}, stage),
      shapeButtons(cropper, () => canvas.width / canvas.height),
      h('div.tools', {},
        h('button', { type: 'button', onclick: () => { rotate = (rotate + 90) % 360; paint(); cropper.setMediaAspect(canvas.width / canvas.height); cropper.reset(); } }, '⟳ Turn'),
        h('button', { type: 'button', onclick: () => cropper.reset() }, 'Whole photo')),
      h('div.tools', {},
        h('label.inline', {}, 'Size ', size),
        h('label.inline', {}, 'Quality ', quality, qualityNow)),
      info,
      h('details', { open: true }, h('summary', {}, 'Result at actual size (scroll to look around)'), resultBox),
      nameInput,
      h('div.actions', {}, h('button', { type: 'button', onclick: () => close() }, 'Cancel'), use),
    ];
  }, { wide: true });
}

// Video editor: pick the stretch to keep, crop it, make a GIF.
export async function editVideo({ blob, name, params = {}, nameLocked = false, cut = null }) {
  const video = await openVideo(blob);
  const D = video.duration;
  let start = clamp(params.start ?? 0, 0, D);
  let end = clamp(params.end ?? D, start + 0.1, D);   // the whole video unless a stretch was chosen before
  let playing = false;

  const result = await sheet('Clip video', (close) => {
    video.className = 'clip-video';
    const stage = h('div.crop-stage', {}, video);
    const cropper = createCropper(stage, { rect: params.crop || FULL, mediaAspect: video.videoWidth / video.videoHeight, onChange: () => summary() });
    const scrub = h('input.scrub', { type: 'range', min: 0, max: D, step: 0.01, value: start, 'aria-label': 'Position in video' });
    const now = h('span.time');
    const startLabel = h('strong'), endLabel = h('strong');
    const width = h('input', { type: 'number', min: 120, max: 800, step: 10, value: params.width || DEFAULTS.clip.width, inputMode: 'numeric' });
    const fps = h('select', {}, ...[10, 15, 20].map((n) => h('option', { value: n, selected: n === (params.fps || DEFAULTS.clip.fps) }, `${n} per second`)));
    const speed = h('select', { name: 'speed', 'aria-label': 'Speed' }, ...SPEEDS.map(([label, n]) => h('option', { value: n, selected: n === (params.speed || 1) }, label)));
    const type = cut ? 'video/mp4' : videoType();
    const mp4 = Boolean(type?.includes('mp4'));
    // H.264 plays everywhere and is many times smaller than a GIF, so it comes first wherever it can be made.
    const chosen = params.format || (mp4 ? 'video' : 'gif');
    const format = h('select', { name: 'format', 'aria-label': 'Format' },
      type ? h('option', { value: 'video', selected: chosen === 'video' }, mp4 ? 'Video, H.264 MP4 (small)' : 'Video, WebM (small, not on older iPhones)') : null,
      h('option', { value: 'gif', selected: chosen !== 'video' }, 'GIF (large)'));
    const colors = h('select', { name: 'colors', 'aria-label': 'Colours' }, ...GIF_COLOURS.map(([label, n]) => h('option', { value: n, selected: n === (params.colors || 255) }, label)));
    const dither = h('input', { type: 'checkbox', name: 'dither', checked: params.dither !== false });
    const sharpness = h('select', { name: 'quality', 'aria-label': 'Video quality' }, ...VIDEO_QUALITY.map(([label, q]) => h('option', { value: q, selected: q === (params.quality || VIDEO_QUALITY[1][1]) }, label)));
    const gifOnly = h('span.tools', {}, h('label.inline', {}, 'Colours ', colors), h('label.inline', {}, dither, ' Smooth shading'));
    const videoOnly = h('span.tools', {}, h('label.inline', {}, 'Quality ', sharpness));
    const info = h('p.hint', { role: 'status' });
    const current = () => ({
      crop: cropper.rect, start, end, width: clamp(Number(width.value) || DEFAULTS.clip.width, 120, 800), fps: Number(fps.value), speed: Number(speed.value),
      format: format.value, colors: Number(colors.value), dither: dither.checked, quality: Number(sharpness.value),
    });

    function summary() {
      gifOnly.hidden = format.value !== 'gif';
      videoOnly.hidden = format.value !== 'video';
      const size = clipSize(video, current());
      const long = size.seconds > DEFAULTS.clip.maxSeconds;
      const length = Number(speed.value) === 1 ? `${size.seconds.toFixed(1)} seconds` : `${(end - start).toFixed(1)} seconds of video · plays ${size.seconds.toFixed(1)} seconds`;
      info.textContent = `${length} · ${size.frames} frames · ${size.width} × ${size.height}` + (long ? ' · long clips make very large files' : '');
      info.classList.toggle('warn', long);
    }
    function refresh() {
      startLabel.textContent = fmtTime(start);
      endLabel.textContent = fmtTime(end);
      scrub.style.setProperty('--a', `${(start / D) * 100}%`);
      scrub.style.setProperty('--b', `${(end / D) * 100}%`);
      summary();
    }
    const show = (t) => { video.currentTime = clamp(t, 0, D); scrub.value = video.currentTime; now.textContent = fmtTime(video.currentTime); };
    const setStart = (t) => { start = clamp(t, 0, D - 0.1); if (end < start + 0.1) end = Math.min(D, start + 0.1); stop(); show(start); refresh(); };
    const setEnd = (t) => { end = clamp(t, 0.1, D); if (start > end - 0.1) start = Math.max(0, end - 0.1); stop(); show(end); refresh(); };

    const playBtn = h('button', { type: 'button', onclick: () => (playing ? stop() : play()) }, '▶ Play clip');
    function tick() {
      if (!playing) return;
      if (video.currentTime >= end || video.currentTime < start - 0.05) video.currentTime = start;
      scrub.value = video.currentTime;
      now.textContent = fmtTime(video.currentTime);
      requestAnimationFrame(tick);
    }
    function play() {
      playing = true; playBtn.textContent = '❚❚ Pause'; video.currentTime = start;
      try { video.playbackRate = Number(speed.value); } catch { /* a speed this browser cannot play live; the saved clip still has it */ }
      video.play().catch(() => {}); tick();
    }
    function stop() { playing = false; playBtn.textContent = '▶ Play clip'; video.pause(); }

    scrub.addEventListener('input', () => { stop(); show(Number(scrub.value)); });
    width.addEventListener('input', summary);
    fps.addEventListener('change', summary);
    speed.addEventListener('change', () => { stop(); summary(); });
    format.addEventListener('change', summary);

    const edge = (label, value, set) => h('div.edge', {}, h('span', {}, label, ' ', value),
      h('button', { type: 'button', 'aria-label': `${label} earlier`, onclick: () => set(-0.1) }, '−'),
      h('button', { type: 'button', 'aria-label': `${label} later`, onclick: () => set(0.1) }, '+'),
      h('button', { type: 'button', onclick: () => set(null) }, `${label} here`));

    const progress = h('progress', { max: 1, value: 0, hidden: true });
    const nameInput = nameField(name, nameLocked);
    const editView = h('div.clip-edit');
    const resultView = h('div.clip-result', { hidden: true });
    let made = null;

    // Nothing is placed until the result has been seen: make it, show it with its size, then use it or adjust.
    const showEdit = () => {
      if (made) URL.revokeObjectURL(made.url);
      made = null;
      resultView.hidden = true; editView.hidden = false;
      back.hidden = true; use.hidden = true; make.hidden = false; make.disabled = false;
      progress.hidden = true;
      summary();
    };
    const make = h('button.primary', {
      type: 'button',
      onclick: async () => {
        stop();
        make.disabled = true;
        progress.hidden = false;
        const next = current();
        try {
          const out = await bakeClip(video, next, (text, frac) => { info.textContent = text; if (frac === undefined) progress.removeAttribute('value'); else progress.value = frac; }, cut);
          made = { out, next, url: URL.createObjectURL(out.blob) };
          const shown = out.ext === 'gif' ? h('img', { src: made.url, alt: 'The clip as it will be saved' })
            : h('video', { src: made.url, autoplay: true, loop: true, muted: true, playsInline: true });
          resultView.replaceChildren(...[
            h('div.stage-wrap', {}, shown),
            h('p.hint', { role: 'status' }, `${out.ext === 'gif' ? 'GIF' : out.ext === 'mp4' ? 'MP4 video' : 'WebM video'} · ${out.width} × ${out.height} · ${out.frames} frames · ${fmtBytes(out.blob.size)}`),
            out.ext === 'webm' ? h('p.hint', {}, 'WebM plays in Chrome, Firefox and recent iPhones (iOS 17.4 or newer), not older ones. GIF plays everywhere.') : null].filter(Boolean));
          editView.hidden = true; resultView.hidden = false;
          make.hidden = true; back.hidden = false; use.hidden = false;
        } catch (err) {
          toast(err.message, 'error');
          showEdit();
        }
      },
    }, 'Preview');
    const back = h('button', { type: 'button', hidden: true, onclick: showEdit }, 'Adjust');
    const use = h('button.primary', {
      type: 'button', hidden: true,
      onclick: () => close({ blob: made.out.blob, ext: made.out.ext, name: slug(nameInput.querySelector('input').value), params: made.next }),
    }, 'Use clip');

    refresh();
    show(start);
    editView.append(
      h('div.stage-wrap', {}, stage),
      h('div.scrub-row', {}, scrub, now),
      h('div.edges', {},
        edge('Start', startLabel, (d) => setStart(d === null ? video.currentTime : start + d)),
        edge('End', endLabel, (d) => setEnd(d === null ? video.currentTime : end + d)),
        playBtn),
      shapeButtons(cropper, () => video.videoWidth / video.videoHeight),
      h('div.tools', {},
        h('label.inline', {}, 'Save as ', format),
        h('label.inline', {}, 'Width ', width, ' px'),
        h('label.inline', {}, 'Frames ', fps),
        h('label.inline', {}, 'Speed ', speed),
        h('button', { type: 'button', onclick: () => cropper.reset() }, 'Whole frame')),
      h('div.tools', {}, gifOnly, videoOnly),
      info, progress);
    return [
      editView, resultView,
      nameInput,
      h('div.actions', {}, h('button', { type: 'button', onclick: () => close() }, 'Cancel'), back, make, use),
    ];
  }, { wide: true });

  video.pause();
  URL.revokeObjectURL(video.src);
  return result;
}
