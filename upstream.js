// Caching gateway to the upstream site. Every request to sterkinekor.com goes through here, so
// however many people use the app, the site sees one polite client:
//
//  - shared cache (fresh → served as is; stale → served instantly + refreshed in background)
//  - in-flight dedupe: 10 users asking for the same seat map at once = 1 upstream request
//  - one global queue: max N requests in parallel and a minimum gap between request starts
//  - two priorities: someone is waiting (high) vs. background refresh (low)
//  - circuit breaker: on 429 / 403 / 5xx / network errors the queue pauses with exponential
//    backoff (honours Retry-After); while paused only cache is served
//  - cache persisted to disk, so restarts don't re-crawl everything
const fs = require('fs');
const path = require('path');

class HttpError extends Error {
  constructor(status, url, retryAfter) {
    super(`HTTP ${status} ${url}`);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

class Upstream {
  constructor(opts = {}) {
    this.concurrency = opts.concurrency ?? 3;
    this.minGapMs = opts.minGapMs ?? 200; // ≤ 5 request starts per second
    this.timeoutMs = opts.timeoutMs ?? 20_000;
    this.maxEntries = opts.maxEntries ?? 20_000;
    this.cacheFile = opts.cacheFile;
    this.backoffBaseMs = opts.backoffBaseMs ?? 30_000;
    this.backoffMaxMs = opts.backoffMaxMs ?? 15 * 60_000;

    this.cache = new Map(); // key -> { val, t, exp }  (Map order = LRU order)
    this.inflight = new Map(); // key -> Promise
    this.queue = { high: [], low: [] };
    this.active = 0;
    this.nextStart = 0;
    this.timer = null;
    this.pausedUntil = 0;
    this.backoff = 0;
    this.dirty = false;
    this.stats = { hits: 0, staleHits: 0, misses: 0, deduped: 0, upstream: 0, upstreamErrors: 0, trips: 0 };

    this.load();
    if (this.cacheFile) {
      setInterval(() => this.save(), 30_000).unref();
      const bye = () => { this.save(); process.exit(0); };
      process.once('SIGINT', bye);
      process.once('SIGTERM', bye);
    }
  }

  // ---------- public ----------

  /**
   * Cached value for `key`.
   * fresh: ms a value is served without asking upstream
   * stale: ms a value may still be served (while refreshing in background / when upstream is down)
   * fetcher: async () => value (must use this.fetch* so it goes through the queue)
   * Resolves to { val, t (fetched-at ms), stale: bool }.
   */
  async get(key, { fresh, stale = fresh, fetcher, priority = 'high' }) {
    const e = this.cache.get(key);
    const now = Date.now();
    if (e) this.touch(key, e);
    const age = e ? now - e.t : Infinity;

    if (age < fresh) {
      this.stats.hits++;
      return { val: e.val, t: e.t, stale: false };
    }
    if (e && (age < stale || this.isPaused())) {
      this.stats.staleHits++;
      if (!this.isPaused()) this.refresh(key, fetcher, 'low').catch(() => {});
      return { val: e.val, t: e.t, stale: true };
    }
    if (this.isPaused()) {
      throw new Error(`site asked us to slow down — retry in ${Math.ceil((this.pausedUntil - now) / 1000)} s`);
    }
    if (this.inflight.has(key)) this.stats.deduped++; // someone else is already fetching it
    else this.stats.misses++;
    try {
      const val = await this.refresh(key, fetcher, priority, stale);
      return { val, t: Date.now(), stale: false };
    } catch (err) {
      if (e) return { val: e.val, t: e.t, stale: true }; // stale-if-error, any age
      throw err;
    }
  }

  /** Cached entry without touching upstream (or undefined). */
  peek(key) {
    return this.cache.get(key);
  }

  /** GET text through the queue. */
  fetchText(url, init, priority) {
    return this.schedule(async () => {
      const r = await this.rawFetch(url, init);
      return r.text();
    }, priority);
  }

  /** Fetch JSON through the queue. */
  fetchJson(url, init, priority) {
    return this.schedule(async () => {
      const r = await this.rawFetch(url, init);
      return r.json();
    }, priority);
  }

  snapshot() {
    const now = Date.now();
    return {
      ...this.stats,
      hitRate: this.hitRate(),
      cacheEntries: this.cache.size,
      inflight: this.inflight.size,
      queued: this.queue.high.length + this.queue.low.length,
      active: this.active,
      pausedForSec: this.isPaused() ? Math.ceil((this.pausedUntil - now) / 1000) : 0,
    };
  }

  // ---------- internals ----------

  hitRate() {
    const s = this.stats;
    const total = s.hits + s.staleHits + s.misses + s.deduped;
    return total ? Math.round((100 * (s.hits + s.staleHits + s.deduped)) / total) : 0;
  }

  isPaused() {
    return Date.now() < this.pausedUntil;
  }

  touch(key, e) {
    this.cache.delete(key);
    this.cache.set(key, e);
  }

  refresh(key, fetcher, priority, staleMs) {
    const running = this.inflight.get(key);
    if (running) {
      // someone is now waiting for a background job: promote it so it isn't stuck behind the crawl
      if (priority === 'high') running.ctx.priority = 'high';
      return running.promise;
    }
    // ctx is handed to fetchText/fetchJson; it stays mutable so a queued job can be promoted
    const ctx = { priority };
    const p = (async () => {
      try {
        const val = await fetcher(ctx);
        const now = Date.now();
        const prev = this.cache.get(key);
        const keepFor = staleMs ?? (prev ? prev.exp - prev.t : 3600e3);
        this.cache.delete(key);
        this.cache.set(key, { val, t: now, exp: now + keepFor });
        this.dirty = true;
        while (this.cache.size > this.maxEntries) this.cache.delete(this.cache.keys().next().value);
        return val;
      } finally {
        this.inflight.delete(key);
      }
    })();
    this.inflight.set(key, { promise: p, ctx });
    return p;
  }

  /** priority: 'high' | 'low' | a ctx object { priority } from refresh() (can be promoted later) */
  schedule(task, priority = 'high') {
    const ctx = typeof priority === 'object' && priority ? priority : { priority };
    return new Promise((resolve, reject) => {
      this.queue[ctx.priority === 'low' ? 'low' : 'high'].push({ task, ctx, resolve, reject });
      this.pump();
    });
  }

  nextJob() {
    if (this.queue.high.length) return this.queue.high.shift();
    const promoted = this.queue.low.findIndex((j) => j.ctx.priority === 'high');
    return promoted >= 0 ? this.queue.low.splice(promoted, 1)[0] : this.queue.low.shift();
  }

  pump() {
    if (this.timer) return;
    while (this.active < this.concurrency && (this.queue.high.length || this.queue.low.length)) {
      const now = Date.now();
      const wait = Math.max(this.nextStart - now, this.pausedUntil - now);
      if (wait > 0) {
        this.timer = setTimeout(() => { this.timer = null; this.pump(); }, wait);
        return;
      }
      const job = this.nextJob();
      this.active++;
      this.nextStart = now + this.minGapMs;
      job.task()
        .then(job.resolve, (err) => { this.onError(err); job.reject(err); })
        .finally(() => { this.active--; this.pump(); });
    }
  }

  async rawFetch(url, init = {}) {
    this.stats.upstream++;
    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), this.timeoutMs);
    try {
      const r = await fetch(url, { ...init, signal: ctrl.signal });
      if (!r.ok) {
        const ra = Number(r.headers.get('retry-after'));
        throw new HttpError(r.status, url, Number.isFinite(ra) && ra > 0 ? ra * 1000 : 0);
      }
      this.backoff = 0; // healthy again
      return r;
    } finally {
      clearTimeout(to);
    }
  }

  onError(err) {
    this.stats.upstreamErrors++;
    const s = err.status;
    // 404 etc. are about one resource; these mean "the site is unhappy with us" or down
    const trip = !s || s === 429 || s === 403 || s >= 500;
    if (!trip) return;
    this.backoff = this.backoff ? Math.min(this.backoff * 2, this.backoffMaxMs) : this.backoffBaseMs;
    const pause = Math.max(this.backoff, err.retryAfter || 0);
    this.pausedUntil = Math.max(this.pausedUntil, Date.now() + pause);
    this.stats.trips++;
    console.warn(`[upstream] ${err.message} — pausing ${Math.round(pause / 1000)} s`);
    // Fail queued work fast instead of letting users hang for minutes; callers fall back to cache.
    const pending = [...this.queue.high, ...this.queue.low];
    this.queue.high = [];
    this.queue.low = [];
    for (const j of pending) j.reject(new Error(`site asked us to slow down — retry in ${Math.round(pause / 1000)} s`));
  }

  load() {
    if (!this.cacheFile || !fs.existsSync(this.cacheFile)) return;
    try {
      const now = Date.now();
      for (const [k, e] of JSON.parse(fs.readFileSync(this.cacheFile, 'utf8'))) if (e.exp > now) this.cache.set(k, e);
      console.log(`[upstream] loaded ${this.cache.size} cached entries`);
    } catch (e) {
      console.warn('[upstream] cache file unreadable, starting empty:', e.message);
    }
  }

  save() {
    if (!this.cacheFile || !this.dirty) return;
    const now = Date.now();
    for (const [k, e] of this.cache) if (e.exp <= now) this.cache.delete(k);
    fs.mkdirSync(path.dirname(this.cacheFile), { recursive: true });
    const tmp = this.cacheFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify([...this.cache]));
    fs.renameSync(tmp, this.cacheFile);
    this.dirty = false;
  }
}

module.exports = { Upstream, HttpError };
