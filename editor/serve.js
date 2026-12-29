#!/usr/bin/env node
// Runs the site and the editor from a checkout, for working offline or on the editor itself.
//   node editor/serve.js            http://localhost:8026/editor/
//   node editor/serve.js --lan      also reachable from a phone on the same network
// Saves go straight to the files in this folder. Nothing is committed or pushed for you:
// run git add, git commit and git push yourself when the letter is ready.
// The hosted editor (…/editor/ on the site) needs none of this.

import http from 'node:http';
import { promises as fs } from 'node:fs';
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

async function api(req, res, url) {
  const name = url.pathname.slice(5);
  if (name === 'ping') return json(res, 200, { app: 'letter-editor', root: path.basename(root) });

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
        out.push({ name: entry.name, path: path.posix.join(rel.split(path.sep).join('/'), entry.name), size: stat.size });
      }
      return json(res, 200, out);
    } catch { return json(res, 200, []); }
  }

  if (name === 'file') {
    const rel = url.searchParams.get('path') || '';
    const full = WRITABLE.test(rel) ? inside(rel) : null;
    if (!full) return send(res, 403, 'The editor only writes letter pages, the home page and pictures.');
    if (req.method === 'PUT') {
      await fs.mkdir(path.dirname(full), { recursive: true });
      await fs.writeFile(full, await body(req));
      return json(res, 200, { version: version(await fs.stat(full)) });
    }
    if (req.method === 'DELETE') {
      await fs.rm(full, { force: true });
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
    const headers = { 'Content-Type': TYPES[path.extname(full).toLowerCase()] || 'application/octet-stream', 'Content-Length': stat.size, 'X-Version': version(stat) };
    headers['Accept-Ranges'] = 'bytes';
    if (req.method === 'HEAD') return send(res, 200, '', headers);
    // Safari will not play a video unless it can ask for parts of the file.
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (range && (range[1] || range[2]) && stat.size) {
      const start = range[1] ? Number(range[1]) : Math.max(0, stat.size - Number(range[2]));
      const end = range[1] && range[2] ? Math.min(Number(range[2]), stat.size - 1) : stat.size - 1;
      if (start > end) return send(res, 416, '', { 'Content-Range': `bytes */${stat.size}` });
      const file = await fs.open(full);
      const part = Buffer.alloc(end - start + 1);
      await file.read(part, 0, part.length, start);
      await file.close();
      return send(res, 206, part, { ...headers, 'Content-Length': part.length, 'Content-Range': `bytes ${start}-${end}/${stat.size}` });
    }
    return send(res, 200, await fs.readFile(full), headers);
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
