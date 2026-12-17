// VSG — Netlify Blobs storage for the API stock snapshot and its refresh lock.

import { getStore } from '@netlify/blobs';

const STORE_NAME = 'vsg-stock-api';
const SNAPSHOT_KEY = 'snapshot';
const LOCK_KEY = 'refresh-lock';

// A refresh that has not finished after this long is assumed dead, so a crashed
// run cannot block refreshes forever. Background functions stop at 15 minutes.
export const LOCK_TTL_MS = 16 * 60 * 1000;

function store() { return getStore(STORE_NAME); }

export async function readSnapshot() {
  return store().get(SNAPSHOT_KEY, { type: 'json' });
}

export async function writeSnapshot(snapshot) {
  await store().setJSON(SNAPSHOT_KEY, snapshot);
}

/**
 * Try to take the refresh lock. Returns true if this caller now holds it.
 * Not atomic — two callers in the same instant could both win — but a double
 * refresh only costs extra API calls and never corrupts anything, because the
 * snapshot is written as a single document.
 */
export async function acquireLock() {
  const s = store();
  const cur = await s.get(LOCK_KEY, { type: 'json' });
  if (cur && cur.at && Date.now() - Date.parse(cur.at) < LOCK_TTL_MS) return false;
  await s.setJSON(LOCK_KEY, { at: new Date().toISOString() });
  return true;
}

export async function releaseLock() {
  try { await store().delete(LOCK_KEY); } catch { /* best effort */ }
}
