// Small helpers shared by the editor's modules.

// h('button.primary', { onclick }, 'Save') → element
export function h(spec, props = {}, ...children) {
  const [tag, ...classes] = spec.split('.');
  const el = document.createElement(tag || 'div');
  if (classes.length) el.className = classes.join(' ');
  for (const [k, v] of Object.entries(props || {})) {
    if (v === false || v == null) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k in el && k !== 'list') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...children.flat().filter((c) => c != null && c !== false));
  return el;
}

export const slug = (name) => name.toLowerCase().replace(/\.[a-z0-9]+$/, '').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'photo';

export const fmtBytes = (n) => (n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);

export const fmtTime = (t) => `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, '0')}`;

export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// Settings and logins stay in this browser. By default they last for the tab's session;
// "remember on this device" moves them to local storage. Nothing is written to the repository.
const KEY = 'letter-editor';
const read = (area) => { try { return JSON.parse(area.getItem(KEY)) || {}; } catch { return {}; } };
export const settings = {
  get all() { return { ...read(localStorage), ...read(sessionStorage) }; },
  get remembered() { return Object.keys(read(localStorage)).length > 0; },
  save(values, remember) {
    sessionStorage.setItem(KEY, JSON.stringify(values));
    if (remember) localStorage.setItem(KEY, JSON.stringify(values));
    else localStorage.removeItem(KEY);
  },
  clear() { sessionStorage.removeItem(KEY); localStorage.removeItem(KEY); },
};

// A modal sheet built on <dialog>. Resolves with whatever close(value) is given.
export function sheet(title, build, { wide = false } = {}) {
  return new Promise((resolve) => {
    const dialog = h('dialog.sheet' + (wide ? '.wide' : ''));
    let result;
    const close = (value) => { result = value; dialog.close(); };
    const body = h('div.sheet-body');
    dialog.append(
      h('header.sheet-head', {}, h('h2', {}, title), h('button.icon', { 'aria-label': 'Close', onclick: () => close() }, '✕')),
      body,
    );
    dialog.addEventListener('close', () => { dialog.remove(); resolve(result); });
    document.body.append(dialog);
    body.append(...[build(close, dialog)].flat().filter(Boolean));
    dialog.showModal();
  });
}

let toastTimer;
export function toast(message, kind = '') {
  let el = document.getElementById('toast');
  if (!el) { el = h('div', { id: 'toast', role: 'status' }); document.body.append(el); }
  // A toast must sit above an open dialog, so it rides in the top layer with it.
  const open = [...document.querySelectorAll('dialog[open]')].pop();
  (open || document.body).append(el);
  el.textContent = message;
  el.className = `show ${kind}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = ''; }, kind === 'error' ? 9000 : 3500);
}
