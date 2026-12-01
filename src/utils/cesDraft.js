// src/utils/cesDraft.js
//
// Temporary, per-user recovery copy of the CES Tool session, kept in this
// browser's IndexedDB (never on the server). It lets a failed or interrupted
// run continue instead of starting over. It expires DRAFT_TTL_MS after the
// last change and is removed on "Discard" and on manual logout.

const DB_NAME = 'rhrmpsb-ces-tool';
const STORE = 'drafts';
const VERSION = 1;
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

export function currentUserKey() {
  try {
    const u = JSON.parse(localStorage.getItem('user'));
    return String(u?._id || u?.id || 'anonymous');
  } catch {
    return 'anonymous';
  }
}

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, VERSION);
    req.onupgradeneeded = () => { if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE); };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function run(mode, work) {
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const req = work(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(req?.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

// Returns true when saved. Storage can be unavailable (private mode, full disk).
export async function saveDraft(key, data) {
  try {
    await run('readwrite', s => s.put({ ...data, version: VERSION, savedAt: Date.now() }, key));
    return true;
  } catch (e) {
    console.warn('[CES draft] could not save:', e?.message);
    return false;
  }
}

export async function clearDraft(key = currentUserKey()) {
  try { await run('readwrite', s => s.delete(key)); } catch { /* nothing to clear */ }
}

export async function loadDraft(key) {
  try {
    const d = await run('readonly', s => s.get(key));
    if (!d) return null;
    if (d.version !== VERSION || Date.now() - d.savedAt > DRAFT_TTL_MS) { await clearDraft(key); return null; }
    return d;
  } catch {
    return null;
  }
}

// Called when the app starts so expired drafts do not linger on shared PCs.
export async function purgeExpiredDrafts() {
  try {
    const keys = await run('readonly', s => s.getAllKeys());
    for (const k of keys || []) await loadDraft(k); // loadDraft deletes expired ones
  } catch { /* storage unavailable */ }
}