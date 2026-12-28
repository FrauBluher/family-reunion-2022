// Turning raw photos and videos into the files the page shows:
// a cropped, resized JPEG for a photo; a trimmed, cropped GIF for a video.

import { h, sheet, slug, fmtBytes, fmtTime, clamp, toast } from './util.js';
import { createCropper } from './cropper.js';
import { encodeGif } from './gif.js';

export const DEFAULTS = {
  photo: { maxW: 1600, maxH: 1200, quality: 0.82 },
  clip: { width: 500, fps: 15, maxSeconds: 12 },
};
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

export async function openVideo(blob) {
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.src = URL.createObjectURL(blob);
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
  const width = Math.round(Math.min(params.width || DEFAULTS.clip.width, sw));
  return { width, height: Math.max(2, Math.round((width * sh) / sw)), frames: Math.max(1, Math.round((params.end - params.start) * (params.fps || DEFAULTS.clip.fps))) };
}

// Step through the chosen stretch of a video and encode it as a looping GIF.
export async function bakeClip(video, params, onProgress = () => {}) {
  const crop = params.crop || FULL;
  const fps = params.fps || DEFAULTS.clip.fps;
  const { width, height, frames: count } = clipSize(video, params);
  if (count * width * height > 48e6) throw new Error('That clip is too long to turn into a GIF at this size. Shorten it or make it narrower.');
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  const sx = crop.x * video.videoWidth, sy = crop.y * video.videoHeight;
  const sw = crop.w * video.videoWidth, sh = crop.h * video.videoHeight;
  video.pause();
  const frames = [];
  for (let i = 0; i < count; i++) {
    await seek(video, Math.min(params.start + i / fps, video.duration - 0.001));
    ctx.drawImage(video, sx, sy, sw, sh, 0, 0, width, height);
    frames.push(ctx.getImageData(0, 0, width, height).data);
    onProgress(`Reading frame ${i + 1} of ${count}`, (i + 1) / count / 2);
  }
  const bytes = await encodeGif(frames, width, height, {
    fps,
    dither: params.dither !== false,
    onProgress: async (done, total) => {
      onProgress(`Writing frame ${done} of ${total}`, 0.5 + done / total / 2);
      if (done % 4 === 0) await new Promise((r) => setTimeout(r));
    },
  });
  return { blob: new Blob([bytes], { type: 'image/gif' }), width, height };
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

// Photo editor. Resolves { blob, name, params } or undefined when cancelled.
export async function editImage({ blob, name, params = {}, nameLocked = false }) {
  const bmp = await decodeImage(blob);
  let rotate = params.rotate || 0;
  return sheet('Crop photo', (close) => {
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
    const info = h('p.hint');
    const describe = (r) => {
      const [rw, rh] = turnedSize();
      const cw = r.w * rw, ch = r.h * rh;
      const s = Math.min(1, DEFAULTS.photo.maxW / cw, DEFAULTS.photo.maxH / ch);
      info.textContent = `Saves as ${Math.round(cw * s)} × ${Math.round(ch * s)} pixels`;
    };
    const cropper = createCropper(stage, { rect: params.crop || FULL, mediaAspect: canvas.width / canvas.height, onChange: describe });
    describe(cropper.rect);
    const nameInput = nameField(name, nameLocked);
    const use = h('button.primary', {
      type: 'button',
      onclick: async () => {
        use.disabled = true;
        const next = { ...params, crop: cropper.rect, rotate };
        try {
          const out = await bakeImage(blob, next);
          close({ blob: out.blob, name: slug(nameInput.querySelector('input').value), params: next });
        } catch (err) { toast(err.message, 'error'); use.disabled = false; }
      },
    }, 'Use photo');
    return [
      h('div.stage-wrap', {}, stage),
      shapeButtons(cropper, () => canvas.width / canvas.height),
      h('div.tools', {},
        h('button', { type: 'button', onclick: () => { rotate = (rotate + 90) % 360; paint(); cropper.setMediaAspect(canvas.width / canvas.height); cropper.reset(); } }, '⟳ Turn'),
        h('button', { type: 'button', onclick: () => cropper.reset() }, 'Whole photo'),
        info),
      nameInput,
      h('div.actions', {}, h('button', { type: 'button', onclick: () => close() }, 'Cancel'), use),
    ];
  }, { wide: true });
}

// Video editor: pick the stretch to keep, crop it, make a GIF.
export async function editVideo({ blob, name, params = {}, nameLocked = false }) {
  const video = await openVideo(blob);
  const D = video.duration;
  let start = clamp(params.start ?? 0, 0, D);
  let end = clamp(params.end ?? Math.min(D, 3), start + 0.1, D);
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
    const info = h('p.hint');
    const current = () => ({ crop: cropper.rect, start, end, width: clamp(Number(width.value) || DEFAULTS.clip.width, 120, 800), fps: Number(fps.value) });

    function summary() {
      const size = clipSize(video, current());
      const long = end - start > DEFAULTS.clip.maxSeconds;
      info.textContent = `${(end - start).toFixed(1)} seconds · ${size.frames} frames · ${size.width} × ${size.height}` + (long ? ' · long clips make very large files' : '');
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
    function play() { playing = true; playBtn.textContent = '❚❚ Pause'; video.currentTime = start; video.play().catch(() => {}); tick(); }
    function stop() { playing = false; playBtn.textContent = '▶ Play clip'; video.pause(); }

    scrub.addEventListener('input', () => { stop(); show(Number(scrub.value)); });
    width.addEventListener('input', summary);
    fps.addEventListener('change', summary);

    const edge = (label, value, set) => h('div.edge', {}, h('span', {}, label, ' ', value),
      h('button', { type: 'button', 'aria-label': `${label} earlier`, onclick: () => set(-0.1) }, '−'),
      h('button', { type: 'button', 'aria-label': `${label} later`, onclick: () => set(0.1) }, '+'),
      h('button', { type: 'button', onclick: () => set(null) }, `${label} here`));

    const progress = h('progress', { max: 1, value: 0, hidden: true });
    const nameInput = nameField(name, nameLocked);
    const make = h('button.primary', {
      type: 'button',
      onclick: async () => {
        stop();
        make.disabled = true;
        progress.hidden = false;
        const next = current();
        try {
          const out = await bakeClip(video, next, (text, frac) => { info.textContent = text; progress.value = frac; });
          toast(`GIF made: ${fmtBytes(out.blob.size)}`);
          close({ blob: out.blob, name: slug(nameInput.querySelector('input').value), params: next });
        } catch (err) {
          toast(err.message, 'error');
          make.disabled = false;
          progress.hidden = true;
          summary();
        }
      },
    }, 'Make GIF');

    refresh();
    show(start);
    return [
      h('div.stage-wrap', {}, stage),
      h('div.scrub-row', {}, scrub, now),
      h('div.edges', {},
        edge('Start', startLabel, (d) => setStart(d === null ? video.currentTime : start + d)),
        edge('End', endLabel, (d) => setEnd(d === null ? video.currentTime : end + d)),
        playBtn),
      shapeButtons(cropper, () => video.videoWidth / video.videoHeight),
      h('div.tools', {},
        h('label.inline', {}, 'Width ', width, ' px'),
        h('label.inline', {}, 'Frames ', fps),
        h('button', { type: 'button', onclick: () => cropper.reset() }, 'Whole frame')),
      info, progress,
      nameInput,
      h('div.actions', {}, h('button', { type: 'button', onclick: () => close() }, 'Cancel'), make),
    ];
  }, { wide: true });

  video.pause();
  URL.revokeObjectURL(video.src);
  return result;
}
