// VSG Image Pipeline — Netlify Build Script (v2 — parallel + incremental)
import fs from 'fs';
import path from 'path';
import https from 'https';
import crypto from 'crypto';
import { createWriteStream, mkdirSync } from 'fs';

const SA_EMAIL = process.env.VSG_SERVICE_ACCOUNT_EMAIL;
const KEY_ID   = process.env.VSG_PRIVATE_KEY_ID;
const RAW_KEY  = (process.env.VSG_PRIVATE_KEY || '').replace(/\\n/g, '\n');

const STOCK_FOLDER_ID   = '1BtszKasn-t-haVTX7JzUWTPhuriZsCCq';
const MANIFEST_FILENAME = 'image-manifest.json';

const OUT_DIR     = path.join(process.cwd(), 'img');
const SLAB_DIR    = path.join(OUT_DIR, 'slabs');
const PROJECT_DIR = path.join(OUT_DIR, 'projects');
const CACHE_FILE  = path.join(process.cwd(), '.image-cache.json'); // committed to repo — warm cache for Netlify
const CDN_MANIFEST = path.join(process.cwd(), 'image-manifest-cdn.json');

const QUALITY  = 95;
const WIDTHS   = [400, 800, 1200, 1600];
const PARALLEL = 8; // concurrent image downloads+process
const TIMEOUT_BUFFER_MS = 3 * 60 * 1000; // stop 3min before limit to save cache+manifest

async function main() {
  if (!SA_EMAIL || !RAW_KEY) { console.error('Missing env vars'); process.exit(1); }
  const startTime = Date.now();
  const BUILD_LIMIT_MS = (parseInt(process.env.BUILD_TIMEOUT_MIN || '24') * 60 * 1000);

  console.log('VSG Image Pipeline v2 starting...');
  const sharp = (await import('sharp')).default;
  const token = await getAccessToken();
  console.log('Authenticated');

  const cache = loadCache();
  console.log(`Cache: ${Object.keys(cache).length} entries`);

  const manifest = await fetchManifest(token);
  if (!manifest) { console.error('No manifest'); process.exit(1); }
  console.log(`Manifest: ${Object.keys(manifest).length} lots`);

  mkdirSync(SLAB_DIR,    { recursive: true });
  mkdirSync(PROJECT_DIR, { recursive: true });

  // Build work queue — slabs first (higher priority), then projects
  const queue = [];
  for (const [lot, entry] of Object.entries(manifest)) {
    if (entry.slab) queue.push({ type: 'slab', lot, url: entry.slab });
  }
  for (const [lot, entry] of Object.entries(manifest)) {
    if (entry.projects) entry.projects.forEach((url, i) =>
      queue.push({ type: 'project', lot, idx: i, url })
    );
  }
  console.log(`Queue: ${queue.length} images to check`);

  // Stale output-path guard (Dec 2026 — lot 1137 split into 1137A/1137B).
  // Output filenames are built from the LOT, but the cache is keyed by Drive file ID
  // and is only re-rendered when the file's md5 changes. So when a lot is split or
  // renamed, the photos keep cache entries pointing at the OLD lot's filenames: both
  // 1137A and 1137B resolved to /img/slabs/1137-*.webp, and the site showed whichever
  // photo was written there last, for both lots. Here, any cache entry whose paths
  // don't match what its current lot would produce is dropped, so it re-renders under
  // the right name. Files used by more than one lot are left alone (their expected
  // path differs per lot, so they'd otherwise re-render on every build).
  const idUses = {};
  for (const item of queue) {
    const id = extractFileId(item.url);
    if (id) idUses[id] = (idUses[id] || 0) + 1;
  }
  let staleEntries = 0;
  for (const item of queue) {
    const id = extractFileId(item.url);
    if (!id || idUses[id] !== 1 || !cache[id]) continue;
    const expected = '/' + path.relative(process.cwd(), outputBase(item).file(800));
    if (cache[id].path800 !== expected) { delete cache[id]; staleEntries++; }
  }
  if (staleEntries) console.log(`  ${staleEntries} cached image(s) were filed under an old lot name — re-rendering`);

  // Process in parallel batches
  let processed = 0, skipped = 0, errors = 0;
  const results = {}; // lot -> {slab, projects[]}

  const isTimedOut = () => (Date.now() - startTime) > (BUILD_LIMIT_MS - TIMEOUT_BUFFER_MS);

  for (let i = 0; i < queue.length; i += PARALLEL) {
    if (isTimedOut()) {
      console.log(`⚠ Time limit approaching — stopping at ${i}/${queue.length} images`);
      break;
    }
    const batch = queue.slice(i, i + PARALLEL);
    await Promise.all(batch.map(async item => {
      try {
        const fileId = extractFileId(item.url);
        const cacheKey = fileId;
        // Quick metadata check — skip if md5 unchanged
        const meta = await getDriveMeta(fileId, token);
        if (cache[cacheKey]?.md5 === meta.md5Checksum) {
          // Verify output files still exist on disk
          if (cachedOutputsExist(cache[cacheKey])) {
            recordResult(results, item, cache[cacheKey]);
            skipped++; return;
          }
        }
        // Download and process
        const tmpPath = `/tmp/vsg_${fileId}`;
        await downloadFile(fileId, tmpPath, token);
        const paths = await generateWebP(tmpPath, item, sharp);
        cache[cacheKey] = { md5: meta.md5Checksum, ...paths };
        recordResult(results, item, paths);
        try { fs.unlinkSync(tmpPath); } catch(e) {}
        processed++;
        if (processed % 20 === 0) console.log(`  ${processed} processed, ${skipped} skipped...`);
      } catch(e) {
        console.warn(`  Error ${item.lot}[${item.type}]: ${e.message}`);
        errors++;
      }
    }));
  }

  // Build CDN manifest. Every image resolves to one of two sources:
  //   1. its WebP in this deploy — only if the file actually exists on disk now, or
  //   2. a public Drive thumbnail — for anything this build could not produce
  //      (time limit hit, Drive 500/503, or the Netlify cache failed to restore).
  // Before this, (2) didn't exist: unprocessed images were either listed with paths
  // to WebP files that weren't in the deploy (broken "?" images) or dropped from the
  // manifest entirely ("No room scenes found"). Slab and project files are shared
  // "anyone with the link", so the Drive thumbnail endpoint serves them without auth.
  // A later build that gets through the queue swaps the WebPs back in automatically.
  let driveFallbacks = 0;
  const resolveImage = (id) => {
    const c = cache[id];
    if (c && c.path800 && cachedOutputsExist(c)) {
      return {
        thumb:  ver(c, c.path800),
        full:   ver(c, c.path1600 || c.path1200 || c.path800),
        srcset: buildSrcset(c),
      };
    }
    driveFallbacks++;
    return {
      thumb:  driveThumb(id, 800),
      full:   driveThumb(id, 1600),
      srcset: null, // never point srcset at files that may not exist — browsers prefer it over src
    };
  };

  const cdnManifest = {};
  for (const [lot, entry] of Object.entries(manifest)) {
    const slabId = entry.slab ? extractFileId(entry.slab) : null;
    const slab = slabId ? resolveImage(slabId) : null;
    const projects = (entry.projects || []).map(url => resolveImage(extractFileId(url)));
    if (slab || projects.length) {
      cdnManifest[lot] = {
        slab:          slab ? slab.thumb  : null,
        slabFull:      slab ? slab.full   : null,
        slabSrcset:    slab ? slab.srcset : null,
        projects:      projects.map(p => p.thumb),
        projectsFull:  projects.map(p => p.full),
        projectCount:  projects.length
      };
    }
  }

  // Save everything
  saveCache(cache);
  fs.writeFileSync(CDN_MANIFEST, JSON.stringify({
    built: new Date().toISOString(),
    source: 'netlify-cdn',
    slabMatches: Object.values(cdnManifest).filter(e=>e.slab).length,
    projectMatches: Object.values(cdnManifest).filter(e=>e.projectCount).length,
    manifest: cdnManifest
  }));

  const elapsed = ((Date.now()-startTime)/1000/60).toFixed(1);
  console.log(`\n✓ Done in ${elapsed}min — processed:${processed} skipped:${skipped} errors:${errors}`);
  console.log(`  CDN manifest: ${Object.keys(cdnManifest).length} lots`);
  if (driveFallbacks) {
    console.log(`  ⚠ ${driveFallbacks} image(s) served from Drive this deploy (not yet converted to WebP) — the next build will pick them up`);
  }
}

// Cached paths are stored as WEB paths ("/img/slabs/foo-800.webp") for the CDN
// manifest. fs.existsSync() would resolve that against the filesystem root, which
// never exists on the build machine — always resolve against cwd first.
// Checks the LARGEST width, which generateWebP writes last, so a build that was
// killed mid-encode is correctly treated as incomplete and gets redone.
function cachedOutputsExist(entry) {
  if (!entry) return false;
  for (const w of [...WIDTHS].sort((a, b) => b - a)) {
    const p = entry[`path${w}`];
    if (p) return fs.existsSync(path.join(process.cwd(), p));
  }
  return false;
}

function recordResult(results, item, paths) {
  if (!results[item.lot]) results[item.lot] = { slab: null, projects: [] };
  if (item.type === 'slab') results[item.lot].slab = paths.path800;
  else results[item.lot].projects[item.idx] = paths.path800;
}

function buildSrcset(entry) {
  if (!entry) return null;
  return WIDTHS.map(w => entry[`path${w}`] ? `${ver(entry, entry[`path${w}`])} ${w}w` : null)
    .filter(Boolean).join(', ');
}

// Cache-busting version marker, derived from the source image's md5.
//
// /img/* is served immutable with a one-year max-age. Output filenames are built
// from the LOT, not the source filename, so replacing a photo in Drive
// regenerates the SAME path — and every browser holding the old copy keeps it
// for a year. Renaming the Drive file does not help: the lot names the output.
//
// Appending ?v=<md5> makes the URL change whenever the bytes change, which is
// what "immutable" is supposed to mean. Applied ONLY when writing the CDN
// manifest: the cache keeps clean paths, because cachedOutputsExist() resolves
// them with fs.existsSync() and a query string would make every build a cold one.
function ver(entry, p) {
  if (!p) return p;
  const md5 = entry && entry.md5;
  return md5 ? `${p}?v=${String(md5).slice(0, 8)}` : p;
}

// Where an item's WebPs live — one definition shared by generateWebP() and the
// stale-path guard in main(), so the two can never disagree.
function outputBase(item) {
  const safeLot = item.lot.replace(/[^a-z0-9\-_]/gi,'_');
  const safeBase = `${safeLot}${item.type==='project'?`_p${item.idx+1}`:''}`;
  const subDir = item.type === 'project' ? path.join(PROJECT_DIR, safeLot) : SLAB_DIR;
  return { subDir, file: w => path.join(subDir, `${safeBase}-${w}.webp`) };
}

async function generateWebP(tmpPath, item, sharp) {
  const { subDir, file } = outputBase(item);
  mkdirSync(subDir, { recursive: true });
  const paths = {};
  for (const w of WIDTHS) {
    const outFile = file(w);
    await sharp(tmpPath).resize(w, null, { withoutEnlargement: true }).webp({ quality: QUALITY }).toFile(outFile);
    paths[`path${w}`] = '/' + path.relative(process.cwd(), outFile);
  }
  return paths;
}

async function fetchManifest(token) {
  const res = await driveGet(`https://www.googleapis.com/drive/v3/files?q='${STOCK_FOLDER_ID}'+in+parents+and+name='${MANIFEST_FILENAME}'+and+trashed=false&fields=files(id)`, token);
  if (!res.files?.length) return null;
  const text = await driveGet(`https://www.googleapis.com/drive/v3/files/${res.files[0].id}?alt=media`, token, true);
  return JSON.parse(text).manifest;
}

async function getDriveMeta(fileId, token) {
  return driveGet(`https://www.googleapis.com/drive/v3/files/${fileId}?fields=md5Checksum,name`, token);
}

async function downloadFile(fileId, dest, token) {
  // Download the original full-resolution file — NOT the thumbnail.
  // Thumbnails are pre-compressed JPEGs; recompressing them to WebP degrades quality.
  // The original file gives Sharp a high-res source to work from.
  return new Promise((resolve, reject) => {
    const options = { headers: { Authorization: `Bearer ${token}` } };
    https.get(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`, options, res => {
      if (res.statusCode === 403 || res.statusCode === 404) {
        reject(new Error(`HTTP ${res.statusCode} for file ${fileId}`)); return;
      }
      if (res.statusCode !== 200) { reject(new Error(`HTTP ${res.statusCode}`)); return; }
      const ws = createWriteStream(dest);
      res.pipe(ws);
      ws.on('finish', resolve); ws.on('error', reject);
    }).on('error', reject);
  });
}

// Public Drive thumbnail — fallback when no WebP exists in this deploy.
function driveThumb(fileId, width) {
  return `https://drive.google.com/thumbnail?id=${encodeURIComponent(fileId)}&sz=w${width}`;
}

function extractFileId(url) {
  const m = url.match(/[?&]id=([^&]+)/);
  return m ? m[1] : url;
}

async function driveGet(url, token, raw = false) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { Authorization: `Bearer ${token}` } }, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => {
        if (res.statusCode !== 200) { reject(new Error(`Drive ${res.statusCode}: ${d.slice(0,100)}`)); return; }
        resolve(raw ? d : JSON.parse(d));
      });
    }).on('error', reject);
  });
}

function loadCache() {
  try { return JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')); } catch(e) { return {}; }
}
function saveCache(cache) {
  try { mkdirSync(path.dirname(CACHE_FILE), { recursive: true }); fs.writeFileSync(CACHE_FILE, JSON.stringify(cache)); } catch(e) { console.warn('Cache save failed:', e.message); }
}

// JWT Auth
async function getAccessToken() {
  const now = Math.floor(Date.now()/1000);
  const claim = { iss: SA_EMAIL, scope: 'https://www.googleapis.com/auth/drive.readonly', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now+3600 };
  const h = b64url(JSON.stringify({ alg:'RS256', typ:'JWT', kid:KEY_ID }));
  const p = b64url(JSON.stringify(claim));
  const sig = crypto.createSign('RSA-SHA256').update(`${h}.${p}`).sign(RAW_KEY);
  const jwt = `${h}.${p}.${b64url(sig)}`;
  const body = `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${jwt}`;
  return new Promise((resolve, reject) => {
    const req = https.request({ hostname:'oauth2.googleapis.com', path:'/token', method:'POST', headers:{'Content-Type':'application/x-www-form-urlencoded','Content-Length':Buffer.byteLength(body)} }, res => {
      let d=''; res.on('data',c=>d+=c); res.on('end',()=>{ const j=JSON.parse(d); j.access_token?resolve(j.access_token):reject(new Error(j.error_description||d)); });
    });
    req.on('error',reject); req.write(body); req.end();
  });
}
function b64url(data) {
  const buf = typeof data==='string'?Buffer.from(data):data;
  return buf.toString('base64').replace(/\+/g,'-').replace(/\//g,'_').replace(/=/g,'');
}

main().catch(e => { console.error('Pipeline failed:', e); process.exit(1); });
