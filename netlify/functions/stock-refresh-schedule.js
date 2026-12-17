// Scheduled trigger: every 10 minutes, ask the background function to refresh
// the API stock snapshot. All it does is kick the background function off —
// scheduled functions are limited to 30 seconds, a refresh can take minutes.
//
// Netlify only runs scheduled functions on the published (production) deploy.
// On branch deploys such as develop nothing fires this; lib/stock.js starts a
// refresh itself when it finds the snapshot stale, and /api/stock-compare?refresh=1
// starts one on demand, so staging still works.

export default async () => {
  const base = process.env.SITE_URL || process.env.URL;
  const secret = process.env.REFRESH_SECRET;
  if (!base || !secret) {
    console.log('[stock-schedule] SITE_URL/URL or REFRESH_SECRET missing — skipping');
    return;
  }
  const res = await fetch(`${base.replace(/\/$/, '')}/.netlify/functions/stock-refresh-background`, {
    method: 'POST',
    headers: { 'x-refresh-secret': secret },
  });
  console.log('[stock-schedule] triggered refresh, status', res.status);
};

export const config = { schedule: '*/10 * * * *' };
