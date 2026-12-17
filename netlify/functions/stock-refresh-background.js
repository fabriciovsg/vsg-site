// POST /.netlify/functions/stock-refresh-background        (background function)
//
// Rebuilds the API stock snapshot and stores it in Netlify Blobs. The "-background"
// suffix makes Netlify answer 202 straight away and let this run for up to 15
// minutes, which a full refresh can need (about 1,500 API calls cold).
//
// Callers: stock-refresh-schedule.js every 10 minutes, and lib/stock.js when it
// notices the snapshot has gone stale. Both send the x-refresh-secret header.
// With no REFRESH_SECRET configured the function refuses to run, so it can never
// be started by an anonymous request.
//
// ?force=1 re-fetches every material instead of only the changed ones.

import { refreshSnapshot } from '../lib/stock-snapshot.js';
import { readSnapshot, writeSnapshot, acquireLock, releaseLock } from '../lib/stock-store.js';
import { apiConfigured } from '../lib/vavastone.js';

// Stop starting new API work a little before Netlify's 15-minute limit.
const WORK_BUDGET_MS = 12 * 60 * 1000;

export default async (req) => {
  const secret = process.env.REFRESH_SECRET;
  if (!secret || req.headers.get('x-refresh-secret') !== secret) {
    return new Response('Forbidden', { status: 403 });
  }
  if (!apiConfigured()) {
    console.log('[stock-refresh] VAVASTONE_API_KEY not set — nothing to do');
    return new Response('API not configured', { status: 200 });
  }

  const force = new URL(req.url).searchParams.get('force') === '1';

  if (!(await acquireLock())) {
    console.log('[stock-refresh] another refresh is running — skipping');
    return new Response('Already running', { status: 200 });
  }

  const started = Date.now();
  try {
    const prev = await readSnapshot().catch(() => null);
    const next = await refreshSnapshot(prev, { force, deadlineMs: started + WORK_BUDGET_MS });
    await writeSnapshot(next);
    console.log('[stock-refresh] done in', Math.round((Date.now() - started) / 1000), 's',
      JSON.stringify(next.stats), 'complete:', next.complete);
  } catch (err) {
    // The previous snapshot stays in place; stock.js falls back to the report
    // once it is too old.
    console.error('[stock-refresh] failed:', err && err.message ? err.message : err);
  } finally {
    await releaseLock();
  }
  return new Response('OK', { status: 200 });
};
