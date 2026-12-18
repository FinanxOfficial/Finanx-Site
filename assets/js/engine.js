/**
 * Continuous forecasting engine.
 *
 * The scanner never stops while the site is open. It walks the universe in
 * batches of two hundred, always taking the stalest names first, and re-ranks
 * the market whenever enough new results land.
 *
 * Rules that keep it honest on a real device:
 *  - Every forecast runs under a hard timeout, so one slow ticker cannot wedge
 *    the queue.
 *  - A forecast is cached for three hours and reused until then, which makes
 *    reopening the site instant and makes an installed PWA work offline.
 *  - If the live price has moved far enough from the price the cached forecast
 *    was built on, that forecast is thrown away and the name is re-queued.
 */

import { analyzeSymbol } from './api.js';
import { store } from './ui.js';
import { DRIFT_LIMIT } from './cache.js';

const ADAPTIVE_KEY = 'finanx.adaptive';
const RANK_INTERVAL = 6000;       // ms between ranking passes
const IDLE_WAIT = 1400;           // ms to wait when the queue is empty
const BATCH_SIZE = 200;           // names pulled per discovery batch
const FORECAST_TIMEOUT = 7000;    // hard ceiling for a single forecast
const TTL_MS = 3 * 60 * 60 * 1000; // a forecast expires after 3 hours
const EXPIRY_WINDOW = 15 * 60 * 1000; // refresh shortly before expiry when the queue is free
const RETRY_BASE = 20000;         // first retry after a failed forecast
const PARK_AFTER = 3;             // failures before a name is parked for an hour
const DRIFT_SWEEP = 90_000;       // how often to re-check prices against forecasts
const DISCOVERY_POLL = 1_500;     // how often to ask for a fresh batch of names
const REFILL_AT = 8;              // top the queue back up when it runs this low

let symbolsFn = () => [];
let candidatesFn = async () => [];
let fundamentalsFn = () => ({});
let priceFn = () => null;
let running = false;
let paused = false;
let version = null;
let inFlight = 0;
const queue = [];
const boosted = new Set();
const displayOrder = new Map();
let displayKey = '';
const results = new Map();
const lastRun = new Map();
const failures = new Map();
const attempted = new Set();
const listeners = new Set();
const adaptive = new Map();
const extra = new Set();
const forced = new Set();

let ranks = [];
let lastRankAt = 0;
let rankDirty = false;
let startedAt = 0;
let forecasts = 0;
let timeouts = 0;
let driftReindex = 0;
let batchIndex = 1;
let lastDriftSweep = 0;
let lastCandidatePoll = 0;
let epoch = 0;
let lastError = '';

/* ---------------- adaptive state ---------------- */

function loadAdaptive() {
  try {
    const raw = store.bigGet(ADAPTIVE_KEY);
    if (raw && typeof raw === 'object') {
      for (const [symbol, value] of Object.entries(raw)) {
        if (value && Array.isArray(value.weights)) adaptive.set(symbol, value);
      }
    }
  } catch { /* first visit */ }
}

function saveAdaptive(symbol, result) {
  const a = result && result.adaptive;
  if (!a) return;
  adaptive.set(symbol, {
    weights: a.weights,
    calibration: a.calibration,
    icEwma: a.icEwma,
    seen: Date.now(),
  });
  if (adaptive.size > 240) {
    const keep = [...adaptive.entries()].sort((x, y) => (y[1].seen || 0) - (x[1].seen || 0)).slice(0, 200);
    adaptive.clear();
    for (const entry of keep) adaptive.set(entry[0], entry[1]);
  }
  try {
    const payload = {};
    let budget = 0;
    for (const [key, value] of adaptive) {
      payload[key] = value;
      budget += 1;
      if (budget >= 180) break;
    }
    store.bigSet(ADAPTIVE_KEY, payload);
  } catch { /* storage unavailable */ }
}

/* ---------------- events ---------------- */

export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function emit(type, payload) {
  for (const fn of listeners) {
    try { fn(type, payload); } catch { /* isolate listener errors */ }
  }
}

/* ---------------- scheduling ---------------- */

function universe() {
  const base = symbolsFn();
  if (!extra.size) return base;
  return base.concat([...extra].filter((sym) => !base.includes(sym)));
}

function priorityOf(symbol) {
  // The ticker being read beats the current tab, which beats the queue order.
  if (boosted.has(symbol)) return -2_000_000;
  const focus = displayOrder.get(symbol);
  if (focus !== undefined) return -1_000_000 + focus;
  const seen = lastRun.get(symbol);
  return seen ? seen : 0;
}

function dueForRefresh(symbol, now = Date.now()) {
  const seen = lastRun.get(symbol);
  return seen === undefined || now - seen >= TTL_MS - EXPIRY_WINDOW;
}

function parked(symbol) {
  const fail = failures.get(symbol);
  return Boolean(fail && fail.nextAt && Date.now() < fail.nextAt);
}

/** Pick the next batch: the stalest two hundred names that are due a forecast. */
function rebuildQueue() {
  const names = universe();
  const due = [];
  const now = Date.now();
  for (const sym of names) {
    if (parked(sym)) continue;
    if (dueForRefresh(sym, now)) due.push(sym);
  }
  // A ticker the reader opened stays eligible even when it came from the wider
  // pool rather than the current index; opening it is an explicit request.
  for (const sym of boosted) {
    if (!parked(sym) && !due.includes(sym)) due.push(sym);
  }
  // Only names without a forecast, or close enough to expiry that a refresh is
  // due, belong in the queue. Everything else is left alone.
  const source = due;
  source.sort((a, b) => priorityOf(a) - priorityOf(b));
  queue.length = 0;
  queue.push(...source.slice(0, BATCH_SIZE));
  emit('status');
}

/**
 * Ask the app for a fresh batch of names, at most once per DISCOVERY_POLL.
 * Discovery never latches off: even after an empty answer the engine asks
 * again later, so a new listing can join while the site stays open.
 */
async function pullCandidates() {
  if (typeof candidatesFn !== 'function') return;
  const now = Date.now();
  if (now - lastCandidatePoll < DISCOVERY_POLL) return;
  lastCandidatePoll = now;
  try {
    const fresh = await candidatesFn(BATCH_SIZE);
    if (!Array.isArray(fresh) || !fresh.length) return;
    let added = 0;
    for (const sym of fresh) {
      if (typeof sym !== 'string') continue;
      if (extra.has(sym)) continue;
      extra.add(sym);
      added += 1;
    }
    if (added) {
      batchIndex += 1;
      emit('status');
    }
  } catch { /* network hiccup: try again at the next poll */ }
}

/** Names that are unforecasted or past their three-hour expiry, stalest first. */
function dueNames() {
  const now = Date.now();
  return universe().filter((sym) => {
    if (parked(sym)) return false;
    return dueForRefresh(sym, now);
  });
}

/** Top the working set back up without throwing away the names already queued. */
function refillQueue() {
  if (queue.length >= REFILL_AT) return false;
  const inQueue = new Set(queue);
  const next = dueNames()
    .filter((sym) => !inQueue.has(sym))
    .sort((a, b) => priorityOf(a) - priorityOf(b))
    .slice(0, BATCH_SIZE);
  if (!next.length) return false;
  queue.push(...next);
  emit('status');
  return true;
}

/** Drop cached forecasts whose underlying price has moved too far. */
function sweepDrift() {
  const now = Date.now();
  if (now - lastDriftSweep < DRIFT_SWEEP) return;
  lastDriftSweep = now;
  let reindexed = 0;
  for (const [symbol, result] of results) {
    const price = priceFn(symbol);
    const base = result && Number.isFinite(result.quotePriceAt) ? result.quotePriceAt : null;
    if (!Number.isFinite(price) || !Number.isFinite(base) || base <= 0) continue;
    if (Math.abs(price / base - 1) <= DRIFT_LIMIT) continue;
    const fail = failures.get(symbol) || { count: 0 };
    const count = fail.count + 1;
    // A market that keeps moving is not broken; stop chasing it for a while.
    failures.set(symbol, { count, nextAt: count >= PARK_AFTER ? now + 30 * 60 * 1000 : 0 });
    results.delete(symbol);
    lastRun.delete(symbol);
    reindexed += 1;
    if (count < PARK_AFTER) queue.unshift(symbol);
  }
  if (reindexed) {
    driftReindex += reindexed;
    rankDirty = true;
    emit('status');
  }
}

async function runOne(symbol) {
  inFlight++;
  const startedEpoch = epoch;
  const price = priceFn(symbol);
  const seen = lastRun.get(symbol);
  const nearExpiry = Number.isFinite(seen) && Date.now() - seen >= TTL_MS - EXPIRY_WINDOW;
  try {
    const result = await analyzeSymbol(
      symbol,
      fundamentalsFn()[symbol] || null,
      adaptive.get(symbol) || null,
      { price, timeout: FORECAST_TIMEOUT, fresh: forced.has(symbol) || nearExpiry },
    );
    forced.delete(symbol);
    // A hard restart throws away anything that was already in flight.
    if (startedEpoch !== epoch) return;
    if (result) {
      const priced = Number.isFinite(price) ? { ...result, quotePriceAt: price } : result;
      results.set(symbol, priced);
      lastRun.set(symbol, Date.now());
      failures.delete(symbol);
      attempted.add(symbol);
      forecasts++;
      saveAdaptive(symbol, result);
      emit('result', { symbol, result: priced });
      rankDirty = true;
    } else {
      // No usable history: count the attempt and back off instead of
      // re-queueing the same name forever.
      const prev = failures.get(symbol) || { count: 0 };
      const count = prev.count + 1;
      const backoff = count >= PARK_AFTER ? 60 * 60 * 1000 : RETRY_BASE * 2 ** (count - 1);
      failures.set(symbol, { count, nextAt: Date.now() + backoff });
      lastRun.set(symbol, Date.now());
      attempted.add(symbol);
      lastError = 'no data';
    }
  } catch (error) {
    if (startedEpoch !== epoch) return;
    const message = error && error.message ? error.message : 'failed';
    lastError = message;
    if (message === 'timeout' || message === 'history timeout') timeouts++;
    const prev = failures.get(symbol) || { count: 0 };
    const count = prev.count + 1;
    const wait = count >= PARK_AFTER ? 60 * 60 * 1000 : RETRY_BASE * 2 ** (count - 1);
    failures.set(symbol, { count, nextAt: Date.now() + wait });
    lastRun.set(symbol, Date.now());
    attempted.add(symbol);
  } finally {
    // A boost is a one-shot jump for the ticker the reader just opened; it
    // should not outrank every later tab for the rest of the session.
    boosted.delete(symbol);
    inFlight--;
  }
}

function maybeRank(force = false) {
  if (!rankDirty && !force) return;
  // While the board is still filling up, publish more often so the panel never
  // sits on a two-name ranking for the first few seconds of a session.
  const interval = ranks.length < 12 ? 900 : RANK_INTERVAL;
  if (!force && Date.now() - lastRankAt < interval) return;
  ranks = [...results.entries()]
    .filter(([, a]) => a && Number.isFinite(a.exp21))
    .map(([symbol, a]) => ({
      symbol,
      exp5: a.exp5,
      exp21: a.exp21,
      score: a.score,
      confidence: a.confidence,
      signal: a.signal,
      quality: a.exp21 * (0.35 + 0.65 * (a.confidence / 100)),
    }))
    .sort((x, y) => y.quality - x.quality);
  lastRankAt = Date.now();
  rankDirty = false;
  emit('rank', ranks);
}

async function loop() {
  while (running) {
    if (document.hidden || paused) {
      await wait(1200);
      continue;
    }
    sweepDrift();
    refillQueue();
    if (!queue.length) {
      await pullCandidates();
      const pulled = extra.size > 0 && [...extra].some((sym) => !lastRun.has(sym));
      if (dueNames().length) rebuildQueue();
      else if (pulled) rebuildQueue();
      maybeRank();
      await wait(IDLE_WAIT);
      continue;
    }
    const batch = queue.splice(0, Math.min(2, queue.length));
    await Promise.all(batch.map(runOne));
    maybeRank();
    emit('status');
    await wait(24);
  }
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/* ---------------- public API ---------------- */

export const engine = {
  subscribe,

  configure({ symbols, fundamentals, priceOf, candidates }) {
    if (typeof symbols === 'function') symbolsFn = symbols;
    else if (Array.isArray(symbols)) symbolsFn = () => symbols;
    if (typeof fundamentals === 'function') fundamentalsFn = fundamentals;
    else if (fundamentals) fundamentalsFn = () => fundamentals;
    if (typeof priceOf === 'function') priceFn = priceOf;
    if (typeof candidates === 'function') { candidatesFn = candidates; lastCandidatePoll = 0; }
  },

  start() {
    if (running) return;
    loadAdaptive();
    running = true;
    startedAt = Date.now();
    lastDriftSweep = 0;
    rebuildQueue();
    loop();
    emit('status');
  },

  stop() {
    running = false;
  },

  pause(value = true) {
    paused = value;
    emit('status');
  },

  /** Jump a symbol to the front — used when the user opens a ticker. */
  boost(symbol) {
    if (!symbol) return;
    boosted.add(symbol);
    const idx = queue.indexOf(symbol);
    if (idx > -1) queue.splice(idx, 1);
    queue.unshift(symbol);
    emit('status');
  },

  /**
   * Prioritise what the current tab is showing. Replaces the previous display
   * focus so browsing never permanently poisons the queue, and only reorders
   * when the visible set actually changes.
   */
  focus(symbols = []) {
    const next = [...new Set((symbols || []).filter((sym) => typeof sym === 'string' && sym))]
      .slice(0, 80);
    // Detect set changes without letting a reorder churn the queue, but keep
    // the reader's visual order when assigning priority.
    const key = [...next].sort().join('|');
    if (key === displayKey) return;
    displayKey = key;
    displayOrder.clear();
    next.forEach((sym, index) => displayOrder.set(sym, index));
    if (running) rebuildQueue();
  },

  /**
   * Hard stop: drop the current batch on the floor, clear every cooldown and
   * start discovery again from scratch. Cached forecasts are kept.
   */
  hardReset() {
    epoch += 1;
    queue.length = 0;
    failures.clear();
    attempted.clear();
    forced.clear();
    boosted.clear();
    lastCandidatePoll = 0;
    lastDriftSweep = 0;
    batchIndex = 1;
    forecasts = 0;
    timeouts = 0;
    driftReindex = 0;
    lastError = '';
    paused = false;
    startedAt = Date.now();
    rebuildQueue();
    emit('status');
  },

  /** Force a recompute of one symbol, bypassing the cache and the cooldown. */
  async refresh(symbol) {
    lastRun.delete(symbol);
    failures.delete(symbol);
    results.delete(symbol);
    forced.add(symbol);
    queue.unshift(symbol);
    emit('status');
  },

  /** Called when a new market snapshot lands: everything is stale again. */
  invalidate(nextVersion) {
    if (nextVersion && nextVersion === version) return;
    version = nextVersion || String(Date.now());
    lastRun.clear();
    results.clear();
    ranks = [];
    lastRankAt = 0;
    rankDirty = false;
    forecasts = 0;
    timeouts = 0;
    failures.clear();
    attempted.clear();
    batchIndex = 1;
    rebuildQueue();
    emit('status');
  },

  /**
   * Bring forecasts saved by an earlier visit back into the live board, with
   * their original timestamps, so closing the tab never costs finished work.
   */
  restore(rows) {
    let n = 0;
    for (const row of rows || []) {
      if (!row || !row.result || !Number.isFinite(row.savedAt)) continue;
      if (results.has(row.symbol)) continue;
      // Expired rows still restore as a fallback: the board fills instantly and
      // the scheduler replaces them as soon as the engine reaches that ticker.
      results.set(row.symbol, row.result);
      lastRun.set(row.symbol, row.savedAt);
      n++;
    }
    if (n) { rankDirty = true; maybeRank(true); emit('status'); }
    return n;
  },

  result(symbol) {
    return results.get(symbol) || null;
  },

  rankings(limit = Infinity) {
    return ranks.slice(0, limit);
  },

  top(limit = 6, { minConfidence = 0 } = {}) {
    return ranks.filter((r) => r.confidence >= minConfidence).slice(0, limit);
  },

  status() {
    const names = universe();
    const elapsed = Math.max(1, (Date.now() - startedAt) / 1000);
    return {
      running,
      paused,
      universe: names.length,
      scanned: results.size,
      processed: attempted.size,
      queued: queue.length,
      inFlight,
      forecasts,
      perMinute: startedAt ? (forecasts / elapsed) * 60 : 0,
      lastRankAt,
      ranks: ranks.length,
      adaptive: adaptive.size,
      coverage: names.length ? results.size / names.length : 0,
      active: document.hidden ? false : running && !paused,
      batchSize: BATCH_SIZE,
      batchIndex,
      timeouts,
      driftReindex,
      discovered: extra.size,
      epoch,
      lastError,
      ttlHours: TTL_MS / 3_600_000,
    };
  },
};

export default engine;
