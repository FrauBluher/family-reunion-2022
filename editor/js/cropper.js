// A crop rectangle over a picture or a video. Coordinates are fractions (0–1) of the media,
// so the same numbers apply to the preview and to the full-size original.

import { h, clamp } from './util.js';

const MIN = 0.06;
const HANDLES = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];

// stage: a positioned element exactly covering the media as displayed.
// mediaAspect: the media's width / height in pixels.
export function createCropper(stage, { rect, mediaAspect, onChange = () => {} }) {
  let r = { ...(rect || { x: 0, y: 0, w: 1, h: 1 }) };
  let ratio = null;                 // locked width/height in fraction space, or null for free
  let aspect = mediaAspect;

  const box = h('div.crop-box', {}, h('div.crop-thirds'), ...HANDLES.map((name) => h(`div.crop-handle.${name}`, { 'data-handle': name })));
  stage.append(box);

  const draw = () => {
    box.style.left = `${r.x * 100}%`;
    box.style.top = `${r.y * 100}%`;
    box.style.width = `${r.w * 100}%`;
    box.style.height = `${r.h * 100}%`;
  };

  const resize = (handle, r0, dx, dy) => {
    if (handle === 'move') return { ...r0, x: clamp(r0.x + dx, 0, 1 - r0.w), y: clamp(r0.y + dy, 0, 1 - r0.h) };
    const W = handle.includes('w'), E = handle.includes('e'), N = handle.includes('n'), S = handle.includes('s');
    let x = r0.x, y = r0.y, x2 = r0.x + r0.w, y2 = r0.y + r0.h;
    if (W) x = clamp(x + dx, 0, x2 - MIN);
    if (E) x2 = clamp(x2 + dx, x + MIN, 1);
    if (N) y = clamp(y + dy, 0, y2 - MIN);
    if (S) y2 = clamp(y2 + dy, y + MIN, 1);
    let w = x2 - x, hh = y2 - y;
    if (ratio) {
      if (handle === 'n' || handle === 's') w = hh * ratio; else hh = w / ratio;
      const ax = W ? r0.x + r0.w : E ? r0.x : r0.x + r0.w / 2;
      const ay = N ? r0.y + r0.h : S ? r0.y : r0.y + r0.h / 2;
      const maxW = W ? ax : E ? 1 - ax : 2 * Math.min(ax, 1 - ax);
      const maxH = N ? ay : S ? 1 - ay : 2 * Math.min(ay, 1 - ay);
      if (w > maxW) { w = maxW; hh = w / ratio; }
      if (hh > maxH) { hh = maxH; w = hh * ratio; }
      x = W ? ax - w : E ? ax : ax - w / 2;
      y = N ? ay - hh : S ? ay : ay - hh / 2;
    }
    return { x, y, w, h: hh };
  };

  box.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    const handle = e.target.dataset.handle || 'move';
    const start = { x: e.clientX, y: e.clientY, r: { ...r } };
    const size = stage.getBoundingClientRect();
    box.setPointerCapture(e.pointerId);
    const move = (ev) => {
      r = resize(handle, start.r, (ev.clientX - start.x) / size.width, (ev.clientY - start.y) / size.height);
      draw();
      onChange(r);
    };
    const up = () => { box.removeEventListener('pointermove', move); box.removeEventListener('pointerup', up); box.removeEventListener('pointercancel', up); };
    box.addEventListener('pointermove', move);
    box.addEventListener('pointerup', up);
    box.addEventListener('pointercancel', up);
  });

  draw();
  return {
    get rect() { return { ...r }; },
    set(next) { r = { ...next }; draw(); onChange(r); },
    // shape: width / height in pixels (1 for square, 4/3, …) or null for free.
    setShape(shape) {
      ratio = shape ? shape / aspect : null;
      if (ratio) {
        const cx = r.x + r.w / 2, cy = r.y + r.h / 2;
        let w = r.w, hh = w / ratio;
        if (hh > 1) { hh = 1; w = hh * ratio; }
        if (w > 1) { w = 1; hh = w / ratio; }
        r = { x: clamp(cx - w / 2, 0, 1 - w), y: clamp(cy - hh / 2, 0, 1 - hh), w, h: hh };
      }
      draw();
      onChange(r);
    },
    setMediaAspect(a) { aspect = a; },
    reset() { ratio = null; r = { x: 0, y: 0, w: 1, h: 1 }; draw(); onChange(r); },
  };
}
