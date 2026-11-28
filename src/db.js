// 端末内（IndexedDB）への保存。外部には一切送信しない。
const DB_NAME = 'yotei-kanri';
const STORE = 'events';

let dbPromise = null;
let memory = null; // IndexedDB が使えない環境（プライベートモード等）の予備

function open() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'id' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => { memory = new Map(); resolve(null); };
    } catch {
      memory = new Map();
      resolve(null);
    }
  });
  return dbPromise;
}

function tx(db, mode, fn) {
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const store = t.objectStore(STORE);
    const result = fn(store);
    t.oncomplete = () => resolve(result?.result ?? result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

export function isPersistent() {
  return memory === null;
}

export async function getAll() {
  const db = await open();
  if (!db) return [...memory.values()];
  return tx(db, 'readonly', (s) => s.getAll());
}

export async function putMany(events) {
  const db = await open();
  if (!db) { for (const e of events) memory.set(e.id, e); return; }
  await tx(db, 'readwrite', (s) => { for (const e of events) s.put(e); });
}

export async function put(event) {
  return putMany([event]);
}

export async function remove(ids) {
  const list = Array.isArray(ids) ? ids : [ids];
  const db = await open();
  if (!db) { for (const id of list) memory.delete(id); return; }
  await tx(db, 'readwrite', (s) => { for (const id of list) s.delete(id); });
}

export async function clearAll() {
  const db = await open();
  if (!db) { memory.clear(); return; }
  await tx(db, 'readwrite', (s) => s.clear());
}
