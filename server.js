// Cape Town Cinema Seat Selector — Ster-Kinekor seat scanner + caching gateway (upstream.js). No dependencies (Node 18+).
// Run: node server.js  →  http://localhost:5177
const http = require('http');
const fs = require('fs');
const path = require('path');

const { Upstream } = require('./upstream');

const PORT = process.env.PORT || 5177;
const BASE = process.env.UPSTREAM || 'https://www.sterkinekor.com';
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36';
const SCAN_WORKERS = 6; // per scan; the real cap on upstream load is the global queue below
const MAX_SCANS = Number(process.env.MAX_SCANS || 8); // concurrent scans across all users
// Old/extra domains 301 to this host so old links keep working (e.g. the pre-rename Railway URL)
const CANONICAL_HOST = process.env.CANONICAL_HOST || '';
const FAVICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#151922"/><g fill="#f5b942">${
  [14, 27, 40].map((y, r) => [10, 22, 34, 46].map((x, c) =>
    `<rect x="${x}" y="${y + 6}" width="9" height="9" rx="2" opacity="${r === 1 && (c === 1 || c === 2) ? 1 : 0.35}"/>`).join('')).join('')
}</g><rect x="10" y="8" width="44" height="4" rx="2" fill="#cfd6e4"/></svg>`;

const MIN = 60e3, HOUR = 60 * MIN;
// fresh = served without asking the site; stale = may still be served while refreshing in background
const TTL = {
  meta: { fresh: 6 * HOUR, stale: 48 * HOUR },
  theatreType: { fresh: 1 * HOUR, stale: 24 * HOUR },
  dates: { fresh: 30 * MIN, stale: 12 * HOUR },
  showtimes: { fresh: 15 * MIN, stale: 6 * HOUR },
  seatmap: { fresh: 3 * MIN, stale: 30 * MIN }, // seats sell — keep this short
};

const up = new Upstream({
  concurrency: Number(process.env.UPSTREAM_CONCURRENCY || 3),
  minGapMs: Number(process.env.UPSTREAM_GAP_MS || 200),
  // point CACHE_DIR at a persistent volume in production so restarts/redeploys don't re-crawl the site
  cacheFile: path.join(process.env.CACHE_DIR || path.join(__dirname, '.cache'), 'upstream.json'),
});

// ---------- upstream helpers (always through the gateway) ----------
const getText = (url, priority) => up.fetchText(url, { headers: { 'user-agent': UA } }, priority);

const quickBuy = (method, args, priority) =>
  up.fetchJson(
    `${BASE}/api/ExecuteApiMethod?blockName=QuickBuyWidget&methodName=${method}`,
    {
      method: 'POST',
      headers: { 'user-agent': UA, 'content-type': 'application/json' },
      body: JSON.stringify({ blockData: { _blockName: 'QuickBuyWidget' }, methodData: args }),
    },
    priority
  );

// cached(key, ttl, fetcher, priority) → value; cachedMeta → { val, t, stale }
const cachedMeta = (key, ttl, fetcher, priority) => up.get(key, { ...ttl, fetcher, priority });
const cached = async (key, ttl, fetcher, priority) => (await cachedMeta(key, ttl, fetcher, priority)).val;

// Pages embed block data as JSON.parse(decodeURIComponent("...")). Pull out one block by name.
function extractBlock(html, blockName) {
  const re = /decodeURIComponent\("([^"]+)"\)/g;
  const prefix = encodeURIComponent(`{"_blockName":"${blockName}"`);
  let m;
  while ((m = re.exec(html))) {
    if (m[1].startsWith(prefix)) return JSON.parse(decodeURIComponent(m[1]));
  }
  return null;
}

// Titles from the widget are cut at ~18 chars ("Brooklyn Commercia..."): rebuild those from the slug.
const prettyTitle = (l) =>
  l.title.endsWith('...') ? l.name.split('-').map((w) => w[0].toUpperCase() + w.slice(1)).join(' ') : l.title;

// Every show is tagged "2D" or "3D" — that's the projection, not the hall. The hall type is
// whatever else is in notes (IMAX, CINE PRESTIGE, NOUVEAU, APEX CINEMA…); nothing else = regular hall.
const DIMENSIONS = new Set(['2D', '3D']);
const hallType = (notes = []) => notes.filter((n) => !DIMENSIONS.has(n)).join(' + ') || 'regular';

const getLocations = () =>
  cached('locations:v2', TTL.meta, async (prio) => {
    const html = await getText(BASE + '/', prio);
    const block = extractBlock(html, 'QuickBuyWidget');
    if (!block) throw new Error('QuickBuyWidget block not found');
    return {
      locations: block.locations.map((l) => ({ id: l.id, name: l.name, title: prettyTitle(l) })),
      movies: (block.movies || []).map((m) => ({ movieId: m.movieId, title: m.title })),
    };
  });

const getTheatreType = (movieId, locId) =>
  cached(`tt:${movieId}:${locId}`, TTL.theatreType, (p) => quickBuy('getTheatreType', [movieId, locId], p));
const getDates = (movieId, locId, prio) =>
  cached(`dates:${movieId}:${locId}`, TTL.dates, (p) => quickBuy('getDates', [movieId, locId, ''], p), prio);
const getShowtimes = (locId, date, movieId, prio) =>
  cached(`st:${movieId}:${locId}:${date}`, TTL.showtimes, (p) => quickBuy('getShowtimes', [locId, date, movieId, ''], p), prio);

// The site's getTheatreType is incomplete (misses CINE PRESTIGE in 8 cinemas and APEX CINEMA in
// Tyger Valley), so real hall types per cinema come from the showtimes themselves. That's a crawl
// of every cinema × date, done in the background at low priority and cached for everyone.
const hallsKey = (movieId) => `halls:${movieId}`;
const crawlHalls = (movieId, cinemas) =>
  cached(hallsKey(movieId), TTL.showtimes, async () => {
    const out = {};
    await pool(cinemas, 3, async (l) => {
      const dates = (await getDates(movieId, l.id, 'low').catch(() => [])) || [];
      const set = new Set();
      await pool(dates, 2, async (d) => {
        for (const s of (await getShowtimes(l.id, d.value, movieId, 'low').catch(() => [])) || []) set.add(hallType(s.notes));
      });
      out[l.id] = [...set];
    });
    return out;
  }, 'low');

const STATE = { available: 0, booked: 1 };
// Only the compact seat list is cached (~7 KB), never the 450 KB page.
const getSeatmap = (showId) =>
  cachedMeta(`seat:v2:${showId}`, TTL.seatmap, async (prio) => {
    const html = await getText(`${BASE}/booking/seatmap/${showId}`, prio);
    const block = extractBlock(html, 'BookingSeatmap');
    if (!block?.serverData?.seatmap) throw new Error(`no seatmap for ${showId}`);
    const sd = block.serverData;
    return {
      meta: sd.meta?.show || {},
      movie: sd.meta?.movie?.title || '',
      price: sd.defaulTicketPrice,
      // compact: [x, y, w, h, row, col, state(0 free / 1 taken / 2 other), wheelchair(0/1),
      //           id, linkedIds (seats sold together, e.g. love seats) or 0, loveSeat(0/1)]
      seats: sd.seatmap.seats.map((s) => [
        s.coordX, s.coordY, s.width, s.height, s.rowSymbol || s.row, s.columnSymbol || s.column,
        s.state in STATE ? STATE[s.state] : 2, s.type === 'wheelchair' ? 1 : 0,
        s.id, s.linkedIds?.length ? s.linkedIds : 0, /^loveSeat/.test(s.type) ? 1 : 0,
      ]),
    };
  });

// ---------- simple promise pool ----------
async function pool(items, n, worker) {
  let i = 0;
  const runners = Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
}

// ---------- SSE scan ----------
const scans = new Map(); // client ip -> cancel() of its running scan

async function scan(req, res, q) {
  const ip = req.headers['x-forwarded-for']?.split(',')[0].trim() || req.socket.remoteAddress;
  // one scan per client: a new search cancels the previous one
  scans.get(ip)?.();
  if (scans.size >= MAX_SCANS) return json(res, { error: 'The server is busy with other searches, try again in a minute' }, 503);

  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });
  let closed = false;
  const cancel = () => {
    closed = true;
    if (scans.get(ip) === cancel) scans.delete(ip);
  };
  scans.set(ip, cancel);
  // comment pings keep the stream alive through proxies while we wait on a slow/paused upstream
  const ping = setInterval(() => !closed && res.write(': ping\n\n'), 15_000);
  req.on('close', () => { clearInterval(ping); cancel(); });
  const send = (event, data) => !closed && res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

  const movieId = Number(q.get('movieId'));
  const locIds = (q.get('locations') || '').split(',').map(Number).filter(Boolean);
  const hall = q.get('hall') || ''; // '' = any, 'regular', or a hall type like 'IMAX'
  const dateFrom = q.get('dateFrom') || '';
  const dateTo = q.get('dateTo') || '';
  const timeFrom = q.get('timeFrom') || '';
  const timeTo = q.get('timeTo') || '';
  try {
    const { locations } = await getLocations();
    const locById = Object.fromEntries(locations.map((l) => [l.id, l]));
    // 1) collect all shows across locations × dates
    const shows = [];
    await pool(locIds, SCAN_WORKERS, async (locId) => {
      if (closed) return;
      const dates = ((await getDates(movieId, locId).catch(() => [])) || []).filter(
        (d) => (!dateFrom || d.value >= dateFrom) && (!dateTo || d.value <= dateTo)
      );
      await pool(dates, SCAN_WORKERS, async (d) => {
        const sts = await getShowtimes(locId, d.value, movieId).catch(() => []);
        for (const s of sts || []) {
          if (s.isInPast) continue;
          const time = (s.startTime || '').slice(11, 16);
          if (timeFrom && time < timeFrom) continue;
          if (timeTo && time > timeTo) continue;
          if (hall && hallType(s.notes) !== hall) continue;
          shows.push({
            showId: s.showId,
            date: d.value,
            dateTitle: d.title,
            time, // site stores local time with a fake "Z"
            timeLabel: s.startTimeTransformed,
            notes: s.notes || [],
            hall: hallType(s.notes),
            screen: s.screenName,
            locationId: locId,
            location: locById[locId]?.title || String(locId),
          });
        }
      });
    });
    shows.sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
    send('shows', { total: shows.length, shows });

    // 2) fetch seat maps
    let done = 0;
    await pool(shows, SCAN_WORKERS, async (show) => {
      if (closed) return;
      try {
        const { val: sm, t, stale } = await getSeatmap(show.showId);
        send('show', { ...show, movie: sm.movie, price: sm.price, seats: sm.seats, fetchedAt: t, stale });
      } catch (e) {
        send('show', { ...show, error: String(e.message || e) });
      }
      send('progress', { done: ++done, total: shows.length });
    });
    send('done', { stats: up.snapshot() });
  } catch (e) {
    send('fatal', { error: String(e.message || e) });
  }
  clearInterval(ping);
  cancel();
  res.end();
}

// ---------- http ----------
const json = (res, data, code = 200) => {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(data));
};

http
  .createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const host = (req.headers['x-forwarded-host'] || req.headers.host || '').split(':')[0];
    if (CANONICAL_HOST && host && host !== CANONICAL_HOST && url.pathname !== '/health') {
      res.writeHead(301, { location: `https://${CANONICAL_HOST}${req.url}`, 'cache-control': 'max-age=3600' });
      return res.end();
    }
    try {
      if (url.pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return fs.createReadStream(path.join(__dirname, 'index.html')).pipe(res);
      }
      if (url.pathname === '/api/meta') return json(res, await getLocations());
      if (url.pathname === '/api/availability') {
        // which locations show this movie, with formats
        const movieId = Number(url.searchParams.get('movieId'));
        const { locations } = await getLocations();
        const cinemas = [];
        await pool(locations, 8, async (l) => {
          const types = await getTheatreType(movieId, l.id).catch(() => []);
          if (Array.isArray(types) && types.length) cinemas.push({ ...l, types });
        });
        cinemas.sort((a, b) => a.title.localeCompare(b.title));
        // hall types from real showtimes if we have them (even stale); otherwise start the crawl
        const known = up.peek(hallsKey(movieId))?.val;
        const crawl = crawlHalls(movieId, cinemas).catch(() => {}); // refreshes in background when stale
        void crawl;
        for (const c of cinemas) {
          const fromSite = c.types.filter((t) => !DIMENSIONS.has(t));
          const fromShows = (known?.[c.id] || []).filter((h) => h !== 'regular');
          c.halls = [...new Set([...fromSite, ...fromShows])].sort();
        }
        return json(res, { cinemas, complete: !!known });
      }
      if (url.pathname === '/api/scan') return scan(req, res, url.searchParams);
      if (url.pathname === '/health') return json(res, { ok: true });
      if (url.pathname === '/favicon.ico' || url.pathname === '/favicon.svg') {
        res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'public, max-age=86400' });
        return res.end(FAVICON);
      }
      if (url.pathname === '/api/stats') {
        let seatmaps = 0;
        for (const k of up.cache.keys()) if (k.startsWith('seat:')) seatmaps++;
        return json(res, { ...up.snapshot(), seatmaps, activeScans: scans.size });
      }
      res.writeHead(404).end('not found');
    } catch (e) {
      json(res, { error: String(e.message || e) }, 500);
    }
  })
  .listen(PORT, () => console.log(`Cape Town Cinema Seat Selector → http://localhost:${PORT}`));
