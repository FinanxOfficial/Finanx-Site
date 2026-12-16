/**
 * Continuous forecasting engine.
 *
 * The scanner should not stop when the first pass ends. This module keeps a
 * rolling queue over the whole universe while the site is open: it forecasts
 * whatever is stalest, re-ranks the market whenever enough new results land,
 * and carries each symbol's calibration forward so the next forecast starts
 * from what the model already learned.
 *
 * Design notes:
 *  - Two forecasts at a time. Enough to keep the worker warm without making
 *    the device feel busy or starving the page of network.
 *  - Pauses when the tab is hidden, resumes on visibility, so a background tab
 *    never burns battery for a dashboard nobody is looking at.
 *  - Results live in memory; adaptive state is persisted best-effort so the
 *    learning survives a reload.
 */

import { analyzeSymbol } from './api.js';
import { store } from './ui.js';

const ADAPTIVE_KEY = 'finanx.adaptive';
const RANK_INTERVAL = 6000;      // ms between ranking passes
const IDLE_WAIT = 1400;          // ms to wait when the queue is empty
const REVISIT_AFTER = 8 * 60_000; // re-forecast a symbol after 8 minutes

let symbolsFn = () => [];
let fundamentalsFn = () => ({});
let running = false;
let paused = false;
let version = null;
let inFlight = 0;
const queue = [];
const boosted = new Set();
const results = new Map();
const lastRun = new Map();
const listeners = new Set();
const adaptive = new Map();

let ranks = [];
let lastRankAt = 0;
let rankDirty = false;
let scannedCount = 0;
let startedAt = 0;
let forecasts = 0;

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
    // Keep the most recently refreshed symbols; a smaller map still persists.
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

function priorityOf(symbol) {
  if (boosted.has(symbol)) return -1;
  const seen = lastRun.get(symbol);
  return seen ? seen : 0;
}

function rebuildQueue() {
  const universe = symbolsFn();
  queue.length = 0;
  const pending = universe.filter((sym) => lastRun.get(sym) !== undefined ? Date.now() - lastRun.get(sym) > REVISIT_AFTER : true);
  const source = pending.length ? pending : universe;
  source.sort((a, b) => priorityOf(a) - priorityOf(b));
  queue.push(...source);
  emit('status');
}

async function runOne(symbol) {
  inFlight++;
  try {
    const result = await analyzeSymbol(symbol, fundamentalsFn()[symbol] || null, adaptive.get(symbol) || null);
    if (result) {
      results.set(symbol, result);
      lastRun.set(symbol, Date.now());
      forecasts++;
      saveAdaptive(symbol, result);
      emit('result', { symbol, result });
      rankDirty = true;
    }
  } catch {
    lastRun.set(symbol, Date.now());
  } finally {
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
    if (!queue.length) {
      const fresh = symbolsFn().some((sym) => !lastRun.has(sym) || Date.now() - lastRun.get(sym) > REVISIT_AFTER);
      if (fresh) { rebuildQueue(); continue; }
      maybeRank();
      await wait(IDLE_WAIT);
      continue;
    }
    const batch = queue.splice(0, Math.min(2, queue.length));
    await Promise.all(batch.map(runOne));
    scannedCount = results.size;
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

  configure({ symbols, fundamentals }) {
    if (typeof symbols === 'function') symbolsFn = symbols;
    else if (Array.isArray(symbols)) symbolsFn = () => symbols;
    if (typeof fundamentals === 'function') fundamentalsFn = fundamentals;
    else if (fundamentals) fundamentalsFn = () => fundamentals;
  },

  start() {
    if (running) return;
    loadAdaptive();
    running = true;
    startedAt = Date.now();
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

  /** Force a recompute of one symbol, bypassing the revisit cooldown. */
  async refresh(symbol) {
    lastRun.delete(symbol);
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
    rebuildQueue();
    emit('status');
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
    const universe = symbolsFn().length;
    const elapsed = Math.max(1, (Date.now() - startedAt) / 1000);
    return {
      running,
      paused,
      universe,
      scanned: results.size,
      queued: queue.length,
      inFlight,
      forecasts,
      perMinute: startedAt ? (forecasts / elapsed) * 60 : 0,
      lastRankAt,
      ranks: ranks.length,
      adaptive: adaptive.size,
      coverage: universe ? results.size / universe : 0,
      active: document.hidden ? false : running && !paused,
    };
  },
};

export default engine;
