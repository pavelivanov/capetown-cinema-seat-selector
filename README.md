<div align="center">

# 🎟️ Cape Town Cinema Seat Selector

**Find great seats across every Ster-Kinekor showtime at once.**<br>
Tell it how many seats you need, which rows you like and how far from the centre you'd sit —
it checks every day, every time and every cinema you pick, and shows the seat map of each match.

[**Open the live app →**](https://capetown-cinema-seat-selector.up.railway.app)

[![Live](https://img.shields.io/badge/live-capetown--cinema--seat--selector-F5B83D?style=flat-square)](https://capetown-cinema-seat-selector.up.railway.app)
![Node](https://img.shields.io/badge/node-%E2%89%A520-3C873A?style=flat-square&logo=node.js&logoColor=white)
![Dependencies](https://img.shields.io/badge/dependencies-0-5BD69A?style=flat-square)
[![License: MIT](https://img.shields.io/badge/license-MIT-8B93A1?style=flat-square)](LICENSE)

<img src="docs/screenshot.png" alt="Search for 4 seats in rows 6–8 at V&A IMAX: a grid of days and times on the left, the selected show with its seat map on the right" width="100%">

</div>

## Why

Booking four seats together in a good spot means opening one showtime after another, looking at the seat map,
going back, picking the next time… for every day and every cinema. This app does that sweep for you and
shows only the shows where your seats are actually free.

## Features

- **One search, every showtime** — all dates × times × the cinemas you pick, streamed in as seat maps load.
- **Your idea of "good seats"** — N seats side by side, a row range (counted from the screen or from the back),
  and how many seats off centre is still fine. Aisles break a block; love seats are never split.
- **Hall types done right** — IMAX, Cine Prestige, Nouveau, APEX and regular halls are separate, even inside one
  cinema (V&A runs IMAX and Cine Prestige side by side).
- **Seat map for every match** — the best block filled, other options outlined, your target rows highlighted.
  Step through matching shows with ← →; switch between variants with one click.
- **Instant re-ranking** — change seats, rows or tolerance after a search and everything recalculates locally.
- **Share links** — every filter is in the URL. Copy the link and your friend sees the same search, already running.
- **Works on a phone** — the layout stacks; tapping a show scrolls to its seat map.

English and Russian interface — switch with EN / RU in the header (English by default; `?lang=ru` in a link).

<p align="center">
  <img src="docs/mobile.png" alt="The selected show on a phone: time, hall badges, best seats, variant chips and the seat map" width="300">
</p>

## How it works

```
browser ──SSE──▶ server.js ──▶ upstream.js (cache · dedupe · queue · circuit breaker) ──▶ sterkinekor.com
                    │
                    └─ seat analysis runs in the browser, so tweaking filters never hits the site
```

1. The server reads the cinema list, dates and showtimes from Ster-Kinekor's public booking widget endpoints.
2. For each showtime it loads the seat map and sends a compact seat list (~6 KB) to the browser over
   Server-Sent Events.
3. The browser groups seats into physical rows, finds every free block that fits your filters, ranks them by
   distance from the centre and draws the hall.

### Being a polite client

Everyone using the app shares one server, and every request to sterkinekor.com goes through one gateway
([`upstream.js`](upstream.js)), so the site sees a single, slow, well-behaved client however many people search:

| Protection | How |
|---|---|
| Shared cache | `fresh` → served as is; `stale` → served instantly and refreshed in the background |
| Dedupe | N users asking for the same thing at the same moment → 1 upstream request |
| Global rate limit | max 3 parallel requests, ≥ 200 ms between request starts (≤ 5 req/s total) |
| Priorities | requests someone is waiting for go before background refreshes |
| Circuit breaker | 429 / 403 / 5xx / network error → the whole queue pauses 30 s, doubling up to 15 min, honours `Retry-After`; while paused only the cache is served |
| Persistence | cache saved to disk every 30 s and on exit, restored on start |
| Scan limits | one active scan per client IP (a new search cancels the old one), max 8 scans at once |

Cache lifetimes (`fresh` / `stale`): seat maps 3 min / 30 min, showtimes 15 min / 6 h, dates 30 min / 12 h,
hall types 1 h / 24 h, cinema list 6 h / 48 h. Each show says how old its seat map is;
`GET /api/stats` shows the hit rate, upstream request count, queue and pause state.

Measured: two users scanning the same two cinemas at once → 95 upstream requests instead of 190;
a third user right after → 14 ms and 0 upstream requests; after a restart → 0 upstream requests.

## Run it locally

No dependencies, no build step — just Node.js 20+.

```bash
git clone https://github.com/pavelivanov/capetown-cinema-seat-selector.git
cd capetown-cinema-seat-selector
npm start
```

Then open <http://localhost:5177>.

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `5177` | HTTP port |
| `CACHE_DIR` | `./.cache` | where the upstream cache is saved |
| `UPSTREAM_CONCURRENCY` | `3` | parallel requests to the site |
| `UPSTREAM_GAP_MS` | `200` | minimum gap between request starts |
| `MAX_SCANS` | `8` | concurrent searches across all users |
| `CANONICAL_HOST` | — | if set, any other host gets a 301 to it |
| `UPSTREAM` | `https://www.sterkinekor.com` | base URL of the site |

### Deploy

The live app runs on [Railway](https://railway.com): the service builds from this repo (`npm start`),
every push to `main` deploys, and a volume at `/data` with `CACHE_DIR=/data` keeps the cache across deploys.
Any host that runs a long-lived Node process works; serverless platforms don't (searches stream over SSE).

## Share links

All filters live in the query string and the address bar updates as you change them:

```
/?film=dune-part-three/713&c=10&n=4&rows=6-8&tol=3&hall=IMAX&d=2026-12-20..2026-12-24&show=10-698864
```

| Key | Meaning |
|---|---|
| `film` | `slug/id` from the Ster-Kinekor movie URL (or just the id) |
| `c` | cinema ids, comma-separated |
| `n`, `rows`, `tol` | seats side by side, row range (`6-8`), allowed shift from the centre in seats |
| `from=back` | count rows from the back wall |
| `hall` | hall type (`IMAX`, `CINE PRESTIGE`, `regular`, …) |
| `d`, `t` | date / start-time range as `from..to`; either side may be empty |
| `all=1`, `wc=1` | also show days without matches; allow wheelchair spaces |
| `show` | the show that is open |

A link with filters replaces the browser's saved settings (missing keys mean defaults) and starts the search by itself.

<details>
<summary><b>API endpoints</b></summary>

| Endpoint | Returns |
|---|---|
| `GET /api/meta` | cinemas (and movies, when the site lists them) |
| `GET /api/availability?movieId=` | cinemas showing the movie, with their real hall types |
| `GET /api/scan?movieId=&locations=&hall=&dateFrom=&dateTo=&timeFrom=&timeTo=` | SSE stream: `shows`, then one `show` per seat map, `progress`, `done` / `fatal` |
| `GET /api/stats` | cache and upstream state |
| `GET /health` | `{ "ok": true }` |

Upstream calls used (all public, no auth): `POST /api/ExecuteApiMethod?blockName=QuickBuyWidget&methodName=getTheatreType|getDates|getShowtimes`
and `GET /booking/seatmap/{showId}`, whose `BookingSeatmap` block carries the seats (coordinates, row, column, state, type).
`showId` is `{locationId}-{sessionId}`; `startTime` is local time with a fake `Z`.

</details>

<details>
<summary><b>Data quirks the app handles</b> (found by crawling all 34 cinemas / 77 halls)</summary>

- **Hall type ≠ "2D".** Every show carries `2D`/`3D` (projection). The hall is the other note: `IMAX`, `CINE PRESTIGE`,
  `NOUVEAU`, `APEX CINEMA`; none means a regular hall. One cinema can run several hall types at the same time.
- **`getTheatreType` is incomplete**: it misses `CINE PRESTIGE` in 8 cinemas and `APEX CINEMA` in Tyger Valley,
  so hall types are collected from real showtimes (a background, low-priority crawl, cached).
- **Row letters have typos** (seat "A4" inside row M, K/L swapped, lower-case "k") and **y jitters** by 1–5 px within a row.
  Rows are clustered by y (tolerance ½ seat) and labelled by the majority letter.
- **Love seats** (`loveSeatLeft/Right` + `linkedIds`, in 41 halls) are sold as a pair, so a block never splits one.
- **Wheelchair-only strips** are not counted as a row; two adjacent levels with the same letter count as one row.
- **The screen is always at the top** of the seat map (smallest `coordY`).
- **Widget titles are truncated** ("Brooklyn Commercia…") and are rebuilt from the slug.

</details>

<details>
<summary><b>Matching rules</b></summary>

- Rows are physical rows counted from the screen (or from the back wall).
- A block is N consecutive free seats with no aisle between them (a gap over 1.5 × seat pitch breaks it).
- "Centre" is the middle of the whole hall. A block's shift is measured in seats; the allowed shift is
  `± tolerance` (+0.5, so an even block in an odd row can still count as centred).
- Wheelchair spaces are excluded unless ticked.
- Results are ranked by distance from the centre, then by distance from the middle of your row range.

</details>

## Disclaimer

This is an unofficial, personal project. It is not affiliated with, endorsed by or connected to Ster-Kinekor.
It only reads publicly available showtime and seat-map data, caches it aggressively to keep load on the site low,
and never books, reserves or holds seats — the booking button takes you to the official site.
Seats can be taken at any moment, so always check on the site before you pay.
If you represent Ster-Kinekor and want this changed or taken down, please open an issue.

## License

[MIT](LICENSE) © Pavel Ivanov
