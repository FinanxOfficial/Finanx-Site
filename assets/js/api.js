/**
 * Data access + on-device model orchestration.
 * Static JSON snapshots (built by the yfinance pipeline) in, typed arrays out.
 */

import { readForecast, writeForecast, isReusable, expiresAtOf, TTL_MS, DRIFT_LIMIT } from './cache.js';

const DATA = 'data/';
const historyCache = new Map();
const analysisCache = new Map();
const inflight = new Map();
let version = '0';
export const FORECAST_TIMEOUT = 7000;
export const LOAD_TIMEOUT = 12000;
const NEAR_EXPIRY_MS = 15 * 60 * 1000;

/** Every network read has a ceiling, so a stalled request can never wedge a page. */
export async function fetchJSON(path, { bust = false, timeout = LOAD_TIMEOUT } = {}) {
  const stamp = `${version}-${Date.now()}`;
  const url = `${path}${bust ? `${path.includes('?') ? '&' : '?'}v=${stamp}` : ''}`;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeout) : null;
  try {
    const res = await fetch(url, { cache: bust ? 'no-cache' : 'default', signal: controller?.signal });
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
    return await res.json();
  } catch (error) {
    if (controller?.signal.aborted) throw new Error('load timeout');
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function loadIndex({ bust = false } = {}) {
  const data = await fetchJSON(`${DATA}index.json`, { bust });
  if (data.generatedAt) version = encodeURIComponent(data.generatedAt);
  return data;
}

export async function loadStatus() {
  return fetchJSON(`${DATA}status.json`, { bust: true });
}

export async function loadNews({ bust = false } = {}) {
  const data = await fetchJSON(`${DATA}news.json`, { bust, timeout: 9000 });
  return Array.isArray(data.items) ? data : { items: [], generatedAt: null };
}

export async function loadFundamentals({ bust = false } = {}) {
  const data = await fetchJSON(`${DATA}fundamentals.json`, { bust });
  return data.profiles || {};
}

export async function loadHistory(symbol) {
  if (historyCache.has(symbol)) return historyCache.get(symbol);
  const file = symbol.replace('^', '_');
  const raw = await fetchJSON(`${DATA}history/${file}.json`, { bust: true, timeout: 9000 });
  const bars = {
    symbol: raw.symbol || symbol,
    dates: raw.dates,
    open: Float64Array.from(raw.open || []),
    high: Float64Array.from(raw.high || []),
    low: Float64Array.from(raw.low || []),
    close: Float64Array.from(raw.close || []),
    volume: Float64Array.from(raw.volume || []),
  };
  historyCache.set(symbol, bars);
  return bars;
}

/* ---------------- Web Worker plumbing ---------------- */

let worker = null;
let seq = 0;
const pending = new Map();
let workerBroken = false;

function getWorker() {
  if (worker || workerBroken || typeof Worker === 'undefined') return worker;
  try {
    worker = new Worker(new URL('./ml-worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = (event) => {
      const { id, ok, result, error } = event.data || {};
      const job = pending.get(id);
      if (!job) return;
      pending.delete(id);
      if (ok) job.resolve(result);
      else job.reject(new Error(error || 'Model error'));
    };
    worker.onerror = () => {
      workerBroken = true;
      for (const job of pending.values()) job.reject(new Error('worker failed'));
      pending.clear();
    };
  } catch {
    workerBroken = true;
    worker = null;
  }
  return worker;
}

async function analyzeOnMainThread(bars, fundamentals, prior) {
  const { analyze } = await import('./ml.js');
  return analyze(bars, fundamentals, prior);
}

function withTimeout(promise, ms, label = 'timeout') {
  let timer;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(label)), ms);
  });
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
}

function compute(bars, fundamentals, prior) {
  const w = getWorker();
  if (!w || workerBroken) return analyzeOnMainThread(bars, fundamentals, prior);
  return new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    w.postMessage({ id, symbol: bars.symbol, bars, fundamentals: fundamentals || null, prior: prior || null });
    setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        reject(new Error('timeout'));
      }
    }, FORECAST_TIMEOUT);
  }).catch(() => analyzeOnMainThread(bars, fundamentals, prior));
}

/**
 * Forecaster entry point.
 *
 * Order of preference: the in-memory result, then the on-device store, then a
 * fresh fit. Every path is bounded by `timeout` so one slow ticker can never
 * wedge the background engine. `price` is the live quote used to decide
 * whether a stored forecast has drifted too far to trust.
 */
export async function analyzeSymbol(symbol, fundamentals, prior = null, options = {}) {
  const { price = null, fresh = false, timeout = FORECAST_TIMEOUT } = options;
  const cached = analysisCache.get(symbol);
  // Only a live, valid forecast short-circuits the worker. An expired cached
  // result stays available to the UI while a replacement is computed.
  if (!fresh && cached && isReusable(cached, price)) return cached.result;

  if (!fresh) {
    const entry = await readForecast(symbol).catch(() => null);
    if (entry) {
      if (isReusable(entry, price)) {
        analysisCache.set(symbol, entry);
        // Soon-to-expire rows are recomputed now while the cached result stays
        // on screen, so no ticker ever waits for its next scheduled pass.
        if (expiresAtOf(entry) - Date.now() > NEAR_EXPIRY_MS) return entry.result;
      } else if (!cached) {
        // Keep an expired forecast on screen until the fresh one lands.
        analysisCache.set(symbol, entry);
      }
    }
  }

  if (inflight.has(symbol)) return inflight.get(symbol);

  const job = (async () => {
    const bars = await withTimeout(loadHistory(symbol), timeout, 'history timeout');
    const result = await withTimeout(compute(bars, fundamentals, prior), timeout);
    if (result) {
      const savedAt = Date.now();
      analysisCache.set(symbol, {
        symbol,
        result,
        savedAt,
        expiresAt: savedAt + TTL_MS,
        price: Number.isFinite(price) ? price : null,
      });
      writeForecast(symbol, result, price).catch(() => {});
    }
    return result;
  })().finally(() => inflight.delete(symbol));

  inflight.set(symbol, job);
  return job;
}

/**
 * Warm the in-memory map from the on-device store so opening the site shows
 * yesterday's forecasts instantly, before any network or model work happens.
 */
let hydrated = [];
/** Forecast rows restored from disk by the last hydrate, with their save times. */
export function hydratedRows() { return hydrated; }

export async function hydrateAnalyses(limit = 400) {
  let rows = [];
  try {
    const { listForecasts } = await import('./cache.js');
    rows = await listForecasts();
  } catch { return 0; }
  const usable = rows
    .filter((row) => row && row.result && Number.isFinite(row.savedAt))
    .sort((a, b) => b.savedAt - a.savedAt)
    .slice(0, limit);
  for (const row of usable) {
    if (!analysisCache.has(row.symbol)) analysisCache.set(row.symbol, row);
  }
  hydrated = usable;
  return usable.length;
}

export function cachedAnalysis(symbol) {
  const entry = analysisCache.get(symbol);
  return entry ? entry.result : null;
}

export function getHistory(symbol) {
  return historyCache.get(symbol) || null;
}

/** Drop only downloaded price history so expired forecasts refit on fresh bars. */
export function resetHistoryCache() {
  historyCache.clear();
}

export function resetCaches() {
  historyCache.clear();
  analysisCache.clear();
}

export { TTL_MS, DRIFT_LIMIT };

/**
 * Score every symbol, streaming results as they land.
 * Four concurrent loaders keep the network busy without starving the worker.
 */
export async function scanUniverse(symbols, fundamentals, { onResult, onProgress, concurrency = 4 } = {}) {
  const queue = [...symbols];
  const total = symbols.length;
  let done = 0;
  async function runner() {
    while (queue.length) {
      const symbol = queue.shift();
      try {
        const result = await analyzeSymbol(symbol, fundamentals ? fundamentals[symbol] : null);
        if (result && onResult) onResult(symbol, result);
      } catch {
        /* skip symbol, keep the scan alive */
      }
      done++;
      if (onProgress) onProgress(done, total);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, total) }, runner));
}

export async function loadAllHistories(symbols, { onEach, concurrency = 6, limit = Infinity } = {}) {
  const queue = symbols.slice(0, limit);
  async function runner() {
    while (queue.length) {
      const symbol = queue.shift();
      try {
        const bars = await loadHistory(symbol);
        if (onEach) onEach(symbol, bars);
      } catch { /* ignore */ }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, runner));
}
