/**
 * Data access + on-device model orchestration.
 * Static JSON snapshots (built by the yfinance pipeline) in, typed arrays out.
 */

const DATA = 'data/';
const historyCache = new Map();
const analysisCache = new Map();
let version = '0';

export async function fetchJSON(path, { bust = false } = {}) {
  const url = `${path}${bust ? `${path.includes('?') ? '&' : '?'}v=${version}` : ''}`;
  const res = await fetch(url, { cache: bust ? 'no-cache' : 'default' });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  return res.json();
}

export async function loadIndex({ bust = false } = {}) {
  const data = await fetchJSON(`${DATA}index.json`, { bust });
  if (data.generatedAt) version = encodeURIComponent(data.generatedAt);
  return data;
}

export async function loadStatus() {
  return fetchJSON(`${DATA}status.json`, { bust: true });
}

export async function loadFundamentals({ bust = false } = {}) {
  const data = await fetchJSON(`${DATA}fundamentals.json`, { bust });
  return data.profiles || {};
}

export async function loadHistory(symbol) {
  if (historyCache.has(symbol)) return historyCache.get(symbol);
  const file = symbol.replace('^', '_');
  const raw = await fetchJSON(`${DATA}history/${file}.json`, { bust: true });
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

export async function analyzeSymbol(symbol, fundamentals, prior = null) {
  if (analysisCache.has(symbol)) return analysisCache.get(symbol);
  const bars = await loadHistory(symbol);
  let result;
  const w = getWorker();
  if (w && !workerBroken) {
    try {
      result = await new Promise((resolve, reject) => {
        const id = ++seq;
        pending.set(id, { resolve, reject });
        w.postMessage({ id, symbol, bars, fundamentals: fundamentals || null, prior: prior || null });
        setTimeout(() => {
          if (pending.has(id)) {
            pending.delete(id);
            reject(new Error('timeout'));
          }
        }, 15000);
      });
    } catch {
      result = await analyzeOnMainThread(bars, fundamentals, prior);
    }
  } else {
    result = await analyzeOnMainThread(bars, fundamentals, prior);
  }
  if (result) analysisCache.set(symbol, result);
  return result;
}

export function cachedAnalysis(symbol) {
  return analysisCache.get(symbol) || null;
}

export function getHistory(symbol) {
  return historyCache.get(symbol) || null;
}

export function resetCaches() {
  historyCache.clear();
  analysisCache.clear();
}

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
