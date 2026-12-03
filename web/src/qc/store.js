// Tiny IndexedDB wrapper for the QC field app: a cache (kv) and the outbox of inspections waiting to sync.
const DB = 'mwl-qc';
let dbp;
function open() {
  dbp ||= new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => {
      r.result.createObjectStore('kv');
      r.result.createObjectStore('outbox', { keyPath: 'clientId' });
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => { dbp = null; reject(r.error); };
  });
  return dbp;
}
async function tx(store, mode, fn) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const req = fn(t.objectStore(store));
    t.oncomplete = () => resolve(req?.result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}
const notify = () => window.dispatchEvent(new Event('qc-outbox'));

export const kvGet = (k) => tx('kv', 'readonly', (s) => s.get(k));
export const kvSet = (k, v) => tx('kv', 'readwrite', (s) => s.put(v, k));
export const outboxAll = () => tx('outbox', 'readonly', (s) => s.getAll()).then((r) => (r || []).sort((a, b) => a.createdAt - b.createdAt));
export const outboxGet = (id) => tx('outbox', 'readonly', (s) => s.get(id));
export const outboxPut = async (item) => { await tx('outbox', 'readwrite', (s) => s.put(item)); notify(); };
export const outboxDelete = async (id) => { await tx('outbox', 'readwrite', (s) => s.delete(id)); notify(); };
