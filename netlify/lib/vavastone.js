// VSG — Vavastone public API (v2) client. Server-side only.
//
// The API key is sent verbatim as the Authorization header (no "Bearer").
// It lives in the VAVASTONE_API_KEY environment variable and must never reach
// a browser: the API also refuses cross-origin browser calls, so it can only
// ever be called from a function like this one.
//
// Endpoints used (all POST, JSON):
//   /v2/Material/Search  paged list of materials with slab counts (pageIndex is
//                        1-BASED in practice: page 0 returns the same rows as 1)
//   /v2/Material/List    the lots of one material
//   /v2/Lot/List         the slabs of one lot (per-slab width, height, status)

export const API_BASE = process.env.VAVASTONE_API_BASE || 'https://api.v2.vavastone.com';

// Not secret: appears in the portal next to the API key.
export const COMPANY_ID = process.env.VAVASTONE_COMPANY_ID || '65b7bfa86a01f649c3227cce';

// Location ids are the Vavastone licence ids, the same ones the Apps Script
// uses. The name is what lands in the LOCATION column of the stock rows.
export const LOCATIONS = [
  { id: '65b7bfd56a01f649c3227ccf', name: 'VSG' },
  { id: '672abeb682e2cb444bf642ba', name: 'SYD' },
  { id: '672ac100f50bc07966ec1d72', name: 'JRD' },
  { id: '672ac25182e2cb444bf642bc', name: 'SUR' },
  { id: '672ac37ff50bc07966ec1d74', name: 'AMU' },
];

const MAX_ATTEMPTS = 4;

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

export function apiConfigured() {
  return Boolean(process.env.VAVASTONE_API_KEY);
}

/**
 * POST to the API with retries on 429 and 5xx (exponential backoff, honouring
 * Retry-After). A 401/403 is not retried: it means the key is wrong or the
 * caller's address is not allowed, and hammering will not fix either.
 */
export async function apiPost(path, body) {
  const key = process.env.VAVASTONE_API_KEY;
  if (!key) throw new Error('VAVASTONE_API_KEY is not set');

  let lastErr;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    let res;
    try {
      res = await fetch(API_BASE + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': key },
        body: JSON.stringify(body),
      });
    } catch (e) {
      lastErr = e;
      await sleep(400 * 2 ** (attempt - 1));
      continue;
    }

    if (res.ok) return res.json();

    if (res.status === 401 || res.status === 403) {
      throw new Error(`Vavastone API refused the request (${res.status}) — check the key and that this server is allowed`);
    }
    if (res.status === 429 || res.status >= 500) {
      const ra = Number(res.headers.get('retry-after'));
      await sleep(ra > 0 ? Math.min(ra, 20) * 1000 : 500 * 2 ** (attempt - 1));
      lastErr = new Error(`Vavastone API ${res.status} on ${path}`);
      continue;
    }
    throw new Error(`Vavastone API ${res.status} on ${path}`);
  }
  throw lastErr || new Error(`Vavastone API call failed: ${path}`);
}

/** Every material of one location, with its slab counts. */
export async function searchMaterials(locationId) {
  const out = new Map();
  for (let page = 1; page <= 20; page++) {
    const r = await apiPost('/v2/Material/Search', {
      companyId: COMPANY_ID, locationId, paging: { pageIndex: page, pageSize: 100 },
    });
    const items = (r && r.materials && r.materials.itemList) || [];
    // Keyed by id so any overlap between pages cannot double count.
    for (const m of items) out.set(m.materialId, m);
    if (items.length < 100) break;
  }
  return [...out.values()];
}

/** The lots of one material at one location. */
export async function listMaterialLots(locationId, materialId) {
  const r = await apiPost('/v2/Material/List', { companyId: COMPANY_ID, locationId, materialId });
  return (r && r.lots) || [];
}

/** The slabs of one lot at one location. */
export async function listLotSlabs(locationId, lotId) {
  const r = await apiPost('/v2/Lot/List', { companyId: COMPANY_ID, locationId, lotId });
  return (r && r.slabs) || [];
}

/** Run fn over items with a fixed number in flight. Results keep input order. */
export async function pool(items, size, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, worker));
  return results;
}
