// GET /api/stock-compare   Authorization: Bearer <admin token>
//
// Admin-only. Compares what the API says is in stock against the Excel report,
// lot by lot (slab count and the largest width and height), so the two can be
// checked against each other before STOCK_SOURCE is switched to "api" in
// production. Also reports the age and completeness of the snapshot.
//
//   ?refresh=1   start a background refresh now (use this on a branch deploy,
//                where the scheduled function does not run)
//
// Never cached, never public, and it carries no prices.

import { getReportRows, stockSource, triggerRefresh } from '../lib/stock.js';
import { buildRows, compareRows } from '../lib/stock-merge.js';
import { readSnapshot } from '../lib/stock-store.js';
import { apiConfigured } from '../lib/vavastone.js';
import { verifyToken } from '../lib/auth.js';
import { guard, json, fail, bearer } from '../lib/http.js';

export default guard(async (req) => {
  if (!verifyToken('admin', bearer(req))) return fail(req, 401, 'Not signed in');

  const url = new URL(req.url);
  const info = { stockSource: stockSource(), apiKeyConfigured: apiConfigured() };

  if (url.searchParams.get('refresh') === '1') {
    const t = await triggerRefresh(true, url.origin);
    return json(req, { ...info, refreshTriggered: t.started, trigger: t, note: t.started ? 'Give it a few minutes, then call this again without ?refresh=1' : 'The refresh did NOT start; see trigger' });
  }

  const snap = await readSnapshot().catch(() => null);
  if (!snap) return json(req, { ...info, snapshot: null, note: 'No snapshot yet. Call with ?refresh=1 first.' });

  const report = await getReportRows();
  if (!report) return json(req, { ...info, snapshot: { builtAt: snap.builtAt }, note: 'No report to compare with.' });

  const apiRows = buildRows(snap, null);
  const diff = compareRows(apiRows, report.rows);

  return json(req, {
    ...info,
    snapshot: {
      builtAt: snap.builtAt,
      ageMinutes: Math.round((Date.now() - Date.parse(snap.builtAt)) / 60000),
      complete: snap.complete,
      stats: snap.stats,
    },
    report: { file: report.file.name, modified: report.file.modifiedTime },
    diff,
  });
});

export const config = { path: '/api/stock-compare' };
