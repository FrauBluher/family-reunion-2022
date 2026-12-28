// node editor/test/browser.test.mjs [--browser firefox|chromium] [--show] [--keep]
//
// Drives the editor in a real browser, from a throwaway copy of the site: types a letter,
// adds a sideways phone photo, crops and reframes it, clips a video into a GIF, saves, and
// checks the files that land in the folder. Nothing in this checkout is changed.
//
// Needs only Node, ffmpeg and the browser's own driver (geckodriver or chromedriver);
// editor/setup.sh --test installs them. --show opens a window; --keep leaves the copy behind.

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
      if (entry.name.startsWith('work-') || entry.name === 'node_modules') continue;
      if (entry.isDirectory()) copy(path.join(from, entry.name), path.join(to, entry.name));
      else fs.copyFileSync(path.join(from, entry.name), path.join(to, entry.name));
    }
  };
  copy(path.join(repo, 'editor'), path.join(site, 'editor'));
  fs.rmSync(path.join(site, '2026pics'), { recursive: true, force: true });
}

const ffmpeg = (...a) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...a]);
function probe(file) {
  const out = execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height,nb_read_frames', '-of', 'csv=p=0', file]).toString().trim();
  const [width, height, frames] = out.split(',').map(Number);
  return { width, height, frames };
}

// A 400 × 200 JPEG that says "turn me a quarter" and carries a location note, as a phone's would.
const SECRET = 'TEST-LOCATION-38.02N-122.54W';
function makeMedia() {
  const plain = path.join(work, 'plain.jpg');
  ffmpeg('-f', 'lavfi', '-i', 'testsrc=size=400x200:rate=1', '-frames:v', '1', plain);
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
  return { photo, clips };
}

// ---------------------------------------------------------------- servers

function startEditor(port) {
  const child = spawn(process.execPath, [path.join(site, 'editor', 'serve.js'), '--port', String(port)], { stdio: 'ignore' });
  children.push(child);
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
    : { browserName: 'chrome', 'goog:chromeOptions': { args: [...(show ? [] : ['--headless=new']), '--window-size=1200,900'] } };
  const made = await wd('POST', '/session', { capabilities: { alwaysMatch: options } });
  session = made.sessionId;
  await wd('POST', '/timeouts', { script: 180000, implicit: 0 });
  await wd('POST', '/window/rect', { width: 1200, height: 900 }).catch(() => {});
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

const blocks = () => js(`return top.letterEditor.S.model.blocks.map((b) => b.type === 'row'
  ? { type: 'row', tiles: b.tiles.map((t) => ({ src: t.src, cls: t.cls, pos: t.pos })) } : { type: b.type, html: b.html });`);
const state = () => js(`return top.document.getElementById('state').textContent;`);
// The title of the sheet on top; sheets can stack.
const sheetTitle = () => js(`const d = [...top.document.querySelectorAll('dialog[open]')].pop(); return d ? d.querySelector('h2').textContent : '';`);
const typeKeys = (text) => wd('POST', '/actions', { actions: [{ type: 'key', id: 'keys', actions: [...text].flatMap((value) => [{ type: 'keyDown', value }, { type: 'keyUp', value }]) }] });
const pendingSize = (p) => jsAsync(`const b = top.letterEditor.S.pending.get(arguments[0]); if (!b) return null;
  const bmp = await createImageBitmap(b); return [bmp.width, bmp.height, b.type];`, p);

// ---------------------------------------------------------------- the checks

async function clipVideo(file, name) {
  await click(await css('#media'));
  await until(async () => (await sheetTitle()) === 'Photos and clips', 'the photo tray to open');
  await type(await css('dialog[open] input[type=file]'), file);
  await until(async () => (await sheetTitle()) === 'Clip video', 'the clip editor to open', 30000);
  const width = await css('dialog[open] input[type=number]');
  await wd('POST', `/element/${width}/clear`, {});
  await type(width, '160');
  await click(await button('//dialog[@open]', 'Make GIF'));
  await until(async () => (await sheetTitle()) === 'Photos and clips', 'the GIF to be made', 150000);
  await click(await button('//dialog[@open]', 'Done'));
  const gif = `2026pics/${name}.gif`;
  const size = await pendingSize(gif);
  check(size && size[0] === 160 && size[1] === 120 && size[2] === 'image/gif', `a ${path.extname(file).slice(1)} video becomes a 160 × 120 GIF`, JSON.stringify(size));
  return gif;
}

async function run() {
  if (!onPath('ffmpeg') || !onPath('ffprobe')) throw new Error('ffmpeg was not found. Run: editor/setup.sh --test');
  copySite();
  const media = makeMedia();
  const port = await freePort(), plainPort = await freePort();
  startEditor(port);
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
  await click(await css('#undo'));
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
  check(size && size[0] === 200 && size[1] === 400 && size[2] === 'image/jpeg', 'a sideways phone photo is stood upright and saved as a JPEG', JSON.stringify(size));
  await click(await css('dialog[open] .tray-item button.thumb'));
  await click(await button('//dialog[@open]', 'Done'));
  now = await blocks();
  const row = now.find((b) => b.type === 'row');
  check(row && row.tiles.length === 1 && row.tiles[0].src === jpg, 'tapping it in the tray places it in a new row', JSON.stringify(now));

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

  // --- crop
  await click(await button('//nav[@id="bar"]', 'Crop'));
  await until(async () => (await sheetTitle()) === 'Crop photo', 'the crop sheet to open');
  await click(await button('//dialog[@open]', 'Square'));
  await click(await button('//dialog[@open]', 'Use photo'));
  await until(async () => (await sheetTitle()) === '', 'the crop to finish');
  size = await pendingSize(jpg);
  check(size && size[0] === size[1] && size[0] >= 198 && size[0] <= 200, 'a square crop gives a square picture', JSON.stringify(size));

  // --- video to GIF
  const playsMp4 = await js(`return document.createElement('video').canPlayType('video/mp4; codecs="avc1.42E01E"') !== '';`);
  const gifs = [];
  if (media.clips.webm) gifs.push(await clipVideo(media.clips.webm, 'porch_webm'));
  if (media.clips.mp4 && playsMp4) gifs.push(await clipVideo(media.clips.mp4, 'porch_mp4'));
  else console.log(`  note  phone-style MP4 video was not tried: ${media.clips.mp4 ? 'this browser cannot play H.264 here' : 'this ffmpeg cannot make one'}`);

  // --- save, and what lands in the folder
  const before = await blocks();
  await click(await css('#save'));
  await until(async () => (await state()) === 'Saved', 'Save to finish', 60000);
  const page = fs.readFileSync(path.join(site, '2026letter.html'), 'utf8');
  check(page.includes('<p>A line of the test letter</p>') && page.includes(`src="${jpg}"`), 'Save writes the letter page into the folder');
  check(page.includes('<meta name="robots" content="noindex, nofollow'), 'the saved page asks crawlers to stay away');
  const saved = fs.readFileSync(path.join(site, jpg));
  check(!saved.includes('Exif') && !saved.includes(SECRET), 'the saved photo carries no camera metadata or location');
  const savedSize = probe(path.join(site, jpg));
  check(savedSize.width === savedSize.height, 'the saved photo is the cropped one', JSON.stringify(savedSize));
  for (const gif of gifs) {
    const g = probe(path.join(site, gif));
    check(g.width === 160 && g.height === 120 && g.frames >= 28 && g.frames <= 31, `${gif} is a 2 second, 15 frames a second GIF`, JSON.stringify(g));
  }
  check(fs.readFileSync(path.join(site, 'index.html'), 'utf8') === fs.readFileSync(path.join(repo, 'index.html'), 'utf8'), 'the home page is left alone until the letter is linked');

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

  // --- unsaved work survives a reload
  await frame('#canvas');
  await click(await css('[data-tile] img'));
  await frame(null);
  await click(await button('//nav[@id="bar"]', 'Take out'));
  check((await state()) === 'Unsaved changes', 'taking a photo out marks the letter as changed');
  await sleep(700);
  await wd('POST', '/url', { url });
  await until(async () => (await state()) === 'Unsaved changes', 'the unsaved change to come back after a reload');
  check((await blocks()).find((b) => b.type === 'row').tiles.length === gifs.length, 'unsaved work is restored after a reload');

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
