// node editor/test/browser.test.mjs [--browser firefox|chromium] [--phone] [--show] [--keep] [--shots DIR]
//
// Drives the editor in a real browser, from a throwaway copy of the site: types a letter,
// adds a sideways phone photo, edits it twice, clips videos into a GIF and a small video, saves, and
// checks the files that land in the folder. Nothing in this checkout is changed.
//
// Needs only Node, ffmpeg and the browser's own driver (geckodriver or chromedriver);
// editor/setup.sh --test installs them. --phone uses a phone-sized window; --show opens a window;
// --keep leaves the copy behind; --shots saves pictures of the editing sheets into a folder.

import { generateLetter, newLetter } from '../js/letter.js';
import { spawn, execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');
const args = process.argv.slice(2);
const browser = args.includes('--browser') ? args[args.indexOf('--browser') + 1] : 'firefox';
const show = args.includes('--show');
const phone = args.includes('--phone');
const shots = args.includes('--shots') ? path.resolve(args[args.indexOf('--shots') + 1]) : null;
const ELEMENT = 'element-6066-11e4-a52e-4f735466cecf';
const KEY = { enter: '\uE007', backspace: '\uE003', shift: '\uE008', home: '\uE011', end: '\uE010' };

// The copy lives inside the checkout: a browser installed as a snap cannot read /tmp.
const work = fs.mkdtempSync(path.join(here, 'work-'));
const site = path.join(work, 'site');
const children = [];
let failed = 0, checks = 0;

function check(ok, label, detail = '') {
  checks++;
  if (!ok) failed++;
  console.log(`${ok ? '  ok  ' : '  FAIL'} ${label}${!ok && detail ? `\n         ${detail}` : ''}`);
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
function onPath(...names) {
  for (const name of names) {
    for (const dir of (process.env.PATH || '').split(path.delimiter)) {
      if (dir && fs.existsSync(path.join(dir, name))) return path.join(dir, name);
    }
  }
  return null;
}
async function until(fn, label, ms = 20000) {
  const end = Date.now() + ms;
  let last;
  for (;;) {
    try { last = await fn(); if (last) return last; } catch (err) { last = err.message; }
    if (Date.now() > end) throw new Error(`Timed out waiting for: ${label} (last: ${JSON.stringify(last)})`);
    await sleep(150);
  }
}

// ---------------------------------------------------------------- the copy of the site, and test media

function copySite() {
  fs.mkdirSync(site);
  for (const name of fs.readdirSync(repo)) {
    if (/\.(html|css|txt)$/.test(name)) fs.copyFileSync(path.join(repo, name), path.join(site, name));
  }
  const copy = (from, to) => {
    fs.mkdirSync(to);
    for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
      if (entry.name.startsWith('work-') || entry.name === 'node_modules' || entry.name === '.work') continue;
      if (entry.isDirectory()) copy(path.join(from, entry.name), path.join(to, entry.name));
      else fs.copyFileSync(path.join(from, entry.name), path.join(to, entry.name));
    }
  };
  copy(path.join(repo, 'editor'), path.join(site, 'editor'));
  fs.rmSync(path.join(site, '2026pics'), { recursive: true, force: true });
  // The checks start from an empty 2026 letter, whatever the real one holds by now.
  fs.writeFileSync(path.join(site, '2026letter.html'), generateLetter(newLetter(2026)));
}

const ffmpeg = (...a) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...a]);
function probe(file) {
  const out = execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height,nb_read_frames', '-of', 'csv=p=0', file]).toString().trim();
  const [width, height, frames] = out.split(',').map(Number);
  return { width, height, frames };
}

// A 2000 × 1000 JPEG that says "turn me a quarter" and carries a location note, as a phone's would.
const SECRET = 'TEST-LOCATION-38.02N-122.54W';
function makeMedia() {
  const plain = path.join(work, 'plain.jpg');
  ffmpeg('-f', 'lavfi', '-i', 'testsrc=size=2000x1000:rate=1', '-frames:v', '1', plain);
  const jpg = fs.readFileSync(plain);
  const text = Buffer.from(`${SECRET}\0`);
  const tiff = Buffer.alloc(38 + text.length);
  tiff.write('MM\0*', 0, 'latin1'); tiff.writeUInt32BE(8, 4); tiff.writeUInt16BE(2, 8);
  tiff.writeUInt16BE(0x010e, 10); tiff.writeUInt16BE(2, 12); tiff.writeUInt32BE(text.length, 14); tiff.writeUInt32BE(38, 18);
  tiff.writeUInt16BE(0x0112, 22); tiff.writeUInt16BE(3, 24); tiff.writeUInt32BE(1, 26); tiff.writeUInt16BE(6, 30);
  text.copy(tiff, 38);
  const body = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
  const head = Buffer.alloc(4); head.writeUInt16BE(0xffe1, 0); head.writeUInt16BE(body.length + 2, 2);
  const at = jpg[3] === 0xe0 ? 4 + jpg.readUInt16BE(4) : 2;      // after the JFIF block when there is one
  const photo = path.join(work, 'IMG 2041 Beach.JPG');
  fs.writeFileSync(photo, Buffer.concat([jpg.subarray(0, at), head, body, jpg.subarray(at)]));

  const clips = {};
  const source = ['-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=30', '-t', '2'];
  for (const [ext, codec] of [['webm', ['-c:v', 'libvpx', '-b:v', '600k']], ['mp4', ['-c:v', 'libx264', '-pix_fmt', 'yuv420p']]]) {
    const file = path.join(work, `porch_${ext}.${ext}`);
    try { ffmpeg(...source, ...codec, file); clips[ext] = file; } catch { /* this ffmpeg lacks that encoder */ }
  }
  // A phone-style video many browsers cannot show: HEVC, 10 bit.
  let hevc = path.join(work, '20260704_120000.mp4');
  try { ffmpeg(...source, '-t', '1', '-c:v', 'libx265', '-x265-params', 'log-level=error', '-pix_fmt', 'yuv420p10le', '-tag:v', 'hvc1', hevc); } catch { hevc = null; }
  return { photo, clips, hevc };
}

// ---------------------------------------------------------------- servers

function startEditor(port) {
  const child = spawn(process.execPath, [path.join(site, 'editor', 'serve.js'), '--port', String(port)], { stdio: 'ignore' });
  children.push(child);
  return child;
}
// The site as GitHub Pages serves it: files only, no local saving.
function startPlain(port) {
  const types = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json' };
  const server = http.createServer((req, res) => {
    let rel = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (rel.endsWith('/')) rel += 'index.html';
    const full = path.join(site, rel);
    if (!full.startsWith(site) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) return res.writeHead(404).end();
    res.writeHead(200, { 'Content-Type': types[path.extname(full)] || 'application/octet-stream' }).end(fs.readFileSync(full));
  }).listen(port, '127.0.0.1');
  children.push({ kill: () => server.close() });
}

// ---------------------------------------------------------------- a small WebDriver client

let base, session;
async function wd(method, url, body) {
  const res = await fetch(`${base}${session && !url.startsWith('/session') && url !== '/status' ? `/session/${session}` : ''}${url}`, {
    method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json();
  if (data.value && data.value.error) throw new Error(`${data.value.error}: ${data.value.message}`);
  return data.value;
}
async function startBrowser() {
  const drivers = { firefox: ['geckodriver'], chromium: ['chromedriver', 'chromium.chromedriver'] }[browser];
  if (!drivers) throw new Error(`Unknown browser "${browser}". Use firefox or chromium.`);
  const driver = onPath(...drivers);
  if (!driver) throw new Error(`${drivers[0]} was not found. Run: editor/setup.sh --test`);
  const port = await freePort();
  // A snap's driver keeps its browser profile under TMPDIR, which must be somewhere the snap can read.
  const child = spawn(driver, browser === 'firefox' ? ['--port', String(port)] : [`--port=${port}`],
    { stdio: 'ignore', env: { ...process.env, TMPDIR: work } });
  children.push(child);
  base = `http://127.0.0.1:${port}`;
  await until(async () => (await (await fetch(`${base}/status`)).json()).value.ready, 'the browser driver to start');
  const options = browser === 'firefox'
    ? { browserName: 'firefox', 'moz:firefoxOptions': { args: show ? [] : ['-headless'] } }
    : { browserName: 'chrome', 'goog:chromeOptions': { args: [...(show ? [] : ['--headless=new']), `--window-size=${phone ? '400,820' : '1200,900'}`] } };
  const made = await wd('POST', '/session', { capabilities: { alwaysMatch: options } });
  session = made.sessionId;
  await wd('POST', '/timeouts', { script: 180000, implicit: 0 });
  await wd('POST', '/window/rect', phone ? { width: 400, height: 820 } : { width: 1200, height: 900 }).catch(() => {});
  return `${made.capabilities.browserName} ${made.capabilities.browserVersion}`;
}
const js = (script, ...a) => wd('POST', '/execute/sync', { script, args: a });
// body is the inside of an async function; its return value comes back.
async function jsAsync(body, ...a) {
  const out = await wd('POST', '/execute/async', {
    script: `const done = arguments[arguments.length - 1]; (async () => { ${body} })().then((v) => done({ v }), (e) => done({ e: String(e && e.stack || e) }));`,
    args: a,
  });
  if (out.e) throw new Error(out.e);
  return out.v;
}
const find = async (using, value) => (await wd('POST', '/element', { using, value }))[ELEMENT];
const css = (selector) => find('css selector', selector);
const button = (scope, label) => find('xpath', `${scope}//button[normalize-space()=${JSON.stringify(label)}]`);
const click = (id) => wd('POST', `/element/${id}/click`, {});
const type = (id, text) => wd('POST', `/element/${id}/value`, { text });
const frame = async (selector) => wd('POST', '/frame', { id: selector ? { [ELEMENT]: await css(selector) } : null });
const press = (...keys) => wd('POST', '/actions', {
  actions: [{ type: 'key', id: 'keys', actions: [...keys.map((value) => ({ type: 'keyDown', value })), ...keys.reverse().map((value) => ({ type: 'keyUp', value }))] }],
});

async function shot(name) {
  if (!shots) return;
  fs.mkdirSync(shots, { recursive: true });
  fs.writeFileSync(path.join(shots, `${browser}${phone ? '-phone' : ''}-${name}.png`), Buffer.from(await wd('GET', '/screenshot'), 'base64'));
}

const blocks = () => js(`return top.letterEditor.S.model.blocks.map((b) => b.type === 'row'
  ? { type: 'row', tiles: b.tiles.map((t) => ({ src: t.src, cls: t.cls, pos: t.pos, zoom: t.zoom })) } : { type: b.type, html: b.html });`);
const weight = () => js(`const w = top.letterEditor.pageWeight(); return { ...w, shown: top.document.getElementById('weight').textContent, media: w.media.map((m) => [m.path, m.size]) };`);
// How many pictures and clips the editor knows of, sent or not.
const pictures = () => js(`const S = top.letterEditor.S; return new Set([...S.pending.keys(), ...S.published.keys()]).size;`);
// Everything has reached the folder.
const settled = (label = 'everything to reach the folder', ms = 60000) => until(() => js(`const E = top.letterEditor; return !E.unsent() && !E.filling() && !E.sync.running && !E.sync.timer && top.document.getElementById('state').textContent === 'Saved';`), label, ms);
const state = () => js(`return top.document.getElementById('state').textContent;`);
// The title of the sheet on top; sheets can stack.
const sheetTitle = () => js(`const d = [...top.document.querySelectorAll('dialog[open]')].pop(); return d ? d.querySelector('h2').textContent : '';`);
const typeKeys = (text) => wd('POST', '/actions', { actions: [{ type: 'key', id: 'keys', actions: [...text].flatMap((value) => [{ type: 'keyDown', value }, { type: 'keyUp', value }]) }] });
// A picture as the editor has it now, whether still on its way to the folder or already there.
const pendingSize = (p) => jsAsync(`const E = top.letterEditor; if (!E.S.pending.has(arguments[0]) && !E.S.published.has(arguments[0])) return null;
  const b = await E.blobFor(arguments[0]);
  if (b.type.startsWith('video/')) return [0, 0, b.type, b.size];
  const bmp = await createImageBitmap(b); return [bmp.width, bmp.height, b.type, b.size];`, p);
// The line under a preview, such as "Saves as 600 × 600 pixels · 41 KB".
const statusLine = () => js(`const d = [...document.querySelectorAll('dialog[open]')].pop();
  return d ? [...d.querySelectorAll('[role=status]')].filter((e) => e.offsetParent).map((e) => e.textContent).join(' | ') : '';`);
const choose = (name, value) => js(`const el = [...document.querySelectorAll('dialog[open]')].pop().querySelector('[name=' + arguments[0] + ']');
  if (el.type === 'checkbox') el.checked = arguments[1]; else el.value = arguments[1];
  el.dispatchEvent(new Event(el.tagName === 'SELECT' || el.type === 'checkbox' ? 'change' : 'input', { bubbles: true }));`, name, value);
const kilobytes = (text) => { const m = /· ([\d.]+) (KB|MB)$/.exec(text.split(' | ')[0]); return m ? Number(m[1]) * (m[2] === 'MB' ? 1000 : 1) : NaN; };

// ---------------------------------------------------------------- the checks

async function clipVideo(file, name, asVideo) {
  const kind = path.extname(file).slice(1);
  const waiting = await pictures();
  await click(await css('#media'));
  await until(async () => (await sheetTitle()) === 'Photos and clips', 'the photo tray to open');
  await type(await css('dialog[open] input[type=file]'), file);
  await until(async () => (await sheetTitle()) === 'Clip video', 'the clip editor to open', 30000);
  await until(() => js(`const d = [...document.querySelectorAll('dialog[open]')].pop(), i = d && d.querySelector('input[type=number]'); return !!i && i.getClientRects().length > 0 && !i.disabled;`), 'the width box to show', 90000);
  const width = await css('dialog[open] input[type=number]');
  await wd('POST', `/element/${width}/clear`, {});
  await type(width, '160');
  await shot(`clip-${kind}`);
  const preview = async () => {
    await click(await button('//dialog[@open]', 'Preview'));
    return until(async () => { const t = await statusLine(); return / · 160 × 120 · \d+ frames · /.test(t) && t; }, 'the clip preview', 150000);
  };
  let ext = 'gif';
  if (asVideo) {
    check(await js(`return [...document.querySelectorAll('dialog[open]')].pop().querySelector('[name=format]').value;`) === 'video', 'a new clip is an H.264 video unless GIF is chosen');
    const line = await preview();
    ext = 'mp4';
    check(/^MP4 video · 160 × 120 · 30 frames · [\d.]+ KB/.test(line), `a ${kind} video previews as a small looping video with its size`, line);
    check(await js(`const v = document.querySelector('dialog[open] .clip-result video'); return !!v && v.loop && v.muted;`), 'the preview plays the video result itself');
  } else {
    await choose('format', 'gif');
    const full = await preview();
    check(/^GIF · 160 × 120 · 30 frames · [\d.]+ KB$/.test(full) && !(await js(`return document.querySelector('dialog[open] .clip-result').textContent.includes('null');`)), `a ${kind} video previews as a GIF with its size`, full);
    await click(await button('//dialog[@open]', 'Adjust'));
    await choose('speed', '2');
    const plan = await statusLine();
    check(/^2\.0 seconds of video · plays 1\.0 seconds · 15 frames · /.test(plan), 'choosing 2× faster halves how long the clip plays', plan);
    const fast = await preview();
    check(/ · 15 frames · /.test(fast) && kilobytes(fast) < kilobytes(full), 'the faster clip has half the frames and is smaller', `${full}  →  ${fast}`);
    await click(await button('//dialog[@open]', 'Adjust'));
    await choose('speed', '1');
    await choose('colors', '32');
    const few = await preview();
    check(kilobytes(few) < kilobytes(full), 'fewer colours make a smaller GIF, shown before it is used', `${full}  →  ${few}`);
  }
  await shot(`clip-${kind}-result`);
  check(await pictures() === waiting, 'nothing is added to the letter until the preview is accepted');
  await click(await button('//dialog[@open]', 'Use clip'));
  await until(async () => (await sheetTitle()) === 'Photos and clips', 'the clip to be placed');
  await click(await button('//dialog[@open]', 'Done'));
  const out = `2026pics/${name}.${ext}`;
  const size = await pendingSize(out);
  check(!!size && size[2] === (ext === 'gif' ? 'image/gif' : `video/${ext}`), `the ${ext} clip is made and kept`, JSON.stringify(size));
  return out;
}

// Two people at once: a second window on the same letter, as a second phone would be.
async function together(url, jpg) {
  const first = await wd('GET', '/window');
  const second = (await wd('POST', '/window/new', { type: 'tab' })).handle;
  const use = (handle) => wd('POST', '/window', { handle });
  const pageOnDisk = () => fs.readFileSync(path.join(site, '2026letter.html'), 'utf8');
  const texts = async () => (await blocks()).filter((b) => b.type === 'p').map((b) => b.html);
  const typeInto = async (nth, text) => {
    await frame('#canvas');
    const p = await css(`#content p[data-block]:nth-of-type(${nth})`);
    await click(p);
    await press(KEY.end);
    await typeKeys(text);
    await frame(null);
  };
  await use(second);
  await wd('POST', '/url', { url });
  await until(async () => (await state()) === 'Saved', 'the second window to load the letter');
  const startCount = (await blocks()).length;

  // One writes; the other sees it without doing anything.
  await use(first);
  await typeInto(2, ' From the first window.');
  await use(second);
  await until(async () => (await texts()).some((t) => t.includes('From the first window.')), 'the second window to show what the first one typed');
  check(true, 'words typed in one window appear in the other by themselves');

  // The other sees where the first one is working.
  const other = await until(() => js(`const f = document.querySelector('#canvas').contentDocument, o = f.querySelector('.ed-other'), p = f.querySelector('#content p[data-block]:nth-of-type(2)');
    if (!o || !p) return null; const a = o.getBoundingClientRect(), b = p.getBoundingClientRect();
    return { name: o.textContent, near: Math.abs(a.top - b.top) < 12 && Math.abs(a.left - b.left) < 12, caret: !!f.querySelector('.ed-other-caret') };`), 'the first window’s place to show in the second');
  check(other.name.length > 0 && other.near && other.caret, 'the second window shows a named frame and a cursor where the first one is typing', JSON.stringify(other));
  await shot('together');

  // Both write at nearly the same time, in different paragraphs: both are kept, in both windows and on disk.
  await typeInto(3, ' From the second.');
  await use(first);
  await typeInto(2, ' Again from the first.');
  await settled('the first window to settle');
  await use(second);
  await settled('the second window to settle');
  const disk = pageOnDisk();
  const b2 = await texts();
  await use(first);
  await settled('the first window to settle again');
  const b1 = await texts();
  check(disk.includes('Again from the first.') && disk.includes('From the second.') && same(b1, b2) && b1.length === b2.length, 'writing in two windows at once keeps both people’s words everywhere', JSON.stringify({ b1, b2 }));

  // A photo placed in one window shows up in the other, and so does its being taken out of the tray.
  await click(await css('#media'));
  await until(async () => (await sheetTitle()) === 'Photos and clips', 'the photo tray to open');
  await click(await css('dialog[open] .tray-item:not(.used):not(.video) button.thumb'));
  await click(await button('//dialog[@open]', 'Done'));
  await settled('the placed photo to be saved');
  await use(second);
  await until(async () => (await blocks()).some((b) => b.type === 'row' && b.tiles.some((t) => t.src === jpg)), 'the photo placed in the first window to show in the second');
  check(await js(`const i = [...document.querySelector('#canvas').contentDocument.querySelectorAll('[data-tile] img')].find((x) => x.getAttribute('src').includes(arguments[0])); return !!i;`, jpg.split('/').pop()), 'a photo placed in one window appears in the other');

  // An empty row waiting in one window must not bring back what the other takes out beside it.
  const rows = async () => (await blocks()).filter((b) => b.type === 'row').map((b) => b.tiles.map((t) => t.src));
  const settledBoth = async () => { for (const w of [first, second, first]) { await use(w); await settled('both windows to settle'); } };
  await use(first);
  const rowsBefore = (await rows()).filter((r) => r.length);
  const from = rowsBefore.findIndex((r) => r.length > 1);
  await use(second);
  await js(`const E = top.letterEditor, i = E.S.model.blocks.filter((b) => b.type === 'row')[arguments[0]]; E.S.model.blocks.splice(E.S.model.blocks.indexOf(i) + 1, 0, { id: 'waiting', type: 'row', center: true, wrap: false, tiles: [] }); E.render();`, from);
  await use(first);
  const pick = (r, t) => js(`const E = top.letterEditor, row = E.S.model.blocks.filter((b) => b.type === 'row' && b.tiles.length)[arguments[0]];
    document.getElementById('canvas').contentDocument.querySelector('[data-tile="' + row.tiles[arguments[1]].id + '"] img, [data-tile="' + row.tiles[arguments[1]].id + '"] video').click();`, r, t);
  await pick(from, 0);
  await click(await button('//nav[@id="bar"]', 'Take out'));
  await settledBoth();
  const wanted = rowsBefore.map((r, i) => (i === from ? r.slice(1) : r));
  const inFirst = await rows();
  await use(second);
  const inSecond = (await rows()).filter((r) => r.length);
  check(same(inFirst, wanted) && same(inSecond, wanted), 'a photo taken out beside the other window’s empty row leaves one row, not two', JSON.stringify({ wanted, inFirst, inSecond }));
  await js(`const E = top.letterEditor; E.S.model.blocks = E.S.model.blocks.filter((b) => b.id !== 'waiting'); E.render();`);
  await use(first);

  // Text rows deleted in one window stay deleted, whichever way, with an empty row waiting in the other.
  await use(second);
  await js(`const E = top.letterEditor, bs = E.S.model.blocks; bs.splice(2, 0, { id: 'waiting', type: 'row', center: true, wrap: false, tiles: [] }); E.render();`);
  await use(first);
  const textsBefore = await texts();
  for (const [how, words] of [['button', 'Delete me.'], ['backspace', ''], ['delete', '']]) {
    await js(`document.getElementById('canvas').contentDocument.querySelectorAll('#content p[data-block]')[1].focus();`);
    await click(await button('//nav[@id="bar"]', '+ Text'));
    if (words) { await frame('#canvas'); await typeKeys(words); await frame(null); }
    await settledBoth();
    const added = (await texts()).length === textsBefore.length + 1;
    if (how === 'button') await click(await button('//nav[@id="bar"]', 'Delete'));
    else { await frame('#canvas'); await press(how === 'delete' ? '\uE017' : KEY.backspace); await frame(null); }
    await settledBoth();
    const here = await texts();
    await use(second);
    const there = await texts();
    await use(first);
    check(added && same(here, textsBefore) && same(there, textsBefore), `a text row deleted with ${how === 'button' ? 'the Delete button' : `the ${how} key`} stays deleted in both windows`, JSON.stringify({ added, textsBefore, here, there }));
  }
  await use(second);
  await js(`const E = top.letterEditor; E.S.model.blocks = E.S.model.blocks.filter((b) => b.id !== 'waiting'); E.render();`);
  await use(first);

  // An old window may not write the letter; after an update, windows load the new editor themselves.
  const refused = await jsAsync(`const r = await fetch('/api/file?path=2026letter.html&by=oldwindow', { method: 'PUT', body: 'old' }); return [r.status, await r.text()];`);
  check(refused[0] === 426 && refused[1].includes('Reload') && !pageOnDisk().startsWith('old'), 'a window with an old version of the editor cannot overwrite the letter', JSON.stringify(refused));
  await use(second);
  await js(`window.beforeUpdate = true;`);
  fs.appendFileSync(path.join(site, 'editor/editor.css'), '\n');
  await until(async () => (await js(`document.dispatchEvent(new Event('visibilitychange')); return !window.beforeUpdate && !!window.letterEditor;`).catch(() => false)) && (await state()) === 'Saved', 'the window to load the updated editor', 40000);
  check(same(await texts(), textsBefore), 'after an update an idle window loads the new editor by itself, with the letter as it was');
  await use(first);

  // A new photo added in the second window reaches the first one's tray while it is open.
  await use(first);
  await click(await css('#media'));
  await until(async () => (await sheetTitle()) === 'Photos and clips', 'the photo tray to open');
  const had = await js(`return document.querySelectorAll('dialog[open] .tray-item').length;`);
  await use(second);
  await jsAsync(`const blob = await top.letterEditor.blobFor(arguments[0]); await top.letterEditor.importFiles([new File([blob], 'from_second.jpg', { type: 'image/jpeg' })], false);`, jpg);
  await settled('the new photo to reach the folder');
  check(fs.existsSync(path.join(site, '2026pics/from_second.jpg')), 'a photo added in one window is in the folder without pressing anything');
  await use(first);
  await until(() => js(`return document.querySelectorAll('dialog[open] .tray-item').length === arguments[0] + 1 && [...document.querySelectorAll('dialog[open] .tray-item small')].some((x) => x.textContent.includes('from_second.jpg'));`, had), 'the new photo to appear in the first window’s open tray');
  check(true, 'it appears in the other window’s open tray by itself');
  await until(() => js(`const E = top.letterEditor, m = E.S.meta['2026pics/from_second.jpg']; return !!m && E.S.sources.has(m.sourceId);`), 'the original of that photo to be known to the first window', 30000);
  check(true, 'its original is kept on the laptop, so the other window can crop it again from the full picture');
  await click(await button('//dialog[@open]', 'Done'));

  // Looking at another letter and coming back keeps what was being written.
  await typeInto(2, ' Kept while away.');
  await js(`const s = document.getElementById('letter'); s.value = '2025letter.html'; s.dispatchEvent(new Event('change', { bubbles: true }));`);
  await until(async () => (await js(`return top.letterEditor.S.path;`)) === '2025letter.html' && (await state()) === 'Saved', 'the 2025 letter to open');
  const old = fs.readFileSync(path.join(site, '2025letter.html'), 'utf8');
  await js(`const s = document.getElementById('letter'); s.value = '2026letter.html'; s.dispatchEvent(new Event('change', { bubbles: true }));`);
  await until(async () => (await js(`return top.letterEditor.S.path;`)) === '2026letter.html' && (await state()) === 'Saved', 'the 2026 letter to open again');
  check((await texts()).some((t) => t.includes('Kept while away.')) && pageOnDisk().includes('Kept while away.'), 'going to an older letter and back keeps what was being written');
  check(fs.readFileSync(path.join(site, '2025letter.html'), 'utf8') === old && old === fs.readFileSync(path.join(repo, '2025letter.html'), 'utf8'), 'only looking at an older letter does not rewrite it');
  check((await blocks()).length >= startCount, 'nothing went missing along the way');

  await use(second);
  await wd('DELETE', '/window');
  await use(first);
}

async function run() {
  if (!onPath('ffmpeg') || !onPath('ffprobe')) throw new Error('ffmpeg was not found. Run: editor/setup.sh --test');
  copySite();
  const media = makeMedia();
  const port = await freePort(), plainPort = await freePort();
  let editor = startEditor(port);
  startPlain(plainPort);
  const url = `http://localhost:${port}/editor/`;
  await until(async () => (await fetch(`http://localhost:${port}/api/ping`)).ok, 'editor/serve.js to start');
  console.log(`Browser: ${await startBrowser()}\n`);

  // --- opening
  await wd('POST', '/url', { url });
  await until(async () => (await state()) === 'Saved', 'the editor to load the newest letter');
  check(await js(`return document.getElementById('letter').value;`) === '2026letter.html', 'opens the newest letter');
  check((await js(`return document.getElementById('where').textContent;`)).includes('on this computer'), 'says it is saving into the folder');
  const start = await blocks();
  check(start.length === 5 && start[2].html === '', 'the empty 2026 letter has its five starting lines', JSON.stringify(start));
  await until(async () => (await weight()).style > 0, 'the style sheet to be measured');
  let heft = await weight();
  const emptyShown = heft.shown;
  // The page as the editor would write it today (the stored empty letter may predate the latest page layout).
  const asWritten = await jsAsync(`const m = await import('/editor/js/letter.js'); return new Blob([m.generateLetter(m.parseLetter(await (await fetch('/2026letter.html')).text()))]).size;`);
  check(heft.shown === `Page ${Math.max(1, Math.round(heft.total / 1e3))} KB` && heft.total === asWritten + fs.statSync(path.join(site, 'letters.css')).size, 'the header shows what the empty page weighs: the page plus its style sheet', JSON.stringify(heft));

  // --- typing
  await frame('#canvas');
  const empty = await css('#content p[data-block]:nth-of-type(3)');
  await click(empty);
  await type(empty, 'First line of the test letter');
  await press(KEY.enter);
  await typeKeys('Second paragraph');
  let now = await blocks();
  check(now.length === 6 && now[2].html === 'First line of the test letter' && now[3].html === 'Second paragraph', 'Enter starts a new paragraph', JSON.stringify(now.slice(2, 4)));
  await press(KEY.home);
  await press(KEY.backspace);
  await typeKeys(' and ');
  now = await blocks();
  check(now.length === 5 && now[2].html === 'First line of the test letter and Second paragraph', 'Backspace at the start joins paragraphs and keeps the cursor at the join', JSON.stringify(now[2]));
  await press(KEY.end);
  await press(KEY.shift, KEY.enter);
  await typeKeys('after the break');
  now = await blocks();
  check(now[2].html === 'First line of the test letter and Second paragraph<br>after the break', 'Shift+Enter makes a line break inside the paragraph', JSON.stringify(now[2]));
  await js(`const p = document.activeElement, range = document.createRange(); range.selectNodeContents(p);
    const sel = document.getSelection(); sel.removeAllRanges(); sel.addRange(range);`);
  await frame(null);
  await click(await button('//nav[@id="bar"]', 'B'));
  now = await blocks();
  check(/^<(b|strong)>First line.*after the break<\/(b|strong)>$/.test(now[2].html), 'the B button makes the selected words bold', JSON.stringify(now[2]));
  if (await js(`return getComputedStyle(document.getElementById('undo')).display !== 'none';`)) await click(await css('#undo'));
  else {   // on a narrow phone Undo lives under More
    await click(await css('#more'));
    await click(await find('xpath', '//dialog[@open]//button[span[normalize-space()="Undo"]]'));
  }
  now = await blocks();
  check(now.length === 6 && now[2].html === 'First line of the test letter' && now[3].html === 'Second paragraph', 'Undo brings back the two paragraphs', JSON.stringify(now.slice(2, 4)));
  await js(`const S = top.letterEditor.S; S.model.blocks.splice(2, S.model.blocks.length - 4, { id: 'btest', type: 'p', html: 'A line of the test letter', align: '', cls: '' }); top.letterEditor.render();`);

  // --- a sideways phone photo
  await click(await css('#media'));
  await until(async () => (await sheetTitle()) === 'Photos and clips', 'the photo tray to open');
  await type(await css('dialog[open] input[type=file]'), media.photo);
  await until(() => js(`return !!document.querySelector('dialog[open] .tray-item img');`), 'the photo to appear in the tray', 30000);
  const jpg = '2026pics/img_2041_beach.jpg';
  let size = await pendingSize(jpg);
  check(size && size[0] === 600 && size[1] === 1200 && size[2] === 'image/jpeg', 'a sideways phone photo is stood upright and shrunk to a 600 × 1200 JPEG', JSON.stringify(size));
  await click(await css('dialog[open] .tray-item button.thumb'));
  await click(await button('//dialog[@open]', 'Done'));
  now = await blocks();
  const row = now.find((b) => b.type === 'row');
  check(row && row.tiles.length === 1 && row.tiles[0].src === jpg, 'tapping it in the tray places it in a new row', JSON.stringify(now));

  heft = await weight();
  check(heft.media.length === 1 && heft.media[0][1] === size[3] && heft.total === heft.page + heft.style + size[3] && /^Page \d+ KB$/.test(heft.shown) && heft.shown !== emptyShown, 'placing a photo adds its size to the page weight at once', JSON.stringify(heft));
  const withPhoto = heft.total;

  // --- reframe: drag the picture inside its frame
  await frame('#canvas');
  const img = await css('[data-tile] img');
  await until(() => js(`return arguments[0].naturalWidth > 0;`, { [ELEMENT]: img }), 'the placed photo to draw');
  await click(img);
  await frame(null);
  await click(await button('//nav[@id="bar"]', 'Reframe'));
  await frame('#canvas');
  await wd('POST', '/actions', { actions: [{ type: 'pointer', id: 'mouse', parameters: { pointerType: 'mouse' }, actions: [
    { type: 'pointerMove', origin: { [ELEMENT]: img }, x: 0, y: 0 }, { type: 'pointerDown', button: 0 },
    { type: 'pointerMove', origin: { [ELEMENT]: img }, x: 0, y: -25, duration: 120 }, { type: 'pointerMove', origin: { [ELEMENT]: img }, x: 0, y: -50, duration: 120 },
    { type: 'pointerUp', button: 0 }] }] });
  await wd('DELETE', '/actions');
  await frame(null);
  const pos = (await blocks()).find((b) => b.type === 'row').tiles[0].pos;
  check(/^50% \d+%$/.test(pos) && pos !== '50% 50%', 'dragging a photo in Reframe moves it inside its frame', JSON.stringify(pos));
  check((await js(`return location.href;`)) === url, 'the drag did not carry the browser off to the picture');

  // --- zoom in Reframe: the picture then has room to move sideways as well
  check(/^50% /.test(pos), 'a tall photo in a wide frame has no room to move sideways until it is zoomed', JSON.stringify(pos));
  const pressUndo = async () => {
    if (await js(`return getComputedStyle(document.getElementById('undo')).display !== 'none';`)) return click(await css('#undo'));
    await click(await css('#more'));   // on a narrow phone Undo lives under More
    await click(await find('xpath', '//dialog[@open]//button[span[normalize-space()="Undo"]]'));
  };
  const zoomButton = (title) => find('xpath', `//nav[@id="bar"]//button[@title=${JSON.stringify(title)}]`);
  check(await js(`return arguments[0].disabled;`, { [ELEMENT]: await zoomButton('Zoom out') }), 'Zoom out is off while the photo is not zoomed');
  await click(await zoomButton('Zoom in'));
  await click(await zoomButton('Zoom in'));
  await frame('#canvas');
  const frameSize = await js(`const r = arguments[0].parentNode.closest('[data-tile]').getBoundingClientRect(); return [r.width, r.height];`, { [ELEMENT]: img });
  await wd('POST', '/actions', { actions: [{ type: 'pointer', id: 'mouse', parameters: { pointerType: 'mouse' }, actions: [
    { type: 'pointerMove', origin: { [ELEMENT]: img }, x: 0, y: 0 }, { type: 'pointerDown', button: 0 },
    { type: 'pointerMove', origin: { [ELEMENT]: img }, x: -15, y: 0, duration: 120 }, { type: 'pointerMove', origin: { [ELEMENT]: img }, x: -30, y: 0, duration: 120 },
    { type: 'pointerUp', button: 0 }] }] });
  await wd('DELETE', '/actions');
  const drawn = await js(`const i = arguments[0], r = i.getBoundingClientRect(), t = i.closest('[data-tile]').getBoundingClientRect(), c = getComputedStyle(i);
    return { scale: r.width / i.offsetWidth, clip: c.clipPath, tile: [t.width, t.height], style: i.getAttribute('style') };`, { [ELEMENT]: img });
  await frame(null);
  const zoomed = (await blocks()).find((b) => b.type === 'row').tiles[0];
  const [zx] = zoomed.pos.split(' ').map(parseFloat);
  check(zoomed.zoom === 1.56 && zx > 50 && zx <= 100, 'after zooming in, dragging sideways moves the photo sideways', JSON.stringify(zoomed));
  check(Math.abs(drawn.scale - 1.56) < 0.01 && /^inset\(/.test(drawn.clip) && drawn.tile[0] === frameSize[0] && drawn.tile[1] === frameSize[1],
    'the zoomed photo is drawn larger and clipped to the same frame', JSON.stringify({ drawn, frameSize }));
  const round = await jsAsync(`const m = await import(new URL('js/letter.js', top.location.href));
    const model = top.letterEditor.S.model, html = m.generateLetter(model);
    const back = m.parseLetter(html).blocks.find((b) => b.type === 'row').tiles[0];
    return { has: html.includes('transform: scale(1.56); clip-path: inset('), look: m.tileStyle(model.blocks.find((b) => b.type === 'row').tiles[0]), pos: back.pos, zoom: back.zoom, same: m.generateLetter({ ...model, blocks: m.parseLetter(html).blocks }) === html };`);
  check(round.has && round.pos === zoomed.pos && round.zoom === zoomed.zoom && round.same, 'the zoom is written into the page and read back the same', JSON.stringify(round));
  await shot('reframe-zoom');
  await click(await zoomButton('Zoom out'));
  check((await blocks()).find((b) => b.type === 'row').tiles[0].zoom === 1.25, 'Zoom out steps back', '');
  await pressUndo();
  check((await blocks()).find((b) => b.type === 'row').tiles[0].zoom === 1.56, 'Undo puts the zoom back');
  await frame('#canvas');   // Undo redraws the letter and drops the selection
  const again = await css('[data-tile] img');
  await click(again);
  await frame(null);
  await click(await button('//nav[@id="bar"]', 'Reframe'));
  await frame('#canvas');
  const finger = (id, from, to) => ({ type: 'pointer', id, parameters: { pointerType: 'touch' }, actions: [
    { type: 'pointerMove', origin: { [ELEMENT]: again }, x: from, y: 0 }, { type: 'pointerDown', button: 0 },
    { type: 'pointerMove', origin: { [ELEMENT]: again }, x: (from + to) / 2, y: 0, duration: 120 }, { type: 'pointerMove', origin: { [ELEMENT]: again }, x: to, y: 0, duration: 120 },
    { type: 'pointerUp', button: 0 }] });
  await wd('POST', '/actions', { actions: [finger('finger1', -10, -20), finger('finger2', 10, 20)] });
  await wd('DELETE', '/actions');
  await frame(null);
  const pinched = (await blocks()).find((b) => b.type === 'row').tiles[0];
  check(pinched.zoom > 2.8 && pinched.zoom < 3.4, 'spreading two fingers on the photo zooms it in', JSON.stringify(pinched));
  // WebDriver aims at the middle of the whole enlarged picture, which a deep zoom puts outside the
  // frame, so the steps below go back to the lighter zoom.
  await pressUndo();
  await frame('#canvas');
  await click(await css('[data-tile] img'));
  await frame(null);

  // --- edit a placed photo: crop, then again for size and quality
  await click(await button('//nav[@id="bar"]', 'Edit'));
  await until(async () => (await sheetTitle()) === 'Edit photo', 'the photo editor to open');
  await click(await button('//dialog[@open]', 'Square'));
  let line = await until(async () => { const t = await statusLine(); return /^Saves as 1000 × 1000 pixels · /.test(t) && t; }, 'the square crop preview');
  check(await js(`const i = document.querySelector('dialog[open] .result img'); return i.naturalWidth === 1000 && i.naturalHeight === 1000;`), 'the result is shown at actual size before it is used', line);
  await click(await button('//dialog[@open]', 'Use photo'));
  await until(async () => (await sheetTitle()) === '', 'the crop to finish');
  size = await until(async () => { const now = await pendingSize(jpg); return now && now[0] === 1000 && now; }, 'the cropped photo to replace the first one').catch(() => pendingSize(jpg));
  check(size && size[0] === 1000 && size[1] === 1000, 'a square crop gives a square picture', JSON.stringify(size));
  const squareBytes = size[3];

  await frame('#canvas');
  await wd('POST', '/actions', { actions: [{ type: 'pointer', id: 'mouse', parameters: { pointerType: 'mouse' }, actions: [
    { type: 'pointerMove', origin: { [ELEMENT]: await css('[data-tile] img') }, x: 0, y: 0 },
    { type: 'pointerDown', button: 0 }, { type: 'pointerUp', button: 0 }, { type: 'pointerDown', button: 0 }, { type: 'pointerUp', button: 0 }] }] });
  await wd('DELETE', '/actions');
  await frame(null);
  await until(async () => (await sheetTitle()) === 'Edit photo', 'a double tap on a placed photo to open the editor again');
  check(true, 'a placed photo opens for editing again with a double tap');
  await until(async () => /^Saves as 1000 × 1000 pixels · /.test(await statusLine()), 'the earlier crop to be remembered');
  check(true, 'the editor remembers the earlier crop');
  await choose('size', '800');
  await choose('quality', '50');
  line = await until(async () => { const t = await statusLine(); return /^Saves as 600 × 600 pixels · /.test(t) && t; }, 'the smaller size preview');
  await shot('photo');
  check(kilobytes(line) * 1000 < squareBytes, 'a smaller size and lower quality show a smaller file before anything is saved', `${line} (was ${squareBytes} bytes)`);
  await click(await button('//dialog[@open]', 'Use photo'));
  await until(async () => (await sheetTitle()) === '', 'the resize to finish');
  size = await until(async () => { const now = await pendingSize(jpg); return now && now[0] !== 1000 && now; }, 'the resized photo to replace the earlier one').catch(() => pendingSize(jpg));
  check(size && size[0] === 600 && size[1] === 600 && size[3] < squareBytes, 'the photo is replaced by the smaller one', JSON.stringify(size));

  heft = await weight();
  check(heft.total < withPhoto && heft.media[0][1] === size[3], 'the page weight drops when the photo is made smaller', `${withPhoto} → ${heft.total}`);

  // --- video to GIF, and to a small looping video
  const playsMp4 = await js(`return document.createElement('video').canPlayType('video/mp4; codecs="avc1.42E01E"') !== '';`);
  const records = await jsAsync(`return (await import('/editor/js/media.js')).videoType();`);
  console.log(`  note  this browser records clips as: ${records || 'GIF only'}`);
  const clips = [];
  if (media.clips.webm) clips.push(await clipVideo(media.clips.webm, 'porch_webm', false));
  if (media.clips.mp4 && playsMp4) clips.push(await clipVideo(media.clips.mp4, 'porch_mp4', true));
  else console.log(`  note  phone-style MP4 video was not tried: ${media.clips.mp4 ? 'this browser cannot play H.264 here' : 'this ffmpeg cannot make one'}`);

  // --- a video waiting in the tray shows a still from it, not just its name
  const firstClip = media.clips.webm || (playsMp4 && media.clips.mp4);
  if (firstClip) {
    const waitingBefore = await pictures();
    await click(await css('#media'));
    await until(async () => (await sheetTitle()) === 'Photos and clips', 'the photo tray to open');
    await type(await css('dialog[open] input[type=file]'), firstClip);
    await until(async () => (await sheetTitle()) === 'Clip video', 'the clip editor to open', 30000);
    await click(await button('(//dialog[@open])[last()]', 'Cancel'));
    await until(async () => (await sheetTitle()) === 'Photos and clips', 'the tray to come back');
    const still = await until(() => js(`const i = document.querySelector('dialog[open] .tray-item.video:not(.used) .still img');
      return i && i.naturalWidth > 0 && { size: [i.naturalWidth, i.naturalHeight], shown: i.getBoundingClientRect().width, badge: i.parentNode.querySelector('b').textContent, name: i.closest('.thumb').querySelector('small').textContent };`), 'the still of the waiting video', 30000);
    check(still.size[0] === 320 && still.size[1] === 240 && still.shown > 60 && still.badge === '▶ 0:02', 'a video waiting in the tray shows a still from it and its length', JSON.stringify(still));
    await shot('tray-video');
    const usedMarks = await js(`return [...document.querySelectorAll('dialog[open] .tray-item.video.used')].map((x) => x.querySelector('.used').textContent + ' / ' + x.querySelector('em').textContent);`);
    check(usedMarks.length === clips.length && usedMarks.every((m) => m === '✓ clipped / Tap to clip again'), 'a video that has been clipped stays in the picker, marked, and can be clipped again', JSON.stringify(usedMarks));
    await click(await css('dialog[open] .tray-item.video:not(.used) .mini.del'));
    check(await js(`return !document.querySelector('dialog[open] .tray-item.video:not(.used)');`) && await pictures() === waitingBefore, 'deleting the waiting video takes it out and leaves the letter alone');
    await click(await button('//dialog[@open]', 'Done'));
  }

  // --- the page size sheet, before saving
  heft = await weight();
  await click(await css('#weight'));
  await until(async () => (await sheetTitle()) === 'Page size', 'the page size sheet to open');
  const listed = await js(`return [...document.querySelectorAll('dialog[open] .weights button')].map((b) => b.textContent);`);
  check(listed.length === 1 + clips.length && (await statusLine()).startsWith(heft.shown.replace('Page ', '')), 'the page size sheet lists every picture and clip, largest first, with the total', `${await statusLine()} ${JSON.stringify(listed)}`);
  await until(async () => /2025: [\d.]+ (KB|MB) with 0 pictures/.test(await js(`return document.querySelector('dialog[open]').textContent;`)), 'the earlier letters to be weighed for comparison');
  check(true, 'it compares against the earlier letters');
  await shot('page-size');
  await click(await find('css selector', 'dialog[open] .weights button'));
  await until(async () => ['Edit photo', 'Clip video'].includes(await sheetTitle()), 'the editor to open from the list', 30000);
  check(true, 'tapping an entry opens it for editing');
  await click(await button('//dialog[@open]', 'Cancel'));
  await until(async () => (await sheetTitle()) === '', 'the editor to close');

  // --- save, and what lands in the folder
  const before = await blocks();
  check(await js(`return document.getElementById('save').hidden;`), 'there is no Save button to forget: a shared folder is saved to as you go');
  await settled();
  const page = fs.readFileSync(path.join(site, '2026letter.html'), 'utf8');
  check(page.includes('<p>A line of the test letter</p>') && page.includes(`src="${jpg}"`), 'the letter page is written into the folder without anyone pressing Save');
  check(page.includes('<meta name="robots" content="noindex, nofollow'), 'the saved page asks crawlers to stay away');
  const saved = fs.readFileSync(path.join(site, jpg));
  check(!saved.includes('Exif') && !saved.includes(SECRET), 'the saved photo carries no camera metadata or location');
  heft = await weight();
  const onDisk = Buffer.byteLength(page) + fs.statSync(path.join(site, 'letters.css')).size + [jpg, ...clips].reduce((n, f) => n + fs.statSync(path.join(site, f)).size, 0);
  check(heft.total === onDisk && (await weight()).total === onDisk, 'the weight shown is exactly what landed in the folder', `${heft.total} shown, ${onDisk} on disk`);
  const savedSize = probe(path.join(site, jpg));
  check(savedSize.width === 600 && savedSize.height === 600, 'the saved photo is the cropped, resized one', JSON.stringify(savedSize));
  for (const clip of clips) {
    const g = probe(path.join(site, clip));
    if (clip.endsWith('.gif')) {
      check(g.width === 160 && g.height === 120 && g.frames >= 28 && g.frames <= 31, `${clip} is a 2 second, 15 frames a second GIF`, JSON.stringify(g));
      continue;
    }
    check(g.width === 160 && g.height === 120 && g.frames >= 20 && g.frames <= 34, `${clip} is a 160 × 120 video of about 30 frames`, JSON.stringify(g));
    check(new RegExp(`<a href="${clip}"><video src="${clip}" poster="data:image/jpeg;base64,[A-Za-z0-9+/=]+" preload="none" loop muted playsinline></video></a>`).test(page), 'the letter shows it as a silent looping video with a stand-in', page.match(/<video[^>]{0,120}/)?.[0]);
    const loops = await jsAsync(`const v = document.createElement('video'); v.muted = true; v.loop = true; v.src = '/' + arguments[0]; document.body.append(v);
      await v.play(); let last = 0, wrapped = false; const end = Date.now() + 12000;
      while (!wrapped && Date.now() < end) { await new Promise((r) => setTimeout(r, 40)); if (v.currentTime < last - 0.3) wrapped = true; last = v.currentTime; }
      v.remove(); return wrapped;`, clip);
    const codec = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,pix_fmt', '-of', 'csv=p=0', path.join(site, clip)]).toString().trim();
    check(codec === 'h264,yuv420p', 'it is H.264 and nothing else, with no sound', codec);
    check(loops, 'the saved video plays and loops from the folder');
  }
  check(fs.readFileSync(path.join(site, 'index.html'), 'utf8') === fs.readFileSync(path.join(repo, 'index.html'), 'utf8'), 'the home page is left alone until the letter is linked');

  await shot('letter');

  // --- the page as a visitor gets it: every picture has its place before it loads, clips start by themselves
  const standIn = /<img style="[^"]*background: url\(data:image\/jpeg;base64,[A-Za-z0-9+\/=]{100,}\) [^"]*" src="2026pics\/img_2041_beach\.jpg" decoding="async">/.test(page);
  check(standIn && page.includes('<script>'), 'the saved page carries a tiny stand-in for each photo and the script that starts the clips', page.match(/<img[^>]{0,80}/)?.[0]);
  await wd('POST', '/url', { url: `http://localhost:${port}/2026letter.html` });
  const served = await jsAsync(`const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const boxes = () => [...document.querySelectorAll('img, video, p')].map((e) => { const r = e.getBoundingClientRect(); return [Math.round(r.top + scrollY), Math.round(r.height)]; });
    const early = boxes();
    const end = Date.now() + 15000;
    const clips = [...document.querySelectorAll('video')];
    while (Date.now() < end && !([...document.images].every((i) => i.complete && i.naturalWidth) && clips.every((v) => !v.paused && v.currentTime > 0))) await wait(100);
    return { same: JSON.stringify(early) === JSON.stringify(boxes()), photos: document.images.length, loaded: [...document.images].filter((i) => i.naturalWidth).length,
      clips: clips.length, playing: clips.filter((v) => !v.paused && v.currentTime > 0).length, backed: [...document.images].every((i) => getComputedStyle(i).backgroundImage.startsWith('url("data:image/jpeg')), heights: early.map((b) => b[1]).filter((x) => !x).length };`);
  check(served.same && served.heights === 0 && served.photos === served.loaded && served.backed, 'on the served page nothing moves while the pictures load, and each photo has its stand-in behind it', JSON.stringify(served));
  const opens = await js(`return [...document.querySelectorAll('.row img, .row video')].map((m) => { m.scrollIntoView({ block: 'center' }); const c = m.getBoundingClientRect(), a = document.elementFromPoint(c.left + c.width / 2, c.top + c.height / 2)?.closest('a'); return !!a && a.href === new URL(m.getAttribute('src'), location.href).href; });`);
  check(opens.length === clips.length + 1 && opens.every(Boolean), 'on the served page a click on any photo or clip opens its file', JSON.stringify(opens));
  check(served.clips === clips.filter((c) => !c.endsWith('.gif')).length && served.playing === served.clips, 'the clips start by themselves once the page has loaded', JSON.stringify(served));
  // Browsers keep the page while a photo is open and bring it back with its clips paused.
  const back = await jsAsync(`const vs = [...document.querySelectorAll('video')]; vs.forEach((v) => v.pause()); await new Promise((r) => setTimeout(r, 200)); const rested = vs.every((v) => v.paused);
    dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })); await new Promise((r) => setTimeout(r, 1000)); return rested && vs.every((v) => !v.paused);`);
  check(back, 'the clips play again when the reader comes back from a photo');

  // --- reading it back, and old letters
  await wd('POST', '/url', { url });
  await until(async () => (await state()) === 'Saved', 'the saved letter to load again');
  check(same(await blocks(), before), 'the saved letter reads back exactly as it was written', `${JSON.stringify(await blocks())}\n         ${JSON.stringify(before)}`);
  for (const year of [2023, 2024, 2025]) {
    const r = await jsAsync(`const m = await import('/editor/js/letter.js'); const text = await (await fetch('/' + arguments[0] + 'letter.html')).text();
      const once = m.generateLetter(m.parseLetter(text)); const twice = m.generateLetter(m.parseLetter(once));
      const count = (s, re) => (s.match(re) || []).length;
      return { stable: once === twice, imgs: [count(text, /<img/g), count(once, /<img/g)], paras: [count(text, /<p[ >]/g), count(once, /<p[ >]/g)], links: [count(text, /<a /g), count(once, /<a /g)] };`, year);
    check(r.stable && r.imgs[0] === r.imgs[1] && r.paras[0] === r.paras[1] && r.links[0] === r.links[1], `the ${year} letter opens and saves with every paragraph, photo and link kept`, JSON.stringify(r));
  }

  // --- a change is in the folder at once, and is still there after a reload
  await frame('#canvas');
  await click(await css('[data-tile] img'));
  await frame(null);
  await click(await button('//nav[@id="bar"]', 'Take out'));
  await settled('the photo taken out to be saved');
  check(!fs.readFileSync(path.join(site, '2026letter.html'), 'utf8').includes(`src="${jpg}"`) && fs.existsSync(path.join(site, jpg)), 'taking a photo out is saved at once; the picture itself stays, back in the tray');
  await wd('POST', '/url', { url });
  await until(async () => (await state()) === 'Saved', 'the letter to load again');
  check((await blocks()).find((b) => b.type === 'row').tiles.length === clips.length, 'the change is still there after a reload');

  {
  // --- dragging photos within a row and between rows, with a mouse and with a finger
  // Inside the letter's frame, chromedriver counts from the corner of the window and geckodriver from that of the frame.
  const [dx, dy] = browser === 'firefox' ? [0, 0] : await js(`const r = document.getElementById('canvas').getBoundingClientRect(); return [Math.round(r.left), Math.round(r.top)];`);
  const roomy = !phone;
  const tileRows = () => js(`return top.letterEditor.S.model.blocks.filter((b) => b.type === 'row').map((b) => b.tiles.map((t) => t.src));`);
  // side: 0 the left edge of the target photo, 1 its right edge. A row without photos is aimed at in the middle.
  const dragTile = async ([r1, t1], [r2, t2], side, { pointer = 'mouse', escape = false, hold = 500, name = '' } = {}) => {
    await frame('#canvas');
    await js(`document.querySelectorAll('.row[data-block]')[arguments[0]].scrollIntoView({ block: 'center' });`, Math.min(r1, r2));
    const [from, to] = await js(`const rows = document.querySelectorAll('.row[data-block]'), at = (r, t, s) => { const el = rows[r].querySelectorAll('[data-tile]')[t] || rows[r], b = el.getBoundingClientRect(); return [Math.round(b.left + b.width * s), Math.round(b.top + b.height / 2)]; };
      return [at(arguments[0], arguments[1], 0.5), at(arguments[2], arguments[3], arguments[4] ? 0.85 : 0.15)];`, r1, t1, r2, t2, side);
    const go = ([x, y], duration) => ({ type: 'pointerMove', origin: 'viewport', x: x + dx, y: y + dy, duration });
    const act = (actions) => wd('POST', '/actions', { actions: [{ type: 'pointer', id: `drag-${pointer}`, parameters: { pointerType: pointer }, actions }] });
    const lift = pointer === 'touch' ? [{ type: 'pointerUp', button: 0 }] : [];   // chromedriver forgets a finger between two commands
    await act([go(from, 0), { type: 'pointerDown', button: 0 }, { type: 'pause', duration: pointer === 'touch' ? hold : 30 }, go([from[0] + 12, from[1] + 4], 60), go(to, 250), ...lift]);
    if (lift.length) { await frame(null); return null; }
    const during = await js(`return { ghost: !!document.querySelector('.ed-ghost'), line: !!document.querySelector('.ed-drop:not([hidden])') };`);
    if (name) { await frame(null); await shot(name); await frame('#canvas'); }
    if (escape) await press('\uE00C');
    await act([{ type: 'pointerUp', button: 0 }]);
    await frame(null);
    return during;
  };
  const unmoved = await blocks(), [[tileA, tileB]] = await tileRows();
  const during = await dragTile([0, 0], [0, 1], 1, { name: 'drag' });
  await settled('the moved photo to be saved');
  const tilesOnPage = () => [...fs.readFileSync(path.join(site, '2026letter.html'), 'utf8').matchAll(/<(?:img|video)[^>]* src="([^"]+)"/g)].map((m) => m[1]);
  check(during.ghost && during.line && same(await tileRows(), [[tileB, tileA]]) && same(tilesOnPage(), [tileB, tileA]), 'dragging a photo past its neighbour swaps them, on the page too', JSON.stringify([during, await tileRows(), tilesOnPage()]));
  await dragTile([0, 1], [0, 0], 0, { escape: true });
  check(same(await tileRows(), [[tileB, tileA]]) && !(await js(`return !!document.getElementById('canvas').contentDocument.querySelector('.ed-ghost, .ed-moving');`)), 'Escape puts a dragged photo back');
  await js(`top.letterEditor.S.model.blocks.splice(1, 0, { id: 'second', type: 'row', center: true, wrap: false, tiles: [] }); top.letterEditor.render();`);
  const rowsNow = await tileRows(), empty = rowsNow.findIndex((r) => !r.length), full = 1 - empty;
  await dragTile([full, 0], [empty, 0], 0);
  const apart = await tileRows();
  check(same(apart[empty], [tileB]) && same(apart[full], [tileA]), 'a photo can be dragged into an empty row', JSON.stringify(apart));
  await dragTile([full, 0], [empty, 0], 0);
  check(same(await tileRows(), [[tileA, tileB]]), 'dragging the last photo out of a row into another puts it where the line showed and removes the empty row', JSON.stringify(await tileRows()));
  await dragTile([0, 0], [0, 1], 1, { pointer: 'touch' });
  check(same(await tileRows(), [[tileB, tileA]]), 'on a touch screen, holding a photo and pulling moves it', JSON.stringify(await tileRows()));
  await dragTile([0, 0], [0, 1], 1, { pointer: 'touch', hold: 20 });
  check(same(await tileRows(), [[tileB, tileA]]), 'a quick swipe over a photo does not move it');
  // Whole rows, by their grip.
  const kinds = async () => (await blocks()).map((b) => (b.type === 'row' ? 'ROW' : b.html));
  const dragBlock = async (from, to, pointer, name) => {
    await frame('#canvas');
    await js(`document.querySelectorAll('#content > *')[arguments[0]].scrollIntoView({ block: 'center' });`, from);
    if (pointer === 'touch' || !roomy) await js(`const E = top.letterEditor; E.S.sel = { block: E.S.model.blocks[arguments[0]].id, tile: null }; E.render();`, from);
    const at = (body, ...a) => js(`const mid = (el) => { const b = el.getBoundingClientRect(); return [Math.round(b.left + b.width / 2), Math.round(b.top + b.height / 2), b.top, b.bottom]; }; ${body}`, ...a);
    const act = (actions) => wd('POST', '/actions', { actions: [{ type: 'pointer', id: `drag-${pointer}`, parameters: { pointerType: pointer }, actions }] });
    const go = (x, y, duration) => ({ type: 'pointerMove', origin: 'viewport', x: Math.round(x) + dx, y: Math.round(y) + dy, duration });
    if (pointer === 'mouse' && roomy) { const [x, y] = await at(`return mid(document.querySelectorAll('#content > *')[arguments[0]]);`, from); await act([go(x, y, 50)]); }
    const [gx, gy] = await at(`return mid(document.getElementById('ed-grip'));`);
    const [, , top, bottom] = await at(`return mid(document.querySelectorAll('#content > *')[arguments[0]]);`, to);
    await act([go(gx, gy, 50), { type: 'pointerDown', button: 0 }, go(gx, gy + (to > from ? 12 : -12), 60), go(gx + 20, to > from ? bottom - 2 : top + 2, 250), ...(pointer === 'touch' ? [{ type: 'pointerUp', button: 0 }] : [])]);
    if (pointer === 'touch') { await frame(null); return; }
    if (name) { await frame(null); await shot(name); await frame('#canvas'); }
    await act([{ type: 'pointerUp', button: 0 }]);
    await frame(null);
  };
  const order1 = await kinds(), rowAt = order1.indexOf('ROW');
  await dragBlock(rowAt, rowAt - 1, 'mouse', 'drag-row');
  const order2 = await kinds();
  const moved = (list, i, j) => { const l = [...list]; l.splice(j, 0, ...l.splice(i, 1)); return l; };
  check(same(order2, moved(order1, rowAt, rowAt - 1)), 'dragging a photo row by its grip moves the whole row up', JSON.stringify([order1, order2]));
  await dragBlock(rowAt - 1, rowAt, 'touch');
  check(same(await kinds(), order1), 'and back down, with a finger', JSON.stringify(await kinds()));
  await dragBlock(1, 2, 'mouse');
  check(same(await kinds(), moved(order1, 1, 2)), 'a text row moves the same way', JSON.stringify(await kinds()));
  for (let i = 0; i < 12 && !same((await blocks()), unmoved); i++) { await js(`document.getElementById('undo').click();`); }
  check(same(await blocks(), unmoved), 'Undo takes the moves back', JSON.stringify([await blocks(), unmoved]));
  await settled('the undone moves to be saved');
  }

  // --- dark for whoever edits, unchanged for visitors
  const written = () => fs.readFileSync(path.join(site, '2026letter.html'), 'utf8');
  const lightPage = written();
  const look = () => js(`const f = top.document.getElementById('canvas').contentDocument, c = (el, k) => getComputedStyle(el)[k];
    return { theme: top.document.documentElement.dataset.theme, bar: c(top.document.body, 'backgroundColor'), paper: c(f.documentElement, 'backgroundColor'), text: c(f.querySelector('p[data-block]'), 'color'), tall: f.getElementById('content').offsetHeight };`);
  const pickTheme = async (value) => {
    await click(await css('#more'));
    await until(async () => (await sheetTitle()) === 'More', 'the menu to open');
    await choose('theme', value);
    await shot(`menu-${value}`);
    await js(`[...document.querySelectorAll('dialog[open]')].pop().close();`);
  };
  await pickTheme('light');
  const light = await look();
  await pickTheme('dark');
  const dark = await look();
  check(light.theme === 'light' && dark.theme === 'dark' && dark.bar === 'rgb(30, 29, 32)' && dark.paper === dark.bar && dark.text === 'rgb(230, 228, 232)' && dark.tall === light.tall,
    'choosing dark under ⋯ turns the editor and the letter in it dark, and nothing moves', JSON.stringify([light, dark]));
  await wd('POST', '/url', { url });
  await until(async () => (await state()) === 'Saved', 'the letter to load in the dark');
  await shot('dark');
  check(same(await look(), dark), 'dark is still chosen after a reload', JSON.stringify(await look()));
  await js(`const f = top.document.getElementById('canvas').contentDocument, p = f.querySelector('p[data-block]'); p.focus(); f.getSelection().selectAllChildren(p); f.getSelection().collapseToEnd(); f.execCommand('insertText', false, ' Dark.');`);
  await until(() => written().includes(' Dark.'), 'the words typed in the dark to reach the folder');
  await settled();
  check(written().replace(' Dark.', '') === lightPage, 'typing in the dark adds the words to the page and no colours', '');

  await together(url, jpg);

  // --- the picker: two sections, each in the order the pictures were taken, used ones marked
  await jsAsync(`const E = top.letterEditor, blob = await E.blobFor(arguments[0]);
    await E.importFiles([new File([blob], '20260301_101010.jpg', { type: 'image/jpeg' }), new File([blob], 'IMG_20250101_090000.jpg', { type: 'image/jpeg' })], false);`, jpg);
  await settled('the dated photos to reach the folder');
  await until(() => js(`return [...top.letterEditor.S.sources.values()].filter((x) => /2025|2026030/.test(x.name)).every((x) => x.sent);`), 'their originals to reach the laptop', 30000);
  await click(await css('#media'));
  await until(async () => (await sheetTitle()) === 'Photos and clips', 'the photo tray to open');
  const picker = await js(`const d = document.querySelector('dialog[open]');
    return { heads: [...d.querySelectorAll('.trays h3')].map((x) => x.textContent.replace(/ \\(.*/, '')), photos: [...d.querySelectorAll('.trays .tray')[0].querySelectorAll('small')].map((x) => x.textContent),
      marked: [...d.querySelectorAll('.tray-item.used:not(.video) .used')].map((x) => x.textContent) };`);
  const order = ['20250101', '20260301'].map((n) => picker.photos.findIndex((t) => t.includes(n)));
  check(same(picker.heads, ['Photos', 'Videos and clips']) && order[0] >= 0 && order[0] < order[1] && /^\d|^[A-Za-z]{3} \d/.test(picker.photos[order[0]]),
    'the picker has a photo section and a video section, each ordered by when the pictures were taken', JSON.stringify(picker));
  check(picker.marked.length > 0 && picker.marked.every((m) => m === '✓ in letter'), 'photos already in the letter stay in the picker, marked', JSON.stringify(picker.marked));
  await shot('picker');
  await click(await button('//dialog[@open]', 'Done'));

  // --- a phone video this browser cannot show is converted on the laptop, so the clip is not black
  if (media.hevc) {
    await click(await css('#media'));
    await until(async () => (await sheetTitle()) === 'Photos and clips', 'the photo tray to open');
    await type(await css('dialog[open] input[type=file]'), media.hevc);
    await until(() => js(`return [...top.letterEditor.S.sources.values()].some((x) => x.name === '20260704_120000.mp4' && x.sent);`), 'the phone video to reach the laptop', 30000);
    await until(async () => (await sheetTitle()) === 'Clip video', 'the clip editor to open on the phone video', 90000);
    const id = await js(`return [...top.letterEditor.S.sources.values()].find((x) => x.name === '20260704_120000.mp4').id;`);
    check(fs.existsSync(path.join(site, `editor/.work/2026/${id}.proxy.mp4`)), 'an HEVC phone video is cut from the laptop’s converted copy, whatever this browser can read');
    await until(() => js(`const d = [...document.querySelectorAll('dialog[open]')].pop(), i = d && d.querySelector('input[type=number]'); return !!i && i.getClientRects().length > 0 && !i.disabled;`), 'the width box to show', 90000);
    const w = await css('dialog[open] input[type=number]');
    await wd('POST', `/element/${w}/clear`, {});
    await type(w, '160');
    await click(await button('//dialog[@open]', 'Preview'));
    await until(async () => / · 160 × 120 · \d+ frames · /.test(await statusLine()), 'the phone video clip preview', 150000);
    await click(await button('//dialog[@open]', 'Use clip'));
    await until(async () => (await sheetTitle()) === 'Photos and clips', 'the clip to be placed');
    await click(await button('//dialog[@open]', 'Done'));
    await settled('the phone video clip to be saved');
    const made = path.join(site, '2026pics/20260704_120000.mp4');
    const bright = fs.existsSync(made) ? parseFloat(execFileSync('ffprobe', ['-v', 'error', '-f', 'lavfi', '-i', `movie=${made},signalstats`, '-show_entries', 'frame_tags=lavfi.signalstats.YMAX', '-of', 'csv=p=0', '-read_intervals', '%+#1']).toString().trim().split('\n')[0]) : -1;
    check(bright > 60, 'a clip cut from a 10 bit HEVC phone video shows the picture, not black', `brightest point ${bright}`);
  }

  // --- the laptop goes away and comes back: nothing typed meanwhile is lost
  editor.kill();
  await until(() => fetch(`http://localhost:${port}/api/ping`).then(() => false, () => true), 'the editor server to stop');
  await frame('#canvas');
  const para = await css('#content p[data-block]:nth-of-type(3)');
  await click(para);
  await press(KEY.end);
  await typeKeys(' Typed while the laptop was away.');
  await frame(null);
  const away = await until(async () => { const t = await state(); return t.startsWith('Not saved yet') && t; }, 'the editor to say the change is not saved yet');
  check(!fs.readFileSync(path.join(site, '2026letter.html'), 'utf8').includes('Typed while the laptop was away.'), 'with the laptop unreachable the editor says so and keeps trying', away);
  editor = startEditor(port);
  await settled('the change to be sent once the laptop is back', 30000);
  check(fs.readFileSync(path.join(site, '2026letter.html'), 'utf8').includes('Typed while the laptop was away.'), 'what was typed meanwhile is saved when the laptop is back');

  // --- a browser that still holds work from before folders were shared hands it over when it next opens
  await settled();
  await jsAsync(`const E = top.letterEditor, blob = await E.blobFor(arguments[0]);
    const put = (key, value) => new Promise((resolve, reject) => { const open = indexedDB.open('letter-editor', 1);
      open.onsuccess = () => { const tx = open.result.transaction('kv', 'readwrite'); tx.objectStore('kv').put(value, key); tx.oncomplete = resolve; tx.onerror = reject; }; });
    await put('src:oldwork1', new File([blob], 'old_original.jpg', { type: 'image/jpeg' }));
    await put('out:draft:local:2026letter.html:2026pics/old_work.jpg', blob);
    await put('draft:local:2026letter.html', { dirty: true, blocks: [...E.S.model.blocks, { id: 'old1', type: 'p', html: 'Written before sharing.', align: '', cls: '' }], baseVersion: 'x', listed: false,
      pending: ['2026pics/old_work.jpg'], deletes: [], meta: { '2026pics/old_work.jpg': { sourceId: 'oldwork1', params: {} } }, sources: [{ id: 'oldwork1', kind: 'image', name: 'old_original.jpg' }] });`, jpg);
  await wd('POST', '/url', { url });
  await until(async () => (await state()) !== '' && (await state()) !== 'Loading…', 'the editor to load with the old work');
  await settled('the old work to be handed over');
  await until(() => fs.existsSync(path.join(site, 'editor/.work/2026/oldwork1.original')), 'the old original to reach the laptop', 30000);
  const kept = JSON.parse(fs.readFileSync(path.join(site, 'editor/.work/2026/work.json'), 'utf8'));
  check(fs.existsSync(path.join(site, '2026pics/old_work.jpg')) && fs.readFileSync(path.join(site, '2026letter.html'), 'utf8').includes('Written before sharing.')
    && kept.meta['2026pics/old_work.jpg']?.sourceId === 'oldwork1' && kept.sources.oldwork1?.name === 'old_original.jpg',
    'work a browser held from before is sent to the laptop when it next opens: pictures, words and originals', JSON.stringify(kept).slice(0, 300));

  // --- the hosted way: no local server behind it, so it must ask for a token
  await wd('POST', '/url', { url: `http://localhost:${plainPort}/editor/` });
  await until(async () => (await sheetTitle()) === 'Sign in to edit', 'the sign-in sheet on the hosted editor');
  check(await js(`return document.querySelectorAll('dialog[open] ol.steps li').length;`) === 6, 'the hosted editor asks for a token and lists the six steps to get one');
}

let error;
try { await run(); } catch (err) { error = err; }
if (session) await wd('DELETE', `/session/${session}`).catch(() => {});
for (const child of children) child.kill();
if (!args.includes('--keep')) fs.rmSync(work, { recursive: true, force: true });
if (error) { console.error(`\nStopped: ${error.message}`); process.exit(2); }
console.log(`\n${failed ? `${failed} of ${checks} checks FAILED` : `All ${checks} checks passed`} in ${browser}.`);
process.exit(failed ? 1 : 0);
