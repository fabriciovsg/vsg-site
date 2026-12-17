// VSG — turn an API snapshot into the same row arrays the Excel report gives.
//
// Everything downstream (the page's parseStockRows, withPrices, the client and
// admin feeds) was written against rows shaped like the report, so the API data
// is dressed up as that shape rather than changing every consumer.
//
// The API is the source of truth for WHAT IS IN STOCK: which slabs exist, their
// status, and their size. The report still supplies what the API does not carry:
// the five price tiers, the ETA (the AVAILABLE column), cost and the other
// columns. A slab is matched to its report row by location + lot + slab number;
// a brand-new slab that the report has not caught up with borrows the prices and
// ETA of another slab from the same lot, and is otherwise left blank.

import { LOCATIONS } from './vavastone.js';

// Used only when no report is available at all to take the header from.
export const DEFAULT_HEADER = [
  'LOCATION', 'CATEGORY', 'MATERIAL', 'COLOR', 'DETAILS', 'SUPPLIER', 'BLOCK', 'LOT #',
  'SLAB #', 'THICKNESS', 'FININSHING', 'DEFECTIVE', 'SKU', 'BUY HEIGHT', 'BUY WIDTH',
  'SELL HEIGHT', 'SELL WIDTH', 'COST', 'TRANSPORT', 'WRITE OFF', 'STATUS', 'ORDER NUMBER',
  'AVAILABLE', 'ASSIGNED', 'PAID', 'OUT', 'NOTES', 'SPECIAL PRICE', 'PRICE_TYPE',
  'PRICE1', 'PRICE2', 'PRICE3', 'PRICE4', 'PRICE5',
];

// Borrowed from a sibling slab in the same lot when a slab has no report row.
const LOT_LEVEL_COLUMNS = [
  'AVAILABLE', 'PRICE_TYPE', 'PRICE1', 'PRICE2', 'PRICE3', 'PRICE4', 'PRICE5',
  'SPECIAL PRICE', 'COLOR', 'DETAILS',
];

const norm = v => String(v ?? '').trim().toUpperCase();

function headerIndex(header) {
  const idx = {};
  header.forEach((c, i) => { const k = norm(c); if (k && idx[k] === undefined) idx[k] = i; });
  return idx;
}

/**
 * Build report-shaped rows from a snapshot, enriched from the report rows.
 * `reportRows` may be null (no report yet): the rows are then API-only.
 */
export function buildRows(snapshot, reportRows) {
  const header = (reportRows && reportRows[0] && reportRows[0].length) ? reportRows[0] : DEFAULT_HEADER;
  const ix = headerIndex(header);
  const width = header.length;

  const need = ['LOCATION', 'MATERIAL', 'LOT #', 'SLAB #', 'STATUS'];
  for (const c of need) if (ix[c] === undefined) throw new Error(`Report header has no ${c} column`);

  // Index the report: by slab, and by lot for the lot-level fallback.
  const bySlab = new Map();
  const byLot = new Map();
  if (reportRows) {
    for (let i = 1; i < reportRows.length; i++) {
      const r = reportRows[i];
      if (!r) continue;
      const lot = `${norm(r[ix['LOCATION']])}|${norm(r[ix['LOT #']])}`;
      bySlab.set(`${lot}|${norm(r[ix['SLAB #']])}`, r);
      if (!byLot.has(lot)) byLot.set(lot, r);
    }
  }

  const put = (row, col, val) => { if (ix[col] !== undefined) row[ix[col]] = val; };
  const get = (row, col) => (ix[col] !== undefined ? row[ix[col]] : '');

  const rows = [header.slice()];

  for (const loc of LOCATIONS) {
    const L = snapshot.locations && snapshot.locations[loc.name];
    if (!L) continue;
    const mats = Object.values(L.materials || {}).sort((a, b) => String(a.name).localeCompare(String(b.name)));

    for (const m of mats) {
      for (const lot of m.lots || []) {
        const lotKey = `${norm(loc.name)}|${norm(lot.lotNumber)}`;
        for (const s of lot.slabs || []) {
          const match = bySlab.get(`${lotKey}|${norm(s.n)}`);
          const sibling = match ? null : byLot.get(lotKey);

          let row;
          if (match) {
            row = match.slice();
            while (row.length < width) row.push('');
          } else {
            row = new Array(width).fill('');
            if (sibling) {
              for (const c of LOT_LEVEL_COLUMNS) put(row, c, get(sibling, c));
            }
            // No report row to take the descriptive columns from: use the API's.
            put(row, 'LOCATION', loc.name);
            put(row, 'CATEGORY', m.category);
            put(row, 'MATERIAL', m.name);
            put(row, 'BLOCK', lot.block);
            put(row, 'LOT #', lot.lotNumber);
            put(row, 'SLAB #', s.n);
            put(row, 'THICKNESS', lot.thickness);
            put(row, 'FININSHING', lot.finishing);
          }

          // The API wins on the live facts.
          put(row, 'STATUS', s.status);
          if (s.w > 0) put(row, 'SELL WIDTH', s.w);
          if (s.h > 0) put(row, 'SELL HEIGHT', s.h);

          rows.push(row);
        }
      }
    }
  }
  return rows;
}

/**
 * Lot-level comparison of two row sets, for the admin diff endpoint.
 * Grouped by location | lot | finishing | status, comparing slab count and the
 * largest width and height — the same grouping the page uses.
 */
export function compareRows(apiRows, reportRows) {
  const agg = (rows) => {
    const h = headerIndex(rows[0] || []);
    const col = c => h[c];
    const g = new Map();
    for (let i = 1; i < rows.length; i++) {
      const r = rows[i];
      const key = [r[col('LOCATION')], r[col('LOT #')], r[col('FININSHING')], r[col('STATUS')]].map(norm).join('|');
      const o = g.get(key) || { n: 0, w: 0, h: 0, material: r[col('MATERIAL')], thickness: r[col('THICKNESS')] };
      o.n++;
      o.w = Math.max(o.w, parseFloat(r[col('SELL WIDTH')]) || 0);
      o.h = Math.max(o.h, parseFloat(r[col('SELL HEIGHT')]) || 0);
      g.set(key, o);
    }
    return g;
  };

  const A = agg(apiRows);
  const R = agg(reportRows);

  const onlyApi = [], onlyReport = [], countDiff = [], sizeDiff = [];
  for (const [k, a] of A) {
    const r = R.get(k);
    if (!r) { onlyApi.push({ lot: k, material: a.material, slabs: a.n }); continue; }
    if (a.n !== r.n) countDiff.push({ lot: k, material: a.material, api: a.n, report: r.n });
    if (a.w !== r.w || a.h !== r.h) sizeDiff.push({ lot: k, material: a.material, api: `${a.w}x${a.h}`, report: `${r.w}x${r.h}` });
  }
  for (const [k, r] of R) if (!A.has(k)) onlyReport.push({ lot: k, material: r.material, slabs: r.n });

  const total = rows => Math.max(0, rows.length - 1);
  const cap = list => ({ count: list.length, first: list.slice(0, 40) });
  return {
    apiSlabs: total(apiRows),
    reportSlabs: total(reportRows),
    apiLots: A.size,
    reportLots: R.size,
    onlyInApi: cap(onlyApi),
    onlyInReport: cap(onlyReport),
    countMismatches: cap(countDiff),
    sizeMismatches: cap(sizeDiff),
  };
}
