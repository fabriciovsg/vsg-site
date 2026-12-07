// GET /api/showroom-image?id=<driveFileId>
//
// Full-resolution originals for the showroom TV page (/showroom/).
//
// The public site only ever serves the build pipeline's WebP copies, which top
// out at 1600 px wide — fine for a laptop, soft on a 65" 4K screen. The TV needs
// the original slab photos (~4000 px) and the 2K StoneRender scenes, so this
// streams the Drive original instead.
//
// Security model: the id must appear in image-manifest.json (a slab photo or a
// project render). The service account can read far more than that — including
// clients.json in the Stock folder — so an arbitrary id must never reach Drive.
// The whitelist is rebuilt from the manifest every 10 minutes, and once more on
// a miss so a freshly rendered stone shows up without waiting.
//
// Streamed rather than buffered: slab photos can exceed 6 MB, which is over the
// buffered-response limit for functions. Streaming also starts the first bytes
// sooner on the TV.
//
// CDN-cached like /api/direct-image: identical bytes for every viewer, no
// commercial data. Six hours at the CDN keeps re-rendered images (same Drive
// file, new bytes) from sticking around for long.

import { getAccessToken, driveFindFile, driveReadText, DRIVE_API, READONLY_SCOPE, STOCK_FOLDER_ID } from '../lib/google.js';
import { guard, fail, corsHeaders, cacheControl } from '../lib/http.js';

const ID_RE = /^[A-Za-z0-9_-]{20,100}$/;
const TTL_MS = 10 * 60 * 1000;
const MIN_REFRESH_MS = 60 * 1000;

let _ids = null;   // Set of allowed Drive file ids
let _at = 0;       // when _ids was built

function idFromUrl(u) {
  const s = String(u || '');
  const m = s.match(/[?&]id=([^&]+)/) || s.match(/\/d\/([^/?]+)/);
  return m ? m[1] : (ID_RE.test(s) ? s : null);
}

async function buildIds() {
  const file = await driveFindFile(STOCK_FOLDER_ID, 'image-manifest.json');
  if (!file) throw new Error('image-manifest.json not found');
  const data = JSON.parse(await driveReadText(file.id));
  const ids = new Set();
  for (const entry of Object.values(data.manifest || {})) {
    const slab = idFromUrl(entry && entry.slab);
    if (slab) ids.add(slab);
    for (const p of (entry && entry.projects) || []) {
      const id = idFromUrl(p);
      if (id) ids.add(id);
    }
  }
  _ids = ids;
  _at = Date.now();
  return ids;
}

async function isAllowed(id) {
  if (!_ids || Date.now() - _at > TTL_MS) await buildIds();
  if (_ids.has(id)) return true;
  // A stone rendered in the last few minutes may not be in the cached set yet.
  if (Date.now() - _at > MIN_REFRESH_MS) await buildIds();
  return _ids.has(id);
}

export default guard(async (req) => {
  const id = String(new URL(req.url).searchParams.get('id') || '').trim();

  // Shape check before anything touches Drive.
  if (!ID_RE.test(id)) return fail(req, 400, 'Invalid id');
  if (!(await isAllowed(id))) return fail(req, 404, 'Not found');

  const token = await getAccessToken(READONLY_SCOPE);
  const resp = await fetch(`${DRIVE_API}/files/${encodeURIComponent(id)}?alt=media`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!resp.ok || !resp.body) return fail(req, 502, 'Image unavailable');

  const type = resp.headers.get('content-type') || 'image/jpeg';
  if (!/^image\//i.test(type)) return fail(req, 415, 'Not an image');

  const headers = {
    'Content-Type': type,
    'Cache-Control': cacheControl(21600, 21600, 86400),
    'X-Robots-Tag': 'noindex, noimageindex',
    ...corsHeaders(req),
  };
  const len = resp.headers.get('content-length');
  if (len) headers['Content-Length'] = len;

  return new Response(resp.body, { status: 200, headers });
});

export const config = { path: '/api/showroom-image' };
