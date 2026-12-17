// VSG — live stock snapshot built from the Vavastone API.
//
// A full refresh is about 1,500 calls across the four locations (one search
// per location, one call per material, one per lot), far too slow for a page
// request. So the work happens in the background and the result is stored as
// one JSON document in Netlify Blobs; the stock endpoints only ever read it.
//
// Refreshes are incremental. Each material's search row carries its available
// and in-transit slab counts. If those and the lot count are unchanged since
// the last refresh, the material's lots and slabs are reused. Anything new or
// changed is re-fetched, and every material is re-fetched at least once every
// FULL_REFRESH_MS so a slab edited without a count change still shows up.
//
// Shape of the stored document:
//   { version, builtAt, fullAt, complete,
//     locations: { VSG: { materials: { <materialId>: {
//         sig, at, name, category,
//         lots: [ { lotId, lotNumber, block, thickness, finishing,
//                   slabs: [ { id, n, w, h, status, bundle } ] } ] } } } } }

import {
  LOCATIONS, searchMaterials, listMaterialLots, listLotSlabs, pool,
} from './vavastone.js';

export const SNAPSHOT_VERSION = 1;
export const FULL_REFRESH_MS = 24 * 60 * 60 * 1000;

const CONCURRENCY = 6;
const KEEP = new Set(['AVAILABLE', 'TRANSIT']);

function materialSig(m) {
  return `${m.slabAvailableCount || 0}|${m.slabTransitCount || 0}|${m.lotsCount || 0}`;
}

function countSlabs(snapshot) {
  let n = 0;
  for (const loc of Object.values(snapshot.locations || {})) {
    for (const m of Object.values(loc.materials || {})) {
      for (const lot of m.lots || []) n += (lot.slabs || []).length;
    }
  }
  return n;
}

/**
 * Fetch one material's lots and slabs from the API.
 * Returns the material entry as stored in the snapshot.
 */
async function fetchMaterial(locationId, m) {
  const lots = await listMaterialLots(locationId, m.materialId);
  const wanted = lots.filter(l => (l.slabAvailableCount || 0) + (l.slabTransitCount || 0) > 0);

  const out = [];
  for (const lot of wanted) {
    const slabs = await listLotSlabs(locationId, lot.lotId);
    out.push({
      lotId: lot.lotId,
      lotNumber: String(lot.lotNumber ?? ''),
      block: String(lot.block ?? ''),
      thickness: String(lot.thickness ?? ''),
      finishing: String(lot.finishing ?? ''),
      slabs: slabs
        .filter(s => KEEP.has(String(s.status || '').toUpperCase()))
        .map(s => ({
          id: s.slabId,
          n: String(s.slabNumber ?? ''),
          w: Number(s.width) || 0,
          h: Number(s.height) || 0,
          status: String(s.status).toUpperCase(),
          bundle: s.bundle ? String(s.bundle) : '',
        })),
    });
  }

  return {
    sig: materialSig(m),
    at: new Date().toISOString(),
    name: m.materialName,
    category: m.categoryName || '',
    lots: out,
  };
}

/**
 * Build a new snapshot from the API, reusing unchanged materials from `prev`.
 *
 * Options: { force, deadlineMs } — force re-fetches everything; deadlineMs is
 * an absolute time after which no new API work starts (materials not reached
 * keep their previous data, and the snapshot is marked incomplete).
 */
export async function refreshSnapshot(prev, { force = false, deadlineMs = Infinity } = {}) {
  const now = Date.now();
  const fullDue = force || !prev || !prev.fullAt || (now - Date.parse(prev.fullAt)) > FULL_REFRESH_MS;

  const next = {
    version: SNAPSHOT_VERSION,
    builtAt: new Date().toISOString(),
    fullAt: fullDue ? new Date().toISOString() : prev.fullAt,
    complete: true,
    locations: {},
    stats: { searched: 0, refetched: 0, reused: 0, skipped: 0 },
  };

  for (const loc of LOCATIONS) {
    const prevMats = (prev && prev.locations && prev.locations[loc.name] && prev.locations[loc.name].materials) || {};
    const found = await searchMaterials(loc.id);
    next.stats.searched += found.length;

    const mats = {};
    const todo = [];
    for (const m of found) {
      const old = prevMats[m.materialId];
      if (!fullDue && old && old.sig === materialSig(m)) {
        mats[m.materialId] = old;
        next.stats.reused++;
      } else {
        todo.push(m);
      }
    }

    await pool(todo, CONCURRENCY, async (m) => {
      if (Date.now() > deadlineMs) {
        // Out of time: keep whatever we had rather than dropping the material.
        if (prevMats[m.materialId]) mats[m.materialId] = prevMats[m.materialId];
        next.stats.skipped++;
        next.complete = false;
        return;
      }
      mats[m.materialId] = await fetchMaterial(loc.id, m);
      next.stats.refetched++;
    });

    next.locations[loc.name] = { materials: mats };
  }

  // Guard against a bad API response wiping the catalogue: a refresh that loses
  // more than half the slabs is treated as a failure, and the old snapshot stays.
  if (prev) {
    const before = countSlabs(prev);
    const after = countSlabs(next);
    if (before > 200 && after < before * 0.5) {
      throw new Error(`Refresh rejected: slab count fell from ${before} to ${after}`);
    }
  }

  return next;
}

export { countSlabs };
