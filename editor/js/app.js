// The editor: a live preview of a letter page that can be typed into and rearranged,
// a tray of photos and clips, and a Save that writes the page and its pictures to the site.

import config from '../config.js';
import { h, sheet, toast, slug, fmtBytes, clamp, settings } from './util.js';
import { idb } from './idb.js';
import { GitHubStore, LocalStore, detectLocal } from './store.js';
import { parseLetter, generateLetter, newLetter, setIndexLink, isListed, classFor, cleanInline, tidyInline, rowStyle, uid, isVideoPath, parsePos, tileStyle, MAX_ZOOM, blockKey, baseOf, mergeBlocks } from './letter.js';
import { bakeImage, editImage, editVideo, kindOf, videoPoster, placeholder, isHevc, playable } from './media.js';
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
  // Only when the folder is shared (the editor runs from a laptop): what has not reached it yet.
  base: null,             // the letter as the folder last had it, to combine changes with other people's
  rev: 0,                 // counts changes, to notice one made while a save was on its way
  fresh: new Set(),       // waiting pictures the folder has never had under that name
  metaDirty: new Set(),   // paths whose meta entry has changed
  listedDirty: false,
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
// The folder is one everybody works in at once: every change goes to it as it is made.
const shared = () => Boolean(S.store?.shared);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function urlFor(path) {
  if (urls.has(path)) return urls.get(path);
  if (S.pending.has(path)) {
    urls.set(path, URL.createObjectURL(S.pending.get(path)));
    return urls.get(path);
  }
  return /^(https?:|data:|blob:)/.test(path) ? path : S.store.url(path);
}
function dropUrl(path) {
  if (urls.has(path)) URL.revokeObjectURL(urls.get(path));
  urls.delete(path);
}
function setBlob(path, blob) {
  dropUrl(path);
  if (!S.published.has(path) && !S.pending.has(path)) S.fresh.add(path);
  S.pending.set(path, blob);
  S.deletes.delete(path);
  idb.set(`out:${draftKey()}:${path}`, blob);
  kick();
}
// How a picture was made (which original, which crop), so it can be edited again. null forgets it.
function setMeta(path, entry) {
  if (entry) S.meta[path] = entry; else delete S.meta[path];
  S.metaDirty.add(path);
}
function freePath(base, ext) {
  const taken = (p) => S.pending.has(p) || S.published.has(p);
  let path = `${S.picsDir}/${base}.${ext}`;
  for (let i = 2; taken(path); i++) path = `${S.picsDir}/${base}_${i}.${ext}`;
  return path;
}

function changed(structural = true) {
  S.dirty = true;
  S.rev++;
  kick(600);
  fillPlaceholders();
  if (structural) render();
  // Otherwise the canvas was changed in place (typing, dragging a photo) and already shows the model.
  else for (const b of S.model.blocks) { const had = drawn.get(b.id); if (had) had.key = drawKey(b); }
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
    // In a shared folder only what has not reached it is kept here; the folder has the rest.
    sources: [...S.sources.values()].filter((s) => !shared() || (s.blob && !s.sent)).map(({ id, kind, name }) => ({ id, kind, name })),
    base: S.base, fresh: [...S.fresh], metaDirty: [...S.metaDirty], listedDirty: S.listedDirty,
  });
}

// ---------------------------------------------------------------- loading and saving

async function connect() {
  const local = await detectLocal();
  const cfg = { ...config, ...settings.all };
  S.store = local ? new LocalStore(local) : new GitHubStore({ owner: cfg.owner, repo: cfg.repo, branch: cfg.branch, token: cfg.token });
  $('where').textContent = S.store.label;
  $('save').hidden = shared();   // nothing to press: a shared folder is saved to as you go
  if (!S.store.ready) {
    await openSettings(true);
    if (!S.store.ready) return status('Not signed in');
  }
  await loadLetters();
  if (shared()) listenShared();
}

function fillPicker() {
  $('letter').replaceChildren(...S.letters.map((p) => h('option', { value: p }, `${p.slice(0, 4)} letter`)), h('option', { value: '+' }, 'New letter…'));
  if (S.path) $('letter').value = S.path;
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
  fillPicker();
  const first = prefer || sessionStorage.getItem('letter-editor:last') || S.letters[0];
  if (first && S.letters.includes(first)) await openLetter(first);
  else if (S.letters.length) await openLetter(S.letters[0]);
  else await createLetter();
}

// Where each letter was scrolled to, to come back to the same spot.
const scrolls = new Map();

async function openLetter(path) {
  // Leaving a letter keeps everything done in it: the last changes are stored (and, in a shared
  // folder, sent) before the other letter opens, and are there again on coming back.
  if (S.path) {
    scrolls.set(S.path, frame.contentWindow.scrollY);
    clearTimeout(changed.timer);
    if (shared()) await quiet(); else saveDraft();
  }
  status('Loading…');
  S.path = path;
  S.year = path.slice(0, 4);
  S.picsDir = `${S.year}pics`;
  S.sel = { block: null, tile: null };
  S.undo = [];
  S.pending = new Map(); S.deletes = new Set(); S.sources = new Map(); S.meta = {};
  S.fresh = new Set(); S.metaDirty = new Set(); S.listedDirty = false; S.base = null;
  placeholderTried.clear();
  for (const u of urls.values()) URL.revokeObjectURL(u);
  urls.clear();
  $('letter').value = path;
  sessionStorage.setItem('letter-editor:last', path);

  let remote, pics, index, work;
  try {
    [remote, pics, index, work] = await Promise.all([S.store.readText(path), S.store.list(S.picsDir), S.store.readText('index.html'), shared() ? S.store.work(S.year) : null]);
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
  if (shared()) {
    S.base = remote ? baseOf(S.model.blocks) : null;
    takeWork(work);
    if (draft) await restoreShared(draft, Boolean(remote));
  } else if (draft) {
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
  const [at, y] = JSON.parse(sessionStorage.getItem('letter-editor:scroll') || '[]');   // the editor loaded itself again
  if (at === path) { scrolls.set(path, y); sessionStorage.removeItem('letter-editor:scroll'); }
  frame.contentWindow.scrollTo(0, scrolls.get(path) || 0);
  status();
  refreshGit();
  kick();
  sendSources();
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
  if (shared()) { kick(); return toast('Nothing to do: everything is saved to the laptop as you go.'); }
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
  const tray = trayItems().filter((i) => i.path && !i.used && S.pending.has(i.path)).reduce((n, i) => n + S.pending.get(i.path).size, 0);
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
  const tray = trayItems().filter((i) => !i.used).length;
  $('media').textContent = tray ? `Photos (${tray})` : 'Photos';
  const waiting = shared() ? Boolean(sync.error) || unsent() : S.dirty;
  $('state').textContent = text || (shared() ? sharedState() : S.dirty ? 'Unsaved changes' : S.path ? 'Saved' : '');
  $('state').classList.toggle('dirty', !text && waiting);
  $('save').classList.toggle('primary', waiting);
  const total = S.path ? pageWeight().total : 0;
  $('weight').textContent = S.path ? `Page ${fmtBytes(total)}` : '';
  $('weight').classList.toggle('heavy', total > 20e6);
}

// ---------------------------------------------------------------- the preview

function frameReady() {
  return new Promise((resolve) => {
    frame.addEventListener('load', resolve, { once: true });
    frame.srcdoc = `<!DOCTYPE html><html data-theme="${window.letterTheme.now()}"><head><meta charset="utf-8"><base href="${siteRoot}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="letters.css"><link rel="stylesheet" href="${new URL('canvas.css', location.href).href}">
</head><body><div id="content"></div><div id="ed-others" aria-hidden="true"></div></body></html>`;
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
      if (video) { img.muted = true; img.loop = true; img.autoplay = true; img.playsInline = true; if (t.ph) img.poster = t.ph; }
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

// What is on the canvas now: block id → { el, key }. A redraw touches only the blocks that changed,
// so a change arriving from someone else does not disturb the paragraph being typed in, restart the
// clips, or fetch every picture again.
let drawn = new Map();
const drawKey = (b) => blockKey(b) + (b.tiles ? b.tiles.map((t) => `|${t.id}|${urlFor(t.src)}`).join('') : '');

// fromOthers: the redraw is for someone else's change, so what this person is in the middle of stays.
function render(fromOthers = false) {
  const d = doc();
  if (!d) return;
  const y = frame.contentWindow.scrollY;
  const repos = S.repos && (fromOthers === true || gesture);
  S.repos = false;
  const root = d.getElementById('content');
  const active = d.activeElement?.closest?.('p[data-block]');
  const sel = d.getSelection();
  const caret = active && sel.rangeCount && active.contains(sel.anchorNode) ? [sel.anchorNode, sel.anchorOffset, sel.focusNode, sel.focusOffset] : null;
  const next = new Map();
  S.model.blocks.forEach((b, i) => {
    const key = drawKey(b), had = drawn.get(b.id);
    const el = had && had.key === key && had.el.parentNode === root ? had.el : renderBlock(b);
    next.set(b.id, { el, key });
    if (root.children[i] !== el) root.insertBefore(el, root.children[i] || null);
  });
  while (root.children.length > S.model.blocks.length) root.lastElementChild.remove();
  drawn = next;
  if (active?.isConnected && d.activeElement !== active) {   // it was moved: put the cursor back
    active.focus({ preventScroll: true });
    if (caret) try { sel.setBaseAndExtent(...caret); } catch { /* the text under the cursor is gone */ }
  }
  frame.contentWindow.scrollTo(0, y);
  if (repos && selTile()) S.repos = true;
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
  announce();
  placeOthers();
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
  announce();
}

// Backspace at the start of a paragraph joins it to the one before; in an empty one, Backspace and
// Delete both remove it. True when that was done.
function deleteBackward(p, forward = false) {
  const d = doc(), sel = d.getSelection();
  if (!p || !sel.rangeCount) return false;
  const range = sel.getRangeAt(0), b = blockById(p.dataset.block);
  if (!b || !range.collapsed || !p.contains(range.startContainer) || (forward && b.html)) return false;
  const start = d.createRange();
  start.selectNodeContents(p);
  start.setEnd(range.startContainer, range.startOffset);
  if (b.html && (start.toString() !== '' || start.cloneContents().querySelector('br'))) return false;
  const i = blockIndex(b.id), prev = S.model.blocks[i - 1], next = S.model.blocks[i + 1];
  if (!b.html) {
    const near = (forward ? [next, prev] : [prev, next]).find((x) => x?.type === 'p') || prev || next;
    if (!near) return false;
    snapshot();
    S.model.blocks.splice(i, 1);
    S.sel = { block: near.id, tile: null };
    changed();
    if (near.type === 'p') focusText(near.id, near === prev);
    return true;
  }
  if (prev?.type !== 'p') return false;
  snapshot();
  prev.html = `${prev.html}<span data-caret></span>${b.html}`;
  S.model.blocks.splice(i, 1);
  S.sel = { block: prev.id, tile: null };
  render();
  focusText(prev.id);
  prev.html = tidyInline(cleanInline(doc().querySelector(`[data-block="${prev.id}"]`)));
  changed(false);
  return true;
}

// Drag a photo to another place in its row or to another row. With a mouse, press and pull; with a finger,
// hold it a moment first, so that swiping over photos still scrolls the letter. Whole rows and paragraphs
// move by their grip, which needs no holding.
function wireTileDrag(d) {
  const view = d.defaultView;
  let press = null;     // a photo is held down: { id, touch, x, y, el, row, t, timer }; without t it is the whole row
  let move = null;      // and is being moved: { ghost, line, to, at }
  let swallow = false;  // the click a browser sends after the drop

  // The row and the place in it nearest to the pointer, or null away from any row.
  const target = () => {
    if (!press.t) {
      const boxes = S.model.blocks.map((b) => d.querySelector(`[data-block="${b.id}"]`).getBoundingClientRect());
      let at = boxes.findIndex((b) => press.y < b.top + b.height / 2);
      if (at < 0) at = boxes.length;
      const above = boxes[at - 1], below = boxes[at], side = above || below;
      const y = above && below ? (above.bottom + below.top) / 2 : above ? above.bottom + 4 : below.top - 4;
      return { to: press.row, at, edge: { x: side.left + 2, top: y - 2, h: 4, w: side.width } };
    }
    let best = null;
    for (const el of d.querySelectorAll('.row[data-block]')) {
      const r = el.getBoundingClientRect();
      const off = Math.max(r.top - press.y, press.y - r.bottom, 0);
      if (off < 30 && (!best || off < best.off)) best = { el, off, r };
    }
    const to = best && blockById(best.el.dataset.block);
    if (!to) return null;
    const boxes = [...best.el.querySelectorAll('[data-tile]')].map((el) => el.getBoundingClientRect());
    let at = boxes.findIndex((b) => press.y < b.top || (press.y <= b.bottom && press.x < b.left + b.width / 2));
    if (at < 0) at = boxes.length;
    // The line goes at the edge of the photo on whose side the pointer is.
    const next = boxes[at], prev = boxes[at - 1];
    const byNext = next && (!prev || press.y >= next.top || press.y > prev.bottom);
    const edge = byNext ? { x: next.left, top: next.top, h: next.height } : prev ? { x: prev.right, top: prev.top, h: prev.height } : { x: best.r.left + best.r.width / 2, top: best.r.top, h: best.r.height };
    return { to, at, edge };
  };
  const show = () => {
    move.ghost.style.transform = `translate(${press.x + 10}px, ${press.y + 10}px)`;
    const hit = target();
    move.to = hit?.to; move.at = hit?.at;
    move.line.hidden = !hit;
    if (hit) move.line.style.cssText = `left:${hit.edge.x - 2}px; top:${hit.edge.top}px; height:${hit.edge.h}px; width:${hit.edge.w || 4}px`;
  };
  const begin = () => {
    const { el } = press;
    const line = d.createElement('div');
    line.className = 'ed-drop';
    const ghost = press.t ? tileGhost(el) : d.createElement('div');
    if (!press.t) ghost.textContent = press.row.tiles ? `Photo row (${press.row.tiles.length})` : `${el.textContent.trim().slice(0, 40) || 'Empty text'}`;
    ghost.className = press.t ? 'ed-ghost' : 'ed-ghost ed-ghost-row';
    d.body.append(ghost, line);
    move = { ghost, line };
    gesture = true;                       // other people's changes wait until the drop
    S.repos = false;
    el.classList.add('ed-moving');
    d.documentElement.classList.add('ed-dragging');
    show();
    const step = () => {                  // near the top or bottom edge the letter scrolls along
      if (!move) return;
      const edge = 70, over = press.y < edge ? press.y - edge : Math.max(0, press.y - (view.innerHeight - edge));
      if (over) { view.scrollBy(0, clamp(over / 4, -18, 18)); show(); }
      view.requestAnimationFrame(step);
    };
    view.requestAnimationFrame(step);
  };
  // A small copy of the photo, as its frame shows it.
  const tileGhost = (el) => {
    const media = el.querySelector('img, video');
    const box = el.getBoundingClientRect();
    const ghost = d.createElement('canvas');
    const scale = Math.min(1, 130 / box.width);
    ghost.width = Math.round(box.width * scale); ghost.height = Math.round(box.height * scale);
    try {
      const w = media.naturalWidth || media.videoWidth, ht = media.naturalHeight || media.videoHeight;
      const fit = Math.max(ghost.width / w, ghost.height / ht);
      ghost.getContext('2d').drawImage(media, (ghost.width - w * fit) / 2, (ghost.height - ht * fit) / 2, w * fit, ht * fit);
    } catch { /* not loaded yet: a plain box */ }
    return ghost;
  };
  const end = (drop) => {
    if (!press) return;
    clearTimeout(press.timer);
    const { row, t, el } = press, done = move;
    press = null; move = null;
    if (!done) return;
    done.ghost.remove(); done.line.remove();
    el.classList.remove('ed-moving');
    d.documentElement.classList.remove('ed-dragging');
    gesture = false;
    swallow = true;
    setTimeout(() => { swallow = false; }, 350);
    if (drop && !t && blockById(row.id) === row) dropBlock(row, done.at);
    else if (drop && t && done.to && blockById(row.id) === row && row.tiles.includes(t)) dropTile(row, t, done.to, done.at);
    mark();
  };

  // The grip: beside the row under the mouse, else beside the selected one.
  const grip = d.createElement('div');
  grip.id = 'ed-grip';
  grip.textContent = '⠿';
  grip.title = 'Drag to move this row';
  grip.hidden = true;
  d.body.append(grip);
  let over = null;
  const roomy = () => d.getElementById('content').getBoundingClientRect().left >= 34;
  placeGrip = () => {
    // Without a margin the grip sits above the row, and the way there leads over other rows: only the selected one has it.
    const id = (roomy() && over && blockById(over) ? over : null) || S.sel.block;
    const el = id && d.querySelector(`[data-block="${id}"]`);
    grip.hidden = !el;
    if (!el) return;
    grip.dataset.for = id;
    const r = el.getBoundingClientRect(), beside = roomy();
    grip.style.left = `${view.scrollX + (beside ? r.left - 32 : 2)}px`;
    grip.style.top = `${view.scrollY + Math.max(2 - view.scrollY, beside ? r.top + Math.min(0, (r.height - 28) / 2) : r.top - 30)}px`;
  };
  d.addEventListener('pointerover', (e) => {
    if (e.pointerType !== 'mouse' || move) return;
    const id = e.target.closest?.('[data-block]')?.dataset.block;
    if (id && id !== over) { over = id; placeGrip(); }
  });
  grip.addEventListener('click', (e) => { e.stopPropagation(); select(grip.dataset.for); });

  d.addEventListener('pointerdown', (e) => {
    if (press) { end(false); if (!e.isPrimary) return; }   // a second finger: not a move
    if (e.target === grip && e.button === 0) {
      const b = blockById(grip.dataset.for);
      if (!b) return;
      e.preventDefault();
      press = { id: e.pointerId, touch: false, x: e.clientX, y: e.clientY, x0: e.clientX, y0: e.clientY, el: d.querySelector(`[data-block="${b.id}"]`), row: b };
      return;
    }
    const tileEl = e.target.closest?.('[data-tile]');
    if (!tileEl || e.button !== 0 || (S.repos && tileEl.dataset.tile === S.sel.tile)) return;
    const row = blockById(tileEl.closest('[data-block]').dataset.block), t = row?.tiles?.find((x) => x.id === tileEl.dataset.tile);
    if (!t) return;
    press = { id: e.pointerId, touch: e.pointerType !== 'mouse', x: e.clientX, y: e.clientY, x0: e.clientX, y0: e.clientY, el: tileEl, row, t };
    if (press.touch) press.timer = setTimeout(() => { navigator.vibrate?.(15); begin(); }, 350);
  });
  d.addEventListener('pointermove', (e) => {
    if (!press || e.pointerId !== press.id) return;
    press.x = e.clientX; press.y = e.clientY;
    if (move) return show();
    if (Math.hypot(press.x - press.x0, press.y - press.y0) < 7) return;
    if (press.touch) return end(false);   // moved before the hold was over: a swipe
    (press.t ? press.el : grip).setPointerCapture(e.pointerId);
    begin();
  });
  d.addEventListener('pointerup', (e) => { if (press && e.pointerId === press.id) end(true); });
  d.addEventListener('pointercancel', () => end(false));
  for (const where of [d, document]) where.addEventListener('keydown', (e) => { if (e.key === 'Escape' && move) end(false); });
  d.addEventListener('touchmove', (e) => { if (move) e.preventDefault(); }, { passive: false });
  // Holding a finger on a picture would otherwise bring up the browser's own menu.
  d.addEventListener('contextmenu', (e) => { if (move || (press?.touch && e.target.closest?.('[data-tile]'))) e.preventDefault(); });
  d.addEventListener('click', (e) => { if (swallow) { swallow = false; e.preventDefault(); e.stopImmediatePropagation(); } }, true);
}

function wireFrame() {
  const d = doc();
  for (const type of ['keydown', 'pointerdown', 'input', 'wheel', 'touchmove']) for (const where of [d, document]) where.addEventListener(type, () => { lastTouch = Date.now(); }, { passive: true, capture: true });
  // Phone keyboards do not say which key was pressed, only what it is about to do.
  d.addEventListener('beforeinput', (e) => {
    if (/^delete(Content|Word)Backward$/.test(e.inputType) && deleteBackward(e.target.closest?.('p[data-block]'))) e.preventDefault();
  });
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
  d.addEventListener('selectionchange', announce);
  new ResizeObserver(placeOthers).observe(d.getElementById('content'));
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
    } else if ((e.key === 'Backspace' || e.key === 'Delete') && deleteBackward(p, e.key === 'Delete')) e.preventDefault();
  });

  wireTileDrag(d);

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
    gesture = true;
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
    gesture = false;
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

// True while a finger or the mouse is dragging a photo in Reframe: other people's changes wait.
let gesture = false;
// Puts the grip that moves a whole row beside the row it belongs to; set once the canvas is there.
let placeGrip = () => {};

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
  const tile = { id: uid(), cls: row.tiles.find((t) => t.cls !== 'col45')?.cls || classFor(before + 1), src: path, href: path, pos: '', zoom: 1, alt: '', ph: '' };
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
// Take a photo out of one row and put it into another, at a place; both rows get the width that fits.
function hop(row, t, other, at) {
  const a = row.tiles.length, b = other.tiles.length;
  row.tiles.splice(row.tiles.indexOf(t), 1);
  other.tiles.splice(at, 0, t);
  if (t.cls !== 'col45') t.cls = other.tiles.find((x) => x !== t && x.cls !== 'col45')?.cls || classFor(b + 1);
  refit(row, a);
  refit(other, b);
  S.sel = { block: other.id, tile: t.id };
}
// Put a whole block (a photo row, a paragraph) before the at-th block, counted with it still in place.
function dropBlock(b, at) {
  const i = blockIndex(b.id);
  if (i < 0 || at === i || at === i + 1) return;
  snapshot();
  S.model.blocks.splice(i, 1);
  S.model.blocks.splice(at > i ? at - 1 : at, 0, b);
  S.sel = { block: b.id, tile: null };
  changed();
}
// Put a photo where it was dropped: before the at-th photo of a row, counted with the photo still in place.
function dropTile(row, t, other, at) {
  const i = row.tiles.indexOf(t);
  if (row === other && (at === i || at === i + 1)) return;
  snapshot();
  if (row === other) {
    row.tiles.splice(i, 1);
    row.tiles.splice(at > i ? at - 1 : at, 0, t);
    S.sel = { block: row.id, tile: t.id };
  } else {
    hop(row, t, other, at);
    if (!row.tiles.length) S.model.blocks.splice(blockIndex(row.id), 1);   // its last photo left
  }
  changed();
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
    hop(row, t, other, delta < 0 ? other.tiles.length : 0);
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
  let original = null;
  try { original = source ? await videoFor(source) : null; } catch (err) { if (source.kind === 'video') return toast(err.message, 'error'); }
  const isClip = /\.(gif|webm|mp4)$/i.test(path);
  const ext = path.split('.').pop().toLowerCase();
  const name = path.split('/').pop().replace(/\.[^.]+$/, '');
  // A file already on the site keeps its name; in a shared folder nothing is on the site until it is pushed.
  const nameLocked = !shared() && S.published.has(path);
  let out;
  try {
    if (original && source.kind === 'video') out = await editVideo({ blob: original, name, params: meta.params, nameLocked, cut: cutOnLaptop(source) });
    else if (isClip) return toast(shared() ? 'The video this clip came from has not reached the laptop yet. Try again in a moment, or add the video again.' : 'The video this clip came from is not on this device. Add the video again to cut a new clip.', 'error');
    else if (original) out = await editImage({ blob: original, name, params: meta.params, nameLocked });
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
    S.fresh.delete(path);
    retarget(path, target);
    setMeta(path, null);
  }
  setBlob(target, out.blob);
  placeholderTried.delete(target);
  S.model.blocks.forEach((b) => (b.tiles || []).forEach((t) => { if (t.src === target) t.ph = ''; }));   // made again for the new picture
  setMeta(target, original ? { sourceId: source.id, params: out.params } : { params: {} });
  changed();
}

// Every picture placed in the letter gets a tiny blurred stand-in, written into the page, that shows
// until the picture itself has loaded. They are made here, in the background, once a letter is being
// changed; a letter that is only looked at is left as it is.
const placeholderTried = new Set();
let fillingPlaceholders = false;
async function fillPlaceholders() {
  if (fillingPlaceholders) return;
  fillingPlaceholders = true;
  try {
    for (;;) {
      const path = S.path;
      const src = [...usedPaths()].find((p) => !placeholderTried.has(p) && S.model.blocks.some((b) => (b.tiles || []).some((t) => t.src === p && !t.ph)));
      if (!src) break;
      let ph = '';
      try { ph = await placeholder(await blobFor(src), isVideoPath(src)); } catch { /* kept somewhere else, or not a picture this browser can read */ }
      if (!ph) placeholderTried.add(src);   // not asked again; one that worked is, if Undo takes it away
      if (!ph || S.path !== path) continue;
      let set = false;
      S.model.blocks.forEach((b) => (b.tiles || []).forEach((t) => { if (t.src === src && !t.ph) { t.ph = ph; set = true; } }));
      if (set) { S.dirty = true; S.rev++; kick(600); clearTimeout(changed.timer); changed.timer = setTimeout(saveDraft, 400); status(); }
    }
  } finally { fillingPlaceholders = false; }
}

// Point every place in the letter that shows one picture at another file.
function retarget(from, to) {
  S.model.blocks.forEach((b) => (b.tiles || []).forEach((t) => { if (t.src === from) { if (t.href === t.src) t.href = to; t.src = to; } }));
}

// The original of a picture or a video: from this device when it is here, otherwise from the laptop.
// A video on the laptop is played from there, not fetched whole.
async function sourceMedia(source) {
  if (source.blob) return source.blob;
  if (!shared()) throw new Error('The original is not on this device.');
  const url = S.store.sourceUrl(S.year, source.id);
  if (source.kind === 'video') return url;
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) throw new Error('The original could not be fetched from the laptop.');
  return res.blob();
}

const arrived = (source) => Boolean(source.sent || S.sources.get(source.id)?.sent);
// Wait until the laptop has the original.
async function arrival(source, otherwise) {
  for (const until = Date.now() + 180000; !arrived(source);) {
    if (Date.now() > until || !S.sources.has(source.id)) throw new Error(otherwise);
    await sleep(300);
  }
}
// Clips are cut on the laptop when there is one: the same H.264 file whichever browser asks.
const cutOnLaptop = (source) => (!shared() ? null : async (how) => {
  await arrival(source, 'The video has not reached the laptop yet. Try again when the header says Saved.');
  return S.store.cutClip(S.year, source.id, how);
});

// The same, in a form this browser can really show. A phone's HEVC or HDR video plays as black in many
// browsers; the laptop then converts it (once, with ffmpeg) and that copy is used instead.
async function videoFor(source, quietly = false) {
  const media = await sourceMedia(source);
  if (source.kind !== 'video') return media;
  // With a laptop to convert it, an HEVC video is never read directly, even if this browser seems able to.
  source.readable ??= !(shared() && await isHevc(media)) && await playable(media);
  if (source.readable) return media;
  const cannot = 'This browser cannot read the picture of this video';
  if (!shared()) throw new Error(`${cannot}. Cut the clip in the browser of the phone that took it.`);
  if (!arrived(source)) {
    const later = `${cannot}. The laptop can convert it once it has arrived there: try again when the header says Saved.`;
    if (quietly) throw new Error(later);
    toast('This browser cannot read this video as it is. The laptop converts it as soon as it has arrived there.');
    await arrival(source, later);
  }
  if (!quietly) toast('This browser cannot read this video as it is. The laptop is converting it; a long video takes a minute.');
  const url = S.store.proxyUrl(S.year, source.id);
  const res = await fetch(url, { method: 'HEAD', cache: 'no-store' });
  if (!res.ok) throw new Error(`${cannot}, and the laptop could not convert it (it needs ffmpeg: editor/setup.sh --test installs it).`);
  return url;
}

let clipping = false;   // one clip sheet at a time, also while a video is still being made ready
async function clipSource(source) {
  if (clipping) { toast('A video is already being opened.'); return null; }
  clipping = true;
  let out;
  try {
    out = await editVideo({ blob: await videoFor(source), name: slug(source.name), params: {}, cut: cutOnLaptop(source) });
  } catch (err) { toast(err.message, 'error'); return null; } finally { clipping = false; }
  if (!out) return null;
  const path = freePath(out.name, out.ext);
  setBlob(path, out.blob);
  setMeta(path, { sourceId: source.id, params: out.params });
  changed();
  return path;
}

function deleteAsset(path) {
  const meta = S.meta[path];
  const source = meta?.sourceId && S.sources.get(meta.sourceId);
  if (source) forgetSource(source);
  setMeta(path, null);
  S.fresh.delete(path);
  S.pending.delete(path);
  idb.del(`out:${draftKey()}:${path}`);
  if (S.published.has(path)) S.deletes.add(path);
  changed();
}
function forgetSource(source) {
  source.poster?.then((poster) => poster?.blob && URL.revokeObjectURL(poster.url));
  S.sources.delete(source.id);
  idb.del(`src:${source.id}`);
  if (shared() && source.sent) S.store.removeSource(S.year, source.id).catch((err) => toast(err.message, 'error'));
}
function deleteSource(source) {
  forgetSource(source);
  changed();
}

// Bring in photos and videos. Photos are made page-ready at once; videos wait in the tray to be clipped.
async function importFiles(files, place) {
  const added = [];
  let n = 0;
  for (const file of files) {
    status(`Preparing ${++n} of ${files.length}…`);
    const source = { id: uid(), kind: kindOf(file, file.name), name: file.name || 'photo', blob: file, taken: file.lastModified || null };
    try {
      if (source.kind === 'image') {
        const out = await bakeImage(file);
        const path = freePath(slug(source.name), 'jpg');
        S.sources.set(source.id, source);
        idb.set(`src:${source.id}`, file);
        setBlob(path, out.blob);
        setMeta(path, { sourceId: source.id, params: {} });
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
  sendSources();
  return added;
}

// The still shown for a video waiting in the tray, made once for each video. Null when it cannot be made.
// They are made one at a time: a phone cannot hold many long videos open at once.
let posterQueue = Promise.resolve();
function posterFor(source) {
  // Someone else's video: the still they made is on the laptop, and the video need not be fetched for it.
  if (!source.blob && source.hasPoster) source.poster ??= Promise.resolve({ url: S.store.posterUrl(S.year, source.id), duration: source.seconds || 0 });
  source.poster ??= (posterQueue = posterQueue.then(async () => videoPoster(await videoFor(source, true))).then(
    ({ blob, duration }) => ({ url: URL.createObjectURL(blob), duration, blob }),
    () => null));
  return source.poster;
}
const fmtLength = (seconds) => { const s = Math.round(seconds); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

function trayItems() {
  const used = usedPaths();
  const made = new Set(Object.entries(S.meta).filter(([p]) => S.pending.has(p) || (S.published.has(p) && !S.deletes.has(p))).map(([, m]) => m.sourceId));
  // Everything that can go in the letter, oldest first by when it was taken. What is already used
  // stays in the list, marked: a video that has been clipped can be clipped again.
  const taken = (path) => S.sources.get(S.meta[path]?.sourceId)?.taken ?? null;
  const items = [...S.sources.values()].filter((s) => s.kind === 'video').map((source) => ({ source, video: true, used: made.has(source.id), taken: source.taken ?? null, name: source.name }));
  for (const path of new Set([...S.pending.keys(), ...S.published.keys()])) {
    if (S.deletes.has(path) || !/\.(jpe?g|png|gif|webp|webm|mp4)$/i.test(path)) continue;
    items.push({ path, video: /\.(gif|webm|mp4)$/i.test(path), used: used.has(path), taken: taken(path), name: path.split('/').pop() });
  }
  return items.sort((a, b) => (a.taken ?? Infinity) - (b.taken ?? Infinity) || Boolean(a.path) - Boolean(b.path) || a.name.localeCompare(b.name));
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
    items = [h('span.ctx', {}, 'Add'), ...adds, h('span.hint', {}, 'or tap anything in the letter · drag photos and ⠿ to move them')];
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
  const opened = sheet('Photos and clips', (close) => {
    const grid = h('div.trays');
    const where = h('p.hint');
    const day = (taken) => (taken ? new Date(taken).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) : '');
    const draw = () => {
      const row = selBlock()?.type === 'row';
      where.textContent = row ? 'Tap a photo to add it to the selected row.' : 'Tap a photo to add it in a new row.';
      const items = trayItems();
      const tile = (item) => {
        const mark = item.used ? h('span.used', { title: item.source ? 'A clip has been cut from this video' : 'Already in the letter' }, item.source ? '✓ clipped' : '✓ in letter') : null;
        if (item.source) {
          // A still from the video once it is ready; the film icon stays if this browser cannot play it.
          const still = h('span.still', {}, '🎞');
          posterFor(item.source).then((poster) => {
            if (poster) still.replaceChildren(h('img', { alt: '', src: poster.url }), h('b', {}, `▶ ${fmtLength(poster.duration)}`));
          });
          return h(`div.tray-item.video${item.used ? '.used' : ''}`, {},
            h('button.thumb', { type: 'button', title: item.source.name, onclick: async () => { const path = await clipSource(item.source); if (path) { placeAsset(path); draw(); } } },
              still, h('small', {}, [day(item.taken), item.source.name].filter(Boolean).join(' · ')), h('em', {}, item.used ? 'Tap to clip again' : 'Tap to clip')),
            mark,
            item.used ? null : h('button.mini.del', { type: 'button', 'aria-label': `Delete ${item.source.name}`, onclick: () => { deleteSource(item.source); draw(); } }, '✕'));
        }
        const name = item.path.split('/').pop();
        const img = isVideoPath(item.path) ? h('video', { muted: true, loop: true, autoplay: true, playsInline: true, 'aria-label': name }) : h('img', { alt: name, loading: 'lazy' });
        const waiting = S.pending.get(item.path);
        const fallback = S.store.fallbackUrl?.(item.path);
        if (fallback) img.addEventListener('error', () => { if (img.src !== fallback) img.src = fallback; }, { once: true });
        img.src = urlFor(item.path);
        const size = waiting ? waiting.size : shared() ? S.published.get(item.path) : 0;
        return h(`div.tray-item${item.used ? '.used' : ''}`, {},
          h('button.thumb', { type: 'button', title: name, onclick: () => { placeAsset(item.path); draw(); } }, img, h('small', {}, [day(item.taken), name, size ? fmtBytes(size) : ''].filter(Boolean).join(' · '))),
          mark,
          h('button.mini.edit', { type: 'button', 'aria-label': `Edit ${name}`, onclick: async () => { await editAsset(item.path); draw(); } }, '✎'),
          item.used ? null : h('button.mini.del', { type: 'button', 'aria-label': `Delete ${name}`, onclick: () => { if (!S.published.has(item.path) || confirm(`Delete ${name} from the site?`)) { deleteAsset(item.path); draw(); } } }, '✕'));
      };
      // Two sections, each oldest first: photos, then videos with the clips cut from them.
      const photos = items.filter((i) => !i.video), videos = items.filter((i) => i.video);
      const section = (title, list) => (list.length ? [h('h3', {}, `${title} (${list.length})`), h('div.tray', {}, ...list.map(tile))] : []);
      grid.replaceChildren(...section('Photos', photos), ...section('Videos and clips', videos));
      if (!items.length) grid.append(h('p.empty', {}, 'Nothing here yet. Add photos or videos, crop them here, then tap to place them in the letter.'));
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
    trayDraw = draw;
    return [
      h('div.actions.start', {},
        h('button.primary', { type: 'button', onclick: () => picker.click() }, '+ From this device'),
        h('button', { type: 'button', onclick: async () => { await openGooglePhotos(); draw(); } }, 'Google Photos'),
        picker),
      where, grid,
      h('div.actions', {}, h('button', { type: 'button', onclick: () => close() }, 'Done')),
    ];
  }, { wide: true });
  return opened.finally(() => { trayDraw = null; });
}
let trayDraw = null;   // redraws the open tray when someone else adds or removes a picture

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
    h('p', {}, 'The letter and its pictures are in the folder on the laptop. To put them on the site, run these in that folder:'),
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
    local ? h('p', {}, 'Running from a copy of the site on a laptop. Everything is saved into that folder as you go, and everyone who has this page open from the same laptop works on the same letter and sees each change at once. Nothing reaches the site until the letter is committed and pushed by hand (⋯ → Publish shows the commands). No GitHub token is needed here.') : [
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
    const listed = h('input', { type: 'checkbox', checked: S.listed, onchange: () => { S.listed = listed.checked; S.listedDirty = true; changed(false); } });
    const kept = shared() ? 0 : [...S.sources.values()].reduce((n, s) => n + s.blob.size, 0);
    const item = (label, fn, help) => h('button.menu-item', { type: 'button', onclick: () => { close(); fn(); } }, h('span', {}, label), help ? h('small', {}, help) : null);
    return [
      h('label.check.menu-item', {}, listed, h('span', {}, ` Link the ${S.year} letter from the home page`), h('small', {}, shared() ? 'Leave off until the letter is ready.' : 'Leave off until the letter is ready. Takes effect on Save.')),
      h('a.menu-item', { href: `${siteRoot}${S.path}`, target: '_blank', rel: 'noopener' }, h('span', {}, 'Open the page as visitors see it ↗'), h('small', {}, 'Shows the last saved version.')),
      h('label.menu-item', {}, h('span', {}, 'Colours of the editor'),
        h('select', { name: 'theme', onchange: (e) => window.letterTheme.set(e.target.value) },
          [['auto', 'Same as this device'], ['light', 'Light'], ['dark', 'Dark']].map(([value, label]) => h('option', { value, selected: value === window.letterTheme.choice }, label))),
        h('small', {}, 'Only on this device. Visitors always see the letter on white.')),
      item('Undo', undo, 'Steps back through moves, deletions and placements.'),
      shared() ? null : item('Discard unsaved changes', async () => {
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
      shared() ? item(`Your name here: ${myName()}`, () => {
        const name = prompt('The name the others see next to where you are working:', myName());
        if (name === null) return;
        if (name.trim()) localStorage.setItem('letter-editor:name', name.trim().slice(0, 30)); else localStorage.removeItem('letter-editor:name');
        announce();
      }, 'Shown to everyone else editing this letter.') : null,
      S.store.kind === 'local' ? item('Publish', openPublish, 'The git commands that put the saved letter on the site.') : null,
      item('Settings', async () => { if ((await openSettings()) && S.store.kind === 'github') loadLetters(S.path); }, S.store.label),
    ];
  });
}

// ---------------------------------------------------------------- the shared folder
//
// When the editor runs from a laptop (editor/serve.js), the folder there is the one copy everyone
// works on. Each change is sent to it as it is made, pictures first, and every other browser that
// has the editor open is told and redraws. What has not arrived yet stays in this browser (and in
// its storage, so a reload or a dropped connection loses nothing) and is sent again until it lands.

const sync = { timer: null, due: 0, running: false, again: false, pull: false, error: '', sending: '' };

// Is anything of the letter itself still to reach the folder? (Originals travel separately.)
const unsent = () => S.dirty || S.pending.size > 0 || S.deletes.size > 0 || S.metaDirty.size > 0 || S.listedDirty;
const originalsWaiting = () => [...S.sources.values()].filter((x) => x.blob && !x.sent).length;

function sharedState() {
  if (!S.path) return '';
  if (sync.error) return `Not saved yet: ${sync.error} Trying again…`;
  if (sync.sending) return sync.sending;
  if (unsent()) return 'Saving…';
  const originals = originalsWaiting();
  return originals ? `Saved · sending ${originals} original${originals === 1 ? '' : 's'}` : 'Saved';
}

// Ask for a save soon. Typing asks many times; one save every little while is enough.
function kick(delay = 0) {
  if (!shared() || !S.path) return;
  const due = performance.now() + delay;
  if (sync.timer && sync.due <= due) return;
  clearTimeout(sync.timer);
  sync.due = due;
  sync.timer = setTimeout(pump, delay);
}

async function pump() {
  sync.timer = null;
  if (sync.running) { sync.again = true; return; }
  sync.running = true;
  const path = S.path;
  try {
    do {
      sync.again = false;
      await pass(path);
    } while (sync.again && S.path === path);
    sync.error = '';
  } catch (err) {
    sync.error = err.message;
    kick(4000);
  } finally {
    sync.running = false;
    sync.sending = '';
    saveDraft();
    status();
    refreshGit();
  }
}

// Wait until nothing is on its way (used before leaving a letter).
async function quiet() {
  if (sync.timer) { clearTimeout(sync.timer); sync.timer = null; if (!sync.error) await pump(); }
  while (sync.running) await sleep(50);
  saveDraft();
}

// One round: send what is waiting, in the order other people need it.
async function pass(path) {
  const store = S.store, year = S.year;
  const here = () => S.path === path;
  if (sync.pull) { sync.pull = false; await pullPage(); if (!here()) return; }

  // Pictures first, so they are there when the page that shows them arrives.
  const total = S.pending.size;
  let n = 0;
  for (const [p, blob] of [...S.pending]) {
    if (S.pending.get(p) !== blob) continue;                 // replaced or dropped since
    sync.sending = `Sending ${++n} of ${total}…`;
    status();
    try {
      await store.write(p, blob, S.fresh.has(p) ? null : undefined);
    } catch (err) {
      if (!err.conflict) throw err;
      takeAnotherName(p);                                    // someone added a file of that name at the same moment
      sync.again = true;
      continue;
    }
    if (!here()) return;
    S.fresh.delete(p);
    S.published.set(p, blob.size);
    if (S.pending.get(p) === blob) { S.pending.delete(p); idb.del(`out:${draftKey()}:${p}`); } else sync.again = true;
  }
  sync.sending = '';

  for (const p of [...S.metaDirty]) {
    if (S.pending.has(p)) continue;
    await store.putMeta(year, p, S.meta[p] || null);
    if (!here()) return;
    S.metaDirty.delete(p);
  }
  for (const p of [...S.deletes]) {
    if (!S.pending.has(p)) { await store.remove(p); if (!here()) return; S.published.delete(p); dropUrl(p); }
    S.deletes.delete(p);
  }

  // The page. Refused when someone else saved since this browser last looked: take theirs in, then try again.
  if (S.dirty) {
    const rev = S.rev, blocks = S.model.blocks.slice(), base = baseOf(blocks);
    try {
      const out = await store.write(path, generateLetter({ ...S.model, blocks }), S.baseVersion);
      if (!here()) return;
      S.baseVersion = out.version;
      S.base = base;
      if (S.rev === rev) S.dirty = false; else sync.again = true;
    } catch (err) {
      if (!err.conflict) throw err;
      await pullPage();
      sync.again = true;
    }
  }
  if (S.listedDirty && here()) {
    const index = await store.readText('index.html');
    const next = index ? setIndexLink(index.text, year, S.listed) : null;
    try {
      if (next && next !== index.text) await store.write('index.html', next, index.version);
      S.listedDirty = false;
    } catch (err) { if (!err.conflict) throw err; sync.again = true; }
  }
}

// Two people added a picture under one name at the same moment: this one takes the next free name.
function takeAnotherName(path) {
  const blob = S.pending.get(path);
  if (!S.published.has(path)) S.published.set(path, 0);     // its real size arrives with the news of it
  const [, name, ext] = /([^/]+)\.([^.]+)$/.exec(path);
  const target = freePath(name, ext);
  S.pending.delete(path);
  S.fresh.delete(path);
  idb.del(`out:${draftKey()}:${path}`);
  dropUrl(path);
  const meta = S.meta[path];
  delete S.meta[path];
  S.metaDirty.delete(path);
  setBlob(target, blob);
  if (meta) setMeta(target, meta);
  if (usedPaths().has(path)) { retarget(path, target); changed(); }
}

const sameBase = (a, b) => a.length === b.length && a.every((x, i) => x.key === b[i].key);

// Someone else saved the letter: take their version in, keeping what this browser has changed since.
async function pullPage() {
  while (gesture) await sleep(100);
  const remote = await S.store.readText(S.path);
  if (!remote || remote.version === S.baseVersion) return;
  const theirs = parseLetter(remote.text).blocks;
  const before = baseOf(S.model.blocks);
  // Without a starting point to compare against (a draft from before folders were shared), this browser's version stands.
  if (!S.dirty || S.base) S.model.blocks = mergeBlocks(S.base || before, S.model.blocks, theirs);
  S.baseVersion = remote.version;
  S.base = baseOf(theirs);
  const after = baseOf(S.model.blocks);
  S.dirty = !sameBase(after, S.base);
  if (sameBase(before, after)) return;
  S.rev++;
  S.undo = [];                                               // Undo must not take back someone else's work
  if (S.sel.block && !blockById(S.sel.block)) S.sel = { block: null, tile: null };
  else if (S.sel.tile && !selTile()) S.sel.tile = null;
  render(true);
  status();
}

// What the laptop knows beyond the files: how each picture was made, and which originals it keeps.
const fromLaptop = ({ poster, ...source }) => ({ ...source, hasPoster: Boolean(poster), sent: true });
function takeWork(work) {
  if (!work) return false;
  const before = JSON.stringify([S.meta, [...S.sources.keys()], [...S.sources.values()].map((x) => x.hasPoster)]);
  for (const [path, entry] of Object.entries(work.meta)) if (!S.metaDirty.has(path)) S.meta[path] = entry;
  for (const path of Object.keys(S.meta)) if (!(path in work.meta) && !S.metaDirty.has(path)) delete S.meta[path];
  const known = new Set(work.sources.map((x) => x.id));
  for (const source of work.sources) {
    const mine = S.sources.get(source.id);
    S.sources.set(source.id, { ...mine, ...fromLaptop(source), blob: mine?.blob, poster: mine?.poster });
  }
  for (const [id, source] of S.sources) if (!known.has(id) && source.sent) S.sources.delete(id);
  return before !== JSON.stringify([S.meta, [...S.sources.keys()], [...S.sources.values()].map((x) => x.hasPoster)]);
}

// What this browser still held when it was last closed or lost the laptop: queue it to be sent.
async function restoreShared(draft, pageExists) {
  let found = 0;
  for (const src of draft.sources || []) {
    const blob = await idb.get(`src:${src.id}`);
    if (blob) { S.sources.set(src.id, { ...S.sources.get(src.id), ...src, blob, sent: false }); found++; }
  }
  const dirtyMeta = draft.metaDirty || Object.keys(draft.meta || {}).filter((p) => !(p in S.meta));
  for (const p of dirtyMeta) { if (draft.meta?.[p]) S.meta[p] = draft.meta[p]; else delete S.meta[p]; S.metaDirty.add(p); }
  for (const p of draft.pending || []) {
    const blob = await idb.get(`out:${draftKey()}:${p}`);
    if (!blob) continue;
    S.pending.set(p, blob);
    if (draft.fresh ? draft.fresh.includes(p) : !S.published.has(p)) S.fresh.add(p);
    found++;
  }
  for (const p of draft.deletes || []) if (S.published.has(p)) S.deletes.add(p);
  if (draft.listedDirty ?? (draft.dirty && draft.listed !== S.listed)) { S.listed = draft.listed; S.listedDirty = true; }
  if (draft.dirty) {
    S.model.blocks = pageExists && draft.base ? mergeBlocks(draft.base, draft.blocks, S.model.blocks) : draft.blocks;
    S.dirty = !S.base || !sameBase(baseOf(S.model.blocks), S.base);
    if (S.dirty) found++;
  }
  if (found) toast('Work that had not reached the laptop is being sent now.');
}

// Originals go one at a time, apart from everything else: a long video must not hold up the letter.
let sendingSources = false;
async function sendSources() {
  if (sendingSources || !shared()) return;
  sendingSources = true;
  try {
    for (;;) {
      const year = S.year;
      const next = [...S.sources.values()].find((x) => x.blob && !x.sent && !x.failed);
      if (!next) break;
      try {
        const kept = await S.store.putSource(year, next);
        if (kept.source && kept.source.taken !== undefined) next.taken = kept.source.taken;   // the laptop reads the real date
        next.sent = true;
        idb.del(`src:${next.id}`);
        if (next.kind === 'video') {
          const poster = await posterFor(next);
          if (poster?.blob) await S.store.putPoster(year, next.id, poster.blob, poster.duration).catch(() => {});
        }
      } catch {
        next.failed = true;
        setTimeout(() => { next.failed = false; sendSources(); }, 8000);
      }
      saveDraft();
      status();
    }
  } finally {
    sendingSources = false;
    status();
  }
}

// Redraw after news from someone else; a burst of it (a hundred photos arriving) redraws once.
let freshenTimer = null, freshenCanvas = false;
function freshen(canvas) {
  freshenCanvas ||= canvas;
  freshenTimer ||= setTimeout(() => {
    freshenTimer = null;
    if (freshenCanvas && !gesture) render(true);
    freshenCanvas = false;
    status();
    trayDraw?.();
  }, 150);
}

function onShared(event) {
  if (!S.path) return;
  if (event.type === 'presence') {
    if (event.gone) others.delete(event.by); else others.set(event.by, event.at);
    return placeOthers();
  }
  if (event.type === 'file') {
    if (event.path === S.path) { if (!event.gone) { sync.pull = true; kick(); } return; }
    if (event.path === 'index.html') {
      if (!S.listedDirty) S.store.readText('index.html').then((index) => { if (index) S.listed = isListed(index.text, S.year); }).catch(() => {});
      return;
    }
    if (/^\d{4}letter\.html$/.test(event.path)) {
      if (!event.gone && !S.letters.includes(event.path)) { S.letters = [...S.letters, event.path].sort().reverse(); fillPicker(); }
      return;
    }
    if (!event.path.startsWith(`${S.picsDir}/`)) return;
    if (event.gone) { S.published.delete(event.path); S.store.versions.delete(event.path); }
    else { S.published.set(event.path, event.size); S.store.versions.set(event.path, event.version); }
    if (!S.pending.has(event.path)) dropUrl(event.path);
    freshen(usedPaths().has(event.path));
  } else if (event.type === 'meta' && event.year === S.year) {
    if (S.metaDirty.has(event.path)) return;
    if (event.entry) S.meta[event.path] = event.entry; else delete S.meta[event.path];
    freshen(false);
  } else if (event.type === 'source' && event.year === S.year) {
    if (event.gone) S.sources.delete(event.id);
    else {
      const mine = S.sources.get(event.source.id);
      const was = mine?.hasPoster;
      S.sources.set(event.source.id, { ...mine, ...fromLaptop(event.source), blob: mine?.blob, poster: mine?.blob || was === Boolean(event.source.poster) ? mine?.poster : undefined });
    }
    freshen(false);
  }
}

// Load an updated editor, but only while nobody is in the middle of something here; it is asked again
// every half minute. The letter and the place in it are the same afterwards.
let lastTouch = 0;
function loadAgain() {
  if (unsent() || originalsWaiting() || sync.running || gesture || document.querySelector('dialog[open]')) return false;
  if (document.visibilityState === 'visible' && Date.now() - lastTouch < 10000) return false;
  sessionStorage.setItem('letter-editor:scroll', JSON.stringify([S.path, frame.contentWindow.scrollY]));
  location.reload();
  return true;
}

// Read everything again: after the line to the laptop was down, and now and then in case files were
// changed there by hand (a git pull, say).
async function resync() {
  if (!S.path || !shared()) return;
  if (await S.store.outdated().catch(() => false) && loadAgain()) return;
  const path = S.path;
  try {
    const [pics, work] = await Promise.all([S.store.list(S.picsDir), S.store.work(S.year)]);
    if (S.path !== path) return;
    const now = new Map(pics.map((f) => [f.path, f.size]));
    let news = false;
    for (const p of S.published.keys()) if (!now.has(p)) { S.published.delete(p); S.store.versions.delete(p); if (!S.pending.has(p)) dropUrl(p); news = true; }
    for (const [p, size] of now) {
      if (S.published.get(p) === size) continue;
      if (!S.pending.has(p)) dropUrl(p);
      S.published.set(p, size);
      news = true;
    }
    if (takeWork(work)) news = true;
    sync.pull = true;
    kick();
    sendSources();
    if (news) freshen(true);
  } catch { /* the laptop is away; the next round tries again */ }
}

// ---------------------------------------------------------------- who else is here
//
// Each browser says which block (and which photo, and where in the text) it is working on; the
// others draw that as a coloured frame with a name, so two people do not work on the same spot.

const others = new Map();   // browser → { name, colour, letter, at, hash, tile, offset }
const hashOf = (text) => { let n = 5381; for (let i = 0; i < text.length; i++) n = ((n * 33) ^ text.charCodeAt(i)) >>> 0; return n.toString(36); };
const deviceName = () => {
  const ua = navigator.userAgent;
  return /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android phone' : /Mac/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows PC' : 'Laptop';
};
const myName = () => localStorage.getItem('letter-editor:name') || deviceName();

// Characters from the start of a paragraph to a point in it; a line break counts as one.
function caretOffset(root, node, offset) {
  let n = 0, done = false;
  const walk = (el) => {
    for (let i = 0; !done; i++) {
      if (el === node && i === offset) { done = true; return; }
      const child = el.childNodes[i];
      if (!child) return;
      if (child === node && child.nodeType === 3) { n += offset; done = true; return; }
      if (child.nodeType === 3) n += child.nodeValue.length;
      else if (child.nodeName === 'BR') n += 1;
      else walk(child);
    }
  };
  walk(root);
  return n;
}
// The other way: the place in a paragraph that many characters in, as [node, offset].
function caretPoint(root, target) {
  let n = 0, found = null;
  const walk = (el) => {
    for (let i = 0; i < el.childNodes.length && !found; i++) {
      const child = el.childNodes[i];
      if (child.nodeType === 3) {
        if (n + child.nodeValue.length >= target) { found = [child, target - n]; return; }
        n += child.nodeValue.length;
      } else if (child.nodeName === 'BR') {
        if (n >= target) { found = [el, i]; return; }
        n += 1;
      } else walk(child);
    }
  };
  walk(root);
  return found || [root, root.childNodes.length];
}

let announceTimer = null, announced = '';
function announce() {
  if (!shared() || !S.path) return;
  announceTimer ||= setTimeout(() => {
    announceTimer = null;
    const d = doc(), b = selBlock();
    const at = { name: myName(), letter: S.path, at: -1 };
    if (b) {
      at.at = blockIndex(b.id);
      at.hash = hashOf(blockKey(b));
      if (b.tiles && S.sel.tile) at.tile = b.tiles.findIndex((t) => t.id === S.sel.tile);
      const p = b.type === 'p' && d.querySelector(`[data-block="${b.id}"]`), sel = d.getSelection();
      if (p && d.activeElement === p && sel.rangeCount && p.contains(sel.focusNode)) at.offset = caretOffset(p, sel.focusNode, sel.focusOffset);
    }
    const text = JSON.stringify(at);
    if (text === announced) return;
    announced = text;
    S.store.announce(at);
  }, 120);
}

function placeOthers() {
  const d = doc(), layer = d?.getElementById('ed-others');
  if (!layer) return;
  placeGrip();
  const marks = [];
  const view = d.defaultView;
  for (const [by, who] of others) {
    if (who.letter !== S.path || who.at < 0) continue;
    // Their block, found by what it says (their copy and this one may differ by a block or two), else by position.
    const same = S.model.blocks.map((b, i) => [b, i]).filter(([b]) => hashOf(blockKey(b)) === who.hash).sort((x, y) => Math.abs(x[1] - who.at) - Math.abs(y[1] - who.at))[0];
    const block = same ? same[0] : S.model.blocks[who.at];
    let el = block && d.querySelector(`[data-block="${block.id}"]`);
    if (!el) continue;
    if (who.tile >= 0 && block.tiles?.[who.tile]) el = d.querySelector(`[data-tile="${block.tiles[who.tile].id}"]`) || el;
    const colour = `hsl(${parseInt(by, 36) % 360} 75% 42%)`;
    const box = el.getBoundingClientRect();
    const frameBox = h('div.ed-other', { style: `left:${box.left + view.scrollX - 4}px; top:${box.top + view.scrollY - 4}px; width:${box.width + 8}px; height:${box.height + 8}px; --who:${colour}` },
      h('span', {}, who.name || 'Someone'));
    marks.push(frameBox);
    if (who.offset != null && block.type === 'p') {
      try {
        const [node, offset] = caretPoint(el, who.offset);
        const range = d.createRange();
        range.setStart(node, offset);
        range.collapse(true);
        const spot = range.getClientRects()[0] || (node.nodeType === 1 && node.childNodes[offset]?.getBoundingClientRect?.()) || null;
        if (spot) marks.push(h('div.ed-other-caret', { style: `left:${spot.left + view.scrollX - 1}px; top:${spot.top + view.scrollY}px; height:${spot.height || 18}px; --who:${colour}` }));
      } catch { /* their text is longer than this copy's for a moment */ }
    }
  }
  layer.replaceChildren(...marks.map((m) => d.importNode(m, true)));
}

function listenShared() {
  let opened = false;
  S.store.listen(onShared, () => { announced = ''; announce(); if (opened) resync(); opened = true; });
  setInterval(() => { if (document.visibilityState === 'visible') resync(); }, 30000);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') resync(); });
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
window.letterEditor = { S, importFiles, placeAsset, save, render, pageWeight, blobFor, sync, unsent, others, filling: () => fillingPlaceholders };
