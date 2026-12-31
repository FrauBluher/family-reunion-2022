// Light or dark, for the editor only: the letter as visitors see it is never changed.
// The choice belongs to this browser. "auto" follows the device, also when it switches in the evening.
// A plain script, loaded in the page's head, so a dark screen does not flash white first.
(() => {
  const KEY = 'letter-editor:theme';
  const device = matchMedia('(prefers-color-scheme: dark)');
  const read = () => { try { return localStorage.getItem(KEY); } catch { return null; } };
  let choice = ['light', 'dark'].includes(read()) ? read() : 'auto';
  const now = () => (choice === 'auto' ? (device.matches ? 'dark' : 'light') : choice);
  const apply = () => {
    document.documentElement.dataset.theme = now();
    const inside = document.getElementById('canvas')?.contentDocument?.documentElement;
    if (inside) inside.dataset.theme = now();
  };
  window.letterTheme = {
    now,
    get choice() { return choice; },
    set(value) {
      choice = value;
      try { if (value === 'auto') localStorage.removeItem(KEY); else localStorage.setItem(KEY, value); } catch { /* lasts until the tab closes */ }
      apply();
    },
  };
  device.addEventListener('change', apply);
  // Another tab of the same browser changed it.
  addEventListener('storage', (e) => { if (e.key === KEY) { choice = e.newValue || 'auto'; apply(); } });
  apply();
})();
