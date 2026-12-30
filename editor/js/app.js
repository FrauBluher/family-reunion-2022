// The editor: a live preview of a letter page that can be typed into and rearranged,
// a tray of photos and clips, and a Save that writes the page and its pictures to the site.

import config from '../config.js';
import { h, sheet, toast, slug, fmtBytes, clamp, settings } from './util.js';
import { idb } from './idb.js';
import { GitHubStore, LocalStore, detectLocal } from './store.js';
import { parseLetter, generateLetter, newLetter, setIndexLink, isListed, classFor, cleanInline, tidyInline, rowStyle, uid, isVideoPath, parsePos, tileStyle, MAX_ZOOM } from './letter.js';
import { bakeImage, editImage, editVideo, kindOf, videoPoster } from './media.js';
import * as gphotos from './gphotos.js';

const $ = (id) => document.getElementById(id);
const frame = $('canvas');
const siteRoot = new URL('../', location.href).href;

const S = {
  store: null,
  letters: [],
  path: '', year: '', picsDir: '',
  model: { title: 'Sarah and Pavlo', blocks: [] },
  baseVersion: null,
  listed: false,
  published: new Map(),   // pictures already in the repository: path → size
  pending: new Map(),     // new or changed pictures not saved yet: path → Blob
  deletes: new Set(),     // saved pictures to remove on the next save
  sources: new Map(),     // originals kept on this device: id → { id, kind, name, blob }
  meta: {},               // path → { sourceId, params }: how a picture was made, to re-edit it
  dirty: false,
  sel: { block: null, tile: null },
  repos: false,
  undo: [],
};
const urls = new Map();   // path → object URL for pictures held in memory

// ---------------------------------------------------------------- model helpers

const blockById = (id) => S.model.blocks.find((b) => b.id === id);
const blockIndex = (id) => S.model.blocks.findIndex((b) => b.id === id);
const selBlock = () => blockById(S.sel.block);
const selTile = () => selBlock()?.tiles?.find((t) => t.id === S.sel.tile);
const usedPaths = () => new Set(S.model.blocks.flatMap((b) => (b.tiles || []).map((t) => t.src)));
const draftKey = () => `draft:${S.store.kind}:${S.path}`;

function urlFor(path) {
  if (urls.has(path)) return urls.get(path);
  if (S.pending.has(path)) {
    urls.set(path, URL.createObjectURL(S.pending.get(path)));
    return urls.get(path);
  }
  return /^(https?:|data:|blob:)/.test(path) ? path : S.store.url(path);
}
function setBlob(path, blob) {
  if (urls.has(path)) URL.revokeObjectURL(urls.get(path));
  urls.delete(path);
  S.pending.set(path, blob);
  S.deletes.delete(path);
  idb.set(`out:${draftKey()}:${path}`, blob);
}
function freePath(base, ext) {
  const taken = (p) => S.pending.has(p) || S.published.has(p);
  let path = `${S.picsDir}/${base}.${ext}`;
  for (let i = 2; taken(path); i++) path = `${S.picsDir}/${base}_${i}.${ext}`;
  return path;
}

function changed(structural = true) {
  S.dirty = true;
  if (structural) render();
  status();
  clearTimeout(changed.timer);
  changed.timer = setTimeout(saveDraft, 400);
}
function snapshot() {
  S.undo.push(JSON.stringify(S.model.blocks));
  if (S.undo.length > 40) S.undo.shift();
}
function undo() {
  const last = S.undo.pop();
  if (!last) return toast('Nothing to undo');
  S.model.blocks = JSON.parse(last);
  S.sel = { block: null, tile: null };
  changed();
}

function saveDraft() {
  if (!S.path) return;
  idb.set(draftKey(), {
    dirty: S.dirty,
    blocks: S.model.blocks,
    baseVersion: S.baseVersion,
    listed: S.listed,
    pending: [...S.pending.keys()],
    deletes: [...S.deletes],
    meta: S.meta,
    sources: [...S.sources.values()].map(({ id, kind, name }) => ({ id, kind, name })),
  });
}

// ---------------------------------------------------------------- loading and saving

async function connect() {
  const local = await detectLocal();
  const cfg = { ...config, ...settings.all };
  S.store = local ? new LocalStore(local) : new GitHubStore({ owner: cfg.owner, repo: cfg.repo, branch: cfg.branch, token: cfg.token });
  $('where').textContent = S.store.label;
  if (!S.store.ready) {
    await openSettings(true);
    if (!S.store.ready) return status('Not signed in');
  }
  await loadLetters();
}

async function loadLetters(prefer) {
  status('Loading…');
  S.store.readText('letters.css').then((css) => { styleBytes = css ? new Blob([css.text]).size : 0; if (S.path) status(); }).catch(() => {});
  let files;
  try {
    files = await S.store.list('');
  } catch (err) {
    status('Could not load');
    return toast(err.message, 'error');
  }
  const drafts = (await idb.get(`drafts:${S.store.kind}`)) || [];
  S.letters = [...new Set([...files.map((f) => f.name).filter((n) => /^\d{4}letter\.html$/.test(n)), ...drafts])].sort().reverse();
  const picker = $('letter');
  picker.replaceChildren(...S.letters.map((p) => h('option', { value: p }, `${p.slice(0, 4)} letter`)), h('option', { value: '+' }, 'New letter…'));
  const first = prefer || sessionStorage.getItem('letter-editor:last') || S.letters[0];
  if (first && S.letters.includes(first)) await openLetter(first);
  else if (S.letters.length) await openLetter(S.letters[0]);
  else await createLetter();
}

async function openLetter(path) {
  status('Loading…');
  S.path = path;
  S.year = path.slice(0, 4);
  S.picsDir = `${S.year}pics`;
  S.sel = { block: null, tile: null };
  S.undo = [];
  S.pending = new Map(); S.deletes = new Set(); S.sources = new Map(); S.meta = {};
  for (const u of urls.values()) URL.revokeObjectURL(u);
  urls.clear();
  $('letter').value = path;
  sessionStorage.setItem('letter-editor:last', path);

  let remote, pics, index;
  try {
    [remote, pics, index] = await Promise.all([S.store.readText(path), S.store.list(S.picsDir), S.store.readText('index.html')]);
  } catch (err) {
    status('Could not load');
    return toast(err.message, 'error');
  }
  S.published = new Map(pics.map((f) => [f.path, f.size]));
  S.baseVersion = remote ? remote.version : null;
  S.listed = index ? isListed(index.text, S.year) : false;
  S.model = remote ? parseLetter(remote.text) : newLetter(S.year, config);
  S.dirty = !remote;

  const draft = await idb.get(draftKey());
  if (draft) {
    for (const src of draft.sources || []) {
      const blob = await idb.get(`src:${src.id}`);
      if (blob) S.sources.set(src.id, { ...src, blob });
    }
    S.meta = draft.meta || {};
    if (draft.dirty) {
      S.model.blocks = draft.blocks;
      S.listed = draft.listed;
      S.deletes = new Set(draft.deletes);
      for (const p of draft.pending || []) {
        const blob = await idb.get(`out:${draftKey()}:${p}`);
        if (blob) S.pending.set(p, blob);
      }
      S.dirty = true;
      if (draft.baseVersion !== S.baseVersion && remote) toast('Your unsaved changes were restored. The saved page has changed since, so check before saving.', 'error');
      else toast('Unsaved changes from last time were restored.');
    }
  }
  render();
  status();
  refreshGit();
}

async function createLetter() {
  const latest = S.letters.length ? Number(S.letters[0].slice(0, 4)) + 1 : new Date().getFullYear();
  const year = prompt('Which year is the new letter for?', String(latest));
  if (!year) { $('letter').value = S.path; return; }
  if (!/^\d{4}$/.test(year)) { $('letter').value = S.path; return toast('The year should be four digits.', 'error'); }
  const path = `${year}letter.html`;
  if (!S.letters.includes(path)) {
    const drafts = (await idb.get(`drafts:${S.store.kind}`)) || [];
    await idb.set(`drafts:${S.store.kind}`, [...new Set([...drafts, path])]);
    S.letters = [path, ...S.letters].sort().reverse();
    $('letter').prepend(h('option', { value: path }, `${year} letter`));
  }
  await openLetter(path);
  saveDraft();
}

async function save() {
  if (!S.store.ready && !(await openSettings(true))) return;
  const button = $('save');
  button.disabled = true;
  try {
    status('Checking…');
    const current = await S.store.version(S.path);
    if ((current || null) !== (S.baseVersion || null) &&
      !confirm('This letter was saved from somewhere else after you opened it. Saving now replaces that version with yours.\n\nSave anyway?')) return status();
    const files = [{ path: S.path, text: generateLetter(S.model) }];
    for (const [path, blob] of S.pending) files.push({ path, blob });
    const index = await S.store.readText('index.html');
    if (index) {
      const next = setIndexLink(index.text, S.year, S.listed);
      if (next !== index.text) files.push({ path: 'index.html', text: next });
    }
    const deletes = [...S.deletes].filter((p) => S.published.has(p));
    const count = S.pending.size;
    const message = `${S.year} letter: edit${count ? `, ${count} new picture${count > 1 ? 's' : ''}` : ''}${deletes.length ? `, ${deletes.length} removed` : ''}`;
    const result = await S.store.commit({
      files, deletes, message,
      onProgress: (done, total, path) => status(done < total ? `Saving ${done + 1} of ${total}: ${path.split('/').pop()}` : 'Finishing…'),
    });
    for (const [path, blob] of S.pending) {
      S.published.set(path, blob.size);
      if (!urls.has(path)) urls.set(path, URL.createObjectURL(blob));   // keep showing it while the site catches up
      idb.del(`out:${draftKey()}:${path}`);
    }
    for (const path of deletes) S.published.delete(path);
    S.pending = new Map();
    S.deletes = new Set();
    S.baseVersion = result.versions[S.path] || (await S.store.version(S.path));
    S.dirty = false;
    saveDraft();
    status();
    toast(S.store.kind === 'github' ? 'Saved. The site updates in about a minute.' : 'Saved into the folder. Commit and push to publish (⋯ → Publish).');
    refreshGit();
  } catch (err) {
    status();
    toast(err.message, 'error');
  } finally {
    button.disabled = false;
  }
}

// What a visitor downloads to see the letter as it stands: the page, its style sheet, and every
// picture and clip placed in it. Files waiting in the tray are uploaded on Save but not counted.
let styleBytes = 0;
function pageWeight() {
  const page = new Blob([generateLetter(S.model)]).size;
  const media = [];
  const seen = new Set();
  let unknown = 0;
  for (const b of S.model.blocks) {
    for (const t of b.tiles || []) {
      if (seen.has(t.src)) continue;
      seen.add(t.src);
      const size = S.pending.has(t.src) ? S.pending.get(t.src).size : S.published.get(t.src);
      if (size == null) unknown++;
      else media.push({ path: t.src, size, block: b.id, tile: t.id });
    }
  }
  media.sort((a, b) => b.size - a.size);
  const pictures = media.reduce((n, m) => n + m.size, 0);
  const tray = trayItems().filter((i) => i.path && S.pending.has(i.path)).reduce((n, i) => n + S.pending.get(i.path).size, 0);
  return { page, style: styleBytes, media, pictures, unknown, tray, total: page + styleBytes + pictures };
}

// The same count for a letter already on the site, to compare against.
async function savedWeight(path) {
  const page = await S.store.readText(path);
  if (!page) return null;
  const srcs = new Set([...page.text.matchAll(/<(?:img|video)[^>]*\ssrc="([^"]+)"/g)].map((m) => m[1]));
  const sizes = new Map();
  for (const dir of new Set([...srcs].map((src) => src.split('/').slice(0, -1).join('/')))) {
    for (const f of await S.store.list(dir)) sizes.set(f.path, f.size);
  }
  let total = new Blob([page.text]).size + styleBytes, count = 0;
  for (const src of srcs) if (sizes.has(src)) { total += sizes.get(src); count++; }
  return { total, count };
}

function openWeight() {
  const w = pageWeight();
  return sheet('Page size', (close) => {
    const others = h('p.hint', {}, S.letters.length > 1 ? 'Looking up the earlier letters…' : '');
    (async () => {
      const lines = [];
      for (const path of S.letters.filter((p) => p !== S.path).slice(0, 4)) {
        const saved = await savedWeight(path).catch(() => null);
        if (saved) lines.push(`${path.slice(0, 4)}: ${fmtBytes(saved.total)} with ${saved.count} pictures`);
      }
      others.textContent = lines.length ? `Earlier letters, for comparison. ${lines.join(' · ')}` : '';
    })();
    return [
      h('p', { role: 'status' }, `${fmtBytes(w.total)} to load this letter: ${fmtBytes(w.pictures)} of pictures and clips (${w.media.length}), ${fmtBytes(w.page + w.style)} for the page itself.`),
      h('p.hint', {}, 'Counted as it stands now, before saving. Pictures far down the page load only when a reader scrolls to them.',
        w.unknown ? ` ${w.unknown} picture${w.unknown === 1 ? ' is' : 's are'} kept somewhere else and not counted.` : '',
        w.tray ? ` Waiting in the tray, not in the letter: ${fmtBytes(w.tray)}; Save uploads those too.` : ''),
      w.media.length ? h('ul.weights', {}, ...w.media.map((m) => h('li', {},
        h('button', {
          type: 'button', title: 'Edit it to make it smaller', style: `--share: ${Math.round((m.size / w.media[0].size) * 100)}%`,
          onclick: () => { close(); select(m.block, m.tile); doc().querySelector(`[data-tile="${m.tile}"]`)?.scrollIntoView({ block: 'center' }); editAsset(m.path); },
        }, h('span', {}, m.path.split('/').pop()), h('b', {}, fmtBytes(m.size)))))) : null,
      w.media.length ? h('p.hint', {}, 'Largest first. Tap one to edit it: a smaller size, a lower quality, fewer colours, or video in place of a GIF.') : null,
      others,
      h('div.actions', {}, h('button.primary', { type: 'button', onclick: () => close() }, 'Done')),
    ];
  });
}

function status(text) {
  const tray = trayItems().length;
  $('media').textContent = tray ? `Photos (${tray})` : 'Photos';
  $('state').textContent = text || (S.dirty ? 'Unsaved changes' : S.path ? 'Saved' : '');
  $('state').classList.toggle('dirty', !text && S.dirty);
  $('save').classList.toggle('primary', S.dirty);
  const total = S.path ? pageWeight().total : 0;
  $('weight').textContent = S.path ? `Page ${fmtBytes(total)}` : '';
  $('weight').classList.toggle('heavy', total > 20e6);
}

// ---------------------------------------------------------------- the preview

function frameReady() {
  return new Promise((resolve) => {
    frame.addEventListener('load', resolve, { once: true });
    frame.srcdoc = `<!DOCTYPE html><html><head><meta charset="utf-8"><base href="${siteRoot}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="letters.css"><link rel="stylesheet" href="${new URL('canvas.css', location.href).href}">
</head><body><div id="content"></div></body></html>`;
  });
}
const doc = () => frame.contentDocument;

function renderBlock(b) {
  const d = doc();
  if (b.type === 'p') {
    const p = d.createElement('p');
    p.innerHTML = b.html;
    p.contentEditable = 'true';
    p.spellcheck = true;
    if (b.align) p.setAttribute('align', b.align);
    if (b.cls) p.className = b.cls;
    p.dataset.block = b.id;
    return p;
  }
  if (b.type === 'row') {
    const row = d.createElement('div');
    row.className = 'row';
    row.dataset.block = b.id;
    const style = rowStyle(b);
    if (style) row.setAttribute('style', style);
    if (!b.tiles.length) {
      row.classList.add('ed-empty');
      row.textContent = 'Empty row — tap, then “Add photos”';
    }
    for (const t of b.tiles) {
      const tile = d.createElement('div');
      tile.className = t.cls;
      tile.dataset.tile = t.id;
      const a = d.createElement('a');
      a.href = t.href || t.src;
      const video = isVideoPath(t.src);
      const img = d.createElement(video ? 'video' : 'img');
      if (video) { img.muted = true; img.loop = true; img.autoplay = true; img.playsInline = true; }
      else img.draggable = false;
      img.style.cssText = tileStyle(t);
      if (t.alt) img.setAttribute(video ? 'aria-label' : 'alt', t.alt);
      const fallback = S.store.fallbackUrl?.(t.src);
      if (fallback) img.addEventListener('error', () => { if (img.src !== fallback) img.src = fallback; }, { once: true });
      img.src = urlFor(t.src);
      a.append(img);
      tile.append(a);
      row.append(tile);
    }
    return row;
  }
  const raw = d.createElement('div');
  raw.dataset.block = b.id;
  if (b.html.startsWith('<!--')) {
    raw.className = 'ed-note';
    raw.textContent = b.html.replace(/^<!--\s*|\s*-->$/g, '');
  } else {
    raw.className = 'ed-raw' + (/^(<br\s*\/?>\s*)+$/i.test(b.html) ? ' ed-blank' : '');
    if (!raw.classList.contains('ed-blank')) raw.innerHTML = b.html;
  }
  return raw;
}

function render() {
  const d = doc();
  if (!d) return;
  const y = frame.contentWindow.scrollY;
  S.repos = false;
  d.getElementById('content').replaceChildren(...S.model.blocks.map(renderBlock));
  frame.contentWindow.scrollTo(0, y);
  mark();
}

function mark() {
  const d = doc();
  d.querySelectorAll('.ed-sel, .ed-repos').forEach((el) => el.classList.remove('ed-sel', 'ed-repos'));
  const tile = S.sel.tile && d.querySelector(`[data-tile="${S.sel.tile}"]`);
  const block = S.sel.block && d.querySelector(`[data-block="${S.sel.block}"]`);
  if (tile) { tile.classList.add('ed-sel'); if (S.repos) tile.classList.add('ed-repos'); }
  else if (block && block.tagName !== 'P') block.classList.add('ed-sel');
  renderBar();
}

function select(block, tile = null) {
  if (S.sel.block === block && S.sel.tile === tile) return;
  S.sel = { block, tile };
  S.repos = false;
  mark();
}

function focusText(id, atEnd = false) {
  const p = doc().querySelector(`[data-block="${id}"]`);
  if (!p) return;
  p.focus();
  const marker = p.querySelector('[data-caret]');
  const range = doc().createRange();
  if (marker) { range.setStartBefore(marker); range.collapse(true); marker.remove(); }
  else { range.selectNodeContents(p); range.collapse(!atEnd); }
  const sel = doc().getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
}

function syncText(p) {
  const b = blockById(p.dataset.block);
  if (!b) return;
  const html = tidyInline(cleanInline(p));
  if (!html && p.childNodes.length) p.replaceChildren();
  if (html === b.html) return;
  b.html = html;
  changed(false);
}

function wireFrame() {
  const d = doc();
  d.addEventListener('click', (e) => {
    if (e.target.closest('a')) e.preventDefault();
    const tile = e.target.closest('[data-tile]');
    const block = e.target.closest('[data-block]');
    if (tile) select(block.dataset.block, tile.dataset.tile);
    else if (block) select(block.dataset.block);
    else select(null);
  });
  // A second tap on a placed photo or clip opens it for editing again.
  d.addEventListener('dblclick', (e) => {
    const t = e.target.closest('[data-tile]') && selTile();
    if (t && !S.repos) editAsset(t.src);
  });
  // Every photo sits in a link, and browsers (Firefox above all) start dragging a pressed link.
  d.addEventListener('dragstart', (e) => e.preventDefault());
  d.addEventListener('focusin', (e) => {
    const p = e.target.closest?.('p[data-block]');
    if (p) select(p.dataset.block);
  });
  d.addEventListener('input', (e) => {
    const p = e.target.closest?.('p[data-block]');
    if (p) syncText(p);
  });
  d.addEventListener('paste', (e) => {
    if (!e.target.closest?.('p[data-block]')) return;
    e.preventDefault();
    d.execCommand('insertText', false, (e.clipboardData.getData('text/plain') || '').replace(/\s*\n\s*/g, ' '));
  });
  d.addEventListener('keydown', (e) => {
    const p = e.target.closest?.('p[data-block]');
    if (!p) return;
    const sel = d.getSelection();
    if (!sel.rangeCount) return;
    const range = sel.getRangeAt(0);
    const b = blockById(p.dataset.block);
    if (e.key === 'Enter' && !e.shiftKey) {
      // Enter starts a new paragraph; Shift+Enter is a line break within one.
      e.preventDefault();
      snapshot();
      range.deleteContents();
      const tail = d.createRange();
      tail.selectNodeContents(p);
      tail.setStart(range.endContainer, range.endOffset);
      const holder = d.createElement('div');
      holder.append(tail.extractContents());
      b.html = tidyInline(cleanInline(p));
      const next = { id: uid(), type: 'p', html: tidyInline(cleanInline(holder)), align: '', cls: b.cls };
      S.model.blocks.splice(blockIndex(b.id) + 1, 0, next);
      S.sel = { block: next.id, tile: null };
      changed();
      focusText(next.id);
    } else if (e.key === 'Backspace' && range.collapsed) {
      const before = d.createRange();
      before.selectNodeContents(p);
      before.setEnd(range.startContainer, range.startOffset);
      if (before.toString() !== '' || before.cloneContents().querySelector('br')) return;
      const i = blockIndex(b.id);
      const prev = S.model.blocks[i - 1];
      if (!prev) return;
      if (prev.type === 'p') {
        e.preventDefault();
        snapshot();
        prev.html = `${prev.html}<span data-caret></span>${b.html}`;
        S.model.blocks.splice(i, 1);
        S.sel = { block: prev.id, tile: null };
        render();
        focusText(prev.id);
        prev.html = tidyInline(cleanInline(doc().querySelector(`[data-block="${prev.id}"]`)));
        changed(false);
      } else if (!b.html) {
        e.preventDefault();
        snapshot();
        S.model.blocks.splice(i, 1);
        S.sel = { block: prev.id, tile: null };
        changed();
      }
    }
  });

  // "Reframe": drag a selected picture inside its frame to choose which part shows. Two fingers
  // or the mouse wheel zoom in, which gives the picture room to move the other way too.
  let drag = null;
  const touches = new Map();   // pointers down on the picture; two of them pinch
  const centre = () => { const all = [...touches.values()]; return { x: all.reduce((n, p) => n + p.x, 0) / all.length, y: all.reduce((n, p) => n + p.y, 0) / all.length }; };
  const spread = () => { const [a, b] = [...touches.values()]; return b ? Math.hypot(a.x - b.x, a.y - b.y) || 1 : 1; };
  const reframing = (e) => {
    const tileEl = e.target.closest?.('[data-tile]');
    const t = selTile();
    if (!S.repos || !t || !tileEl || tileEl.dataset.tile !== S.sel.tile) return null;
    const img = tileEl.querySelector('img, video');
    return (img.naturalWidth || img.videoWidth) ? { img, t } : null;
  };
  // Re-read where the picture is, so the next move is measured from here.
  const grip = (img, t) => {
    const [x, y] = parsePos(t.pos);
    drag = { img, t, x, y, zoom: t.zoom || 1, at: centre(), spread: spread() };
  };
  d.addEventListener('pointerdown', (e) => {
    const hit = reframing(e);
    if (!hit) return;
    e.preventDefault();
    if (!touches.size) snapshot();
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    hit.img.setPointerCapture(e.pointerId);
    grip(hit.img, hit.t);
  });
  d.addEventListener('pointermove', (e) => {
    if (!drag || !touches.has(e.pointerId)) return;
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const { img, t } = drag;
    if (touches.size > 1) t.zoom = clamp(Math.round(drag.zoom * (spread() / drag.spread) * 100) / 100, 1, MAX_ZOOM);
    const [roomX, roomY] = reframeRoom(img, t.zoom || 1);
    const at = centre();
    const x = roomX > 0.5 ? clamp(drag.x - ((at.x - drag.at.x) / roomX) * 100, 0, 100) : drag.x;
    const y = roomY > 0.5 ? clamp(drag.y - ((at.y - drag.at.y) / roomY) * 100, 0, 100) : drag.y;
    t.pos = Math.round(x) === 50 && Math.round(y) === 50 ? '' : `${Math.round(x)}% ${Math.round(y)}%`;
    img.style.cssText = tileStyle(t);
  });
  const drop = (e) => {
    if (!touches.delete(e.pointerId) || !drag) return;
    if (touches.size) return grip(drag.img, drag.t);
    drag = null;
    changed(false);
    renderBar();
  };
  d.addEventListener('pointerup', drop);
  d.addEventListener('pointercancel', drop);
  let wheeling = null;
  d.addEventListener('wheel', (e) => {
    const hit = reframing(e);
    if (!hit) return;
    e.preventDefault();
    if (!wheeling) snapshot();
    clearTimeout(wheeling);
    wheeling = setTimeout(() => { wheeling = null; changed(false); renderBar(); }, 300);
    hit.t.zoom = clamp(Math.round((hit.t.zoom || 1) * Math.exp(-e.deltaY * (e.deltaMode ? 0.05 : 0.002)) * 100) / 100, 1, MAX_ZOOM);
    hit.img.style.cssText = tileStyle(hit.t);
  }, { passive: false });
}

// How far, in pixels, a picture can slide inside its frame at this zoom: [across, down].
function reframeRoom(img, zoom) {
  const mw = img.naturalWidth || img.videoWidth, mh = img.naturalHeight || img.videoHeight;
  const w = img.offsetWidth, ht = img.offsetHeight;
  const fit = Math.max(w / mw, ht / mh);
  return [mw * fit * zoom - w, mh * fit * zoom - ht];
}

// The Reframe zoom buttons.
function zoomTile(factor) {
  const t = selTile();
  const img = t && doc().querySelector(`[data-tile="${t.id}"] :is(img, video)`);
  if (!img) return;
  const zoom = clamp(Math.round((t.zoom || 1) * factor * 100) / 100, 1, MAX_ZOOM);
  if (zoom === (t.zoom || 1)) return;
  snapshot();
  t.zoom = zoom;
  img.style.cssText = tileStyle(t);
  changed(false);
  renderBar();
}

// ---------------------------------------------------------------- block and tile actions

function endIndex() {
  // New material goes above the sign-off and the "Back" link, not below them.
  const blocks = S.model.blocks;
  let i = blocks.length;
  while (i > 0 && blocks.length - i < 2 && blocks[i - 1].type === 'p') i--;
  return i;
}
function insertAfterSelection(block) {
  snapshot();
  const i = S.sel.block ? blockIndex(S.sel.block) + 1 : endIndex();
  S.model.blocks.splice(i, 0, block);
  S.sel = { block: block.id, tile: null };
  changed();
  doc().querySelector(`[data-block="${block.id}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  return block;
}
const addText = () => { const b = insertAfterSelection({ id: uid(), type: 'p', html: '', align: '', cls: '' }); focusText(b.id); };
const addRow = () => insertAfterSelection({ id: uid(), type: 'row', center: true, wrap: false, tiles: [] });

function moveBlock(delta) {
  const i = blockIndex(S.sel.block), j = i + delta;
  if (i < 0 || j < 0 || j >= S.model.blocks.length) return;
  snapshot();
  const [b] = S.model.blocks.splice(i, 1);
  S.model.blocks.splice(j, 0, b);
  changed();
  doc().querySelector(`[data-block="${b.id}"]`)?.scrollIntoView({ block: 'nearest' });
}
function deleteBlock() {
  const b = selBlock();
  if (!b) return;
  if (b.type === 'row' && b.tiles.length && !confirm('Remove this row? Its photos go back to the tray.')) return;
  snapshot();
  S.model.blocks.splice(blockIndex(b.id), 1);
  S.sel = { block: null, tile: null };
  changed();
}

// A row's pictures share one width unless someone set them by hand; keep that as pictures come and go.
function refit(row, before) {
  const plain = row.tiles.filter((t) => t.cls !== 'col45');
  if (plain.every((t) => t.cls === classFor(before)) || plain.every((t) => !t.cls)) {
    const cls = classFor(row.tiles.length);
    plain.forEach((t) => { t.cls = cls; });
  }
}
function placeAsset(path) {
  let row = selBlock();
  if (!row || row.type !== 'row') row = addRow();
  else snapshot();
  const before = row.tiles.length;
  const at = S.sel.tile ? row.tiles.findIndex((t) => t.id === S.sel.tile) + 1 : before;
  const tile = { id: uid(), cls: row.tiles.find((t) => t.cls !== 'col45')?.cls || classFor(before + 1), src: path, href: path, pos: '', zoom: 1, alt: '' };
  row.tiles.splice(at, 0, tile);
  refit(row, before);
  S.sel = { block: row.id, tile: tile.id };
  changed();
}
function removeTile() {
  const row = selBlock(), t = selTile();
  if (!t) return;
  snapshot();
  const before = row.tiles.length;
  row.tiles.splice(row.tiles.indexOf(t), 1);
  refit(row, before);
  S.sel = { block: row.id, tile: null };
  changed();
  toast('Photo moved back to the tray');
}
function moveTile(delta) {
  const row = selBlock(), t = selTile();
  if (!t) return;
  const i = row.tiles.indexOf(t), j = i + delta;
  snapshot();
  if (j >= 0 && j < row.tiles.length) {
    row.tiles.splice(i, 1);
    row.tiles.splice(j, 0, t);
  } else {
    // Past the end of a row: hop to the neighbouring row of photos.
    const other = S.model.blocks[blockIndex(row.id) + delta];
    if (!other || other.type !== 'row') { S.undo.pop(); return toast(delta < 0 ? 'Already first' : 'Already last'); }
    const a = row.tiles.length, b = other.tiles.length;
    row.tiles.splice(i, 1);
    if (delta < 0) other.tiles.push(t); else other.tiles.unshift(t);
    if (t.cls !== 'col45') t.cls = other.tiles.find((x) => x !== t && x.cls !== 'col45')?.cls || classFor(b + 1);
    refit(row, a);
    refit(other, b);
    S.sel = { block: other.id, tile: t.id };
  }
  changed();
}
function setRowSize(cls) {
  const row = selBlock();
  snapshot();
  row.tiles.forEach((t) => { if (t.cls !== 'col45') t.cls = cls; });
  changed();
}

async function blobFor(path) {
  if (S.pending.has(path)) return S.pending.get(path);
  for (const url of [S.store.url(path), S.store.fallbackUrl?.(path)].filter(Boolean)) {
    try {
      const res = await fetch(url, { cache: 'no-store' });
      if (res.ok) return await res.blob();
    } catch { /* try the next address */ }
  }
  throw new Error('Could not load that picture to edit it.');
}

// Edit a placed or waiting picture again: crop, turn, size and quality; or re-cut a clip.
// Works from the original when this device still has it, otherwise from the saved picture.
async function editAsset(path) {
  const meta = S.meta[path];
  const source = meta && S.sources.get(meta.sourceId);
  const isClip = /\.(gif|webm|mp4)$/i.test(path);
  const ext = path.split('.').pop().toLowerCase();
  const name = path.split('/').pop().replace(/\.[^.]+$/, '');
  const nameLocked = S.published.has(path);
  let out;
  try {
    if (source && source.kind === 'video') out = await editVideo({ blob: source.blob, name, params: meta.params, nameLocked });
    else if (isClip) return toast('The video this clip came from is not on this device. Add the video again to cut a new clip.', 'error');
    else if (source) out = await editImage({ blob: source.blob, name, params: meta.params, nameLocked });
    else out = await editImage({ blob: await blobFor(path), name, params: {}, nameLocked });
  } catch (err) { return toast(err.message, 'error'); }
  if (!out) return;
  let target = path;
  const newKind = isClip && out.ext !== ext;             // a GIF re-cut as video, or the other way round
  if (newKind || (!nameLocked && out.name !== name)) {
    // The picture moves to a new file: the letter follows it, and the old file goes.
    target = freePath(nameLocked ? name : out.name, isClip ? out.ext : 'jpg');
    S.pending.delete(path);
    idb.del(`out:${draftKey()}:${path}`);
    if (S.published.has(path)) S.deletes.add(path);
    S.model.blocks.forEach((b) => (b.tiles || []).forEach((t) => { if (t.src === path) { if (t.href === t.src) t.href = target; t.src = target; } }));
    delete S.meta[path];
  }
  setBlob(target, out.blob);
  S.meta[target] = { sourceId: source ? source.id : undefined, params: source ? out.params : {} };
  changed();
}

async function clipSource(source) {
  let out;
  try {
    out = await editVideo({ blob: source.blob, name: slug(source.name), params: {} });
  } catch (err) { return toast(err.message, 'error'); }
  if (!out) return null;
  const path = freePath(out.name, out.ext);
  setBlob(path, out.blob);
  S.meta[path] = { sourceId: source.id, params: out.params };
  changed();
  return path;
}

function deleteAsset(path) {
  const meta = S.meta[path];
  if (meta?.sourceId) { S.sources.delete(meta.sourceId); idb.del(`src:${meta.sourceId}`); }
  delete S.meta[path];
  S.pending.delete(path);
  idb.del(`out:${draftKey()}:${path}`);
  if (S.published.has(path)) S.deletes.add(path);
  changed();
}
function deleteSource(source) {
  source.poster?.then((poster) => poster && URL.revokeObjectURL(poster.url));
  S.sources.delete(source.id);
  idb.del(`src:${source.id}`);
  changed();
}

// Bring in photos and videos. Photos are made page-ready at once; videos wait in the tray to be clipped.
async function importFiles(files, place) {
  const added = [];
  let n = 0;
  for (const file of files) {
    status(`Preparing ${++n} of ${files.length}…`);
    const source = { id: uid(), kind: kindOf(file, file.name), name: file.name || 'photo', blob: file };
    try {
      if (source.kind === 'image') {
        const out = await bakeImage(file);
        const path = freePath(slug(source.name), 'jpg');
        S.sources.set(source.id, source);
        idb.set(`src:${source.id}`, file);
        setBlob(path, out.blob);
        S.meta[path] = { sourceId: source.id, params: {} };
        added.push(path);
      } else {
        S.sources.set(source.id, source);
        idb.set(`src:${source.id}`, file);
        added.push(source);
      }
    } catch (err) { toast(`${source.name}: ${err.message}`, 'error'); }
  }
  if (place) for (const item of added) if (typeof item === 'string') placeAsset(item);
  changed();
  return added;
}

// The still shown for a video waiting in the tray, made once for each video. Null when it cannot be made.
// They are made one at a time: a phone cannot hold many long videos open at once.
let posterQueue = Promise.resolve();
function posterFor(source) {
  source.poster ??= (posterQueue = posterQueue.then(() => videoPoster(source.blob)).then(
    ({ blob, duration }) => ({ url: URL.createObjectURL(blob), duration }),
    () => null));
  return source.poster;
}
const fmtLength = (seconds) => { const s = Math.round(seconds); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

function trayItems() {
  const used = usedPaths();
  const made = new Set(Object.entries(S.meta).filter(([p]) => S.pending.has(p) || (S.published.has(p) && !S.deletes.has(p))).map(([, m]) => m.sourceId));
  const items = [...S.sources.values()].filter((s) => s.kind === 'video' && !made.has(s.id)).map((source) => ({ source }));
  for (const path of new Set([...S.pending.keys(), ...S.published.keys()])) {
    if (!used.has(path) && !S.deletes.has(path) && /\.(jpe?g|png|gif|webp|webm|mp4)$/i.test(path)) items.push({ path });
  }
  return items;
}

// ---------------------------------------------------------------- the action bar

function renderBar() {
  const bar = $('bar');
  const b = selBlock(), t = selTile();
  const btn = (label, fn, opts = {}) => h('button' + (opts.primary ? '.primary' : ''), { type: 'button', onclick: fn, title: opts.title, 'aria-pressed': opts.pressed == null ? null : String(opts.pressed), disabled: opts.disabled }, label);
  const gap = () => h('span.gap');
  const moves = [btn('↑', () => moveBlock(-1), { title: 'Move up' }), btn('↓', () => moveBlock(1), { title: 'Move down' })];
  const adds = [btn('+ Text', addText), btn('+ Photo row', addRow)];
  let items;
  if (t) {
    items = [h('span.ctx', {}, 'Photo'),
      btn('Edit', () => editAsset(t.src), { primary: true, title: 'Crop, turn, resize or re-cut it' }),
      btn('Reframe', () => { S.repos = !S.repos; mark(); if (S.repos) toast('Drag the photo to choose the part that shows. Zoom in to move it every way.'); }, { pressed: S.repos }),
      ...(S.repos ? [btn('−', () => zoomTile(1 / 1.25), { title: 'Zoom out', disabled: !(t.zoom > 1) }), btn('+', () => zoomTile(1.25), { title: 'Zoom in', disabled: t.zoom >= MAX_ZOOM })] : []),
      btn('←', () => moveTile(-1), { title: 'Move left' }), btn('→', () => moveTile(1), { title: 'Move right' }),
      btn('Wide', () => { snapshot(); t.cls = t.cls === 'col45' ? (b.tiles.find((x) => x.cls !== 'col45')?.cls || 'col5') : 'col45'; changed(); }, { pressed: t.cls === 'col45' }),
      btn('Describe', () => { const alt = prompt('Describe this photo for people who cannot see it (optional):', t.alt || ''); if (alt !== null) { snapshot(); t.alt = alt.trim(); changed(); } }),
      btn('Take out', removeTile), gap(),
      btn('Add photos', () => openTray()), btn('Row…', () => select(b.id))];
  } else if (b?.type === 'row') {
    const cls = b.tiles.find((x) => x.cls !== 'col45')?.cls;
    items = [h('span.ctx', {}, 'Photo row'),
      btn('Add photos', () => openTray(), { primary: true }),
      ...['col3', 'col4', 'col5'].map((c) => btn(c.slice(3), () => setRowSize(c), { pressed: cls === c, title: `Sized for ${c.slice(3)} across` })),
      btn('Centre', () => { snapshot(); b.center = !b.center; changed(); }, { pressed: b.center }),
      gap(), ...moves, btn('Delete', deleteBlock), gap(), ...adds];
  } else if (b?.type === 'p') {
    const exec = (cmd) => () => { doc().execCommand(cmd); const p = doc().querySelector(`[data-block="${b.id}"]`); if (p) syncText(p); };
    items = [h('span.ctx', {}, 'Text'),
      btn('B', exec('bold'), { title: 'Bold' }), btn('I', exec('italic'), { title: 'Italic' }), btn('Link', addLink),
      btn('Right', () => { snapshot(); b.align = b.align === 'right' ? '' : 'right'; changed(); }, { pressed: b.align === 'right', title: 'Align right' }),
      gap(), ...moves, btn('Delete', deleteBlock), gap(), ...adds];
  } else if (b) {
    items = [h('span.ctx', {}, b.html.startsWith('<!--') ? 'Note' : 'HTML'),
      btn('Edit', () => { const html = prompt('HTML for this spot:', b.html); if (html !== null) { snapshot(); b.html = html.trim() || '<br>'; changed(); } }),
      gap(), ...moves, btn('Delete', deleteBlock), gap(), ...adds];
  } else {
    items = [h('span.ctx', {}, 'Add'), ...adds, h('span.hint', {}, 'or tap anything in the letter')];
  }
  bar.replaceChildren(...items);
  const ctx = items[0].textContent;
  if (bar.dataset.ctx !== ctx) { bar.dataset.ctx = ctx; bar.scrollLeft = 0; }
}

function addLink() {
  const d = doc();
  const sel = d.getSelection();
  if (!sel.rangeCount || sel.isCollapsed) return toast('Select the words to turn into a link first');
  const range = sel.getRangeAt(0).cloneRange();
  const p = range.startContainer.parentElement.closest('p[data-block]');
  const url = prompt('Link address:', 'https://');
  if (!url || !p) return;
  p.focus();
  sel.removeAllRanges();
  sel.addRange(range);
  d.execCommand('createLink', false, url);
  syncText(p);
}

// ---------------------------------------------------------------- sheets

function openTray() {
  const picker = h('input', { type: 'file', accept: 'image/*,video/*', multiple: true, hidden: true });
  return sheet('Photos and clips', (close) => {
    const grid = h('div.tray');
    const where = h('p.hint');
    const draw = () => {
      const row = selBlock()?.type === 'row';
      where.textContent = row ? 'Tap a photo to add it to the selected row.' : 'Tap a photo to add it in a new row.';
      const items = trayItems();
      grid.replaceChildren(...items.map((item) => {
        if (item.source) {
          // A still from the video once it is ready; the film icon stays if this browser cannot play it.
          const still = h('span.still', {}, '🎞');
          posterFor(item.source).then((poster) => {
            if (poster) still.replaceChildren(h('img', { alt: '', src: poster.url }), h('b', {}, `▶ ${fmtLength(poster.duration)}`));
          });
          return h('div.tray-item.video', {},
            h('button.thumb', { type: 'button', title: item.source.name, onclick: async () => { const path = await clipSource(item.source); if (path) { placeAsset(path); draw(); } } },
              still, h('small', {}, item.source.name), h('em', {}, 'Tap to clip')),
            h('button.mini.del', { type: 'button', 'aria-label': `Delete ${item.source.name}`, onclick: () => { deleteSource(item.source); draw(); } }, '✕'));
        }
        const name = item.path.split('/').pop();
        const img = isVideoPath(item.path) ? h('video', { muted: true, loop: true, autoplay: true, playsInline: true, 'aria-label': name }) : h('img', { alt: name, loading: 'lazy' });
        const waiting = S.pending.get(item.path);
        const fallback = S.store.fallbackUrl?.(item.path);
        if (fallback) img.addEventListener('error', () => { if (img.src !== fallback) img.src = fallback; }, { once: true });
        img.src = urlFor(item.path);
        return h('div.tray-item', {},
          h('button.thumb', { type: 'button', title: name, onclick: () => { placeAsset(item.path); draw(); } }, img, h('small', {}, waiting ? `${name} · ${fmtBytes(waiting.size)}` : name)),
          h('button.mini.edit', { type: 'button', 'aria-label': `Edit ${name}`, onclick: async () => { await editAsset(item.path); draw(); } }, '✎'),
          h('button.mini.del', { type: 'button', 'aria-label': `Delete ${name}`, onclick: () => { if (!S.published.has(item.path) || confirm(`Delete ${name} from the site?`)) { deleteAsset(item.path); draw(); } } }, '✕'));
      }));
      if (!items.length) grid.append(h('p.empty', {}, 'Nothing waiting. Add photos or videos, crop them here, then tap to place them in the letter.'));
    };
    picker.addEventListener('change', async () => {
      const files = [...picker.files];
      picker.value = '';
      if (!files.length) return;
      const added = await importFiles(files, false);
      draw();
      const videos = added.filter((a) => typeof a !== 'string');
      if (videos.length === 1 && added.length === 1) { const path = await clipSource(videos[0]); if (path) { placeAsset(path); draw(); } }
    });
    draw();
    return [
      h('div.actions.start', {},
        h('button.primary', { type: 'button', onclick: () => picker.click() }, '+ From this device'),
        h('button', { type: 'button', onclick: async () => { await openGooglePhotos(); draw(); } }, 'Google Photos'),
        picker),
      where, grid,
      h('div.actions', {}, h('button', { type: 'button', onclick: () => close() }, 'Done')),
    ];
  }, { wide: true });
}

function openGooglePhotos() {
  const clientId = settings.all.googleClientId;
  const abort = new AbortController();
  return sheet('Google Photos', (close, dialog) => {
    dialog.addEventListener('close', () => abort.abort());
    const out = h('div.steps');
    const say = (...nodes) => out.replaceChildren(...nodes);
    if (!clientId) {
      say(h('p', {}, 'Choosing straight from Google Photos needs a Google client ID, added once in Settings.'),
        h('p.hint', {}, 'On a phone you can skip this: “From this device” opens the phone’s photo picker, which already includes your Google Photos library.'),
        h('div.actions', {}, h('button.primary', { type: 'button', onclick: async () => { close(); await openSettings(); } }, 'Open Settings')));
      return out;
    }
    const begin = async () => {
      try {
        say(h('p', {}, 'Signing in to Google…'));
        await gphotos.signIn(clientId);
        const session = await gphotos.startSession();
        say(h('p', {}, 'Choose photos and videos in Google Photos, then come back to this tab.'),
          h('div.actions.start', {}, h('a.button.primary', { href: session.pickerUri, target: '_blank', rel: 'noopener' }, 'Open Google Photos ↗')),
          h('p.hint', {}, 'Waiting for your selection…'));
        if (!(await gphotos.waitForPick(session, abort.signal))) return;
        const items = await gphotos.listPicked(session);
        const files = [];
        for (const [i, item] of items.entries()) {
          say(h('p', {}, `Downloading ${i + 1} of ${items.length}…`), h('progress', { max: items.length, value: i }));
          const got = await gphotos.download(item, S.store.kind === 'local');
          files.push(new File([got.blob], got.name, { type: got.blob.type }));
        }
        gphotos.endSession(session);
        await importFiles(files, false);
        toast(`${files.length} added to the tray`);
        close();
      } catch (err) {
        if (abort.signal.aborted) return;
        say(h('p.warn', {}, err.message),
          err.blocked ? h('p.hint', {}, 'Google let you pick, but refused the download to a web page. On a phone, use “From this device” instead: its photo picker includes Google Photos. On a laptop, run “node editor/serve.js” in the site folder and open the editor from there, which downloads on the page’s behalf.') : null,
          h('div.actions', {}, h('button', { type: 'button', onclick: () => close() }, 'Close'), err.blocked ? null : h('button.primary', { type: 'button', onclick: begin }, 'Try again')));
      }
    };
    say(h('p', {}, 'Sign in with the Google account that holds the photos. The editor only sees what you pick.'),
      h('div.actions.start', {}, h('button.primary', { type: 'button', onclick: begin }, 'Sign in with Google')));
    return out;
  });
}

// GitHub's new-token page, with the name, owner and permission filled in where GitHub allows it.
const tokenLink = ({ owner }) => `https://github.com/settings/personal-access-tokens/new?${new URLSearchParams({ name: 'Letter editor', description: 'Lets the letter editor save pages and pictures', target_name: owner, expires_in: '365', contents: 'write' })}`;

// On a laptop: what is waiting in the folder for a commit and a push.
async function refreshGit() {
  if (S.store.kind !== 'local') return null;
  const git = await S.store.pendingGit();
  const parts = [S.store.label];
  if (git?.repo && git.changed) parts.push(`${git.changed} file${git.changed > 1 ? 's' : ''} to commit`);
  if (git?.repo && git.ahead) parts.push(`${git.ahead} commit${git.ahead > 1 ? 's' : ''} to push`);
  $('where').textContent = parts.join(' · ');
  return git;
}

async function openPublish() {
  const git = await refreshGit();
  const commands = `git add -A\ngit commit -m "${S.year} letter"\ngit push`;
  return sheet('Publish', (close) => [
    h('p', {}, 'Save has written the letter and its pictures into the folder. To put them on the site, run these in that folder:'),
    h('pre.commands', {}, commands),
    h('p.hint', {}, !git?.repo ? 'This folder is not a git checkout, so there is nothing to push from here.'
      : git.changed || git.ahead ? `Waiting now: ${git.changed} changed file${git.changed === 1 ? '' : 's'}${git.ahead ? `, ${git.ahead} commit${git.ahead === 1 ? '' : 's'} not pushed` : ''}. The site updates about a minute after the push.`
        : 'Nothing is waiting: the folder matches what was last committed and pushed.'),
    h('div.actions', {},
      h('button', { type: 'button', onclick: async () => { try { await navigator.clipboard.writeText(commands); toast('Copied'); } catch { toast('Select the lines and copy them by hand', 'error'); } } }, 'Copy'),
      h('button.primary', { type: 'button', onclick: () => close() }, 'Done')),
  ]);
}

function openSettings(first = false) {
  const now = { ...config, ...settings.all };
  const local = S.store.kind === 'local';
  return sheet(first ? 'Sign in to edit' : 'Settings', (close) => {
    const field = (label, name, props = {}, help) => h('label.field', {}, h('span', {}, label), h('input', { name, value: now[name] || '', autocapitalize: 'none', autocomplete: 'off', spellcheck: false, ...props }), help ? h('small', {}, help) : null);
    const remember = h('input', { type: 'checkbox', checked: settings.remembered });
    const note = h('p.hint');
    const form = h('form', {
      onsubmit: async (e) => {
        e.preventDefault();
        const values = Object.fromEntries([...new FormData(form)].map(([k, v]) => [k, String(v).trim()]).filter(([, v]) => v));
        if (!local) {
          const trial = new GitHubStore({ owner: values.owner, repo: values.repo, branch: values.branch, token: values.token });
          if (!trial.token) return void (note.textContent = 'Paste a GitHub token to continue.');
          note.textContent = 'Checking the token…';
          try { await trial.check(); } catch (err) { note.textContent = err.message; note.classList.add('warn'); return; }
          S.store = trial;
          $('where').textContent = S.store.label;
        }
        settings.save(values, remember.checked);
        close(true);
      },
    },
    local ? h('p', {}, 'Running from a copy of the site on this computer. Save writes into that folder and nothing else: when the letter is ready, commit and push it yourself (⋯ → Publish shows the commands). No GitHub token is needed here.') : [
      h('p', {}, 'Save writes straight to the site’s GitHub repository, so the editor needs a token that is allowed to.'),
      field('GitHub token', 'token', { type: 'password', placeholder: 'github_pat_…', autofocus: true }),
      h('details', { open: !now.token }, h('summary', {}, 'How to get a token (about two minutes, once per device)'),
        h('ol.steps', {},
          h('li', {}, `Sign in to GitHub as ${now.owner}, the account that owns the site, and open `,
            h('a', { href: tokenLink(now), target: '_blank', rel: 'noopener' }, 'the new-token page'),
            '. By hand: profile picture → Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token.'),
          h('li', {}, 'Token name: anything, such as “Letter editor”. Expiration: your choice; when it runs out, make a new one the same way.'),
          h('li', {}, `Resource owner: ${now.owner}.`),
          h('li', {}, `Repository access: “Only select repositories”, then choose ${now.repo}.`),
          h('li', {}, 'Permissions → Repository permissions → Contents: “Read and write”. (GitHub adds “Metadata: Read-only” by itself.)'),
          h('li', {}, 'Press “Generate token” and copy it. It starts with github_pat_ and is shown only once. Paste it in the box above.')),
        h('p.hint', {}, 'The token can change this one repository and nothing else. To cancel it, delete it on the same GitHub page.')),
      h('details', {}, h('summary', {}, 'Working on a laptop without a token'),
        h('p.hint', {}, 'Clone the repository, run “node editor/serve.js” in the folder, and open the address it prints. Save then writes into the folder, and you commit and push yourself.')),
      h('details', {}, h('summary', {}, 'Repository'),
        field('Owner', 'owner'), field('Name', 'repo'), field('Branch', 'branch')),
    ],
    field('Google client ID (optional)', 'googleClientId', { placeholder: '…apps.googleusercontent.com' },
      `Only for picking straight from Google Photos. In Google Cloud: enable “Google Photos Picker API”, create an OAuth client of type “Web application”, and add ${location.origin} under “Authorized JavaScript origins”.`),
    h('label.check', {}, remember, ' Remember on this device (otherwise it is forgotten when the tab closes)'),
    note,
    h('div.actions', {},
      first ? null : h('button', { type: 'button', onclick: () => { settings.clear(); toast('Signed out; nothing is stored on this device.'); close(); if (!local) location.reload(); } }, 'Sign out'),
      h('button.primary', { type: 'submit' }, first ? 'Continue' : 'Save settings')));
    return form;
  });
}

function openMenu() {
  return sheet('More', (close) => {
    const listed = h('input', { type: 'checkbox', checked: S.listed, onchange: () => { S.listed = listed.checked; changed(false); } });
    const kept = [...S.sources.values()].reduce((n, s) => n + s.blob.size, 0);
    const item = (label, fn, help) => h('button.menu-item', { type: 'button', onclick: () => { close(); fn(); } }, h('span', {}, label), help ? h('small', {}, help) : null);
    return [
      h('label.check.menu-item', {}, listed, h('span', {}, ` Link the ${S.year} letter from the home page`), h('small', {}, 'Leave off until the letter is ready. Takes effect on Save.')),
      h('a.menu-item', { href: `${siteRoot}${S.path}`, target: '_blank', rel: 'noopener' }, h('span', {}, 'Open the page as visitors see it ↗'), h('small', {}, 'Shows the last saved version.')),
      item('Undo', undo, 'Steps back through moves, deletions and placements.'),
      item('Discard unsaved changes', async () => {
        if (!confirm('Throw away everything not saved yet, including photos added since the last save?')) return;
        for (const p of S.pending.keys()) idb.del(`out:${draftKey()}:${p}`);
        await idb.del(draftKey());
        await openLetter(S.path);
      }, 'Goes back to the last saved version.'),
      kept ? item(`Forget originals on this device (${fmtBytes(kept)})`, () => {
        for (const s of S.sources.values()) idb.del(`src:${s.id}`);
        S.sources = new Map();
        saveDraft(); status();
      }, 'Originals are kept so crops and clips can be redone. Pictures in the letter are not affected.') : null,
      S.store.kind === 'local' ? item('Publish', openPublish, 'The git commands that put the saved letter on the site.') : null,
      item('Settings', async () => { if ((await openSettings()) && S.store.kind === 'github') loadLetters(S.path); }, S.store.label),
    ];
  });
}

// ---------------------------------------------------------------- start

async function start() {
  await frameReady();
  wireFrame();
  // Buttons in the bar must not take the cursor out of the paragraph being edited.
  $('bar').addEventListener('mousedown', (e) => e.preventDefault());
  $('letter').addEventListener('change', (e) => (e.target.value === '+' ? createLetter() : openLetter(e.target.value)));
  $('save').addEventListener('click', save);
  $('media').addEventListener('click', () => openTray());
  $('weight').addEventListener('click', openWeight);
  $('undo').addEventListener('click', undo);
  $('more').addEventListener('click', openMenu);
  window.addEventListener('keydown', (e) => { if ((e.metaKey || e.ctrlKey) && e.key === 's') { e.preventDefault(); save(); } });
  renderBar();
  await connect();
}

start();

// Handles for the browser checks.
window.letterEditor = { S, importFiles, placeAsset, save, render, pageWeight };
