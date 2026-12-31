#!/usr/bin/env node
// Runs the site and the editor from a checkout, for working offline or on the editor itself.
//   node editor/serve.js            http://localhost:8026/editor/
//   node editor/serve.js --lan      also reachable from a phone on the same network
// Everything goes straight to the files in this folder, as it is done, and every browser that has the
// editor open from here sees it at once: several people can work on one letter together.
// Nothing is committed or pushed for you: run git add, git commit and git push yourself when the
// letter is ready. Originals of photos and videos are kept in editor/.work/, which git ignores.
// The hosted editor (…/editor/ on the site) needs none of this.

import http from 'node:http';
import { promises as fs, createReadStream, createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const port = Number(args[args.indexOf('--port') + 1]) || 8026;
const lan = args.includes('--lan');

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp', '.mp4': 'video/mp4', '.webm': 'video/webm',
  '.txt': 'text/plain; charset=utf-8',
};
// The only files the editor may write: letter pages, the home page, and pictures.
const WRITABLE = /^(\d{4}letter\.html|index\.html|\d{4}pics\/[A-Za-z0-9][A-Za-z0-9._-]*)$/;
const PRIVATE_HOST = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)(:\d+)?$/;

const workDir = path.join(root, 'editor', '.work');
const YEAR = /^\d{4}$/, ID = /^[a-z0-9]{4,40}$/;

// Every open editor listens here and is told of each change as it lands.
const listeners = new Set();
const present = new Map();   // browser → where it is working
function tell(event) {
  const line = `data: ${JSON.stringify(event)}\n\n`;
  for (const res of listeners) res.write(line);
}
setInterval(() => { for (const res of listeners) res.write(': still here\n\n'); }, 20000).unref();

// What is known about a year's pictures beyond the files themselves: how each was made (meta) and
// which originals are kept (sources). One small file a year; changes to it happen one at a time.
const works = new Map();
async function work(year) {
  if (!works.has(year)) {
    let data = { meta: {}, sources: {} };
    try { data = { ...data, ...JSON.parse(await fs.readFile(path.join(workDir, year, 'work.json'), 'utf8')) }; } catch { /* nothing kept yet */ }
    works.set(year, { data, writing: Promise.resolve() });
  }
  return works.get(year);
}
async function changeWork(year, change) {
  const w = await work(year);
  change(w.data);
  const text = JSON.stringify(w.data);
  w.writing = w.writing.then(async () => {
    await fs.mkdir(path.join(workDir, year), { recursive: true });
    await fs.writeFile(path.join(workDir, year, 'work.json.new'), text);
    await fs.rename(path.join(workDir, year, 'work.json.new'), path.join(workDir, year, 'work.json'));
  }).catch((err) => console.error('Could not write work.json:', err.message));
  await w.writing;
}

const inside = (rel) => {
  const full = path.resolve(root, rel);
  return full === root || full.startsWith(root + path.sep) ? full : null;
};
const version = (stat) => `${Math.round(stat.mtimeMs)}-${stat.size}`;
const send = (res, status, body, headers = {}) => {
  res.writeHead(status, { 'Cache-Control': 'no-store', ...headers });
  res.end(body);
};
const json = (res, status, data) => send(res, status, JSON.stringify(data), { 'Content-Type': 'application/json' });

async function body(req, limit = 96 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error('too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// Send a file, whole or the part asked for. Safari will not play a video unless it can ask for parts.
async function sendFile(req, res, full, stat, headers) {
  headers = { 'Cache-Control': 'no-store', 'Content-Length': stat.size, 'Accept-Ranges': 'bytes', ...headers };
  if (req.method === 'HEAD') { res.writeHead(200, headers); return res.end(); }
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  let start = 0, end = stat.size - 1, status = 200;
  if (range && (range[1] || range[2]) && stat.size) {
    start = range[1] ? Number(range[1]) : Math.max(0, stat.size - Number(range[2]));
    end = range[1] && range[2] ? Math.min(Number(range[2]), stat.size - 1) : stat.size - 1;
    if (start > end) return send(res, 416, '', { 'Content-Range': `bytes */${stat.size}` });
    status = 206;
    headers = { ...headers, 'Content-Length': end - start + 1, 'Content-Range': `bytes ${start}-${end}/${stat.size}` };
  }
  res.writeHead(status, headers);
  if (!stat.size) return res.end();
  await pipeline(createReadStream(full, { start, end }), res).catch(() => {});   // the reader went away
}

// When a photo or video was taken, in milliseconds, or null. From the file name when it carries the
// date (20260125_142034.mp4), else from the date a camera writes inside a photo.
async function takenOf(name, file) {
  const at = (y, mo, d, h, mi, s) => { const t = new Date(+y, mo - 1, +d, +h, +mi, +s).getTime(); return Number.isFinite(t) && +y > 1990 && +y < 2100 && mo >= 1 && mo <= 12 ? t : null; };
  const named = /(?:^|\D)(20\d\d)(\d\d)(\d\d)[_-]?(\d\d)(\d\d)(\d\d)(?:\D|$)/.exec(name);
  if (named && at(...named.slice(1))) return at(...named.slice(1));
  try {
    const handle = await fs.open(file);
    const head = Buffer.alloc(1 << 20);
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    await handle.close();
    const inside = /((?:19|20)\d\d):(\d\d):(\d\d) (\d\d):(\d\d):(\d\d)/.exec(head.toString('latin1', 0, bytesRead));
    if (inside) return at(...inside.slice(1));
  } catch { /* no file to look in */ }
  return null;
}

const proxies = new Map();   // conversions under way, so two people asking share one
const run = (cmd, args) => new Promise((resolve, reject) => execFile(cmd, args, { maxBuffer: 1 << 24 }, (err, out) => (err ? reject(new Error(err.code === 'ENOENT' ? `${cmd} is not installed (editor/setup.sh --test installs it)` : String(err.message).split('\n').slice(-3).join(' '))) : resolve(out))));
async function makeProxy(from, to) {
  const transfer = await run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=color_transfer', '-of', 'csv=p=0', from]).catch(() => '');
  const size = "scale='min(1280,iw)':-2";
  const plain = `${size},format=yuv420p`;
  // HDR (HLG or PQ) has to be brought down to ordinary colours, or it comes out grey and flat.
  const hdr = `zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,${plain}`;
  const encode = (filter) => run('ffmpeg', ['-v', 'error', '-y', '-i', from, '-vf', filter, '-an', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-movflags', '+faststart', '-f', 'mp4', `${to}.new`]);
  if (/arib-std-b67|smpte2084/.test(transfer)) await encode(hdr).catch(() => encode(plain)); else await encode(plain);
  await fs.rename(`${to}.new`, to);
}

// Cut a clip from an original as a silent H.264 MP4, which every browser and phone plays. All numbers are
// checked by the caller. Metadata (the place it was filmed, for one) is left out.
let cuts = 0;
async function cutClip(from, to, c) {
  const crop = `crop=iw*${c.w}:ih*${c.h}:iw*${c.x}:ih*${c.y}`;
  await run('ffmpeg', ['-v', 'error', '-y', '-ss', `${c.start}`, '-t', `${c.end - c.start}`, '-i', from, '-map', '0:v:0', '-an', '-map_metadata', '-1', '-map_chapters', '-1',
    '-vf', `${crop},setpts=(PTS-STARTPTS)/${c.speed},fps=${c.fps},scale=${c.width}:${c.height}:flags=lanczos,setsar=1,format=yuv420p`,
    '-c:v', 'libx264', '-profile:v', 'main', '-preset', 'slow', '-crf', `${c.crf}`, '-movflags', '+faststart', '-f', 'mp4', to]);
}

// Originals: kept beside the site, not in it. /api/work/…?year=2026
async function workApi(req, res, url, name) {
  const year = url.searchParams.get('year') || '', by = url.searchParams.get('by') || '';
  if (!YEAR.test(year)) return send(res, 400, 'Which year?');
  const w = await work(year);
  if (name === 'work') {
    // Originals kept before capture dates were recorded get theirs worked out now, once.
    const undated = Object.values(w.data.sources).filter((x) => x.taken === undefined);
    if (undated.length) {
      const dates = new Map();
      for (const x of undated) dates.set(x.id, await takenOf(x.name, path.join(workDir, year, `${x.id}.original`)));
      await changeWork(year, (data) => { for (const [id, taken] of dates) if (data.sources[id]) data.sources[id].taken = taken; });
    }
    return json(res, 200, { meta: w.data.meta, sources: Object.values(w.data.sources) });
  }

  // A copy of a video that any browser can read (H.264, ordinary colours), made here with ffmpeg the
  // first time it is asked for. Phone videos are often HEVC in HDR, which many browsers show as black.
  if (name === 'work/proxy') {
    const id = url.searchParams.get('id') || '';
    if (!ID.test(id) || !w.data.sources[id]) return send(res, 404, 'Not found');
    const from = path.join(workDir, year, `${id}.original`), to = path.join(workDir, year, `${id}.proxy.mp4`);
    try {
      await fs.stat(to).catch(() => { proxies.set(to, proxies.get(to) || makeProxy(from, to).finally(() => proxies.delete(to))); return proxies.get(to); });
      return await sendFile(req, res, to, await fs.stat(to), { 'Content-Type': 'video/mp4' });
    } catch (err) { return send(res, 501, `The laptop could not convert this video: ${err.message}`); }
  }

  if (name === 'work/clip' && req.method === 'POST') {
    const id = url.searchParams.get('id') || '';
    if (!ID.test(id) || !w.data.sources[id]) return send(res, 404, 'The video has not reached the laptop yet.');
    const c = {};
    const limits = { start: [0, 1e5], end: [0, 1e5], x: [0, 1], y: [0, 1], w: [0.01, 1], h: [0.01, 1], width: [2, 1920], height: [2, 1920], fps: [1, 60], speed: [0.1, 16], crf: [15, 40] };
    for (const [key, [low, high]] of Object.entries(limits)) {
      c[key] = Number(url.searchParams.get(key) || NaN);
      if (!(c[key] >= low && c[key] <= high)) return send(res, 400, `Not a usable ${key}.`);
    }
    if (!(c.end > c.start) || c.width % 2 || c.height % 2) return send(res, 400, 'Not a usable clip.');
    const proxy = path.join(workDir, year, `${id}.proxy.mp4`), out = path.join(workDir, year, `cut-${process.pid}-${++cuts}.mp4`);
    try {
      await cutClip(await fs.stat(proxy).then(() => proxy, () => path.join(workDir, year, `${id}.original`)), out, c);
      return send(res, 200, await fs.readFile(out), { 'Content-Type': 'video/mp4' });
    } catch (err) { return send(res, 501, `could not cut the clip: ${err.message}`); } finally { await fs.rm(out, { force: true }); }
  }

  if (name === 'work/meta') {
    const rel = url.searchParams.get('path') || '';
    if (!WRITABLE.test(rel)) return send(res, 403, 'Not a picture of the site.');
    const entry = req.method === 'PUT' ? JSON.parse((await body(req, 1e6)).toString('utf8')) : null;
    if (req.method !== 'PUT' && req.method !== 'DELETE') return send(res, 405, '');
    await changeWork(year, (data) => { if (entry) data.meta[rel] = entry; else delete data.meta[rel]; });
    tell({ type: 'meta', year, path: rel, entry, by });
    return json(res, 200, {});
  }

  const id = url.searchParams.get('id') || '';
  if (!ID.test(id)) return send(res, 400, 'Which original?');
  const file = path.join(workDir, year, name === 'work/poster' ? `${id}.poster.jpg` : `${id}.original`);
  if (name !== 'work/source' && name !== 'work/poster') return send(res, 404, 'Not found');
  if (req.method === 'GET' || req.method === 'HEAD') {
    try {
      const known = w.data.sources[id];
      const type = name === 'work/poster' ? 'image/jpeg' : (known && known.type) || 'application/octet-stream';
      return await sendFile(req, res, file, await fs.stat(file), { 'Content-Type': type });
    } catch { return send(res, 404, 'Not found'); }
  }
  if (req.method === 'PUT') {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await pipeline(req, createWriteStream(`${file}.new`));       // straight to disk: a video can be large
    await fs.rename(`${file}.new`, file);
    const size = (await fs.stat(file)).size;
    await changeWork(year, (data) => {
      if (name === 'work/poster') { if (data.sources[id]) Object.assign(data.sources[id], { poster: true, seconds: Number(url.searchParams.get('seconds')) || 0 }); return; }
      data.sources[id] = { ...data.sources[id], id, size, kind: url.searchParams.get('kind') === 'video' ? 'video' : 'image',
        name: (url.searchParams.get('name') || 'original').slice(0, 200), type: (req.headers['content-type'] || '').slice(0, 80) };
    });
    if (name === 'work/source') {
      const taken = (await takenOf(w.data.sources[id].name, file)) ?? (Number(url.searchParams.get('taken')) || null);
      await changeWork(year, (data) => { data.sources[id].taken = taken; });
    }
    if (w.data.sources[id]) tell({ type: 'source', year, source: w.data.sources[id], by });
    return json(res, 200, { source: w.data.sources[id] || null });
  }
  if (req.method === 'DELETE') {
    await fs.rm(file, { force: true });
    await fs.rm(path.join(workDir, year, `${id}.poster.jpg`), { force: true });
    await fs.rm(path.join(workDir, year, `${id}.proxy.mp4`), { force: true });
    await changeWork(year, (data) => { delete data.sources[id]; });
    tell({ type: 'source', year, id, gone: true, by });
    return json(res, 200, {});
  }
  return send(res, 405, '');
}

// Which version of the editor this folder holds. Open windows compare it with the one they loaded, and
// load themselves again after an update: windows running different versions undo each other's work.
async function codeVersion() {
  const seen = [];
  for (const dir of ['editor', 'editor/js']) {
    for (const name of (await fs.readdir(path.join(root, dir))).sort()) {
      if (/\.(js|css|html)$/.test(name) && name !== 'serve.js') seen.push(`${name}:${version(await fs.stat(path.join(root, dir, name)))}`);
    }
  }
  let n = 5381;
  for (const c of seen.join()) n = ((n * 33) ^ c.charCodeAt(0)) >>> 0;
  return n.toString(36);
}

async function api(req, res, url) {
  const name = url.pathname.slice(5);
  if (name === 'ping') return json(res, 200, { app: 'letter-editor', root: path.basename(root), shared: true, code: await codeVersion() });

  if (name === 'events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write('retry: 2000\n\n');
    const who = url.searchParams.get('by') || '';
    listeners.add(res);
    // Tell the newcomer where everyone is; tell everyone when this one leaves.
    for (const [by, at] of present) res.write(`data: ${JSON.stringify({ type: 'presence', by, at })}\n\n`);
    req.on('close', () => {
      listeners.delete(res);
      if (present.delete(who)) tell({ type: 'presence', by: who, gone: true });
    });
    return undefined;
  }
  // Where each person is working, so the others can see it and keep out of the way.
  if (name === 'presence' && req.method === 'POST') {
    const by = url.searchParams.get('by') || '';
    if (!ID.test(by)) return send(res, 400, 'Who?');
    const at = JSON.parse((await body(req, 4000)).toString('utf8'));
    present.set(by, at);
    tell({ type: 'presence', by, at });
    return json(res, 200, {});
  }
  if (name === 'work' || name.startsWith('work/')) return workApi(req, res, url, name);

  // How much is waiting to be committed and pushed, so the editor can say so.
  if (name === 'git') {
    const git = (...args) => new Promise((resolve) => execFile('git', ['-C', root, ...args], (err, out) => resolve(err ? null : out)));
    const changed = await git('status', '--porcelain');
    const ahead = await git('rev-list', '--count', '@{upstream}..HEAD');
    return json(res, 200, { repo: changed !== null, changed: changed ? changed.split('\n').filter(Boolean).length : 0, ahead: ahead === null ? null : Number(ahead) });
  }

  if (name === 'list') {
    const dir = inside(url.searchParams.get('dir') || '');
    if (!dir) return json(res, 400, []);
    const rel = path.relative(root, dir);
    try {
      const out = [];
      for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        if (!entry.isFile() || entry.name.startsWith('.')) continue;
        const stat = await fs.stat(path.join(dir, entry.name));
        out.push({ name: entry.name, path: path.posix.join(rel.split(path.sep).join('/'), entry.name), size: stat.size, version: version(stat) });
      }
      return json(res, 200, out);
    } catch { return json(res, 200, []); }
  }

  if (name === 'file') {
    const rel = url.searchParams.get('path') || '';
    const full = WRITABLE.test(rel) ? inside(rel) : null;
    if (!full) return send(res, 403, 'The editor only writes letter pages, the home page and pictures.');
    const by = url.searchParams.get('by') || '';
    if (req.method === 'PUT') {
      const data = await body(req);
      // A window opened before the editor sent its version can bring back what others deleted.
      if (/letter\.html$/.test(rel) && !url.searchParams.get('code')) return send(res, 426, 'Reload this page: it runs an old version of the editor.');
      // "base" is the version the writer last saw ("" for a file that should not exist yet). When
      // someone else got there first the write is refused, and the writer combines the two and tries again.
      if (url.searchParams.has('base')) {
        const now = await fs.stat(full).then(version, () => '');
        if (now !== url.searchParams.get('base')) return json(res, 409, { version: now });
      }
      await fs.mkdir(path.dirname(full), { recursive: true });
      const fresh = path.join(path.dirname(full), `.${path.basename(full)}.new`);
      await fs.writeFile(fresh, data);
      await fs.rename(fresh, full);
      const stat = await fs.stat(full);
      tell({ type: 'file', path: rel, size: stat.size, version: version(stat), by });
      return json(res, 200, { version: version(stat), size: stat.size });
    }
    if (req.method === 'DELETE') {
      await fs.rm(full, { force: true });
      tell({ type: 'file', path: rel, gone: true, by });
      return json(res, 200, {});
    }
  }

  // Google Photos does not let a web page download a picked photo directly; fetch it here instead.
  if (name === 'gphoto') {
    const target = new URL(url.searchParams.get('url') || 'x:');
    if (target.protocol !== 'https:' || !/(^|\.)googleusercontent\.com$/.test(target.hostname)) return send(res, 403, 'Not a Google Photos address.');
    const upstream = await fetch(target, { headers: { Authorization: req.headers.authorization || '' } });
    res.writeHead(upstream.status, { 'Content-Type': upstream.headers.get('content-type') || 'application/octet-stream', 'Cache-Control': 'no-store' });
    return res.end(Buffer.from(await upstream.arrayBuffer()));
  }

  return send(res, 404, 'Not found');
}

async function serveFile(req, res, url) {
  let rel = decodeURIComponent(url.pathname).replace(/^\/+/, '');
  if (rel === '' ) rel = 'index.html';
  let full = inside(rel);
  if (!full || rel.split('/').some((part) => part.startsWith('.'))) return send(res, 403, 'Forbidden');
  try {
    let stat = await fs.stat(full);
    if (stat.isDirectory()) {
      if (!url.pathname.endsWith('/')) return send(res, 302, '', { Location: `${url.pathname}/` });
      full = path.join(full, 'index.html');
      stat = await fs.stat(full);
    }
    const headers = { 'Content-Type': TYPES[path.extname(full).toLowerCase()] || 'application/octet-stream', 'X-Version': version(stat) };
    // Asked for by version (?v=…): that file never changes under that address, so the browser may keep it.
    if (url.searchParams.get('v') === version(stat)) headers['Cache-Control'] = 'private, max-age=31536000, immutable';
    return await sendFile(req, res, full, stat, headers);
  } catch { return send(res, 404, 'Not found'); }
}

http.createServer(async (req, res) => {
  try {
    // Only this computer (or, with --lan, this network), and only pages served from here may write.
    const host = req.headers.host || '';
    if (!PRIVATE_HOST.test(host)) return send(res, 403, 'Forbidden');
    const origin = req.headers.origin;
    if (req.method !== 'GET' && req.method !== 'HEAD' && (!origin || new URL(origin).host !== host)) return send(res, 403, 'Forbidden');
    const url = new URL(req.url, `http://${host}`);
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    return await serveFile(req, res, url);
  } catch (err) {
    send(res, 500, String(err.message || err));
  }
}).listen(port, lan ? '0.0.0.0' : '127.0.0.1', () => {
  console.log(`Letter editor: http://localhost:${port}/editor/${lan ? '  (and this computer\'s address on your network)' : ''}`);
});
