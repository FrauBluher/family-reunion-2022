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
  constructor(info) { this.info = info; }
  get label() { return `folder “${this.info.root}” on this computer`; }

  async check() { return this.info; }

  async list(dir) {
    const res = await fetch(`/api/list?dir=${encodeURIComponent(dir)}`, { cache: 'no-store' });
    return res.ok ? res.json() : [];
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

  async commit({ files = [], deletes = [], onProgress = () => {} }) {
    const versions = {};
    let done = 0;
    for (const f of files) {
      onProgress(done++, files.length, f.path);
      const res = await fetch(`/api/file?path=${encodeURIComponent(f.path)}`, { method: 'PUT', body: toBlob(f) });
      if (!res.ok) throw new Error(`Could not write ${f.path}: ${await res.text()}`);
      versions[f.path] = (await res.json()).version;
    }
    for (const path of deletes) await fetch(`/api/file?path=${encodeURIComponent(path)}`, { method: 'DELETE' });
    onProgress(files.length, files.length, '');
    return { versions };
  }

  // What git sees in the folder: files changed since the last commit, commits not yet pushed.
  async pendingGit() {
    try { return await (await fetch('/api/git', { cache: 'no-store' })).json(); } catch { return null; }
  }

  url(path) { return new URL(`/${path}`, location.href).href; }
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
