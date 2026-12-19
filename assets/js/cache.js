/**
 * On-device forecast store.
 *
 * Forecasts are expensive and barely change minute to minute, so every result
 * is written to IndexedDB and reused until it expires or the market moves far
 * enough from the price the forecast was built on that it no longer applies.
 * Persisting here is what makes a cold start instant and an installed PWA
 * usable with no connection at all.
 */

export const TTL_MS = 3 * 60 * 60 * 1000; // a forecast lives for 3 hours
export const DRIFT_LIMIT = 0.025; // 2.5% move invalidates the stored forecast

const DB_NAME = 'finanx';
const DB_VERSION = 1;
const STORE = 'forecasts';

let dbPromise = null;
let memory = new Map(); // fallback when IndexedDB is unavailable
let memoryOnly = false;

function openDb() {
  if (dbPromise || memoryOnly) return dbPromise;
  dbPromise = new Promise((resolve) => {
    if (typeof indexedDB === 'undefined') {
      memoryOnly = true;
      resolve(null);
      return;
    }
    let request;
    try {
      request = indexedDB.open(DB_NAME, DB_VERSION);
    } catch {
      memoryOnly = true;
      resolve(null);
      return;
    }
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'symbol' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => { memoryOnly = true; resolve(null); };
    request.onblocked = () => { memoryOnly = true; resolve(null); };
  });
  return dbPromise;
}

async function withStore(mode, run) {
  const db = await openDb();
  if (!db) return null;
  return new Promise((resolve) => {
    let settled = false;
    let output = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(guard);
      resolve(value);
    };
    // A wedged IndexedDB transaction must never hold a forecast hostage.
    const guard = setTimeout(() => {
      memoryOnly = true;
      finish(output);
    }, 4000);
    let tx;
    try {
      tx = db.transaction(STORE, mode);
    } catch {
      memoryOnly = true;
      finish(null);
      return;
    }
    const store = tx.objectStore(STORE);
    try {
      const request = run(store);
      if (request) request.onsuccess = () => { output = request.result; };
      request.onerror = () => { output = null; };
    } catch {
      output = null;
    }
    tx.oncomplete = () => finish(output);
    tx.onerror = () => finish(null);
    tx.onabort = () => finish(null);
  });
}

function record(symbol, result, price) {
  let bytes = 0;
  try { bytes = JSON.stringify(result).length; } catch { bytes = 0; }
  const savedAt = Date.now();
  return {
    symbol,
    result,
    bytes,
    price: Number.isFinite(price) ? price : (Number.isFinite(result?.lastPrice) ? result.lastPrice : null),
    savedAt,
    expiresAt: savedAt + TTL_MS,
    forDate: new Date(savedAt).toISOString().slice(0, 10),
  };
}

/** Each forecast carries its own expiry; older rows fall back to save time + TTL. */
export function expiresAtOf(entry) {
  if (!entry) return 0;
  if (Number.isFinite(entry.expiresAt)) return entry.expiresAt;
  return Number.isFinite(entry.savedAt) ? entry.savedAt + TTL_MS : 0;
}

/** Fresh means still inside its own validity window, not merely present. */
export function isFresh(entry) {
  return Boolean(entry && entry.result && Number.isFinite(entry.savedAt) && Date.now() < expiresAtOf(entry));
}

/**
 * A cached forecast is reusable while it is younger than the TTL and the live
 * price has not drifted away from the price it was built on.
 */
export function isReusable(entry, currentPrice) {
  if (!isFresh(entry)) return false;
  if (Number.isFinite(currentPrice) && Number.isFinite(entry.price) && entry.price > 0) {
    if (Math.abs(currentPrice / entry.price - 1) > DRIFT_LIMIT) return false;
  }
  return true;
}

export function ageOf(entry) {
  return entry && Number.isFinite(entry.savedAt) ? Date.now() - entry.savedAt : Infinity;
}

export async function readForecast(symbol) {
  if (memoryOnly) return memory.get(symbol) || null;
  const entry = await withStore('readonly', (store) => store.get(symbol));
  if (entry) return entry;
  return memory.get(symbol) || null;
}

export async function writeForecast(symbol, result, price) {
  // A cloud restore carries the original save and expiry times, so accept it
  // as an entry-shaped third argument rather than resetting its age.
  const entry = price && typeof price === 'object'
    ? { ...record(symbol, result, price.price), ...price, symbol, result }
    : record(symbol, result, price);
  memory.set(symbol, entry);
  if (memoryOnly) return entry;
  await withStore('readwrite', (store) => store.put(entry));
  return entry;
}

export async function listForecasts() {
  if (memoryOnly) return [...memory.values()];
  const rows = await withStore('readonly', (store) => store.getAll());
  if (!rows) return [...memory.values()];
  return rows;
}

export async function pruneForecasts() {
  const rows = await listForecasts();
  // Expired forecasts are retained as a fallback until a replacement is
  // indexed. Only broken rows are removed.
  const dead = rows.filter((row) => !row || !row.result || !Number.isFinite(row.savedAt));
  if (!dead.length) return 0;
  if (memoryOnly) {
    dead.forEach((row) => { if (row?.symbol) memory.delete(row.symbol); });
    return dead.length;
  }
  await withStore('readwrite', (store) => {
    dead.forEach((row) => store.delete(row.symbol));
  });
  return dead.length;
}

export async function clearForecasts() {
  memory.clear();
  if (memoryOnly) return;
  await withStore('readwrite', (store) => store.clear());
}

export async function cacheStats() {
  const rows = await listForecasts();
  const fresh = rows.filter((row) => isReusable(row, null)).length;
  return { total: rows.length, fresh, stale: rows.length - fresh };
}
