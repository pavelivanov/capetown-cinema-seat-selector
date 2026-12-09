# Cape Town Cinema Seat Selector — Ster-Kinekor

Finds every show of a movie (all cinemas you pick × all dates × all times) that has N free seats
side by side in your target rows, near the centre of the hall, and draws the seat map.

```bash
node server.js        # Node 18+, no dependencies
open http://localhost:5177
```

## Share links

All filters live in the query string, and the address bar updates as you change them, e.g.
`/?film=dune-part-three/713&c=10&n=4&rows=6-8&tol=3&hall=IMAX&d=2026-12-20..2026-12-24&show=10-698864`.

| Key | Meaning |
|---|---|
| `film` | `slug/id` from the Ster-Kinekor URL (or just the id) |
| `c` | cinema ids, comma-separated |
| `n`, `rows`, `tol` | seats in a row, row range (`6-8`), allowed shift from centre |
| `from=back` | count rows from the back wall |
| `hall` | hall type (`IMAX`, `CINE PRESTIGE`, `regular`, …) |
| `d`, `t` | date / start-time range: `from..to`, either side may be empty |
| `all=1`, `wc=1` | show days without matches; allow wheelchair spaces |
| `show` | the show open on the right |

A link with filters overrides the browser's saved settings (missing keys = defaults) and starts the search
by itself. "Скопировать ссылку" copies the current link.

## Deployment

Live at **https://capetown-cinema-seat-selector.up.railway.app** (Railway project `capetown-cinema-seat-selector`).

- Every push to `main` deploys automatically (the Railway service is connected to this repo).
- A volume is mounted at `/data` and `CACHE_DIR=/data`, so the upstream cache survives restarts and redeploys.
- Health check: `GET /health`. Cache / upstream state: `GET /api/stats`.
- `CANONICAL_HOST=capetown-cinema-seat-selector.up.railway.app`: any other host (e.g. the old
  `seat-finder-production-18fb758f.up.railway.app`, still attached to the service) gets a 301 to it.

## Upstream endpoints used (all public, no auth)

| What | Call |
|---|---|
| Cinemas + movies | `GET /` → `QuickBuyWidget` block embedded in the page |
| Formats at a cinema | `POST /api/ExecuteApiMethod?blockName=QuickBuyWidget&methodName=getTheatreType` `{"blockData":{"_blockName":"QuickBuyWidget"},"methodData":[movieId, locationId]}` |
| Dates | same, `methodName=getDates`, `methodData: [movieId, locationId, ""]` |
| Showtimes | same, `methodName=getShowtimes`, `methodData: [locationId, "YYYY-MM-DD", movieId, ""]` |
| Seat map | `GET /booking/seatmap/{showId}` → `BookingSeatmap` block JSON (`serverData.seatmap.seats[]`: coordX/Y, row, column, state, type) |

`showId` = `{locationId}-{sessionId}`. Times in `startTime` are local time with a fake `Z`.

## Data quirks (found by crawling all 34 cinemas / 77 halls)

- **Hall type ≠ "2D".** Every show carries `2D` (projection). The hall is the other note:
  `IMAX`, `CINE PRESTIGE`, `NOUVEAU`, `APEX CINEMA`; none = regular hall. One cinema can run several
  hall types at the same time (V&A 20:30: regular + IMAX), so pills show hall type and, on clashes, the screen.
- **`getTheatreType` is incomplete**: misses `CINE PRESTIGE` in 8 cinemas and `APEX CINEMA` in Tyger Valley.
  Real hall types per cinema are collected from showtimes (background low-priority crawl, cached).
- **Row letters have typos** (seat "A4" inside row M, K/L swapped, lower-case "k") and **y jitters** by 1–5 px
  inside a row. Rows are therefore clustered by y (tolerance ½ seat) and labelled by majority letter.
- **Love seats** (`loveSeatLeft/Right` + `linkedIds`, 41 halls) are sold as a pair: a block may not split one.
- Wheelchair-only strips are not counted as a row.
- Widget titles are truncated ("Brooklyn Commercia...") — rebuilt from the slug.

## Matching rules

- Rows are physical rows counted from the screen (or from the back wall); two adjacent levels with the
  same letter (e.g. a wheelchair platform) count as one row. The screen is always at the top (smallest `coordY`).
- A block = N consecutive free seats with no aisle between them (gap > 1.5 × seat pitch breaks it).
- "Centre" = middle of the whole hall. A block's shift is measured in seats; allowed shift is
  `±tolerance` (+0.5 so an even block in an odd row can still count as centred).
- Wheelchair spaces are excluded unless ticked.
- Nothing is booked or reserved.

## Caching gateway (`upstream.js`) — protecting the site from load

All users share one server, and every request to sterkinekor.com goes through one gateway:

| Protection | How |
|---|---|
| Shared cache | `fresh` → served as is; `stale` → served instantly and refreshed in the background |
| Dedupe | N users asking for the same thing at the same moment → 1 upstream request |
| Global rate limit | max 3 parallel requests, ≥ 200 ms between request starts (≤ 5 req/s total, whatever the number of users) |
| Priorities | requests someone is waiting for go before background refreshes |
| Circuit breaker | 429 / 403 / 5xx / network error → whole queue pauses 30 s, doubling up to 15 min, honours `Retry-After`; while paused only cache is served, misses fail fast |
| Persistence | cache saved to `.cache/upstream.json` every 30 s and on exit; restored on start |
| Scan limits | one active scan per client IP (new search cancels old), max 8 scans at once |

TTL (`fresh` / `stale`): seat maps 3 min / 30 min, showtimes 15 min / 6 h, dates 30 min / 12 h,
formats 1 h / 24 h, cinema list 6 h / 48 h. Only the compact seat list (~6 KB) is stored, never the 450 KB page.
Each card shows how old its seat map is; `GET /api/stats` shows hit rate, upstream count, queue and pause state.

Env knobs: `PORT`, `UPSTREAM_CONCURRENCY` (3), `UPSTREAM_GAP_MS` (200), `MAX_SCANS` (8), `UPSTREAM` (base URL).

Measured: two users scanning the same 2 cinemas at once → 95 upstream requests instead of 190;
a third user right after → 14 ms, 0 upstream requests; after a restart → 0 upstream requests.
