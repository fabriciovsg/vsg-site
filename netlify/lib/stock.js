// VSG — server-side stock report parsing.
//
// This does exactly what the page used to do in the browser: find the sheet
// whose header row contains MATERIAL or LOT #, then sheet_to_json with
// header:1. Same library, same version, same options — so the row arrays it
// produces are byte-for-byte what parseStockRows() already expects.
//
// The reason it moved here is pricing. The .xlsx carries PRICE1 through PRICE4
// (Retail, Trade, Bundle, Wholesale) in every row, so serving the raw file
// handed every anonymous visitor the full wholesale price list. Parsing here
// means the columns a caller is not entitled to never leave the server.

import * as XLSX from 'xlsx';
import { driveList, driveReadBytes, STOCK_FOLDER_ID } from './google.js';
import { apiConfigured } from './vavastone.js';
import { buildRows } from './stock-merge.js';
import { readSnapshot } from './stock-store.js';

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

// Cached across warm invocations, keyed on the Drive file's modifiedTime so a
// new report is picked up immediately. Parsing is the expensive part.
let _cache = null; // { key, rows, file }

/** Locate the newest stock report in the Stock folder. */
async function newestReport() {
  const files = await driveList(STOCK_FOLDER_ID, `mimeType='${XLSX_MIME}'`);
  const reports = files
    .filter(f => /ListedReport|GrouppedReport/i.test(f.name))
    .filter(f => !f.name.startsWith('~$'))
    .sort((a, b) => new Date(b.modifiedTime) - new Date(a.modifiedTime));
  return reports[0] || null;
}

/**
 * The stock report as an array of row arrays, exactly as the browser produced
 * it. Returns { rows, file } or null if no usable report exists.
 */
export async function getReportRows() {
  const file = await newestReport();
  if (!file) return null;

  const key = `${file.id}:${file.modifiedTime}`;
  if (_cache && _cache.key === key) return { rows: _cache.rows, file: _cache.file };

  const bytes = await driveReadBytes(file.id);
  // A truncated file is worse than none — it would render a partial catalogue.
  if (bytes.length < 10_000) throw new Error('Stock file looks incomplete');

  const wb = XLSX.read(new Uint8Array(bytes), { type: 'array' });

  // Sheet detection, identical to the page's: the first sheet whose first row
  // contains MATERIAL or LOT #, falling back to the first sheet.
  let ws = null;
  for (const name of wb.SheetNames) {
    const candidate = wb.Sheets[name];
    const probe = XLSX.utils.sheet_to_json(candidate, { header: 1, range: 0 });
    const header = (probe[0] || []).map(c => String(c || '').toUpperCase());
    if (header.includes('MATERIAL') || header.includes('LOT #')) { ws = candidate; break; }
  }
  if (!ws) ws = wb.Sheets[wb.SheetNames[0]];

  const rows = XLSX.utils.sheet_to_json(ws, { header: 1 });
  if (!rows || rows.length < 2) throw new Error('Stock sheet has no data rows');

  // SheetJS returns sparse arrays for blank cells. JSON.stringify turns those
  // holes into null, where the browser saw undefined — so a cell that read as
  // '' in the page would arrive as the string "null" for any caller doing
  // String(cell) without a fallback. parseStockRows happens to use
  // String(x||'') everywhere, but shipping a gratuitous difference between the
  // two parses invites a subtle bug later. Densify to '' instead.
  const dense = rows.map(row => {
    const out = new Array(row.length);
    for (let i = 0; i < row.length; i++) {
      out[i] = (row[i] === undefined || row[i] === null) ? '' : row[i];
    }
    return out;
  });

  _cache = { key, rows: dense, file };
  return { rows: dense, file };
}

// ── Stock source switch ────────────────────────────────────────────────────
//
// STOCK_SOURCE=report (default)  rows come from the Excel report in Drive only —
//                                exactly how the site worked before the API.
// STOCK_SOURCE=api               rows come from the Vavastone API snapshot (what
//                                is in stock, status, slab counts and sizes),
//                                enriched from the report (prices, ETA, cost).
//
// In api mode every failure falls back to the report, so the worst case is the
// behaviour the site already had. The snapshot is refreshed in the background;
// this module only reads it.

const REFRESH_AFTER_MS = 4 * 60 * 1000;      // start a background refresh past this age
const MAX_SNAPSHOT_AGE_MS = 60 * 60 * 1000;  // older than this: ignore it, use the report
const TRIGGER_COOLDOWN_MS = 2 * 60 * 1000;   // at most one trigger per instance per this

let _lastTrigger = 0;
let _built = null; // { key, rows, file } — the merged rows, reused until an input changes

export function stockSource() {
  return (process.env.STOCK_SOURCE || 'report').toLowerCase() === 'api' && apiConfigured()
    ? 'api' : 'report';
}

/**
 * Ask the background function to refresh the snapshot.
 *
 * This MUST be awaited by the caller: a serverless function is frozen as soon as
 * it returns its response, so a request left running in the background is never
 * sent. The background function answers 202 straight away, so the wait is short.
 * `baseHint` is the origin of the incoming request when the caller has one.
 * Never throws; resolves to { started, status?, base?, error? }.
 */
export async function triggerRefresh(force = false, baseHint = '') {
  if (!force && Date.now() - _lastTrigger < TRIGGER_COOLDOWN_MS) return { started: false, reason: 'cooldown' };
  const base = process.env.SITE_URL || baseHint || process.env.DEPLOY_PRIME_URL || process.env.URL;
  if (!base) return { started: false, error: 'no site URL known (set SITE_URL)' };
  _lastTrigger = Date.now();
  const full = force ? '?force=1' : '';
  const clean = base.replace(/\/$/, '');
  try {
    const res = await fetch(`${clean}/.netlify/functions/stock-refresh-background${full}`, {
      method: 'POST',
      headers: { 'x-refresh-secret': process.env.REFRESH_SECRET || '' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok && res.status !== 202) console.error('[stock] refresh trigger got status', res.status);
    return { started: res.status === 202 || res.ok, status: res.status, base: clean };
  } catch (err) {
    console.error('[stock] refresh trigger failed:', err && err.message);
    return { started: false, error: String(err && err.message || err), base: clean };
  }
}

function snapshotUsable(snap) {
  const vsg = snap && snap.locations && snap.locations.VSG;
  return Boolean(vsg && Object.keys(vsg.materials || {}).length > 0);
}

/**
 * The stock rows, from the configured source. Returns
 * { rows, file: {name, modifiedTime}, source } or null if nothing is available.
 */
export async function getStockRows() {
  if (stockSource() !== 'api') {
    const r = await getReportRows();
    return r ? { ...r, source: 'report' } : null;
  }

  let snap = null;
  try {
    snap = await readSnapshot();
  } catch (err) {
    console.error('[stock] could not read snapshot:', err && err.message);
  }

  const age = snap && snap.builtAt ? Date.now() - Date.parse(snap.builtAt) : Infinity;
  if (age > REFRESH_AFTER_MS) await triggerRefresh();

  if (!snapshotUsable(snap) || age > MAX_SNAPSHOT_AGE_MS) {
    const r = await getReportRows();
    return r ? { ...r, source: 'report-fallback' } : null;
  }

  // The report is enrichment only; if it is missing the rows are API-only.
  let report = null;
  try { report = await getReportRows(); } catch (err) {
    console.error('[stock] report unavailable for enrichment:', err && err.message);
  }

  const key = `${snap.builtAt}|${report ? report.file.id + ':' + report.file.modifiedTime : 'none'}`;
  if (_built && _built.key === key) return { rows: _built.rows, file: _built.file, source: 'api' };

  const rows = buildRows(snap, report ? report.rows : null);
  const file = {
    id: 'api',
    name: report ? `api + ${report.file.name}` : 'api',
    modifiedTime: snap.builtAt,
  };
  _built = { key, rows, file };
  return { rows, file, source: 'api' };
}

/**
 * Column indexes of the four price columns, read from the header row.
 * Matched exactly as parseStockRows does, so a renamed column degrades the
 * same way in both places rather than silently exposing a price.
 */
export function priceColumns(rows) {
  const header = (rows[0] || []).map(c => String(c || '').trim().toUpperCase());
  const out = {};
  header.forEach((c, i) => {
    if (c === 'PRICE1') out.price1 = i;
    if (c === 'PRICE2') out.price2 = i;
    if (c === 'PRICE3') out.price3 = i;
    if (c === 'PRICE4') out.price4 = i;
  });
  return out;
}

/**
 * Indexes of every column this module would blank for a caller entitled to
 * `keep`. Exported so the comparison harness can account for them rather than
 * reporting each one as an unexplained difference.
 */
export function strippedColumns(rows, keep) {
  const header = (rows[0] || []).map(c => String(c || '').trim().toUpperCase());
  const cols = priceColumns(rows);
  const keepIdx = new Set(keep.map(name => cols[name]).filter(i => i !== undefined));
  const strip = [];
  header.forEach((cell, i) => {
    if (/PRICE|COST|RATE|\$/.test(cell) && !keepIdx.has(i)) strip.push(i);
  });
  return strip;
}

/**
 * Copy the rows, blanking every price column except those named in `keep`.
 *
 * Fails closed: any column whose header merely looks like a price is blanked
 * unless it is explicitly kept. Matching only the exact PRICE1..PRICE4 names
 * would mean a renamed or added column in a future Vavastone report passed
 * straight through to anonymous visitors — the values would sit in the JSON
 * even though parseStockRows would not display them. That rule is what caught
 * the COST column, which is not one of the four tiers and was being served to
 * every visitor.
 *
 * Blanks rather than removes: parseStockRows locates prices by header position,
 * so dropping a column would shift every column after it. An empty cell parses
 * to 0 exactly as a genuinely empty price already does.
 */
export function withPrices(rows, keep) {
  const strip = strippedColumns(rows, keep);
  if (!strip.length) return rows;

  return rows.map((row, i) => {
    if (i === 0) return row;            // header row stays intact
    const copy = row.slice();
    for (const idx of strip) if (idx < copy.length) copy[idx] = '';
    return copy;
  });
}
