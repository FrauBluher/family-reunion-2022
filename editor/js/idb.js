// Unsaved work is kept in this browser (IndexedDB) so a reload or a dropped connection loses nothing.

let opening;
function db() {
  opening ||= new Promise((resolve, reject) => {
    const req = indexedDB.open('letter-editor', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('kv');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return opening;
}

async function run(mode, fn) {
  const store = (await db()).transaction('kv', mode).objectStore('kv');
  return new Promise((resolve, reject) => {
    const req = fn(store);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export const idb = {
  get: (key) => run('readonly', (s) => s.get(key)).catch(() => undefined),
  set: (key, value) => run('readwrite', (s) => s.put(value, key)).catch(() => undefined),
  del: (key) => run('readwrite', (s) => s.delete(key)).catch(() => undefined),
};
