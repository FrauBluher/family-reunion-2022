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

// Originals: kept beside the site, not in it. /api/work/…?year=2026
async function workApi(req, res, url, name) {
  const year = url.searchParams.get('year') || '', by = url.searchParams.get('by') || '';
  if (!YEAR.test(year)) return send(res, 400, 'Which year?');
  const w = await work(year);
  if (name === 'work') return json(res, 200, { meta: w.data.meta, sources: Object.values(w.data.sources) });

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
    if (w.data.sources[id]) tell({ type: 'source', year, source: w.data.sources[id], by });
    return json(res, 200, {});
  }
  if (req.method === 'DELETE') {
    await fs.rm(file, { force: true });
    await fs.rm(path.join(workDir, year, `${id}.poster.jpg`), { force: true });
    await changeWork(year, (data) => { delete data.sources[id]; });
    tell({ type: 'source', year, id, gone: true, by });
    return json(res, 200, {});
  }
  return send(res, 405, '');
}

async function api(req, res, url) {
  const name = url.pathname.slice(5);
  if (name === 'ping') return json(res, 200, { app: 'letter-editor', root: path.basename(root), shared: true });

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
