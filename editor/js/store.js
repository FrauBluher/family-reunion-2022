// Where the site's files are read from and written to.
//   GitHubStore: the repository itself, through GitHub's API, from any browser.
//   LocalStore:  a checkout on this computer, through editor/serve.js.
// Both answer the same five calls: list, readText, exists, commit, url.

const b64 = async (blob) => {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
};
const toBlob = (f) => (f.blob ? f.blob : new Blob([f.text], { type: 'text/html' }));

export class GitHubStore {
  kind = 'github';
  constructor({ owner, repo, branch, token }) { Object.assign(this, { owner, repo, branch, token }); }
  get label() { return `${this.owner}/${this.repo} · ${this.branch}`; }
  get ready() { return Boolean(this.token); }

  async api(path, opts = {}) {
    const res = await fetch(`https://api.github.com/repos/${this.owner}/${this.repo}/${path}`, {
      ...opts,
      cache: 'no-store',
      headers: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
        ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
      },
    });
    if (res.status === 404 && opts.missingOk) return null;
    if (!res.ok) {
      let detail = '';
      try { detail = (await res.json()).message || ''; } catch { /* not JSON */ }
      const hint = res.status === 401 ? ' The token was not accepted.'
        : res.status === 403 || res.status === 404 ? ' Check that the token covers this repository with Contents: read and write.' : '';
      throw new Error(`GitHub said ${res.status}${detail ? `: ${detail}` : ''}.${hint}`);
    }
    return res.status === 204 ? null : res.json();
  }

  // Confirms the token can write, and returns who it belongs to.
  async check() {
    const repo = await this.api('');
    if (repo.permissions && !repo.permissions.push) throw new Error('This token can read the repository but cannot write to it.');
    return repo;
  }

  async list(dir) {
    const items = await this.api(`contents${dir ? `/${dir}` : ''}?ref=${encodeURIComponent(this.branch)}`, { missingOk: true });
    if (!Array.isArray(items)) return [];
    return items.filter((i) => i.type === 'file').map((i) => ({ name: i.name, path: i.path, size: i.size }));
  }

  async readText(path) {
    const file = await this.api(`contents/${path}?ref=${encodeURIComponent(this.branch)}`, { missingOk: true });
    if (!file) return null;
    const bytes = Uint8Array.from(atob(file.content.replace(/\s/g, '')), (c) => c.charCodeAt(0));
    return { text: new TextDecoder().decode(bytes), version: file.sha };
  }

  async version(path) {
    const file = await this.api(`contents/${path}?ref=${encodeURIComponent(this.branch)}`, { missingOk: true });
    return file ? file.sha : null;
  }

  // One commit for the whole save: every picture, the page, the home page.
  async commit({ files = [], deletes = [], message, onProgress = () => {} }) {
    const ref = await this.api(`git/ref/heads/${encodeURIComponent(this.branch)}`);
    const parent = ref.object.sha;
    const base = (await this.api(`git/commits/${parent}`)).tree.sha;
    const tree = [];
    let done = 0;
    for (const f of files) {
      onProgress(done++, files.length, f.path);
      const blob = await this.api('git/blobs', { method: 'POST', body: JSON.stringify({ content: await b64(toBlob(f)), encoding: 'base64' }) });
      tree.push({ path: f.path, mode: '100644', type: 'blob', sha: blob.sha });
    }
    for (const path of deletes) tree.push({ path, mode: '100644', type: 'blob', sha: null });
    onProgress(files.length, files.length, '');
    const next = await this.api('git/trees', { method: 'POST', body: JSON.stringify({ base_tree: base, tree }) });
    const commit = await this.api('git/commits', { method: 'POST', body: JSON.stringify({ message, tree: next.sha, parents: [parent] }) });
    await this.api(`git/refs/heads/${encodeURIComponent(this.branch)}`, { method: 'PATCH', body: JSON.stringify({ sha: commit.sha }) });
    const versions = {};
    for (const t of tree) if (t.sha) versions[t.path] = t.sha;
    return { versions, id: commit.sha, url: commit.html_url };
  }

  // The published site can lag a minute behind a commit, so pictures have a second address.
  url(path) { return new URL(`../${path}`, location.href).href; }
  fallbackUrl(path) { return `https://raw.githubusercontent.com/${this.owner}/${this.repo}/${this.branch}/${path}`; }
}

export class LocalStore {
  kind = 'local';
  ready = true;
  // The folder is shared: everything is written to it as it is done, and every browser that has
  // the editor open from the same computer is told. me tells this browser's own changes apart.
  shared = true;
  me = Math.random().toString(36).slice(2, 10);
  versions = new Map();   // path → version, so a picture someone changed is fetched again
  constructor(info) { this.info = info; }
  get label() { return `folder “${this.info.root}” on ${this.onThisComputer ? 'this computer' : 'the laptop'}`; }
  get onThisComputer() { return /^(localhost|127\.|\[::1\])/.test(location.host); }

  async check() { return this.info; }

  // Has the editor itself been updated since this window loaded it?
  async outdated() {
    const now = await (await fetch('/api/ping', { cache: 'no-store' })).json();
    return Boolean(now.code) && now.code !== this.info.code;
  }

  async list(dir) {
    const res = await fetch(`/api/list?dir=${encodeURIComponent(dir)}`, { cache: 'no-store' });
    const files = res.ok ? await res.json() : [];
    for (const f of files) this.versions.set(f.path, f.version);
    return files;
  }

  async readText(path) {
    const res = await fetch(`/${path}`, { cache: 'no-store' });
    if (!res.ok) return null;
    return { text: await res.text(), version: res.headers.get('X-Version') };
  }

  async version(path) {
    const res = await fetch(`/${path}`, { method: 'HEAD', cache: 'no-store' });
    return res.ok ? res.headers.get('X-Version') : null;
  }

  async send(method, url, body, type) {
    let res;
    try {
      res = await fetch(`${url}${url.includes('?') ? '&' : '?'}by=${this.me}&code=${this.info.code || ''}`, { method, body, headers: type ? { 'Content-Type': type } : undefined });
    } catch { throw new Error('The laptop could not be reached.'); }
    if (res.status === 409) throw Object.assign(new Error('Someone else saved first.'), { conflict: true });
    if (!res.ok) throw new Error(`The laptop said ${res.status}: ${await res.text()}`);
    return res.json();
  }

  // Write one file. base: the version last seen, to be refused (err.conflict) if someone else has
  // saved since; null for a file that should not exist yet; leave out to write regardless.
  async write(path, data, base) {
    const blob = typeof data === 'string' ? new Blob([data], { type: 'text/html' }) : data;
    const out = await this.send('PUT', `/api/file?path=${encodeURIComponent(path)}${base === undefined ? '' : `&base=${encodeURIComponent(base || '')}`}`, blob);
    this.versions.set(path, out.version);
    return out;
  }
  async remove(path) {
    await this.send('DELETE', `/api/file?path=${encodeURIComponent(path)}`);
    this.versions.delete(path);
  }

  // Originals and how each picture was made, kept beside the site for everyone working on it.
  async work(year) {
    const res = await fetch(`/api/work?year=${year}`, { cache: 'no-store' });
    return res.ok ? res.json() : { meta: {}, sources: [] };
  }
  putMeta(year, path, entry) {
    const url = `/api/work/meta?year=${year}&path=${encodeURIComponent(path)}`;
    return entry ? this.send('PUT', url, JSON.stringify(entry), 'application/json') : this.send('DELETE', url);
  }
  putSource(year, source) {
    return this.send('PUT', `/api/work/source?year=${year}&id=${source.id}&kind=${source.kind}&taken=${source.taken || ''}&name=${encodeURIComponent(source.name)}`, source.blob, source.blob.type || 'application/octet-stream');
  }
  removeSource(year, id) { return this.send('DELETE', `/api/work/source?year=${year}&id=${id}`); }
  sourceUrl(year, id) { return `/api/work/source?year=${year}&id=${id}`; }
  // The same video converted on the laptop into a form every browser can read.
  proxyUrl(year, id) { return `/api/work/proxy?year=${year}&id=${id}`; }
  // A clip cut on the laptop, as H.264 MP4. c: start, end, x, y, w, h (shares of the picture), width, height, fps, speed, crf.
  async cutClip(year, id, c) {
    const res = await fetch(`/api/work/clip?${new URLSearchParams({ year, id, ...c })}`, { method: 'POST' }).catch(() => { throw new Error('The laptop could not be reached.'); });
    if (!res.ok) throw new Error(`The laptop ${await res.text()} GIF works without it.`);
    return res.blob();
  }
  putPoster(year, id, blob, seconds = 0) { return this.send('PUT', `/api/work/poster?year=${year}&id=${id}&seconds=${Math.round(seconds * 10) / 10}`, blob, 'image/jpeg'); }
  posterUrl(year, id) { return `/api/work/poster?year=${year}&id=${id}`; }

  // Hear of every change made through the laptop. onOpen runs each time the line (re)opens: what
  // was missed while it was down has to be read afresh.
  listen(onEvent, onOpen) {
    const events = new EventSource(`/api/events?by=${this.me}`);
    events.onopen = onOpen;
    events.onmessage = (e) => { const event = JSON.parse(e.data); if (event.by !== this.me) onEvent(event); };
    return events;
  }

  // Say where this browser is working, for the others to see.
  announce(at) { return this.send('POST', '/api/presence', JSON.stringify(at), 'application/json').catch(() => {}); }

  async commit({ files = [], deletes = [], onProgress = () => {} }) {
    const versions = {};
    let done = 0;
    for (const f of files) {
      onProgress(done++, files.length, f.path);
      versions[f.path] = (await this.write(f.path, toBlob(f))).version;
    }
    for (const path of deletes) await this.remove(path);
    onProgress(files.length, files.length, '');
    return { versions };
  }

  // What git sees in the folder: files changed since the last commit, commits not yet pushed.
  async pendingGit() {
    try { return await (await fetch('/api/git', { cache: 'no-store' })).json(); } catch { return null; }
  }

  url(path) {
    const v = this.versions.get(path);
    return new URL(`/${path}${v ? `?v=${v}` : ''}`, location.href).href;
  }
  fallbackUrl() { return null; }
}

// serve.js answers /api/ping; anywhere else the editor talks to GitHub.
export async function detectLocal() {
  if (!/^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[::1\])/.test(location.host)) return null;
  try {
    const res = await fetch('/api/ping', { cache: 'no-store' });
    const info = res.ok ? await res.json() : null;
    return info && info.app === 'letter-editor' ? info : null;
  } catch { return null; }
}
