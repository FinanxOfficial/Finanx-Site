import {
  $, $$, esc, fmtPrice, fmtIndex, fmtPct, fmtCompact, fmtNumber, fmtDate, timeAgo,
  dirOf, deltaEl, signalBadge, signalLabel, initials, store, countUp, toast, marketSession,
  STAR_SVG, debounce,
} from './ui.js';
import {
  loadIndex, loadFundamentals, loadStatus, loadHistory, analyzeSymbol, cachedAnalysis,
  getHistory, scanUniverse, resetHistoryCache, hydrateAnalyses, hydratedRows, loadNews,
} from './api.js';
import { createChart, sparkline, gaugeSvg, refreshPalette } from './charts.js';
import { patch } from './patch.js';
import { pruneForecasts, listForecasts, clearForecasts, writeForecast, TTL_MS } from './cache.js';
import engine from './engine.js';
import {
  recents, pushRecent, newsSentiment, tiltedMove, suggestActions,
} from './portfolio.js';
import { ABOUT, PRIVACY, TERMS, UPDATED } from './legal.js';
import {
  newSession, loadSessions, saveSessions, renderMarkdown, callZai, streamZai, DEFAULT_MODEL,
  PROVIDERS, DEFAULT_PREFS, loadPrefs, savePrefs, setPersist, clearSavedSessions,
} from './chat.js';
import { ZAI_KEY, ZAI_KEYS, ZAI_MODEL } from './config.js';
import { cloud, subscribeCloud } from './cloud.js';
import {
  BROKER_PROVIDERS, BROKER_SCOPES, AUTOTRADE_MODES, DEFAULT_RISK,
  providerDef as brokerProviderDef, accountOf, positionsMap, brokerPositionFor, buildTradePlan,
  reviewTrade, riskOf, planNotional,
} from './broker.js';

/* Assistant connection: the included Z.AI keys, or the visitor's own key for
   any supported provider. Own keys live only in this browser's storage. */
const INCLUDED_KEYS = (() => {
  const list = [];
  if (Array.isArray(ZAI_KEYS)) list.push(...ZAI_KEYS);
  if (ZAI_KEY) list.push(ZAI_KEY);
  return list.map((k) => String(k || '').trim()).filter(Boolean);
})();
let keyCursor = 0;

const prefs = loadPrefs();
setPersist(prefs.saveHistory);

function providerDef() {
  return PROVIDERS[prefs.provider] || PROVIDERS.zai;
}

function providerName() {
  return providerDef().short;
}

function activeKeys() {
  if (prefs.provider === 'zai') return INCLUDED_KEYS;
  const own = String(prefs.keys[prefs.provider] || '').trim();
  return own ? [own] : [];
}

function activeModel() {
  const def = providerDef();
  return (prefs.models[prefs.provider] || '').trim() || (def.builtin ? (ZAI_MODEL || DEFAULT_MODEL) : def.model);
}

function activeEndpoint() {
  return prefs.provider === 'custom' ? prefs.customEndpoint.trim() : '';
}

function hasAssistant() {
  if (!prefs.enabled) return false;
  if (prefs.provider === 'custom' && !activeEndpoint()) return false;
  return activeKeys().length > 0;
}

/* The written briefing needs the model, the market snapshot and the user's say-so. */
function briefingAllowed() {
  return hasAssistant() && prefs.briefing && prefs.share.market;
}

function maxTokensFor() {
  /* A ceiling is only a transport guard, not an instruction to write briefly. */
  return 8000;
}

async function askZai({ messages, timeout = 45000, thinking = 'auto', onDelta = null, onThought = null, onReset = null, signal = null }) {
  const keys = activeKeys();
  if (!keys.length) throw new Error('no key');
  const base = { provider: prefs.provider, endpoint: activeEndpoint(), model: activeModel(), messages, timeout, maxTokens: maxTokensFor() };
  const start = keyCursor++ % keys.length;
  let lastError = null;
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[(start + i) % keys.length];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        if (typeof onDelta === 'function') return await streamZai({ ...base, key, onDelta, onThought, thinking, signal });
        return await callZai({ ...base, key, thinking, signal });
      } catch (error) {
        lastError = error;
        const retryable = /429|overloaded|1305|rate limit|fetch|network|cors/i.test(error.message || '');
        if (!retryable || attempt === 2) break;
        if (typeof onReset === 'function') onReset();
        await new Promise((resolve) => setTimeout(resolve, 1200 * (attempt + 1) * 1.6 + Math.random() * 500));
      }
    }
  }
  throw lastError || new Error('no key');
}

const state = {
  index: null,
  fundamentals: {},
  scan: { done: 0, total: 0, running: false },
  watch: new Set(),
  cloud: null,
  brokerSheetOpen: false,
  authMode: 'signin',
  route: { name: 'markets', param: null },
  range: '6M',
  cards: 'standard',
  fcSymbol: null,
  lastNav: 'markets',
  timers: [],
  settings: { q: '', limit: 40 },
  cacheRows: null,
  spy: {},
  briefBusy: false,
  briefRetryAt: 0,
  news: null,
  discoveredMax: 0,
  chat: { sessions: [], activeId: null, live: new Map(), editing: null, sidebar: null },
  charts: [],
  loadToken: 0,
  autotradeTimer: null,
  routeSyncTimer: null,
  cloudPrefsTimer: null,
  tradePlans: new Map(),
  pendingCloudPrefs: {},
  pendingRoute: null,
  cacheRestoredFor: null,
};

/* ------------------------------------------------------------------ */
/* Boot                                                               */
/* ------------------------------------------------------------------ */

async function boot() {
  try {
    subscribeCloud(handleCloudChange);
    cloud.init();
    state.cards = readCardStyle();
    refreshPalette();
    const [index, fundamentals] = await Promise.all([loadIndex(), loadFundamentals()]);
    state.index = index;
    state.fundamentals = fundamentals;
    await restorePool().catch(() => {});
    loadNews().then((news) => { state.news = news; if (state.route.name !== 'stock') softRender(); }).catch(() => {});
    state.scan.total = index.stocks.length;
    state.fcSymbol = index.stocks[0]?.symbol || 'AAPL';
    // Ask the browser to keep this origin's storage, then bring back every
    // forecast the last visit finished before the engine starts working.
    try { navigator.storage?.persist?.(); } catch { /* unsupported */ }
    await hydrateAnalyses().catch(() => 0);
    // Restore and paint before the scanner starts, so the queue sees real
    // expiry times and the visible tab can claim its place at the front.
    engine.restore(hydratedRows());
    render();
    if (state.pendingRoute) {
      const next = state.pendingRoute;
      state.pendingRoute = null;
      location.hash = next;
    }
    startEngine();
    updateLiveMeta();
    // Warm the board from the on-device forecast store while the network
    // wakes up, so a returning visitor sees last session's analysis at once.
    pruneForecasts().catch(() => {});
    loadStatus().then((status) => { state.pipeline = status; updateLiveMeta(); }).catch(() => {});
    startPolling();
    startBriefClock();
    registerServiceWorker();
  } catch (error) {
    $('#main').innerHTML = `
      <div class="empty">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 9v4M12 17h.01"/><circle cx="12" cy="12" r="9"/></svg>
        <h3>Market data unavailable</h3>
        <p>The snapshot could not be loaded. Check your connection and retry — the site works offline once cached.</p>
        <button class="btn btn-primary" id="retry-boot">Retry</button>
      </div>`;
    $('#retry-boot')?.addEventListener('click', () => location.reload());
    console.error(error);
  }
}

/* Reserve batches the pipeline has staged under data/pool. The engine asks for
   the next one the moment it has forecast everything it holds, so the scan
   widens at the pace the browser works rather than the pace of the schedule.
   Revealed batches are remembered, and their rows are merged into the index. */
const POOL_KEY = 'finanx.pool.revealed';
const pool = { manifest: null, checkedAt: 0, rows: [], loaded: 0 };

function mergePool(index) {
  if (!index || !pool.rows.length) return index;
  const have = new Set(index.stocks.map((s) => s.symbol));
  const extra = pool.rows.filter((row) => !have.has(row.symbol));
  if (extra.length) index.stocks = index.stocks.concat(extra);
  return index;
}

async function loadPoolManifest() {
  if (pool.manifest && Date.now() - pool.checkedAt < 5 * 60 * 1000) return pool.manifest;
  pool.checkedAt = Date.now();
  try {
    const res = await fetch('data/pool/manifest.json', { cache: 'no-cache' });
    pool.manifest = res.ok ? await res.json() : { batches: [] };
  } catch {
    pool.manifest = pool.manifest || { batches: [] };
  }
  return pool.manifest;
}

async function fetchPoolBatch(n) {
  const manifest = await loadPoolManifest();
  const entry = manifest.batches?.[n];
  if (!entry) return null;
  try {
    const res = await fetch(`data/pool/${entry.file}`, { cache: 'default' });
    if (!res.ok) return null;
    const doc = await res.json();
    return Array.isArray(doc.stocks) ? doc.stocks : null;
  } catch {
    return null;
  }
}

/* On boot, bring back every batch this device has already revealed. */
async function restorePool() {
  const revealed = Number(store.get(POOL_KEY, 0)) || 0;
  while (pool.loaded < revealed) {
    const rows = await fetchPoolBatch(pool.loaded);
    if (!rows) break;
    pool.rows.push(...rows);
    pool.loaded += 1;
  }
  mergePool(state.index);
}

async function nextCandidates() {
  const rows = await fetchPoolBatch(pool.loaded);
  if (!rows) return [];
  pool.rows.push(...rows);
  pool.loaded += 1;
  store.set(POOL_KEY, pool.loaded);
  const known = new Set(state.index.stocks.map((s) => s.symbol));
  const fresh = rows.filter((row) => !known.has(row.symbol));
  state.index.stocks = state.index.stocks.concat(fresh);
  state.scan.total = state.index.stocks.length;
  softRender();
  return rows.map((row) => row.symbol);
}

function startEngine() {
  engine.configure({
    symbols: () => (state.index ? state.index.stocks.map((s) => s.symbol) : []),
    fundamentals: () => state.fundamentals,
    priceOf: (symbol) => {
      const row = stock(symbol);
      return row && Number.isFinite(row.price) ? row.price : null;
    },
    candidates: nextCandidates,
  });
  engine.subscribe((type, payload) => {
    if (type === 'status') { updateScanUI(); return; }
    if (type === 'rank') {
      if (state.route.name === 'markets') refreshMarketLists();
      return;
    }
    if (type === 'result') {
      const { symbol } = payload;
      updateScanUI();
      if (['markets', 'watchlist', 'discover'].includes(state.route.name)) {
        debouncedStreamRefresh();
      }
      if (state.route.name === 'stock' && state.route.param === symbol) {
        const panel = $('#stock-horizons');
        const a = analysis(symbol);
        if (panel && a && panel.dataset.pending === '1') {
          render();
        }
      }
    }
  });
  engine.start();
  // Offline the caches are the product: stop burning requests, keep the board.
  if (!navigator.onLine) engine.pause(true);
  window.addEventListener('offline', () => {
    engine.pause(true);
    updateScanUI();
    toast('Offline — showing saved forecasts', 'default');
  });
  window.addEventListener('online', () => {
    engine.pause(false);
    updateScanUI();
  });
  // A user's own names should never wait behind an alphabet of 600 others.
  [...state.watch].reverse().forEach((symbol) => engine.boost(symbol));
  updateScanUI();
}

/* The engine streams a result every few milliseconds, so a plain debounce
   would starve forever. This runs at most once per window and always trailing. */
function streamScheduler(fn, ms = 300) {
  let timer = null;
  let last = 0;
  return () => {
    const now = Date.now();
    if (now - last >= ms) {
      last = now;
      fn();
      return;
    }
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      last = Date.now();
      fn();
    }, ms - (now - last));
  };
}

/* Ranked lists may only reshuffle on a slow beat, so streaming forecasts
   update numbers in place without the screen jumping around. */
const reorderClock = new Map();
function allowReorder(key, ms) {
  const now = Date.now();
  const last = reorderClock.get(key) || 0;
  if (now - last < ms) return false;
  reorderClock.set(key, now);
  return true;
}

const debouncedStreamRefresh = streamScheduler(() => {
  if (state.route.name === 'markets') refreshMarketLists();
  if (state.route.name === 'watchlist') refreshWatchlist();
  if (state.route.name === 'discover' || state.route.name === 'list') softRender();
}, 300);

/* ------------------------------------------------------------------ */
/* Live status                                                        */
/* ------------------------------------------------------------------ */

let lastBriefRanks = -1;

function refreshBriefPanel(status) {
  if (state.route.name !== 'markets' || !state.index) return;
  const text = document.querySelector('#brief-text');
  if (!text || status.ranks === lastBriefRanks) return;
  lastBriefRanks = status.ranks;
  if (briefIsFresh()) return;
  text.innerHTML = renderMarkdown(localBriefing(), knownTicker);
}

function updateScanUI() {
  const status = engine.status();
  const done = Math.max(status.processed || 0, status.scanned || 0);
  const pct = status.universe ? Math.min(100, Math.round((done / status.universe) * 100)) : 0;
  const warming = status.running && done < status.universe;
  const working = status.queued > 0 || status.inFlight > 0;
  $$('[data-scan-text]').forEach((el) => {
    el.textContent = status.paused
      ? 'Scan paused'
      : warming
        ? `Forecasting ${fmtNumber(done)}/${fmtNumber(status.universe)}`
        : working
          ? `Refreshing forecasts · ${fmtNumber(status.queued + status.inFlight)} left`
          : `${fmtNumber(status.universe)} tickers forecast · up to date`;
  });
  $$('[data-scan-bar]').forEach((el) => { el.style.width = `${warming ? pct : 100}%`; });
  const chip = $('#scan-chip');
  if (chip) chip.textContent = status.paused ? 'Paused' : warming ? `Engine ${pct}%` : 'Models ready';
  $$('[data-engine-ranked]').forEach((el) => { el.textContent = fmtNumber(status.ranks); });
  $$('[data-engine-coverage]').forEach((el) => { el.textContent = `${pct}%`; });
  $$('[data-engine-rate]').forEach((el) => { el.textContent = `${status.perMinute.toFixed(0)}/min`; });
  $$('[data-engine-adaptive]').forEach((el) => { el.textContent = fmtNumber(status.adaptive); });
  $$('[data-engine-queue]').forEach((el) => { el.textContent = fmtNumber(status.queued); });
  $$('[data-scan-indexed]').forEach((el) => { el.textContent = fmtNumber(done); });
  $$('[data-scan-queued]').forEach((el) => { el.textContent = fmtNumber(status.queued); });
  $$('[data-scan-inflight]').forEach((el) => { el.textContent = fmtNumber(status.inFlight); });
  $$('[data-scan-timeouts]').forEach((el) => { el.textContent = fmtNumber(status.timeouts); });
  refreshBriefPanel(status);
  $$('[data-scan-reindexed]').forEach((el) => { el.textContent = fmtNumber(status.driftReindex); });
  const scanState = $('#scan-state');
  if (scanState) scanState.textContent = status.paused ? 'paused' : warming ? 'running on this device' : working ? 'refreshing on this device' : 'up to date';
  const pauseBtn = $('#scan-pause');
  if (pauseBtn) pauseBtn.textContent = status.paused ? 'Resume scan' : 'Pause scan';
}
function updateLiveMeta() {
  if (!state.index) return;
  const session = marketSession();
  const updated = timeAgo(state.index.generatedAt);
  const liveSession = $('#live-session');
  const liveTime = $('#live-time');
  if (liveSession) liveSession.textContent = session.label;
  if (liveTime) liveTime.textContent = ` · ${updated}`;
  const pill = $('#live-pill');
  if (pill) pill.dataset.state = 'ok';
  const railLabel = $('#rail-status-label');
  const railSub = $('#rail-status-sub');
  if (railLabel) railLabel.textContent = session.open ? 'US market open' : session.label;
  if (railSub) railSub.textContent = `yfinance snapshot · ${updated}`;
  $$('[data-updated]').forEach((el) => { el.textContent = `Updated ${updated}`; });
  const rawFound = Number(state.pipeline?.discovered);
  const found = Number.isFinite(rawFound) ? Math.max(0, rawFound) : 0;
  // The registry only ever grows, so never let a stale snapshot walk the
  // discovery count backwards on screen.
  state.discoveredMax = Math.max(state.discoveredMax || 0, found);
  $$('[data-discovery]').forEach((el) => {
    if (!found) { el.textContent = ''; return; }
    const when = state.pipeline.lastDiscovery ? timeAgo(state.pipeline.lastDiscovery) : '';
    el.textContent = `${fmtNumber(state.discoveredMax)} names discovered by the scan${when ? ` · last ${when}` : ''}`;
  });
}

function startPolling() {
  clearInterval(state.pollTimer);
  state.pollTimer = setInterval(async () => {
    if (document.hidden) return;
    updateLiveMeta();
    try {
      const status = await loadStatus();
      state.pipeline = status;
      updateLiveMeta();
      if (state.index && status.generatedAt && status.generatedAt !== state.index.generatedAt) {
        const fresh = mergePool(await loadIndex({ bust: true }));
        state.index = fresh;
        // Forecasts keep their own three-hour lifetime. The engine picks up new
        // names and expired forecasts on its own, so a fresh snapshot no longer
        // throws away work that is still valid.
        resetHistoryCache();
        softRender();
        updateLiveMeta();
        toast('New market snapshot applied');
      }
    } catch { /* offline is fine */ }
  }, 5000);

  setInterval(() => {
    const s = $('#live-session');
    const t = $('#live-time');
    if (s && state.index) {
      s.textContent = marketSession().label;
      t.textContent = ` · ${timeAgo(state.index.generatedAt)}`;
    }
  }, 30000);
}

/**
 * Refresh the published quotes without touching forecast storage or the
 * in-memory analysis board. Expired and current forecasts stay usable while
 * the scheduler decides what genuinely needs re-indexing.
 */
async function refreshQuotes() {
  const [fresh, status] = await Promise.all([
    loadIndex({ bust: true }).then((index) => mergePool(index)),
    loadStatus().catch(() => null),
  ]);
  if (!fresh) throw new Error('no snapshot');
  const changed = !state.index || fresh.generatedAt !== state.index.generatedAt;
  state.index = fresh;
  if (status) state.pipeline = status;
  resetHistoryCache();
  softRender();
  updateLiveMeta();
  prioritiseDisplayed();
  return changed;
}

/* ------------------------------------------------------------------ */
/* Cloud account state                                                */
/* ------------------------------------------------------------------ */

function signedOutPanelHtml(title, body) {
  return `<section class="panel">
    <div class="panel-head"><h3>${esc(title)}</h3></div>
    <div class="panel-body">
      <p class="muted-line">${esc(body)}</p>
      <div class="asst-actions">
        <a class="btn btn-primary btn-sm" href="#/settings">Sign in or create an account</a>
      </div>
    </div>
  </section>`;
}

function assistantCloudPrefs() {
  return {
    provider: prefs.provider,
    models: { ...prefs.models },
    customEndpoint: prefs.customEndpoint,
    enabled: prefs.enabled,
    briefing: prefs.briefing,
    share: { ...prefs.share },
    saveHistory: prefs.saveHistory,
    actions: prefs.actions,
    style: prefs.style,
  };
}

function baseCloudPrefs() {
  return {
    theme: currentTheme(),
    cards: currentCardStyle(),
    assistant: assistantCloudPrefs(),
  };
}

function queueCloudPreferences(partial) {
  if (!state.cloud?.signedIn) return;
  Object.assign(state.pendingCloudPrefs || {}, partial);
  clearTimeout(state.cloudPrefsTimer);
  state.cloudPrefsTimer = setTimeout(() => {
    const pending = state.pendingCloudPrefs || {};
    state.pendingCloudPrefs = {};
    cloud.savePreferences(pending).catch(() => {});
  }, 650);
}

function applyAssistantCloudPrefs(value) {
  if (!value || typeof value !== 'object') return;
  prefs.provider = value.provider || prefs.provider;
  prefs.models = { ...prefs.models, ...(value.models || {}) };
  prefs.customEndpoint = value.customEndpoint ?? prefs.customEndpoint;
  prefs.enabled = value.enabled ?? prefs.enabled;
  prefs.briefing = value.briefing ?? prefs.briefing;
  prefs.share = { ...prefs.share, ...(value.share || {}) };
  prefs.saveHistory = value.saveHistory ?? prefs.saveHistory;
  prefs.actions = value.actions ?? prefs.actions;
  prefs.style = value.style || prefs.style;
  savePrefs(prefs);
  setPersist(prefs.saveHistory);
}

function applyCloudAccount(snap) {
  if (!snap?.signedIn) return;
  const prefsCloud = snap.preferences || {};
  const hasCloudPrefs = Object.keys(prefsCloud).length > 0;
  if (hasCloudPrefs) {
    if (prefsCloud.theme === 'light' || prefsCloud.theme === 'dark') applyTheme(prefsCloud.theme);
    if (prefsCloud.cards === 'standard' || prefsCloud.cards === 'compact') applyCardStyle(prefsCloud.cards);
    applyAssistantCloudPrefs(prefsCloud.assistant);
  }

  let list = Array.isArray(snap.watchlist) ? snap.watchlist : [];
  if (!list.length) {
    const legacy = store.get('finanx.watchlist', []);
    if (Array.isArray(legacy) && legacy.length) {
      list = legacy.map((s) => String(s).toUpperCase()).slice(0, 200);
      cloud.saveWatchlist(list).catch(() => {});
    }
  }
  state.watch = new Set(list);
  store.set('finanx.watchlist', [...state.watch]);

  if (!hasCloudPrefs) {
    cloud.savePreferences(baseCloudPrefs()).catch(() => {});
  }

  if (prefsCloud.restoreRoute !== false && prefsCloud.lastRoute) {
    const hash = location.hash || '#/markets';
    if (hash === '#/markets' && /^#\/(markets|discover|news|assistant|watchlist|portfolio|stock|cached|list)/.test(prefsCloud.lastRoute)) {
      if (state.index) location.hash = prefsCloud.lastRoute;
      else state.pendingRoute = prefsCloud.lastRoute;
    }
  }

  if (prefsCloud.cloudCache !== false && state.cacheRestoredFor !== snap.user?.id) {
    state.cacheRestoredFor = snap.user?.id;
    cloud.restorePack(writeForecast).then((count) => {
      if (count > 0) toast(`Restored ${count} cached ${count === 1 ? 'forecast' : 'forecasts'} from your account`);
    }).catch(() => {});
  }
}

function setPortfolioNav(show) {
  $$('[data-nav="portfolio"]').forEach((a) => { a.hidden = !show; });
}

function cloudSettingsRefresh() {
  if (state.route.name !== 'settings') return;
  const account = $('#account-panel');
  if (account) {
    account.innerHTML = accountPanelHtml();
    mountAccountPanel();
  }
  const broker = $('#broker-settings');
  if (broker) {
    broker.innerHTML = brokerSettingsHtml();
    mountBrokerSettings();
  }
}

let lastCloudSignature = '';
let pendingCloudApply = false;
function handleCloudChange(snap) {
  const previous = state.cloud;
  state.cloud = snap;
  setPortfolioNav(Boolean(snap.hasPortfolio));
  const userChanged = Boolean(previous?.user?.id !== snap.user?.id);
  const signature = JSON.stringify({
    user: snap.user?.id || null,
    connections: (snap.connections || []).map((c) => [c.id, c.status, c.autotrade_mode, c.updated_at, c.last_synced_at, c.account_summary]),
    positions: (snap.positions || []).map((p) => [p.connection_id, p.symbol, p.quantity, p.updated_at]),
    proposals: (snap.proposals || []).map((p) => [p.id, p.status]),
  });

  if (userChanged) {
    pendingCloudApply = Boolean(snap.signedIn);
    if (!snap.signedIn) {
      state.watch = new Set();
      store.set('finanx.watchlist', []);
    }
    if (state.index && ['settings', 'watchlist', 'portfolio', 'markets'].includes(state.route.name)) render();
    if (snap.signedIn) refreshApprovals();
  } else if (signature !== lastCloudSignature) {
    if (['markets', 'watchlist'].includes(state.route.name)) refreshMarketLists();
    if (state.route.name === 'portfolio') { softRender(); mountPortfolio(); }
    refreshApprovals();
  }
  lastCloudSignature = signature;
  // Preferences and the watchlist only exist after hydration. Apply them once
  // per signed-in user, not on the empty session snapshot that precedes it.
  if (pendingCloudApply && snap.signedIn && snap.ready && snap.lastSync) {
    pendingCloudApply = false;
    applyCloudAccount(snap);
    if (state.index && ['settings', 'watchlist', 'portfolio', 'markets'].includes(state.route.name)) render();
  }
  if (snap.signedIn) scheduleAutotrade();
  cloudSettingsRefresh();
}

function maybeUploadCloudCache() {
  if (!state.cloud?.signedIn || state.cloud.preferences?.cloudCache === false) return;
  if (!state.cacheRows?.length || !state.watch.size) return;
  let last = 0;
  try { last = Number(JSON.parse(localStorage.getItem('finanx.cloud.upload') || '0')) || 0; } catch { /* ignore */ }
  if (Date.now() - last < 6 * 60 * 60 * 1000) return;
  const rows = state.cacheRows.filter((r) => state.watch.has(r.symbol)).slice(0, 80);
  if (!rows.length) return;
  cloud.uploadCachePack(rows).then(() => {
    try { localStorage.setItem('finanx.cloud.upload', String(Date.now())); } catch { /* ignore */ }
  }).catch(() => {});
}

/* ------------------------------------------------------------------ */
/* Router                                                             */
/* ------------------------------------------------------------------ */

function parseRoute() {
  const hash = location.hash.replace(/^#/, '') || '/markets';
  const parts = hash.split('/').filter(Boolean);
  if (parts[0] === 'stock' && parts[1]) return { name: 'stock', param: decodeURIComponent(parts[1]).toUpperCase() };
  if (parts[0] === 'news' && parts[1]) return { name: 'article', param: decodeURIComponent(parts[1]) };
  if (parts[0] === 'list' && parts[1]) return { name: 'list', param: decodeURIComponent(parts[1]) };
  if (parts[0] === 'screener') return { name: 'markets', param: null };
  const known = ['markets', 'watchlist', 'portfolio', 'model', 'settings', 'discover', 'cached', 'news', 'about', 'privacy', 'terms', 'how', 'assistant'];
  if (known.includes(parts[0])) return { name: parts[0], param: null };
  return { name: 'markets', param: null };
}

/* Which top-level tab should look selected for a given route. */
const NAV_PARENT = {
  list: 'markets',
  stock: 'markets',
  article: 'discover',
  news: 'discover',
  cached: 'settings',
  about: 'settings',
  privacy: 'settings',
  terms: 'settings',
  how: 'settings',
};

function setActiveNav() {
  if (['markets', 'discover', 'watchlist', 'portfolio', 'assistant', 'settings'].includes(state.route.name)) {
    state.lastNav = state.route.name;
  }
  const mapped = NAV_PARENT[state.route.name];
  const name = state.route.name === 'stock'
    ? state.lastNav
    : (mapped === undefined ? state.route.name : mapped) || state.route.name;
  $$('[data-nav]').forEach((a) => {
    if (a.dataset.nav === name) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
}

function viewFor(name) {
  return {
    markets: viewMarkets,
    list: viewList,
    watchlist: viewWatchlist,
    portfolio: viewPortfolio,
    stock: viewStock,
    settings: viewSettings,
    discover: viewDiscover,
    cached: viewCached,
    news: viewNews,
    article: viewArticle,
    about: viewAbout,
    privacy: viewPrivacy,
    terms: viewTerms,
    how: viewModel,
    model: viewModel,
    assistant: viewAssistant,
  }[name] || viewMarkets;
}

/* A fresh market snapshot should change numbers, not throw the page away.
   Patching keeps scroll position, focus, chart canvases and every listener. */
function softRender() {
  if (!state.index) return;
  const main = $('#main');
  if (!main || state.route.name === 'settings' || state.route.name === 'assistant') return;
  // The stock view owns canvas charts; patching its markup would remove them.
  if (state.route.name === 'stock') {
    const y = window.scrollY;
    render();
    window.scrollTo({ top: y, behavior: 'instant' in window ? 'instant' : 'auto' });
    return;
  }
  patch(main, viewFor(state.route.name)());
  bindStars();
  prioritiseDisplayed();
  updateScanUI();
}

function render() {
  destroyCharts();
  state.spy = {};
  state.route = parseRoute();
  if (state.route.name !== 'settings' && state.cacheTimer) {
    clearInterval(state.cacheTimer);
    state.cacheTimer = null;
  }
  setActiveNav();
  const view = viewFor(state.route.name);
  const main = $('#main');
  main.innerHTML = view();
  window.scrollTo({ top: 0, behavior: 'instant' in window ? 'instant' : 'auto' });
  mountView();
  updateScanUI();
  if (state.cloud?.signedIn && state.route.name !== 'settings') {
    clearTimeout(state.routeSyncTimer);
    state.routeSyncTimer = setTimeout(() => cloud.saveRoute(location.hash || '#/markets').catch(() => {}), 8000);
  }
}

/* Leaving a page fades it out first, then the next page rises in. */
let leaveTimer = 0;
window.addEventListener('hashchange', () => {
  const view = $('#main .view');
  clearTimeout(leaveTimer);
  if (!view || !state.index || matchMedia('(prefers-reduced-motion: reduce)').matches) {
    render();
    return;
  }
  view.classList.add('is-leaving');
  leaveTimer = setTimeout(render, 150);
});

document.addEventListener('click', (e) => {
  if (e.target.closest('[data-open-search]')) openSearch();
});

/* Keep the chat viewport sized to the screen as the browser chrome moves. */
let chatResizeFrame = 0;
window.addEventListener('resize', () => {
  cancelAnimationFrame(chatResizeFrame);
  chatResizeFrame = requestAnimationFrame(() => sizeChat());
});

/* ------------------------------------------------------------------ */
/* Shared building blocks                                             */
/* ------------------------------------------------------------------ */

function stock(symbol) {
  return state.index?.stocks.find((s) => s.symbol === symbol) || null;
}

function analysis(symbol) {
  return cachedAnalysis(symbol);
}

function scoreOf(symbol) {
  const a = analysis(symbol);
  return a ? a.score : null;
}

function signalOf(symbol) {
  const a = analysis(symbol);
  return a ? a.signal : 'scan';
}

function scoreCell(value) {
  if (!Number.isFinite(value)) return '<span class="score-num flat">—</span>';
  const tone = value >= 58 ? 'var(--up)' : value <= 42 ? 'var(--down)' : 'var(--primary)';
  return `<span class="score-cell"><span class="score-bar"><i style="width:${Math.round(value)}%;background:${tone}"></i></span><span class="score-num">${Math.round(value)}</span></span>`;
}

function forecastCell(pct) {
  if (!Number.isFinite(pct)) return '<span class="flat">—</span>';
  return `<span class="${pctClass(pct)}">${fmtPct(pct * 100, 1)}</span>`;
}

function pctClass(n) {
  return n > 0 ? 'up' : n < 0 ? 'down' : 'flat';
}

function scanBadge() {
  return `<span class="scan-status" aria-live="polite"><span class="scan-track"><i data-scan-bar></i></span><span data-scan-text>Scoring…</span></span>`;
}

function starButton(symbol, extraClass = '') {
  const active = state.watch.has(symbol);
  return `<button class="star-btn ${extraClass}" data-star="${esc(symbol)}" aria-pressed="${active}" aria-label="${active ? 'Remove from' : 'Add to'} watchlist" data-testid="button-star-${esc(symbol)}">${STAR_SVG}</button>`;
}

function toggleWatch(symbol) {
  if (!state.cloud?.signedIn) {
    toast('Sign in to use the watchlist', 'default', { action: 'Settings', onAction: () => { location.hash = '#/settings'; } });
    return;
  }
  if (state.watch.has(symbol)) state.watch.delete(symbol);
  else state.watch.add(symbol);
  store.set('finanx.watchlist', [...state.watch]);
  cloud.saveWatchlist([...state.watch]);
  $$(`[data-star="${symbol}"]`).forEach((btn) => {
    const active = state.watch.has(symbol);
    btn.setAttribute('aria-pressed', String(active));
    btn.setAttribute('aria-label', `${active ? 'Remove from' : 'Add to'} watchlist`);
  });
  toast(state.watch.has(symbol) ? `${symbol} added to watchlist` : `${symbol} removed`, state.watch.has(symbol) ? 'up' : 'default');
  if (state.route.name === 'watchlist') refreshWatchlist();
}

function bindStars() {
  $$('[data-star]').forEach((btn) => {
    if (btn.dataset.bound === '1') return;
    btn.dataset.bound = '1';
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      toggleWatch(btn.dataset.star);
    });
  });
}


/* ------------------------------------------------------------------ */
/* Flat layout helpers                                                 */
/* ------------------------------------------------------------------ */

const ARROW_RIGHT = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6"/></svg>';
const LIST_LIMIT = 6;
const PAGE_LIMIT = 30;

function sectionHtml(id, { title, actions = '', level = 2 }, body) {
  return `<section class="blk" id="sect-${id}" data-sect="${id}">
    <div class="blk-head"><h${level}>${esc(title)}</h${level}>${actions}</div>
    ${body}
  </section>`;
}

function openLink(href, label = 'Open') {
  return `<a class="open-link" href="${href}">${esc(label)}${ARROW_RIGHT}</a>`;
}

/* ------------------------------------------------------------------ */
/* Stock card                                                          */
/* ------------------------------------------------------------------ */

/** History tail joined to the 30-day forecast path with its range band. */
function predictionChart(s, a) {
  const hist = (Array.isArray(s.spark) ? s.spark : []).filter(Number.isFinite).slice(-30);
  const fc = a && a.forecast && Array.isArray(a.forecast.median) ? a.forecast : null;
  const days = fc ? Math.min(21, fc.median.length - 1) : 0;
  if (hist.length < 2 && !days) return '<div class="pc pc-empty"></div>';
  const W = 320;
  const H = 88;
  const pad = 5;
  const nH = Math.max(hist.length, 1);
  const span = nH - 1 + days || 1;
  const vals = [...hist];
  if (days) {
    for (let i = 0; i <= days; i++) vals.push(fc.median[i], fc.lo[i], fc.hi[i]);
  }
  const finite = vals.filter(Number.isFinite);
  let min = Math.min(...finite);
  let max = Math.max(...finite);
  if (max - min < 1e-9) { max += 1; min -= 1; }
  const x = (i) => (i / span) * W;
  const y = (v) => pad + (1 - (v - min) / (max - min)) * (H - pad * 2);
  const line = (arr, start) => arr.map((v, i) => `${i ? 'L' : 'M'}${x(start + i).toFixed(1)} ${y(v).toFixed(1)}`).join('');
  const histPath = hist.length > 1 ? line(hist, 0) : '';
  let fcPath = '';
  let band = '';
  let tone = 'flat';
  if (days) {
    const med = fc.median.slice(0, days + 1);
    const lo = fc.lo.slice(0, days + 1);
    const hi = fc.hi.slice(0, days + 1);
    const start = nH - 1;
    // Anchor the forecast on the last drawn price so the two lines meet.
    fcPath = line(med, start);
    band = `${lo.map((v, i) => `${i ? 'L' : 'M'}${x(start + i).toFixed(1)} ${y(v).toFixed(1)}`).join('')}${hi.slice().reverse().map((v, i) => `L${x(start + days - i).toFixed(1)} ${y(v).toFixed(1)}`).join('')}Z`;
    tone = med[days] >= med[0] ? 'up' : 'down';
  }
  const nowX = x(nH - 1).toFixed(1);
  return `<svg class="pc" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Recent price and 30 day forecast">
    ${band ? `<path class="pc-band ${tone}" d="${band}"/>` : ''}
    ${days ? `<line class="pc-now" x1="${nowX}" x2="${nowX}" y1="0" y2="${H}"/>` : ''}
    ${histPath ? `<path class="pc-hist" d="${histPath}"/>` : ''}
    ${fcPath ? `<path class="pc-fc ${tone}" d="${fcPath}"/>` : ''}
  </svg>`;
}

function accuracyOf(a) {
  const d = a?.metrics?.direction;
  if (Number.isFinite(d)) return Math.round(d * 100);
  const h = a?.backtest?.hitRate;
  return Number.isFinite(h) ? Math.round(h * 100) : null;
}

function signalWord(a) {
  if (!a) return 'Scoring';
  const sig = a.signal || '';
  if (/buy/.test(sig)) return /strong/.test(sig) ? 'Strong buy' : 'Buy';
  if (/sell/.test(sig)) return /strong/.test(sig) ? 'Strong sell' : 'Sell';
  return 'Hold';
}

function newsTone(symbol, name) {
  return newsSentiment(symbol, name, newsItems());
}

function stockCardHtml(s, { reason = '' } = {}) {
  const a = analysis(s.symbol);
  const move = a ? tiltedMove(a, newsTone(s.symbol, s.name)) : null;
  const target = move !== null && Number.isFinite(s.price) ? s.price * (1 + move) : null;
  const acc = accuracyOf(a);
  const price = `<span class="num sc-price">$${fmtPrice(s.price)}</span>${deltaEl(s.changePct)}`;

  if (currentCardStyle() === 'compact') {
    const fc = a && target !== null
      ? `<b class="num ${pctClass(move)}">${fmtPct(move * 100, 1)}</b>`
      : '<span class="skel skel-line sc-c-skel is-short" aria-hidden="true"></span>';
    return `<article class="stock-card is-compact" data-card="${esc(s.symbol)}" aria-busy="${a ? 'false' : 'true'}">
      <a class="sc-main sc-compact" href="#/stock/${esc(s.symbol)}">
        <span class="sc-sym">${esc(s.symbol)}</span>
        <span class="sc-c-spark">${predictionChart(s, a)}</span>
        <span class="sc-c-fc"><small>30d</small>${fc}</span>
        <span class="sc-c-px"><span class="num sc-price">$${fmtPrice(s.price)}</span>${deltaEl(s.changePct)}</span>
      </a>
    </article>`;
  }

  const stats = a
    ? [
      target !== null ? `<span>30 day <b class="num ${pctClass(move)}">$${fmtPrice(target)} (${fmtPct(move * 100, 1)})</b></span>` : '',
      `<span>Score <b class="num">${Math.round(a.score)}</b></span>`,
      acc !== null ? `<span>Accuracy <b class="num">${acc}%</b></span>` : '',
      `<span><b class="sig" data-signal="${esc(a.signal)}">${signalWord(a)}</b></span>`,
    ].filter(Boolean).join('')
    : '<span class="skel skel-line sc-foot-skel" aria-hidden="true"></span>';
  return `<article class="stock-card" data-card="${esc(s.symbol)}" aria-busy="${a ? 'false' : 'true'}">
    <a class="sc-main" href="#/stock/${esc(s.symbol)}">
      <div class="sc-top">
        <div class="sc-id">
          <span class="sc-sym">${esc(s.symbol)}</span>
          <span class="sc-name">${esc(s.name)}</span>
        </div>
        <div class="sc-px">${price}</div>
      </div>
      ${predictionChart(s, a)}
      <div class="sc-foot">${stats}${reason ? `<span class="sc-sector">${esc(reason)}</span>` : ''}</div>
    </a>
  </article>`;
}

function cardListHtml(rows, empty, reasonOf = null) {
  if (!rows.length) return `<p class="muted-line">${esc(empty)}</p>`;
  return `<div class="card-list">${rows.map((row) => stockCardHtml(row.s || row, { reason: reasonOf ? reasonOf(row) : '' })).join('<hr class="mini-div">')}</div>`;
}

function cardGridHtml(rows, empty, reasonOf = null) {
  if (!rows.length) return `<p class="muted-line">${esc(empty)}</p>`;
  return `<div class="card-grid">${rows.map((row) => {
    const s = row.s || row;
    return stockCardHtml(s, { reason: reasonOf ? reasonOf(row) : (s.sector || '') });
  }).join('')}</div>`;
}

/* ------------------------------------------------------------------ */
/* Ranked lists shared by Home, Discover and the list pages            */
/* ------------------------------------------------------------------ */

function forecastRows(direction) {
  const scored = scoredList().filter((row) => Number.isFinite(row.a.exp21));
  const sorted = scored.sort((x, y) => (direction === 'up' ? y.a.exp21 - x.a.exp21 : x.a.exp21 - y.a.exp21));
  const pool = sorted.slice(0, 80).map((row) => ({ ...row, move: tiltedMove(row.a, newsTone(row.s.symbol, row.s.name)) }));
  pool.sort((x, y) => (direction === 'up' ? y.move - x.move : x.move - y.move));
  return pool.filter((row) => (direction === 'up' ? row.move > 0 : row.move < 0));
}

function moverRows(direction) {
  const priced = (state.index?.stocks || []).filter((s) => Number.isFinite(s.changePct));
  const sorted = priced.sort((a, b) => (direction === 'up' ? b.changePct - a.changePct : a.changePct - b.changePct));
  return sorted.filter((s) => (direction === 'up' ? s.changePct > 0 : s.changePct < 0)).map((s) => ({ s, a: analysis(s.symbol) }));
}

function recommendedRows() {
  return scoredList().sort((x, y) => y.a.score - x.a.score);
}

function opportunityRows() {
  return scoredList()
    .filter(({ s }) => Number.isFinite(s.high52) && s.high52 > 0 && Number.isFinite(s.price))
    .map((row) => ({ ...row, off: ((row.s.high52 - row.s.price) / row.s.high52) * 100 }))
    .filter((row) => row.off >= 12 && row.a.exp21 > 0 && row.a.score >= 52 && !/sell/.test(row.a.signal || ''))
    .sort((x, y) => y.off - x.off);
}

function forYouRows() {
  const sectors = new Set([...state.watch].map((sym) => stock(sym)?.sector).filter(Boolean));
  return recommendedRows().filter(({ s }) => sectors.has(s.sector) && !state.watch.has(s.symbol));
}

const LISTS = {
  up: { title: 'Positive forecasts', rows: () => forecastRows('up') },
  down: { title: 'Negative forecasts', rows: () => forecastRows('down') },
  gainers: { title: 'Positive movers', rows: () => moverRows('up') },
  losers: { title: 'Negative movers', rows: () => moverRows('down') },
  recommended: { title: 'Recommended', rows: recommendedRows },
  opportunities: { title: 'Opportunities', rows: opportunityRows, reason: (row) => `${row.off.toFixed(0)}% below the 52-week high` },
  foryou: { title: 'For you', rows: forYouRows, reason: ({ s }) => (s.sector ? `${s.sector}` : '') },
};

function listBlock(id, level, title, kind, empty, layout = 'grid') {
  const def = LISTS[kind];
  const rows = def.rows();
  const shown = rows.slice(0, LIST_LIMIT);
  const action = rows.length > LIST_LIMIT ? openLink(`#/list/${kind}`, `Open ${Math.min(rows.length, PAGE_LIMIT)}`) : '';
  const body = layout === 'grid' ? cardGridHtml(shown, empty, def.reason) : cardListHtml(shown, empty, def.reason);
  return sectionHtml(id, { title, level, actions: action }, body);
}

function viewList() {
  const kind = state.route.param;
  const def = LISTS[kind];
  if (!def) return `<div class="view"><h1>Not found</h1><a class="open-link" href="#/markets">Home</a></div>`;
  const rows = def.rows().slice(0, PAGE_LIMIT);
  return `<div class="view">
    <a class="back-link" href="#/markets">← Back</a>
    <h1>${esc(def.title)}</h1>
    <div id="list-body">${cardGridHtml(rows, 'Nothing to show yet.', def.reason)}</div>
  </div>`;
}

/* ------------------------------------------------------------------ */
/* Suggested actions                                                   */
/* ------------------------------------------------------------------ */

/** The user's own score and confidence floors tighten what counts as a suggestion. */
function suggestionFloors() {
  const c = cloud.tradingConnections().find((x) => x.status === 'connected');
  return c ? riskOf(c) : null;
}

function currentSuggestions() {
  if (!state.index) return [];
  const brokerRows = state.cloud?.positions || [];
  const list = suggestActions({
    stocks: state.index.stocks,
    analysisOf: analysis,
    newsItems: newsItems(),
    watch: [...state.watch],
    limit: 3,
    positionMap: positionsMap(brokerRows),
    floors: suggestionFloors(),
  });
  state.tradePlans = new Map();
  const connections = cloud.tradingConnections().filter((c) => c.status === 'connected');
  if (!connections.length || !state.cloud?.signedIn) return list;
  for (const item of list) {
    const selling = !['buy', 'add'].includes(item.action);
    // A sell must be routed to the account that actually holds the shares.
    // A buy goes to the first funded account, falling back to the first.
    const holding = selling
      ? connections.find((c) => Number(brokerPositionFor(brokerRows, c.id, item.symbol)?.quantity) > 0)
      : null;
    const connection = holding
      || connections.find((c) => Number(accountOf(c).buyingPower) > 0)
      || connections[0];
    if (!connection) continue;
    const s = stock(item.symbol);
    const a = analysis(item.symbol);
    const plan = buildTradePlan({
      suggestion: item,
      stock: s,
      analysis: a,
      connection,
      brokerPosition: brokerPositionFor(brokerRows, connection.id, item.symbol),
      buyingPower: accountOf(connection).buyingPower,
    });
    if (!plan) continue;
    item.plan = plan;
    state.tradePlans.set(`${plan.symbol}:${plan.side}`, plan);
  }
  return list;
}

function suggestionsHtml() {
  const list = currentSuggestions();
  if (!list.length) {
    const ready = state.index && scoredList().length > 20;
    return `<p class="muted-line">${ready ? 'No action needed right now.' : 'Waiting for forecasts…'}</p>`;
  }
  return `<ul class="suggest-list">${list.map((x) => {
    const plan = x.plan;
    return `<li class="suggest" data-tone="${x.tone}">
      <div class="sg-head">
        <a class="ticker-link sg-sym" href="#/stock/${esc(x.symbol)}">${esc(x.symbol)}</a>
        <span class="sg-label" data-tone="${x.tone}">${esc(x.label)}</span>
        ${Number.isFinite(x.blend) ? `<span class="sg-blend" title="Blend of forecast, score, confidence and risk">Blend <b class="num">${x.blend}</b> · ${esc(x.risk)} risk</span>` : ''}
      </div>
      <p class="sg-text">${esc(x.text)}</p>
      ${plan ? `<p class="sg-plan">${plan.quantity} ${plan.quantity === 1 ? 'share' : 'shares'} at market${plan.side === 'buy' ? ` · stop $${fmtPrice(plan.stop_price)}` : ''} · 21-day horizon · ${Math.round(plan.confidence || 0)}% confidence</p>` : ''}
    </li>`;
  }).join('')}</ul>`;
}

/** Compact, plain-text view of today's suggested actions for the assistant. */
function suggestionsContext() {
  const list = currentSuggestions();
  if (!list.length) return 'Suggested actions: none meet the app threshold right now.';
  return `Suggested actions: ${list.map((x) => `${x.action.toUpperCase()} $${x.symbol} (${x.label}) — ${x.text}`).join(' | ')}`;
}

/* ------------------------------------------------------------------ */
/* Trade sheet (bought or sold)                                        */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* Views — Home                                                        */
/* ------------------------------------------------------------------ */

function recentsHtml() {
  const items = recents().slice(0, 8);
  const pages = [
    ['Watchlist', '#/watchlist'], ['Discover', '#/discover'], ['Assistant', '#/assistant'], ['News', '#/news'],
  ];
  const chips = items.map((r) => (r.type === 'stock'
    ? `<a class="qa" href="#/stock/${esc(r.id)}"><span class="qa-sym">${esc(r.id)}</span></a>`
    : `<a class="qa" href="${esc(r.href)}">${esc(r.label)}</a>`));
  const fixed = pages.filter(([label]) => !items.some((r) => r.type === 'page' && r.label === label)).map(([label, href]) => `<a class="qa qa-quiet" href="${href}">${label}</a>`);
  return `<div class="qa-row">${chips.join('')}${fixed.join('')}</div>`;
}

function newsRowHtml(item) {
  const title = item.title.length > 90 ? `${item.title.slice(0, 88).trimEnd()}…` : item.title;
  const img = item.image
    ? `<img src="${esc(item.image)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" onerror="this.style.display='none'" />`
    : '';
  return `<a class="news-row" href="#/news/${esc(item.id)}">
    <span class="nr-media">${img}</span>
    <span class="nr-title">${esc(title)}</span>
    <span class="nr-pub">${esc(item.publisher || '')}</span>
  </a>`;
}

function newsBlockHtml(limit = 6) {
  const items = newsItems().slice(0, limit);
  return sectionHtml('news', { title: 'News', actions: openLink('#/news', 'Open news') },
    items.length
      ? `<div class="news-grid news-grid-feed">${items.map((item) => newsCardHtml(item)).join('')}</div>`
      : '<p class="muted-line">Loading headlines…</p>');
}

function indexCardHtml(i) {
  const up = i.changePct >= 0;
  return `<article class="stock-card idx-card">
    <div class="sc-main">
      <div class="sc-top">
        <div class="sc-id"><span class="sc-sym">${esc(i.name)}</span><span class="sc-name">${esc(i.symbol.replace('^', ''))}</span></div>
        <div class="sc-px"><span class="num sc-price">${fmtIndex(i.price)}</span>${deltaEl(i.changePct)}</div>
      </div>
      <div class="pc-wrap">${sparkline(i.spark, { width: 320, height: 64, color: up ? 'var(--up)' : 'var(--down)' })}</div>
    </div>
  </article>`;
}

function marketBlockHtml() {
  const d = state.index;
  const breadth = d.breadth || {};
  const sectors = d.sectors || [];
  const max = Math.max(...sectors.map((x) => Math.abs(x.changePct || 0)), 0.5);
  return sectionHtml('market', { title: 'Today’s market' }, `
    <div class="cols-2">
      <div class="card-list">${d.indices.map(indexCardHtml).join('<hr class="mini-div">')}</div>
      <div>
        <h3 class="sub-h">Sectors</h3>
        <div class="sector-bars">${sectors.map((s) => {
          const w = Math.max(4, (Math.abs(s.changePct || 0) / max) * 100);
          return `<div class="bar-row"><span class="label">${esc(s.name)}</span><span class="bar-track"><i class="bar-fill" data-dir="${s.changePct >= 0 ? 'up' : 'down'}" data-w="${w}" style="width:${w.toFixed(1)}%"></i></span><span class="val num ${pctClass(s.changePct)}">${fmtPct(s.changePct)}</span></div>`;
        }).join('')}</div>
        <h3 class="sub-h">Breadth</h3>
        <div class="breadth-line">
          <span><b class="num up">${breadth.advancers || 0}</b> advancing</span>
          <span><b class="num down">${breadth.decliners || 0}</b> declining</span>
          <span><b class="num">${Math.round(breadth.above50dma || 0)}%</b> above 50d</span>
        </div>
      </div>
    </div>`);
}

function pulseHtml() {
  const d = state.index;
  if (!d) return '';
  const breadth = d.breadth || {};
  const adv = breadth.advancers || 0;
  const dec = breadth.decliners || 0;
  const share = Math.round((adv / (adv + dec || 1)) * 100);
  const items = (d.indices || []).slice(0, 4);
  return `<section class="pulse" aria-label="Market pulse">
    <div class="pulse-grid">
      ${items.map((i) => {
        const up = (i.changePct || 0) >= 0;
        return `<div class="pulse-item">
          <span class="pi-name">${esc(i.name)}</span>
          <span class="pi-fig"><span class="num pi-px">${fmtIndex(i.price)}</span>${deltaEl(i.changePct)}</span>
          <span class="pi-spark">${sparkline(i.spark, { width: 140, height: 30, color: up ? 'var(--up)' : 'var(--down)' })}</span>
        </div>`;
      }).join('')}
      <div class="pulse-breadth">
        <div class="pb-top"><span class="pi-name">Breadth</span><span class="num pb-count">${adv} up · ${dec} down</span></div>
        <div class="pb-meter" role="img" aria-label="${share}% of stocks advancing"><i style="width:${share}%"></i></div>
        <div class="pb-foot"><span>${share}% advancing</span><span>${Math.round(breadth.above50dma || 0)}% above 50d</span></div>
      </div>
    </div>
  </section>`;
}

function viewMarkets() {
  if (!state.index) return '';
  return `
  <div class="view home">
    <h1>Welcome back!</h1>
    ${pulseHtml()}

    <div class="home-top">
      <section class="blk home-brief" id="sect-brief">
        <div class="blk-head"><h3>Daily brief</h3></div>
        <div class="brief-text" id="brief-text">${renderMarkdown(briefingText(), knownTicker)}</div>
      </section>
      <section class="blk home-actions" id="sect-actions">
        <div class="blk-head"><h3>Suggested actions</h3></div>
        <div id="suggest-body">${suggestionsHtml()}</div>
        <div id="approval-body">${approvalsHtml()}</div>
      </section>
      <div class="home-sectors">${marketSectorsBlock(3)}</div>
    </div>

    <hr class="div" />
    ${sectionHtml('quick', { title: 'Quick actions', level: 3 }, recentsHtml())}

    <hr class="div" />
    ${newsBlockHtml(6)}

    <hr class="div" />
    <section class="blk" id="sect-forecasts">
      <div class="blk-head"><h2>Forecasts</h2></div>
      <div class="cols-2">
        <div id="fc-up">${listBlock('fc-pos', 3, 'Positive', 'up', 'Forecasts appear as the engine scores names.')}</div>
        <div id="fc-down">${listBlock('fc-neg', 3, 'Negative', 'down', 'No negative forecasts yet.')}</div>
      </div>
    </section>

    <hr class="div" />
    <section class="blk" id="sect-movers">
      <div class="blk-head"><h2>Movers</h2></div>
      <div class="cols-2">
        <div id="mv-up">${listBlock('mv-pos', 3, 'Positive', 'gainers', 'No gainers yet.')}</div>
        <div id="mv-down">${listBlock('mv-neg', 3, 'Negative', 'losers', 'No decliners yet.')}</div>
      </div>
    </section>

    <p class="fine-print">Finanx is a research tool. Forecasts are statistical estimates, not investment advice.</p>
  </div>`;
}

/**
 * Tell the scanner what the current tab is actually showing, so the cards in
 * front of the reader fill before the rest of the universe.
 */
function prioritiseDisplayed() {
  if (!state.index) return;
  const symbols = new Set();
  $$('#main [data-card]').forEach((el) => {
    if (el.dataset.card) symbols.add(el.dataset.card);
  });
  $$('#main a[href^="#/stock/"]').forEach((a) => {
    const symbol = a.getAttribute('href').split('/').pop();
    if (symbol) symbols.add(decodeURIComponent(symbol));
  });
  engine.focus([...symbols]);
}

function refreshMarketLists() {
  const body = $('#suggest-body');
  if (body) patch(body, suggestionsHtml());
  [['fc-up', 'fc-pos', 'Positive', 'up', 'Forecasts appear as the engine scores names.'],
    ['fc-down', 'fc-neg', 'Negative', 'down', 'No negative forecasts yet.']].forEach(([wrap, id, title, kind, empty]) => {
    const el = document.getElementById(wrap);
    if (el) patch(el, listBlock(id, 3, title, kind, empty), { reorder: allowReorder(wrap, 20000) });
  });
  prioritiseDisplayed();
}

/* ------------------------------------------------------------------ */
/* Views — Watchlist                                                   */
/* ------------------------------------------------------------------ */

function viewWatchlist() {
  if (!state.cloud?.signedIn) {
    return `
    <div class="view">
      <h1>Watchlist</h1>
      ${signedOutPanelHtml('Your watchlist follows you between devices.', 'Sign in to star tickers, keep preferences in sync and unlock cloud cache restore.')}
    </div>`;
  }
  return `
  <div class="view">
    <h1>Watchlist</h1>
    <section class="blk" id="sect-wl-actions">
      <div class="blk-head"><h3>Suggested actions</h3></div>
      <div id="wl-suggest">${suggestionsHtml()}</div>
    </section>
    <hr class="div" />
    <section class="blk" id="sect-watching">
      <div class="blk-head"><h3>Watching</h3><button class="open-link" type="button" data-open-search>Add tickers</button></div>
      <div id="watch-content">${watchContent([...state.watch].filter((s) => stock(s)))}</div>
    </section>
  </div>`;
}

function watchContent(symbols) {
  if (!symbols.length) return '<p class="muted-line">Nothing watched yet. Star a ticker from any stock page.</p>';
  return `<div class="card-grid">${symbols.map((sym) => {
    const s = stock(sym);
    return stockCardHtml(s, { reason: s?.sector || '' });
  }).join('')}</div>`;
}

function refreshWatchlist() {
  const el = $('#watch-content');
  if (!el) return;
  patch(el, watchContent([...state.watch].filter((s) => stock(s))));
  const sg = $('#wl-suggest');
  if (sg) patch(sg, suggestionsHtml());
  bindStars();
  prioritiseDisplayed();
}

function mountWatchlist() {
  // Watchlist is now purely a list; holdings come from the connected broker.
}

/* ------------------------------------------------------------------ */
/* Forecast building blocks                                           */
/* ------------------------------------------------------------------ */

function horizonSkeleton() {
  return `<div class="horizon-grid">${Array.from({ length: 4 }, () => `<div class="horizon"><div class="skel skel-line" style="width:40%"></div><div class="skel skel-line" style="width:70%"></div></div>`).join('')}</div>`;
}
function skeletonBlock(n) {
  return Array.from({ length: n }, (_, i) => `<div class="skel skel-line" style="width:${70 - i * 12}%"></div>`).join('');
}

function horizonHtml(a) {
  if (!a) return horizonSkeleton();
  return `<div class="horizon-grid">${a.horizons.map((h) => `
    <div class="horizon">
      <p class="h">${esc(h.label)}</p>
      <p class="v ${pctClass(h.exp)}">${fmtPct(h.exp * 100, 1)}</p>
      <p class="r">${fmtPct(h.lo * 100, 0)} … ${fmtPct(h.hi * 100, 0)}</p>
    </div>`).join('')}</div>
    <p class="panel-meta" style="margin-top:var(--space-4);color:var(--text-faint);font-size:var(--text-xs)">
      Expected return over each horizon, with the 80% confidence interval. The projection damps toward zero drift as the horizon extends.
    </p>`;
}

function modelsHtml(a) {
  if (!a) return skeletonBlock(3);
  return `<div class="factor-list">
    ${a.models.map((m) => `
      <div class="factor" title="IC ${m.ic.toFixed(3)} · MAE ${(m.mae * 100).toFixed(2)}%">
        <span class="fl">${esc(m.label)}</span>
        <span class="ft"><i style="width:${Math.round(m.weight * 100)}%"></i></span>
        <span class="fv">${Math.round(m.weight * 100)}%</span>
      </div>`).join('')}
  </div>
  <dl class="stat-grid" style="margin-top:var(--space-4);border:1px solid var(--divider);border-radius:var(--radius-md);overflow:hidden">
    <div class="stat"><dt>Ensemble IC</dt><dd>${a.metrics.ic.toFixed(3)}</dd></div>
    <div class="stat"><dt>Direction</dt><dd>${(a.metrics.direction * 100).toFixed(0)}%</dd></div>
    <div class="stat"><dt>Holdout MAE</dt><dd>${(a.metrics.mae * 100).toFixed(2)}%</dd></div>
    <div class="stat"><dt>Samples</dt><dd>${a.metrics.samples}</dd></div>
  </dl>`;
}

function driversHtml(a) {
  if (!a) return skeletonBlock(3);
  const max = Math.max(...a.drivers.map((d) => Math.abs(d.weight)), 0.001);
  return `<div class="factor-list">
    ${a.drivers.map((d) => `
      <div class="factor">
        <span class="fl">${esc(d.name)}</span>
        <span class="ft"><i style="width:${Math.round((Math.abs(d.weight) / max) * 100)}%;background:${d.weight >= 0 ? 'var(--up)' : 'var(--down)'}"></i></span>
        <span class="fv">${d.weight >= 0 ? '+' : ''}${(d.weight * 100).toFixed(1)}</span>
      </div>`).join('')}
  </div>
  <p class="panel-meta" style="margin-top:var(--space-4);color:var(--text-faint);font-size:var(--text-xs)">
    Positive effects push the forecast up, negative pull it down. Ridge and boosted coefficients are combined.
  </p>`;
}

function backtestStatsHtml(a) {
  if (!a) return skeletonBlock(2);
  const b = a.backtest;
  return `<dl class="stat-grid" style="grid-template-columns:repeat(2,1fr);border:1px solid var(--divider);border-radius:var(--radius-md);overflow:hidden">
    <div class="stat"><dt>Strategy</dt><dd class="${pctClass(b.totalReturn)}">${fmtPct(b.totalReturn * 100, 1)}</dd></div>
    <div class="stat"><dt>Buy &amp; hold</dt><dd class="${pctClass(b.benchReturn)}">${fmtPct(b.benchReturn * 100, 1)}</dd></div>
    <div class="stat"><dt>Sharpe (ann.)</dt><dd>${b.sharpe.toFixed(2)}</dd></div>
    <div class="stat"><dt>Hit rate</dt><dd>${(b.hitRate * 100).toFixed(0)}%</dd></div>
    <div class="stat"><dt>Max drawdown</dt><dd class="down">${fmtPct(b.maxDrawdown * 100, 1)}</dd></div>
    <div class="stat"><dt>Periods</dt><dd>${b.periods}</dd></div>
  </dl>`;
}

/* ------------------------------------------------------------------ */
/* Views — Stock detail                                               */
/* ------------------------------------------------------------------ */

function tradeButtonsHtml(symbol) {
  if (!state.cloud?.signedIn || !cloud.tradingConnections().some((c) => c.status === 'connected')) {
    return `<a class="btn btn-sm" href="#/settings" title="Connect a broker with trading access">Trade</a>`;
  }
  return `<button class="btn btn-sm btn-primary stock-buy" type="button" data-trade="${esc(symbol)}" data-side="buy">Buy</button><button class="btn btn-sm stock-sell" type="button" data-trade="${esc(symbol)}" data-side="sell">Sell</button>`;
}

function viewStock() {
  const symbol = state.route.param;
  const s = stock(symbol);
  if (!s) {
    return `<div class="empty">
      <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M16.5 16.5L21 21"/></svg>
      <h3>${esc(symbol)} is not in the scored universe</h3>
      <p>Finanx covers ${state.index?.stocks.length || 0} US equities and keeps widening coverage. Search for a ticker or company to find it.</p>
      <button class="btn btn-primary" type="button" data-open-search>Search stocks</button>
    </div>`;
  }
  const f = state.fundamentals[symbol] || {};
  const a = analysis(symbol);

  return `
  <div class="view">
    <div class="stock-head">
      <div class="stock-id">
        <div style="min-width:0">
          <h1>${esc(s.name)}</h1>
          <div class="meta">
            <span class="sym">${esc(symbol)}</span>
            <span class="chip">${esc(s.sector || '—')}</span>
            ${s.industry || f.industry ? `<span class="chip">${esc(f.industry || s.industry)}</span>` : ''}
          </div>
        </div>
      </div>
      <div class="stock-price">
        <p class="px">$${fmtPrice(s.price)}</p>
        <p class="sub">${deltaEl(s.changePct)} <span>${fmtSigned(s.change)} today</span></p>
        <div style="margin-top:var(--space-3);display:flex;gap:var(--space-2);justify-content:inherit;flex-wrap:wrap">
          ${tradeButtonsHtml(symbol)}
          ${starButton(symbol)}
          <a class="btn btn-sm" href="https://finance.yahoo.com/quote/${encodeURIComponent(symbol)}" target="_blank" rel="noopener noreferrer">Yahoo ↗</a>
        </div>
      </div>
    </div>

    <section class="panel" style="margin-bottom:var(--space-5)">
      <div class="panel-head">
        <h2>Price action</h2>
        <div class="view-actions">
          <button class="btn btn-sm" id="ma-toggle" aria-pressed="true">Moving averages</button>
          <div class="segmented" role="group" aria-label="Chart range">
            ${['1M', '3M', '6M', '1Y', '2Y', 'Max'].map((r) => `<button data-range="${r}" aria-pressed="${state.range === r}">${r}</button>`).join('')}
          </div>
        </div>
      </div>
      <div class="chart-wrap" id="stock-chart" style="min-height:310px"></div>
      <div class="chart-legend">
        <span style="color:var(--text)"><i class="legend-dash" style="background:currentColor"></i> Close</span>
        <span style="color:var(--blue)"><i class="legend-dash" style="background:currentColor"></i> SMA 50</span>
        <span style="color:var(--violet)"><i class="legend-dash" style="background:currentColor"></i> SMA 200</span>
        <span style="color:var(--text-faint)">Volume bars</span>
      </div>
    </section>

    <div class="layout-split" style="margin-bottom:var(--space-5)">
      <div class="stack">
        <section class="panel">
          <div class="panel-head"><h2>90-day forecast</h2><span class="panel-meta">${a ? `confidence ${Math.round(a.confidence)}%` : 'computing'}</span></div>
          <div class="chart-wrap" id="stock-forecast" style="min-height:250px"></div>
          <div class="panel-body" id="stock-horizons" style="padding-top:var(--space-3)">${horizonSkeleton()}</div>
        </section>

        <section class="panel">
          <div class="panel-head"><h2>Company profile</h2><span class="panel-meta">${esc(f.country || '—')}</span></div>
          <div class="panel-body">
            <p class="prose">${esc(f.longBusinessSummary || 'No profile available for this listing yet.')}</p>
            <div style="display:flex;gap:var(--space-3);flex-wrap:wrap;margin-top:var(--space-4)">
              ${f.website ? `<a class="btn btn-sm" href="${esc(f.website)}" target="_blank" rel="noopener noreferrer">Company site ↗</a>` : ''}
              ${f.fullTimeEmployees ? `<span class="chip">${fmtCompact(f.fullTimeEmployees)} employees</span>` : ''}
              ${f.industry ? `<span class="chip">${esc(f.industry)}</span>` : ''}
            </div>
          </div>
        </section>
      </div>

      <div class="stack">
        <section class="panel" aria-labelledby="signal-title">
          <div class="panel-head"><h2 id="signal-title">Model verdict</h2><span class="panel-meta">${a ? esc(signalLabel(a.signal)) : 'computing'}</span></div>
          <div class="panel-body" id="stock-signal">${signalPanelHtml(a)}</div>
        </section>
        <section class="panel">
          <div class="panel-head"><h2>Key statistics</h2><span class="panel-meta">yfinance</span></div>
          <dl class="stat-grid">${statsHtml(s, f, a)}</dl>
        </section>
      </div>
    </div>

    <div class="layout-split-even" style="margin-bottom:var(--space-5)">
      <section class="panel">
        <div class="panel-head"><h2>Walk-forward backtest</h2><span class="panel-meta">holdout period</span></div>
        <div class="chart-wrap" id="stock-backtest" style="min-height:200px"></div>
        <div class="panel-body" id="stock-backtest-stats" style="padding-top:0">${skeletonBlock(2)}</div>
      </section>
      <section class="panel">
        <div class="panel-head"><h2>Ensemble weights</h2><span class="panel-meta">by out-of-sample IC</span></div>
        <div class="panel-body" id="stock-models">${skeletonBlock(3)}</div>
      </section>
    </div>

    <section class="panel" style="margin-bottom:var(--space-5)">
      <div class="panel-head"><h2>Signal drivers</h2><span class="panel-meta">largest feature effects</span></div>
      <div class="panel-body" id="stock-drivers">${skeletonBlock(3)}</div>
    </section>

    <section class="panel" style="margin-bottom:var(--space-5)">
      <div class="panel-head"><h2>Technicals &amp; risk</h2><span class="panel-meta">price-derived</span></div>
      <dl class="stat-grid">${technicalStatsHtml(s, a)}</dl>
    </section>

    <section class="panel">
      <div class="panel-head"><h2>Peers in ${esc(s.sector || 'sector')}</h2><span class="panel-meta">model scored</span></div>
      <div class="panel-body"><div class="watch-grid">${peersHtml(symbol, s.sector)}</div></div>
    </section>

    <div class="disclaimer">${esc(symbol)} figures are end-of-day closes from the latest yfinance snapshot. Forecasts are statistical projections with wide uncertainty; treat the confidence cone as the honest range.</div>
  </div>`;
}

function fmtSigned(n, digits = 2) {
  if (!Number.isFinite(n)) return '—';
  return `${n > 0 ? '+' : ''}${n.toFixed(digits)}`;
}

function signalPanelHtml(a) {
  if (!a) return `<div class="skel skel-line" style="width:60%"></div><div class="skel skel-line" style="width:90%"></div>`;
  return `<div class="signal-hero">
    <div class="gauge">
      ${gaugeSvg(a.score)}
      <div class="gauge-val"><div><strong>${Math.round(a.score)}</strong><span>score</span></div></div>
    </div>
    <div style="min-width:0;width:100%">
      <div style="display:flex;gap:var(--space-2);align-items:center;flex-wrap:wrap;margin-bottom:var(--space-3)">
        ${signalBadge(a.signal)}
        <span class="chip">${Math.round(a.confidence)}% confidence</span>
      </div>
      <div class="factor-list">
        ${factorRow('Expected 30d', a.exp21, 0.12)}
        ${factorRow('Signal strength', Math.tanh(a.z), 1)}
        ${factorRow('Trend', a.trend, 0.2)}
        <div class="factor"><span class="fl">Valuation</span><span class="ft"><i style="width:${Math.round(Math.abs(a.valuationAdj) / 3.5 * 100)}%;background:${a.valuationAdj >= 0 ? 'var(--up)' : 'var(--down)'}"></i></span><span class="fv">${a.valuationAdj >= 0 ? '+' : ''}${a.valuationAdj.toFixed(1)}</span></div>
      </div>
    </div>
  </div>`;
}

function factorRow(label, value, scale) {
  const pct = Math.max(4, Math.min(100, (Math.abs(value) / scale) * 100));
  return `<div class="factor">
    <span class="fl">${esc(label)}</span>
    <span class="ft"><i style="width:${pct}%;background:${value >= 0 ? 'var(--up)' : 'var(--down)'}"></i></span>
    <span class="fv">${label === 'Expected 30d' ? fmtPct(value * 100, 1) : value.toFixed(2)}</span>
  </div>`;
}

function statsHtml(s, f, a) {
  const rows = [
    ['Market cap', f.marketCap ? fmtCompact(f.marketCap, true) : '—'],
    ['Enterprise value', f.enterpriseValue ? fmtCompact(f.enterpriseValue, true) : '—'],
    ['Revenue (ttm)', f.totalRevenue ? fmtCompact(f.totalRevenue, true) : '—'],
    ['Revenue growth', Number.isFinite(f.revenueGrowth) ? fmtPct(f.revenueGrowth * 100, 1) : '—'],
    ['Trailing P/E', Number.isFinite(f.trailingPE) ? f.trailingPE.toFixed(1) : '—'],
    ['Forward P/E', Number.isFinite(f.forwardPE) ? f.forwardPE.toFixed(1) : '—'],
    ['Price / book', Number.isFinite(f.priceToBook) ? f.priceToBook.toFixed(2) : '—'],
    ['Price / sales', Number.isFinite(f.priceToSalesTrailing12Months) ? f.priceToSalesTrailing12Months.toFixed(2) : '—'],
    ['EV / EBITDA', Number.isFinite(f.enterpriseToEbitda) ? f.enterpriseToEbitda.toFixed(1) : '—'],
    ['Profit margin', Number.isFinite(f.profitMargins) ? fmtPct(f.profitMargins * 100, 1) : '—'],
    ['Operating margin', Number.isFinite(f.operatingMargins) ? fmtPct(f.operatingMargins * 100, 1) : '—'],
    ['Return on equity', Number.isFinite(f.returnOnEquity) ? fmtPct(f.returnOnEquity * 100, 1) : '—'],
    ['EPS (ttm)', Number.isFinite(f.trailingEps) ? `$${f.trailingEps.toFixed(2)}` : '—'],
    ['Forward EPS', Number.isFinite(f.forwardEps) ? `$${f.forwardEps.toFixed(2)}` : '—'],
    ['Dividend yield', Number.isFinite(f.dividendYield) ? `${f.dividendYield.toFixed(2)}%` : '—'],
    ['Beta (5y)', Number.isFinite(f.beta) ? f.beta.toFixed(2) : '—'],
    ['52w high', `$${fmtPrice(s.high52)}`],
    ['52w low', `$${fmtPrice(s.low52)}`],
    ['Avg volume', s.avgVolume ? fmtCompact(s.avgVolume) : '—'],
    ['Shares out.', f.sharesOutstanding ? fmtCompact(f.sharesOutstanding) : '—'],
    ['Analyst target', Number.isFinite(f.targetMeanPrice) ? `$${fmtPrice(f.targetMeanPrice)}` : '—'],
    ['Analyst rating', f.recommendationKey ? esc(f.recommendationKey.replace(/_/g, ' ')) : '—'],
    ['Institutional', Number.isFinite(f.heldPercentInstitutions) ? fmtPct(f.heldPercentInstitutions * 100, 1) : '—'],
    ['Debt / equity', Number.isFinite(f.debtToEquity) ? f.debtToEquity.toFixed(1) : '—'],
  ];
  return rows.map(([k, v]) => `<div class="stat"><dt>${k}</dt><dd>${v}</dd></div>`).join('');
}

function technicalStatsHtml(s, a) {
  const rows = [
    ['Day range', `$${fmtPrice(s.dayLow)} – $${fmtPrice(s.dayHigh)}`],
    ['Open', `$${fmtPrice(s.open)}`],
    ['Prev close', `$${fmtPrice(s.prevClose)}`],
    ['Volume', s.volume ? fmtCompact(s.volume) : '—'],
    ['1 week', Number.isFinite(s.ret1w) ? fmtPct(s.ret1w, 1) : '—'],
    ['1 month', Number.isFinite(s.ret1m) ? fmtPct(s.ret1m, 1) : '—'],
    ['3 months', Number.isFinite(s.ret3m) ? fmtPct(s.ret3m, 1) : '—'],
    ['6 months', Number.isFinite(s.ret6m) ? fmtPct(s.ret6m, 1) : '—'],
    ['1 year', Number.isFinite(s.ret1y) ? fmtPct(s.ret1y, 1) : '—'],
    ['RSI (14)', a ? a.indicators.rsi.toFixed(0) : '—'],
    ['SMA 20', a && Number.isFinite(a.indicators.sma20) ? `$${fmtPrice(a.indicators.sma20)}` : '—'],
    ['SMA 50', a && Number.isFinite(a.indicators.sma50) ? `$${fmtPrice(a.indicators.sma50)}` : '—'],
    ['SMA 200', a && Number.isFinite(a.indicators.sma200) ? `$${fmtPrice(a.indicators.sma200)}` : '—'],
    ['MACD hist.', a ? a.indicators.macd.toFixed(2) : '—'],
    ['ATR %', a ? `${(a.indicators.atrPct * 100).toFixed(2)}%` : '—'],
    ['Volatility (ann.)', a ? `${(a.indicators.volatility * 100).toFixed(1)}%` : '—'],
    ['Bollinger %B', a ? a.indicators.bb.toFixed(2) : '—'],
    ['52w position', a ? `${Math.round(a.indicators.high52 ? ((s.price - a.indicators.low52) / (a.indicators.high52 - a.indicators.low52)) * 100 : 0)}%` : '—'],
  ];
  return rows.map(([k, v]) => `<div class="stat"><dt>${k}</dt><dd>${v}</dd></div>`).join('');
}

function peersHtml(symbol, sector) {
  const peers = state.index.stocks.filter((s) => s.sector === sector && s.symbol !== symbol).slice(0, 3);
  if (!peers.length) return '<p class="panel-meta">No peers in the universe.</p>';
  return peers.map((p) => {
    const a = analysis(p.symbol);
    return `<a class="watch-card" href="#/stock/${esc(p.symbol)}" style="padding:var(--space-3)">
      <div class="top">
        <div><div class="sym">${esc(p.symbol)}</div><div class="nm">${esc(p.name)}</div></div>
        ${signalBadge(a ? a.signal : 'scan')}
      </div>
      <div class="foot" style="margin-top:var(--space-2)">
        <span class="mono" style="font-size:var(--text-sm)">$${fmtPrice(p.price)}</span>
        <span class="${pctClass(p.changePct)} mono" style="font-size:var(--text-xs)">${fmtPct(p.changePct)}</span>
      </div>
    </a>`;
  }).join('');
}

/* ------------------------------------------------------------------ */
/* Views — Portfolio (broker-backed)                                  */
/* ------------------------------------------------------------------ */

function portfolioPositionRows(connectionId) {
  const rows = cloud.positionsFor(connectionId);
  const canTrade = (state.cloud?.connections || []).some((c) => c.id === connectionId && c.status === 'connected' && (c.scopes || []).includes('trade'));
  if (!rows.length) return '<tr><td colspan="7"><div class="table-empty">No open positions reported by this broker yet.</div></td></tr>';
  return rows.map((p) => {
    const s = stock(p.symbol);
    const qty = Number(p.quantity);
    const price = Number.isFinite(Number(p.current_price)) ? Number(p.current_price) : (s?.price ?? null);
    const avg = Number.isFinite(Number(p.avg_price)) ? Number(p.avg_price) : null;
    const value = Number.isFinite(Number(p.market_value)) ? Number(p.market_value) : (price !== null ? price * qty : null);
    const pl = Number.isFinite(Number(p.unrealized_pl)) ? Number(p.unrealized_pl) : (price !== null && avg !== null ? (price - avg) * qty : null);
    const plPct = pl !== null && avg !== null && qty ? pl / Math.abs(avg * qty) : null;
    return `<tr>
      <td><a class="row-link" href="#/stock/${esc(p.symbol)}"><span class="cell-sym"><span class="t">${esc(p.symbol)}</span><span class="s">${esc(p.name || s?.name || '')}</span></span></a></td>
      <td class="mono" data-label="Shares">${Number.isFinite(qty) ? +qty.toFixed(4) : '—'}</td>
      <td class="mono" data-label="Avg cost">${avg !== null ? moneyOf(avg, p.currency) : '—'}</td>
      <td class="mono" data-label="Price">${price !== null ? moneyOf(price, p.currency) : '—'}</td>
      <td class="mono" data-label="Value">${value !== null ? moneyOf(value, p.currency) : '—'}</td>
      <td class="mono ${pl > 0 ? 'up' : pl < 0 ? 'down' : ''}" data-label="P / L">${pl !== null ? `${pl > 0 ? '+' : ''}${moneyOf(pl, p.currency)}` : '—'}${plPct !== null ? `<span class="flat"> ${fmtPct(plPct * 100, 1)}</span>` : ''}</td>
      <td class="pf-trade-cell">${canTrade ? `<span class="pf-trade"><button class="btn btn-sm pf-buy" type="button" data-trade="${esc(p.symbol)}" data-side="buy" data-connection="${esc(connectionId)}">Buy</button><button class="btn btn-sm pf-sell" type="button" data-trade="${esc(p.symbol)}" data-side="sell" data-connection="${esc(connectionId)}">Sell</button></span>` : ''}</td>
    </tr>`;
  }).join('');
}

const PIE_COLORS = ['#4f8cff', '#43d39e', '#f5b94a', '#b57cff', '#ff6b7e', '#3fd0d9', '#ff9e5e', '#9ab86a', '#8b93a7'];

function holdingValue(p) {
  const s = stock(p.symbol);
  const qty = Number(p.quantity);
  if (Number.isFinite(Number(p.market_value))) return Number(p.market_value);
  const price = Number.isFinite(Number(p.current_price)) ? Number(p.current_price) : s?.price;
  return Number.isFinite(price) && Number.isFinite(qty) ? price * qty : 0;
}

/** Donut of holdings (and cash) with a legend, built as plain SVG. */
function allocationHtml(slices, currency, total) {
  const size = 200;
  const r = 78;
  const c = 2 * Math.PI * r;
  let offset = 0;
  const arcs = slices.map((sl, i) => {
    const frac = total > 0 ? sl.value / total : 0;
    const len = Math.max(0, frac * c - (slices.length > 1 ? 2 : 0));
    const arc = `<circle class="pie-arc" cx="100" cy="100" r="${r}" fill="none" stroke="${PIE_COLORS[i % PIE_COLORS.length]}" stroke-width="26" stroke-dasharray="${len.toFixed(2)} ${(c - len).toFixed(2)}" stroke-dashoffset="${(-offset).toFixed(2)}" transform="rotate(-90 100 100)" data-i="${i}"><title>${esc(sl.label)} ${(frac * 100).toFixed(1)}%</title></circle>`;
    offset += frac * c;
    return arc;
  }).join('');
  return `<div class="alloc">
    <div class="pie" role="img" aria-label="Portfolio allocation">
      <svg viewBox="0 0 ${size} ${size}"><circle cx="100" cy="100" r="${r}" fill="none" stroke="var(--faint-2)" stroke-width="26" />${arcs}</svg>
      <div class="pie-center"><span>${slices.length} ${slices.length === 1 ? 'slice' : 'slices'}</span><strong>${moneyOf(total, currency)}</strong></div>
    </div>
    <ul class="pie-legend">${slices.map((sl, i) => `<li data-i="${i}">
      <i style="background:${PIE_COLORS[i % PIE_COLORS.length]}"></i>
      <span class="pl-name">${sl.href ? `<a class="ticker-link" href="${sl.href}">${esc(sl.label)}</a>` : esc(sl.label)}</span>
      <span class="pl-pct">${total > 0 ? ((sl.value / total) * 100).toFixed(1) : '0.0'}%</span>
      <span class="pl-val">${moneyOf(sl.value, currency)}</span>
    </li>`).join('')}</ul>
  </div>`;
}

function portfolioSlices(connections, currency) {
  const map = new Map();
  let cash = 0;
  for (const c of connections) {
    const a = accountOf(c);
    if (a.currency !== currency) continue;
    if ((c.scopes || []).includes('read_account') && Number.isFinite(a.cash) && a.cash > 0) cash += a.cash;
    for (const p of cloud.positionsFor(c.id)) {
      const v = holdingValue(p);
      if (v > 0) map.set(p.symbol, (map.get(p.symbol) || 0) + v);
    }
  }
  const rows = [...map.entries()].map(([symbol, value]) => ({ label: symbol, value, href: `#/stock/${encodeURIComponent(symbol)}` })).sort((x, y) => y.value - x.value);
  const top = rows.slice(0, 7);
  const rest = rows.slice(7).reduce((t, r) => t + r.value, 0);
  if (rest > 0) top.push({ label: `${rows.length - 7} others`, value: rest });
  if (cash > 0) top.push({ label: 'Cash', value: cash });
  return top;
}

function portfolioAccountHtml(connection) {
  const account = accountOf(connection);
  const def = brokerProviderDef(connection.provider);
  const positions = cloud.positionsFor(connection.id);
  const summary = connection.account_summary || {};
  const currency = account.currency;
  const canMoney = (connection.scopes || []).includes('read_account');
  const mode = connection.autotrade_mode || 'off';
  return `<section class="panel portfolio-account">
    <div class="panel-head">
      <h3>${esc(connection.label || def.label)}</h3>
      <span class="panel-meta">${esc(def.short)} · ${esc(connection.environment === 'paper' ? 'Paper' : 'Live')} · ${positions.length} ${positions.length === 1 ? 'position' : 'positions'}${(connection.scopes || []).includes('trade') ? ` · Engine ${esc(AUTOTRADE_MODES.find(([id]) => id === mode)?.[1] || 'Off')}` : ''}</span>
    </div>
    ${canMoney ? `<dl class="stat-grid portfolio-stats">
      <div class="stat"><dt>Account value</dt><dd>${moneyOf(account.equity, currency)}</dd></div>
      <div class="stat"><dt>Cash</dt><dd>${moneyOf(account.cash, currency)}</dd></div>
      <div class="stat"><dt>Buying power</dt><dd>${moneyOf(account.buyingPower, currency)}</dd></div>
      <div class="stat"><dt>Open profit / loss</dt><dd class="${account.unrealizedPl > 0 ? 'up' : account.unrealizedPl < 0 ? 'down' : ''}">${moneyOf(account.unrealizedPl, currency)}</dd></div>
    </dl>` : '<p class="muted-line" style="margin-top:var(--space-4)">Cash and account value are not shared with Finanx. Reconnect this broker with read access to money if you want them here.</p>'}
    <div class="table-wrap" style="margin-top:var(--space-4)">
      <table class="data-table data-table-compact portfolio-positions" aria-label="${esc(def.short)} positions">
        <thead><tr><th scope="col">Holding</th><th scope="col">Shares</th><th scope="col">Avg cost</th><th scope="col">Price</th><th scope="col">Value</th><th scope="col">P / L</th><th scope="col" class="pf-trade-head"><span class="sr-only">Trade</span></th></tr></thead>
        <tbody>${portfolioPositionRows(connection.id)}</tbody>
      </table>
    </div>
    <div class="portfolio-data">
      ${canMoney ? `<span>Account ${esc(String(summary.accountId || '—'))}</span><span>Currency ${esc(currency)}</span>` : ''}
      <span>${connection.last_synced_at ? `Synced ${esc(timeAgo(connection.last_synced_at))}` : 'Not synced yet'}</span>
      ${connection.last_error ? `<span class="down">${esc(connection.last_error)}</span>` : ''}
      <a class="text-link" href="#/settings">Manage connection</a>
    </div>
  </section>`;
}

function recentTradesHtml() {
  const rows = (state.cloud?.proposals || []).filter((p) => ['submitted', 'filled', 'failed', 'rejected'].includes(p.status)).slice(0, 8);
  if (!rows.length) return '<p class="muted-line">No trades yet. When the engine acts, each order is listed here.</p>';
  return `<ul class="trade-feed">${rows.map((p) => `<li>
    <span class="broker-pill" data-tone="${p.side === 'buy' ? 'up' : 'down'}">${esc(String(p.side).toUpperCase())}</span>
    <a class="ticker-link" href="#/stock/${esc(p.symbol)}">${esc(p.symbol)}</a>
    <span class="tf-qty">${esc(String(+Number(p.quantity).toFixed(4)))} shares</span>
    <span class="tf-status">${esc(p.status)}</span>
    <span class="tf-time">${esc(timeAgo(p.created_at))}</span>
  </li>`).join('')}</ul>`;
}

function viewPortfolio() {
  if (!state.cloud?.signedIn) {
    return `<div class="view portfolio-view"><h1>Portfolio</h1>${signedOutPanelHtml('Connect your brokerage to see your real portfolio.', 'Sign in, then connect Trading 212 or Alpaca with read access to stocks and shares bought.')}</div>`;
  }
  const connections = (state.cloud?.connections || []).filter((c) => c.status !== 'revoked' && (c.scopes || []).includes('read_portfolio'));
  if (!connections.length) {
    return `<div class="view portfolio-view"><h1>Portfolio</h1>
      <section class="panel"><div class="panel-head"><h3>No broker connected</h3></div><div class="panel-body">
        <p class="muted-line">Connect a trading platform with read access to stocks and shares bought. Portfolio then shows your actual holdings, cash, buying power and profit or loss, and suggested actions use those positions.</p>
        <div class="asst-actions"><a class="btn btn-primary btn-sm" href="#/settings">Connect a broker</a></div>
      </div></section>
    </div>`;
  }
  const latest = connections.reduce((max, c) => Math.max(max, c.last_synced_at ? new Date(c.last_synced_at).getTime() : 0), 0);
  const currency = accountOf(connections[0]).currency;
  const same = connections.filter((c) => accountOf(c).currency === currency);
  const equities = same.map((c) => accountOf(c).equity);
  const holdings = same.reduce((t, c) => t + cloud.positionsFor(c.id).reduce((u, p) => u + holdingValue(p), 0), 0);
  const total = equities.every(Number.isFinite) && equities.length ? equities.reduce((t, v) => t + v, 0) : holdings;
  const pl = same.reduce((t, c) => t + (accountOf(c).unrealizedPl || 0), 0);
  const dayPl = same.reduce((t, c) => t + (accountOf(c).dayPl || 0), 0);
  const hasDay = same.some((c) => Number.isFinite(accountOf(c).dayPl));
  const slices = portfolioSlices(connections, currency);
  const sliceTotal = slices.reduce((t, sl) => t + sl.value, 0);
  const engineOn = cloud.tradingConnections().some((c) => ['ask', 'full'].includes(c.autotrade_mode));
  return `<div class="view portfolio-view">
    <div class="pf-hero">
      <p class="pf-kicker">Account value</p>
      <h1 class="pf-total">${moneyOf(total, currency)}</h1>
      <div class="pf-sub">
        ${hasDay ? `<span class="${dayPl > 0 ? 'up' : dayPl < 0 ? 'down' : ''}">${dayPl > 0 ? '+' : ''}${moneyOf(dayPl, currency)} today</span>` : ''}
        <span class="${pl > 0 ? 'up' : pl < 0 ? 'down' : ''}">${pl > 0 ? '+' : ''}${moneyOf(pl, currency)} open P/L</span>
        <span>${state.cloud.positions.length} ${state.cloud.positions.length === 1 ? 'position' : 'positions'} · ${connections.length} ${connections.length === 1 ? 'account' : 'accounts'}</span>
        ${engineOn ? '<span class="pf-engine">Engine running</span>' : ''}
      </div>
      <div class="pf-actions">
        <button class="btn btn-sm" type="button" id="portfolio-refresh">Refresh</button>
        ${latest ? `<span class="panel-meta">Synced ${esc(timeAgo(new Date(latest).toISOString()))}</span>` : ''}
      </div>
    </div>
    <hr class="div" />
    ${sectionHtml('allocation', { title: 'Allocation' }, slices.length ? allocationHtml(slices, currency, sliceTotal) : '<p class="muted-line">Nothing to chart yet. Allocation appears once the broker reports holdings.</p>')}
    <hr class="div" />
    ${sectionHtml('holdings', { title: 'Holdings' }, connections.map(portfolioAccountHtml).join(''))}
    <hr class="div" />
    ${sectionHtml('activity', { title: 'Engine activity' }, `<div id="engine-status">${engineStatusHtml()}</div><div id="trade-feed">${recentTradesHtml()}</div>`)}
    <p class="fine-print">Values come from the broker and its cached snapshot, which may lag the live market. Nothing here is investment advice.</p>
  </div>`;
}

function mountPortfolio() {
  $('#portfolio-refresh')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.textContent = 'Syncing…';
    try {
      await cloud.syncAllBrokers();
      toast('Broker portfolio refreshed');
      render();
    } catch (error) {
      toast(String(error.message || error).slice(0, 140), 'down');
      btn.disabled = false;
      btn.textContent = 'Refresh';
    }
  });
  if (!state.cloud?.signedIn) return;
  const connections = (state.cloud?.connections || []).filter((c) => c.status !== 'revoked' && (c.scopes || []).includes('read_portfolio'));
  const oldest = connections.reduce((min, c) => Math.min(min, c.last_synced_at ? new Date(c.last_synced_at).getTime() : 0), Number.POSITIVE_INFINITY);
  if (connections.length && Date.now() - oldest > 30 * 60 * 1000) {
    cloud.syncAllBrokers().then(() => {
      if (state.route.name === 'portfolio') render();
    }).catch(() => {});
  }
}

/* ------------------------------------------------------------------ */
/* Views — Watchlist                                                  */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* Views — Method                                                     */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* Views — Settings                                                   */
/* ------------------------------------------------------------------ */

function fmtBytes(n) {
  if (!Number.isFinite(n) || n <= 0) return '—';
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function fmtSpan(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '—';
  const mins = Math.max(1, Math.round(ms / 60000));
  if (mins < 60) return `${mins} min`;
  const hours = Math.floor(mins / 60);
  const rest = mins % 60;
  return rest ? `${hours}h ${rest}m` : `${hours}h`;
}

function clockOf(ms) {
  try {
    return new Date(ms).toLocaleString(undefined, { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
  } catch {
    return new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
  }
}


/* ------------------------------------------------------------------ */
/* Settings — account                                                 */
/* ------------------------------------------------------------------ */

function accountPanelHtml() {
  const snap = state.cloud || { configured: false, ready: false, signedIn: false };
  if (!snap.configured) {
    return `<section class="panel">
      <div class="panel-head"><h3>Cloud account</h3><span class="panel-meta">Not configured</span></div>
      <div class="panel-body">
        <p class="muted-line">Add the Supabase project URL and publishable key to enable accounts, cross-device sync and broker connections.</p>
      </div>
    </section>`;
  }
  if (!snap.ready) {
    return `<section class="panel"><div class="panel-body"><div class="skel skel-line" style="width:45%"></div><div class="skel skel-line" style="width:70%;margin-top:var(--space-3)"></div></div></section>`;
  }
  if (!snap.signedIn) {
    const signup = state.authMode === 'signup';
    return `<section class="panel">
      <div class="panel-head"><h3>Your Finanx account</h3><span class="panel-meta">Email and password</span></div>
      <div class="panel-body asst-form">
        <div class="segmented" role="group" aria-label="Account action">
          <button type="button" data-auth-tab="signin" aria-pressed="${!signup}">Sign in</button>
          <button type="button" data-auth-tab="signup" aria-pressed="${signup}">Create account</button>
        </div>
        <form id="auth-form" class="asst-form" novalidate>
          <label class="field"><span>Email</span><input class="input" id="auth-email" name="email" type="email" autocomplete="email" spellcheck="false" required /></label>
          <label class="field"><span>Password</span><input class="input" id="auth-password" name="password" type="password" autocomplete="${signup ? 'new-password' : 'current-password'}" minlength="6" required /></label>
          ${signup ? `<label class="field"><span>Username (optional)</span><input class="input" id="auth-username" name="username" type="text" autocomplete="username" spellcheck="false" placeholder="lowercase, 3–24 characters" /></label>` : ''}
          <div class="asst-actions">
            <button class="btn btn-primary btn-sm" id="auth-submit" type="submit">${signup ? 'Create account' : 'Sign in'}</button>
            ${signup ? '' : '<button class="btn btn-sm" id="auth-forgot" type="button">Forgot password</button>'}
            <span class="asst-test-result" id="auth-status" role="status" aria-live="polite"></span>
          </div>
        </form>
        <p class="fine-print">Your watchlist, appearance and assistant preferences sync across devices. Trading keys are stored separately and encrypted.</p>
      </div>
    </section>`;
  }
  if (snap.recovering) {
    return `<section class="panel">
      <div class="panel-head"><h3>Set a new password</h3><span class="panel-meta">Secure reset link</span></div>
      <div class="panel-body asst-form">
        <form id="recovery-form" class="asst-form" novalidate>
          <label class="field"><span>New password</span><input class="input" id="recovery-password" type="password" autocomplete="new-password" minlength="6" required /></label>
          <label class="field"><span>Confirm new password</span><input class="input" id="recovery-confirm" type="password" autocomplete="new-password" minlength="6" required /></label>
          <div class="asst-actions">
            <button class="btn btn-primary btn-sm" id="recovery-submit" type="submit">Update password</button>
            <button class="btn btn-sm" id="recovery-cancel" type="button">Cancel</button>
            <span class="asst-test-result" id="recovery-status" role="status" aria-live="polite"></span>
          </div>
        </form>
      </div>
    </section>`;
  }
  const profile = snap.profile || {};
  const name = profile.display_name || profile.username || snap.user?.email || 'Investor';
  const initials = String(name).trim().split(/\s+/).slice(0, 2).map((part) => part[0] || '').join('').toUpperCase();
  const last = snap.lastSync ? timeAgo(new Date(snap.lastSync).toISOString()) : 'just now';
  const cloudCache = snap.preferences?.cloudCache !== false;
  const restoreRoute = snap.preferences?.restoreRoute !== false;
  return `<section class="panel">
    <div class="panel-head"><h3>${esc(profile.username || 'Your account')}</h3><span class="panel-meta">Synced ${esc(last)}</span></div>
    <div class="panel-body asst-form">
      <div class="account-identity">
        <span class="account-avatar" aria-hidden="true">${esc(initials || 'F')}</span>
        <div>
          <strong>${esc(profile.display_name || profile.username || 'Finanx investor')}</strong>
          <p class="muted-line">${esc(snap.user?.email || '')}</p>
        </div>
      </div>
      <div class="field-row">
        <label class="field"><span>Username</span><input class="input" id="profile-username" type="text" spellcheck="false" autocomplete="username" value="${esc(profile.username || '')}" placeholder="3–24 characters" /></label>
        <label class="field"><span>Display name</span><input class="input" id="profile-name" type="text" autocomplete="name" value="${esc(profile.display_name || '')}" placeholder="Optional" /></label>
      </div>
      <div class="asst-actions">
        <button class="btn btn-sm btn-primary" id="profile-save" type="button">Save profile</button>
        <button class="btn btn-sm" id="cloud-sync-now" type="button">Sync now</button>
        <button class="btn btn-sm" id="cloud-signout" type="button">Sign out</button>
        <span class="asst-test-result" id="profile-status" role="status" aria-live="polite"></span>
      </div>
      <div class="cloud-toggles">
        <label class="toggle-row"><span class="toggle-copy"><strong>Cloud cache for offline use</strong></span><input class="switch" type="checkbox" data-cloud-pref="cloudCache" ${cloudCache ? 'checked' : ''} role="switch" /></label>
        <label class="toggle-row"><span class="toggle-copy"><strong>Restore last page on a new device</strong></span><input class="switch" type="checkbox" data-cloud-pref="restoreRoute" ${restoreRoute ? 'checked' : ''} role="switch" /></label>
      </div>
      <p class="fine-print">Cloud cache holds up to 80 recent forecasts for your watchlist, capped at 200 KB. The full market universe stays on-device so the free plan is not used for bulk storage.</p>
    </div>
  </section>`;
}

function refreshAccountPanel() {
  const root = $('#account-panel');
  if (!root) return;
  root.innerHTML = accountPanelHtml();
  mountAccountPanel();
}

function mountAccountPanel() {
  const root = $('#account-panel');
  if (!root) return;
  root.querySelectorAll('[data-auth-tab]').forEach((btn) => btn.addEventListener('click', () => {
    state.authMode = btn.dataset.authTab === 'signup' ? 'signup' : 'signin';
    refreshAccountPanel();
  }));

  const recovery = $('#recovery-form');
  recovery?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const password = String($('#recovery-password')?.value || '');
    const confirm = String($('#recovery-confirm')?.value || '');
    const status = $('#recovery-status');
    const submit = $('#recovery-submit');
    if (password.length < 6) { if (status) { status.dataset.tone = 'down'; status.textContent = 'Use at least six characters.'; } return; }
    if (password !== confirm) { if (status) { status.dataset.tone = 'down'; status.textContent = 'The passwords do not match.'; } return; }
    if (submit) submit.disabled = true;
    if (status) { status.dataset.tone = ''; status.textContent = 'Updating password…'; }
    try {
      await cloud.updatePassword(password);
      toast('Password updated');
      refreshAccountPanel();
    } catch (error) {
      if (status) { status.dataset.tone = 'down'; status.textContent = String(error.message || error).slice(0, 180); }
      if (submit) submit.disabled = false;
    }
  });
  $('#recovery-cancel')?.addEventListener('click', () => {
    cloud.cancelRecovery();
    refreshAccountPanel();
  });

  const form = $('#auth-form');
  form?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const email = String($('#auth-email')?.value || '').trim();
    const password = String($('#auth-password')?.value || '');
    const username = String($('#auth-username')?.value || '').trim().toLowerCase();
    const status = $('#auth-status');
    const submit = $('#auth-submit');
    if (!email || !password) { if (status) status.textContent = 'Enter your email and password.'; return; }
    if (password.length < 6) { if (status) status.textContent = 'Use at least six characters.'; return; }
    if (username && !/^[a-z0-9_]{3,24}$/.test(username)) { if (status) status.textContent = 'Usernames use 3–24 lowercase letters, numbers or underscores.'; return; }
    if (submit) submit.disabled = true;
    if (status) { status.dataset.tone = ''; status.textContent = state.authMode === 'signup' ? 'Creating your account…' : 'Signing in…'; }
    try {
      if (state.authMode === 'signup') {
        const result = await cloud.signUp(email, password, username);
        if (result.needsConfirmation) {
          if (status) status.textContent = 'Check your email to confirm the account, then sign in here.';
          toast('Confirmation email sent');
        } else {
          toast('Account created');
        }
      } else {
        await cloud.signIn(email, password);
        toast('Signed in');
      }
    } catch (error) {
      if (status) { status.dataset.tone = 'down'; status.textContent = String(error.message || error).slice(0, 180); }
    } finally {
      if (submit) submit.disabled = false;
    }
  });

  $('#auth-forgot')?.addEventListener('click', async () => {
    const email = String($('#auth-email')?.value || '').trim();
    const status = $('#auth-status');
    if (!email) { if (status) status.textContent = 'Enter your email first.'; return; }
    if (status) status.textContent = 'Sending reset email…';
    try {
      await cloud.sendPasswordReset(email);
      if (status) status.textContent = 'Reset email sent. Check your inbox.';
    } catch (error) {
      if (status) { status.dataset.tone = 'down'; status.textContent = String(error.message || error).slice(0, 180); }
    }
  });

  $('#profile-save')?.addEventListener('click', async () => {
    const username = String($('#profile-username')?.value || '').trim().toLowerCase();
    const displayName = String($('#profile-name')?.value || '').trim();
    const status = $('#profile-status');
    if (username && !/^[a-z0-9_]{3,24}$/.test(username)) {
      if (status) { status.dataset.tone = 'down'; status.textContent = 'Usernames use 3–24 lowercase letters, numbers or underscores.'; }
      return;
    }
    if (status) { status.dataset.tone = ''; status.textContent = 'Saving…'; }
    try {
      await cloud.updateProfile({ username: username || null, displayName });
      toast('Profile saved');
      if (status) status.textContent = 'Saved';
    } catch (error) {
      const message = /duplicate|unique/i.test(String(error.message)) ? 'That username is already taken.' : String(error.message || error);
      if (status) { status.dataset.tone = 'down'; status.textContent = message.slice(0, 180); }
    }
  });

  $('#cloud-sync-now')?.addEventListener('click', async () => {
    const status = $('#profile-status');
    if (status) { status.dataset.tone = ''; status.textContent = 'Syncing…'; }
    try {
      await cloud.syncAllBrokers();
      await cloud.refresh();
      toast('Cloud data refreshed');
      if (status) status.textContent = 'Up to date';
    } catch (error) {
      if (status) { status.dataset.tone = 'down'; status.textContent = String(error.message || error).slice(0, 180); }
    }
  });

  $('#cloud-signout')?.addEventListener('click', async () => {
    await cloud.signOut();
    toast('Signed out');
  });

  root.querySelectorAll('[data-cloud-pref]').forEach((input) => input.addEventListener('change', () => {
    cloud.savePreferences({ [input.dataset.cloudPref]: input.checked }).catch(() => {});
    if (input.dataset.cloudPref === 'cloudCache' && input.checked && state.cloud?.signedIn) {
      cloud.restorePack(writeForecast).catch(() => {});
    }
  }));
}

/* ------------------------------------------------------------------ */
/* Settings — brokers, permissions and autotrading                    */
/* ------------------------------------------------------------------ */

function moneyOf(value, currency = 'USD') {
  if (!Number.isFinite(Number(value))) return '—';
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency, maximumFractionDigits: 2 }).format(Number(value));
  } catch {
    return `$${fmtPrice(Number(value))}`;
  }
}

function riskFieldsHtml(risk) {
  const r = { ...DEFAULT_RISK, ...(risk || {}) };
  return `<div class="field-row risk-fields">
    <label class="field"><span>Max per order</span><input class="input num" data-risk-field="maxOrder" type="number" min="10" max="100000" step="10" value="${Number(r.maxOrder)}" /></label>
    <label class="field"><span>Max trades a day</span><input class="input num" data-risk-field="maxDailyTrades" type="number" min="1" max="20" step="1" value="${Number(r.maxDailyTrades)}" /></label>
    <label class="field"><span>Stop loss %</span><input class="input num" data-risk-field="stopLossPct" type="number" min="1" max="50" step="0.5" value="${Number(r.stopLossPct)}" /></label>
    <label class="field"><span>Min confidence</span><input class="input num" data-risk-field="minConfidence" type="number" min="0" max="100" step="1" value="${Number(r.minConfidence)}" /></label>
    <label class="field"><span>Min score</span><input class="input num" data-risk-field="minScore" type="number" min="0" max="100" step="1" value="${Number(r.minScore)}" /></label>
  </div>`;
}

function readRiskFields(root) {
  const out = { ...DEFAULT_RISK };
  root?.querySelectorAll('[data-risk-field]').forEach((input) => {
    const n = Number(input.value);
    if (Number.isFinite(n)) out[input.dataset.riskField] = n;
  });
  return out;
}

function brokerConnectionHtml(connection) {
  const def = brokerProviderDef(connection.provider);
  const account = accountOf(connection);
  const scopes = connection.scopes || [];
  const trade = scopes.includes('trade');
  const canMoney = scopes.includes('read_account');
  const mode = connection.autotrade_mode || 'off';
  const status = connection.status === 'error' ? 'Needs attention' : connection.status === 'revoked' ? 'Revoked' : 'Connected';
  return `<section class="panel broker-connection" data-connection="${esc(connection.id)}">
    <div class="panel-head">
      <h3>${esc(connection.label || def.label)}</h3>
      <span class="panel-meta">${esc(def.short)} · ${esc(connection.environment === 'paper' ? 'Paper' : 'Live')} · ${esc(status)}</span>
    </div>
    <div class="panel-body asst-form">
      <div class="broker-meta">
        <span class="broker-pill" data-tone="${connection.status === 'error' ? 'down' : 'up'}">${esc(status)}</span>
        ${scopes.map((scope) => `<span class="broker-pill">${esc(BROKER_SCOPES.find(([id]) => id === scope)?.[1] || scope)}</span>`).join('')}
      </div>
      ${canMoney ? `<div class="broker-money">
        <div><span>Account value</span><strong class="num">${moneyOf(account.equity, account.currency)}</strong></div>
        <div><span>Cash</span><strong class="num">${moneyOf(account.cash, account.currency)}</strong></div>
        <div><span>Buying power</span><strong class="num">${moneyOf(account.buyingPower, account.currency)}</strong></div>
        <div><span>Open P/L</span><strong class="num ${account.unrealizedPl > 0 ? 'up' : account.unrealizedPl < 0 ? 'down' : ''}">${moneyOf(account.unrealizedPl, account.currency)}</strong></div>
      </div>` : '<p class="muted-line">Cash and account value are not shared with Finanx under the permissions you chose.</p>'}
      ${trade ? `<div class="field"><span>Autotrading</span>
        <div class="segmented" role="group" aria-label="Autotrading mode">
          ${AUTOTRADE_MODES.map(([id, label]) => `<button type="button" data-auto-mode="${id}" data-for="${esc(connection.id)}" aria-pressed="${mode === id}">${esc(label)}</button>`).join('')}
        </div>
      </div>
      <p class="muted-line">${esc(AUTOTRADE_MODES.find(([id]) => id === mode)?.[2] || '')}</p>
      <div class="broker-risk"><div class="field"><span>Risk limits</span></div>${riskFieldsHtml(connection.risk)}</div>
      <div class="asst-actions">
        <button class="btn btn-sm btn-primary" type="button" data-save-risk="${esc(connection.id)}">Save limits</button>
        <button class="btn btn-sm" type="button" data-sync-broker="${esc(connection.id)}">Sync now</button>
        <button class="btn btn-sm" type="button" data-disconnect-broker="${esc(connection.id)}">Disconnect</button>
      </div>` : `<p class="muted-line">Reconnect with trading access to enable orders and autotrading. Read-only connections still power the Portfolio tab.</p>
      <div class="asst-actions">
        <button class="btn btn-sm" type="button" data-sync-broker="${esc(connection.id)}">Sync now</button>
        <button class="btn btn-sm" type="button" data-disconnect-broker="${esc(connection.id)}">Disconnect</button>
      </div>`}
      <p class="fine-print">${connection.last_synced_at ? `Last synced ${esc(timeAgo(connection.last_synced_at))}.` : 'Not synced yet.'} ${connection.last_error ? esc(connection.last_error) : ''}</p>
    </div>
  </section>`;
}

function brokerSettingsHtml() {
  const snap = state.cloud || { configured: false, signedIn: false };
  if (!snap.configured) {
    return `<section class="panel"><div class="panel-body"><p class="muted-line">Broker connections need the cloud account. Add the Supabase configuration first.</p></div></section>`;
  }
  if (!snap.signedIn) {
    return `<section class="panel"><div class="panel-head"><h3>Connect a broker</h3></div><div class="panel-body"><p class="muted-line">Sign in first. Broker credentials are encrypted server-side and are never stored in this browser.</p><div class="asst-actions"><a class="btn btn-sm btn-primary" href="#/settings">Sign in above</a></div></div></section>`;
  }
  const connections = snap.connections || [];
  return `<section class="panel">
    <div class="panel-head"><h3>Connect a trading platform</h3><span class="panel-meta">Permissions are yours to choose</span></div>
    <div class="panel-body">
      <div class="broker-providers">
        ${Object.values(BROKER_PROVIDERS).map((p) => {
          const existing = connections.filter((c) => c.provider === p.id);
          return `<div class="broker-provider">
            <div class="broker-provider-head"><strong>${esc(p.label)}</strong>${existing.length ? `<span class="broker-pill" data-tone="up">${existing.length} connected</span>` : ''}</div>
            <p>${esc(p.blurb)}</p>
            <div class="broker-provider-actions">
              <button class="btn btn-sm btn-primary" type="button" data-connect-broker="${esc(p.id)}">Connect</button>
              <a class="btn btn-sm" href="${esc(p.consoleUrl)}" target="_blank" rel="noopener noreferrer">Sign in</a>
              <a class="text-link" href="${esc(p.docsUrl)}" target="_blank" rel="noopener noreferrer">API docs</a>
            </div>
          </div>`;
        }).join('')}
      </div>
      <p class="fine-print">Read access powers Portfolio and makes suggested actions reflect the shares you actually own. Trading access is optional. Full automation is off unless you explicitly turn it on.</p>
    </div>
  </section>
  ${connections.map(brokerConnectionHtml).join('')}
  <section class="panel">
    <div class="panel-head"><h3>Trade approvals</h3><span class="panel-meta">${cloud.pendingProposals().length} waiting</span></div>
    <div class="panel-body"><div id="autotrade-queue">${approvalsHtml(false)}</div></div>
  </section>`;
}

function refreshBrokerPanel() {
  const root = $('#broker-settings');
  if (!root) return;
  root.innerHTML = brokerSettingsHtml();
  mountBrokerSettings();
}

function mountBrokerSettings() {
  const root = $('#broker-settings');
  if (!root) return;
  root.querySelectorAll('[data-connect-broker]').forEach((btn) => btn.addEventListener('click', () => openBrokerSheet(btn.dataset.connectBroker)));
  root.querySelectorAll('[data-sync-broker]').forEach((btn) => btn.addEventListener('click', async () => {
    btn.disabled = true;
    const original = btn.textContent;
    btn.textContent = 'Syncing…';
    try {
      await cloud.syncBroker(btn.dataset.syncBroker);
      toast('Broker data refreshed');
      refreshBrokerPanel();
    } catch (error) {
      toast(String(error.message || error).slice(0, 140), 'down');
    } finally {
      btn.disabled = false;
      btn.textContent = original;
    }
  }));
  root.querySelectorAll('[data-disconnect-broker]').forEach((btn) => btn.addEventListener('click', () => {
    const connection = (state.cloud?.connections || []).find((c) => c.id === btn.dataset.disconnectBroker);
    openConfirmSheet({
      title: `Disconnect ${connection?.label || 'broker'}?`,
      body: 'This removes the encrypted trading keys and cached positions from Finanx. Pending proposals for this broker are also removed. Your broker account is not changed.',
      confirmLabel: 'Disconnect',
      tone: 'down',
      onConfirm: async () => {
        await cloud.disconnectBroker(btn.dataset.disconnectBroker);
        toast('Broker disconnected');
        refreshBrokerPanel();
      },
    });
  }));
  root.querySelectorAll('[data-auto-mode]').forEach((btn) => btn.addEventListener('click', async () => {
    const connectionId = btn.dataset.for;
    const next = btn.dataset.autoMode;
    const connection = (state.cloud?.connections || []).find((c) => c.id === connectionId);
    if (!connection || connection.autotrade_mode === next) return;
    if (next === 'full') {
      openConfirmSheet({
        title: 'Turn on full automation?',
        body: 'Qualifying orders will be placed automatically, without a per-trade approval, within your order size, daily trade, stop-loss, confidence and score limits. The on-device risk engine must approve every automated order. You can switch this off at any time.',
        confirmLabel: 'Enable full automation',
        tone: 'down',
        onConfirm: async () => {
          await cloud.updateBrokerPreferences(connectionId, { autotradeMode: next, risk: connection.risk });
          toast('Full automation enabled');
          refreshBrokerPanel();
        },
      });
      return;
    }
    try {
      await cloud.updateBrokerPreferences(connectionId, { autotradeMode: next, risk: connection.risk });
      toast(next === 'ask' ? 'Autotrading will ask first' : 'Autotrading turned off');
      refreshBrokerPanel();
    } catch (error) {
      toast(String(error.message || error).slice(0, 140), 'down');
    }
  }));
  root.querySelectorAll('[data-save-risk]').forEach((btn) => btn.addEventListener('click', async () => {
    const card = btn.closest('[data-connection]');
    const connectionId = btn.dataset.saveRisk;
    const connection = (state.cloud?.connections || []).find((c) => c.id === connectionId);
    if (!connection || !card) return;
    btn.disabled = true;
    try {
      await cloud.updateBrokerPreferences(connectionId, { autotradeMode: connection.autotrade_mode, risk: readRiskFields(card) });
      toast('Risk limits saved');
      refreshBrokerPanel();
    } catch (error) {
      toast(String(error.message || error).slice(0, 140), 'down');
    } finally {
      btn.disabled = false;
    }
  }));
  mountApprovals();
}

function openBrokerSheet(providerId) {
  const provider = brokerProviderDef(providerId);
  document.querySelector('.sheet-backdrop')?.remove();
  const wrap = document.createElement('div');
  wrap.className = 'sheet-backdrop';
  wrap.innerHTML = `<form class="sheet sheet-wide" role="dialog" aria-modal="true" aria-label="Connect ${esc(provider.label)}" novalidate>
    <div class="sheet-head">
      <div><h3>Connect ${esc(provider.label)}</h3><p class="muted-line">${esc(provider.blurb)}</p></div>
    </div>
    <div class="field-row">
      <label class="field"><span>Account</span><select class="select" id="broker-env">${provider.environments.map(([id, label]) => `<option value="${id}">${esc(label)}</option>`).join('')}</select></label>
      <label class="field"><span>Label</span><input class="input" id="broker-label" type="text" maxlength="48" value="${esc(provider.label)}" /></label>
    </div>
    <label class="field"><span>${esc(provider.keyLabel)}</span><input class="input" id="broker-key" type="password" autocomplete="off" spellcheck="false" required /></label>
    <label class="field"><span>${esc(provider.secretLabel)}</span><input class="input" id="broker-secret" type="password" autocomplete="off" spellcheck="false" required /></label>
    <div class="broker-grant">
      <p class="field-label">Permissions</p>
      ${BROKER_SCOPES.map(([id, label, hint, required]) => `<label class="toggle-row broker-scope">
        <span class="toggle-copy"><strong>${esc(label)}</strong><small>${esc(hint)}</small></span>
        <input class="switch" type="checkbox" data-broker-scope="${id}" ${required ? 'checked disabled' : ''} role="switch" />
      </label>`).join('')}
    </div>
    <div id="broker-trade-fields" hidden>
      <div class="field"><span>Autotrading</span>
        <div class="segmented" role="group" aria-label="Autotrading mode">
          ${AUTOTRADE_MODES.map(([id, label]) => `<button type="button" data-sheet-mode="${id}" aria-pressed="${id === 'off'}">${esc(label)}</button>`).join('')}
        </div>
      </div>
      <p class="muted-line" id="sheet-mode-hint">${esc(AUTOTRADE_MODES[0][2])}</p>
      ${riskFieldsHtml(DEFAULT_RISK)}
      <label class="toggle-row broker-confirm-full" id="broker-confirm-full" hidden>
        <span class="toggle-copy"><strong>I understand full automation can place real orders</strong></span>
        <input class="switch" type="checkbox" id="broker-full-confirm" role="switch" />
      </label>
    </div>
    <p class="fine-print">Credentials are sent over TLS to the broker bridge, encrypted with AES-GCM and never returned to this browser. Revoke the key in ${esc(provider.short)} at any time.</p>
    <div class="sheet-actions">
      <a class="btn" href="${esc(provider.consoleUrl)}" target="_blank" rel="noopener noreferrer">Open ${esc(provider.short)}</a>
      <button class="btn" type="button" data-cancel>Cancel</button>
      <button class="btn btn-primary" type="submit">Connect</button>
    </div>
    <p class="asst-test-result" id="broker-status" role="status" aria-live="polite"></p>
  </form>`;
  document.body.appendChild(wrap);
  const form = wrap.querySelector('form');
  const close = () => wrap.remove();
  wrap.addEventListener('click', (e) => { if (e.target === wrap) close(); });
  form.querySelector('[data-cancel]').addEventListener('click', close);
  const tradeFields = form.querySelector('#broker-trade-fields');
  const fullConfirm = form.querySelector('#broker-confirm-full');
  let mode = 'off';
  const syncScopes = () => {
    const trade = form.querySelector('[data-broker-scope="trade"]')?.checked;
    tradeFields.hidden = !trade;
    if (!trade) mode = 'off';
    form.querySelectorAll('[data-sheet-mode]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.sheetMode === mode)));
    const hint = form.querySelector('#sheet-mode-hint');
    if (hint) hint.textContent = AUTOTRADE_MODES.find(([id]) => id === mode)?.[2] || '';
    if (fullConfirm) fullConfirm.hidden = mode !== 'full';
  };
  form.querySelectorAll('[data-broker-scope]').forEach((input) => input.addEventListener('change', syncScopes));
  form.querySelectorAll('[data-sheet-mode]').forEach((btn) => btn.addEventListener('click', () => {
    mode = btn.dataset.sheetMode;
    syncScopes();
  }));
  syncScopes();
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const status = form.querySelector('#broker-status');
    const submit = form.querySelector('[type="submit"]');
    const key = String(form.querySelector('#broker-key')?.value || '').trim();
    const secret = String(form.querySelector('#broker-secret')?.value || '').trim();
    const scopes = [...form.querySelectorAll('[data-broker-scope]')].filter((i) => i.checked).map((i) => i.dataset.brokerScope);
    if (!key || !secret) { status.dataset.tone = 'down'; status.textContent = 'Enter both credentials.'; return; }
    if (mode === 'full' && !form.querySelector('#broker-full-confirm')?.checked) {
      status.dataset.tone = 'down';
      status.textContent = 'Confirm that full automation can place real orders.';
      return;
    }
    submit.disabled = true;
    status.dataset.tone = '';
    status.textContent = 'Verifying with the broker…';
    try {
      await cloud.connectBroker({
        provider: providerId,
        environment: form.querySelector('#broker-env')?.value || 'live',
        label: String(form.querySelector('#broker-label')?.value || provider.label).trim(),
        key,
        secret,
        scopes,
        autotradeMode: scopes.includes('trade') ? mode : 'off',
        risk: readRiskFields(form),
      });
      close();
      toast(`${provider.short} connected`);
      refreshBrokerPanel();
    } catch (error) {
      status.dataset.tone = 'down';
      status.textContent = String(error.message || error).slice(0, 220);
    } finally {
      submit.disabled = false;
    }
  });
  setTimeout(() => form.querySelector('#broker-key')?.focus(), 40);
}

function openConfirmSheet({ title, body, confirmLabel = 'Confirm', tone = '', onConfirm }) {
  document.querySelector('.sheet-backdrop')?.remove();
  const wrap = document.createElement('div');
  wrap.className = 'sheet-backdrop';
  wrap.innerHTML = `<div class="sheet confirm-sheet" role="dialog" aria-modal="true" aria-label="${esc(title)}">
    <h3>${esc(title)}</h3>
    <p class="confirm-copy">${esc(body)}</p>
    <p class="asst-test-result" id="confirm-status" role="status" aria-live="polite"></p>
    <div class="sheet-actions">
      <button class="btn" type="button" data-cancel>Cancel</button>
      <button class="btn btn-primary" type="button" data-confirm ${tone === 'down' ? 'data-tone="down"' : ''}>${esc(confirmLabel)}</button>
    </div>
  </div>`;
  document.body.appendChild(wrap);
  const close = () => wrap.remove();
  wrap.addEventListener('click', (e) => { if (e.target === wrap) close(); });
  wrap.querySelector('[data-cancel]').addEventListener('click', close);
  wrap.querySelector('[data-confirm]').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const status = wrap.querySelector('#confirm-status');
    btn.disabled = true;
    status.dataset.tone = '';
    status.textContent = 'Working…';
    try {
      await onConfirm();
      close();
    } catch (error) {
      status.dataset.tone = 'down';
      status.textContent = String(error.message || error).slice(0, 220);
      btn.disabled = false;
    }
  });
}

/* ------------------------------------------------------------------ */
/* Trade approvals                                                    */
/* ------------------------------------------------------------------ */

function approvalsHtml(showHead = true) {
  const pending = cloud.pendingProposals();
  if (!pending.length) return '';
  return `<div class="approval-block">
    ${showHead ? `<div class="approval-block-head"><h4>Trade approvals</h4><span>${pending.length} waiting</span></div>` : ''}
    ${pending.map((p) => {
      const connection = (state.cloud?.connections || []).find((c) => c.id === p.connection_id);
      const review = p.ai_review;
      return `<article class="approval" data-proposal="${esc(p.id)}">
        <div class="approval-head">
          <a class="ticker-link" href="#/stock/${esc(p.symbol)}">${esc(p.symbol)}</a>
          <span class="broker-pill" data-tone="${p.side === 'buy' ? 'up' : 'down'}">${esc(p.side.toUpperCase())} ${esc(String(+p.quantity))}</span>
          <span class="approval-source">${esc(connection?.label || 'Broker')}</span>
        </div>
        <p class="approval-reason">${esc(p.rationale || '')}</p>
        <div class="approval-meta">
          ${Number.isFinite(Number(p.stop_price)) ? `<span>Stop $${fmtPrice(Number(p.stop_price))}</span>` : ''}
          <span>${esc(String(p.time_horizon || 21))}-day horizon</span>
          ${Number.isFinite(Number(p.confidence)) ? `<span>Confidence ${Math.round(Number(p.confidence))}%</span>` : ''}
          ${Number.isFinite(Number(p.score)) ? `<span>Score ${Math.round(Number(p.score))}</span>` : ''}
          ${p.sector ? `<span>${esc(p.sector)}</span>` : ''}
        </div>
        ${review?.decision ? `<p class="approval-review" data-tone="${review.decision === 'approve' ? 'up' : 'down'}">Risk engine ${review.decision === 'approve' ? 'approved' : 'rejected'}${review.reason ? ` · ${esc(review.reason)}` : ''}${Number.isFinite(Number(review.confidence)) ? ` · ${Math.round(Number(review.confidence))}%` : ''}</p>` : ''}
        <div class="approval-actions">
          <button class="btn btn-sm btn-primary" type="button" data-approve="${esc(p.id)}">Approve and place</button>
          <button class="btn btn-sm" type="button" data-reject="${esc(p.id)}">Dismiss</button>
          <a class="text-link" href="#/stock/${esc(p.symbol)}">Open ${esc(p.symbol)}</a>
        </div>
      </article>`;
    }).join('')}
  </div>`;
}

function refreshApprovals() {
  ['#approval-body', '#autotrade-queue'].forEach((selector) => {
    const el = $(selector);
    if (!el) return;
    const html = approvalsHtml();
    if (html) patch(el, html);
    else el.innerHTML = '';
  });
  mountApprovals();
}

function mountApprovals() {
  $$('[data-approve]').forEach((btn) => {
    if (btn.dataset.bound === '1') return;
    btn.dataset.bound = '1';
    btn.addEventListener('click', () => {
      const proposal = cloud.pendingProposals().find((p) => p.id === btn.dataset.approve);
      if (!proposal) return;
      shownApprovals.delete(proposal.id);
      showApprovalPopup(proposal);
    });
  });
  $$('[data-reject]').forEach((btn) => {
    if (btn.dataset.bound === '1') return;
    btn.dataset.bound = '1';
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        await cloud.deleteProposal(btn.dataset.reject);
        toast('Trade proposal dismissed');
        refreshApprovals();
      } catch (error) {
        toast(String(error.message || error).slice(0, 140), 'down');
        btn.disabled = false;
      }
    });
  });
}

function reviewTradePlan(plan) {
  const connection = (state.cloud?.connections || []).find((c) => c.id === plan.connection_id);
  const s = stock(plan.symbol);
  const positions = cloud.positionsFor(plan.connection_id).map((p) => ({ ...p, sector: p.sector || stock(p.symbol)?.sector || null }));
  return reviewTrade(plan, {
    stock: s,
    analysis: analysis(plan.symbol),
    connection,
    positions,
    tone: s ? newsTone(plan.symbol, s.name) : null,
    tradesToday: proposalsTodayFor(plan.connection_id),
  });
}

/* ------------------------------------------------------------------ */
/* Order ticket                                                       */
/* ------------------------------------------------------------------ */

const ORDER_TYPES = [
  ['market', 'Market', 'Fills at the next available price.'],
  ['limit', 'Limit', 'Fills only at your price or better.'],
  ['stop', 'Stop', 'Becomes a market order once the trigger price trades.'],
  ['stop_limit', 'Stop limit', 'Becomes a limit order once the trigger price trades.'],
];

/**
 * Full order ticket: side, shares, order type, prices, protective stop,
 * time in force and a final confirm that sends the order to the broker.
 */
function openTradeTicket({ symbol, side = 'buy', quantity = null, connectionId = null, orderType = 'market', limitPrice = null, source = 'manual' } = {}) {
  const s = stock(String(symbol || '').toUpperCase());
  if (!s) { toast('That ticker is not in the scored universe', 'down'); return; }
  if (!state.cloud?.signedIn) { toast('Sign in and connect a broker with trading access first'); location.hash = '#/settings'; return; }
  const connections = cloud.tradingConnections().filter((c) => c.status === 'connected');
  if (!connections.length) { toast('Connect a broker with trading access in Settings first'); location.hash = '#/settings'; return; }
  document.querySelector('.sheet-backdrop')?.remove();

  const form = {
    connectionId: connections.find((c) => c.id === connectionId)?.id || connections[0].id,
    side: side === 'sell' ? 'sell' : 'buy',
    quantity: quantity ? String(quantity) : '',
    orderType,
    limit: limitPrice ? String(limitPrice) : '',
    trigger: '',
    tif: 'day',
    stop: '',
    take: '',
  };
  const wrap = document.createElement('div');
  wrap.className = 'sheet-backdrop trade-popup';
  document.body.appendChild(wrap);
  const close = () => wrap.remove();
  wrap.addEventListener('click', (e) => { if (e.target === wrap) close(); });

  const conn = () => connections.find((c) => c.id === form.connectionId);
  const held = () => Number(brokerPositionFor(state.cloud?.positions || [], form.connectionId, s.symbol)?.quantity) || 0;
  const num = (v) => { const t = String(v ?? '').trim().replace(',', '.'); if (!t) return null; const n = Number(t); return Number.isFinite(n) ? n : null; };
  const limitOf = () => num(form.limit) ?? s.price;
  const refPrice = () => (form.orderType === 'limit' || form.orderType === 'stop_limit') ? limitOf()
    : form.orderType === 'stop' && num(form.trigger) ? num(form.trigger) : s.price;

  const problems = () => {
    const out = [];
    const q = num(form.quantity);
    const c = conn();
    const account = accountOf(c);
    if (String(form.quantity).trim() && q === null) out.push('Shares must be a number, decimals are fine.');
    else if (!q || q <= 0) out.push('Enter how many shares.');
    if (num(form.limit) !== null && !(num(form.limit) > 0)) out.push('Limit price must be above zero.');
    if ((form.orderType === 'stop' || form.orderType === 'stop_limit') && !(num(form.trigger) > 0)) out.push('Enter the stop trigger price.');
    if (form.side === 'sell' && q && q > held() + 1e-6) out.push(`You hold ${+held().toFixed(4)} shares.`);
    if (form.side === 'buy' && q && Number.isFinite(account.buyingPower) && q * refPrice() > account.buyingPower * 1.001 && account.currency === 'USD') out.push('That is more than your buying power.');
    if (form.side === 'buy' && num(form.stop) !== null && num(form.stop) >= refPrice()) out.push('Stop loss must be below the entry price.');
    if (form.side === 'buy' && num(form.take) !== null && num(form.take) <= refPrice()) out.push('Take profit must be above the entry price.');
    return out;
  };

  const paint = () => {
    const c = conn();
    const account = accountOf(c);
    const q = num(form.quantity) || 0;
    const value = q * refPrice();
    const type = ORDER_TYPES.find(([id]) => id === form.orderType);
    const issues = problems();
    const plan = q > 0 ? {
      connection_id: form.connectionId, symbol: s.symbol, side: form.side, quantity: q,
      stop_price: num(form.stop), forecast21: analysis(s.symbol)?.exp21 ?? null,
      confidence: analysis(s.symbol)?.confidence ?? null, score: analysis(s.symbol)?.score ?? null, sector: s.sector || null,
    } : null;
    const review = plan && !issues.length ? reviewTrade(plan, {
      stock: s, analysis: analysis(s.symbol), connection: c,
      positions: cloud.positionsFor(form.connectionId).map((p) => ({ ...p, sector: p.sector || stock(p.symbol)?.sector || null })),
      tone: newsTone(s.symbol, s.name), tradesToday: 0,
    }) : null;
    const live = wrap.querySelector('[data-live]');
    if (live) live.innerHTML = `<div class="plan-grid">
        <div><span>Estimated value</span><strong class="num">${q ? `$${fmtPrice(value)}` : '—'}</strong></div>
        <div><span>Buying power</span><strong class="num">${moneyOf(account.buyingPower, account.currency)}</strong></div>
        <div><span>Order</span><strong>${esc(type?.[1] || '')} · ${esc(form.tif === 'gtc' ? 'GTC' : 'Day')}</strong></div>
        <div><span>Account</span><strong>${esc(c.label)}</strong></div>
      </div>
      ${review ? `<p class="approval-review" data-tone="${review.decision === 'approve' ? 'up' : 'down'}">Risk check · ${review.decision === 'approve' ? 'looks fine' : 'caution'} · ${esc(review.reason)}</p>` : ''}
      ${issues.length ? `<p class="approval-review" data-tone="down">${esc(issues[0])}</p>` : ''}`;
    const send = wrap.querySelector('[data-send]');
    if (send) {
      const label = `${form.side === 'buy' ? 'Buy' : 'Sell'} ${q ? String(+q.toFixed(6)) : ''} ${s.symbol}`;
      if (send.textContent !== label) send.textContent = label;
      send.disabled = issues.length > 0 || send.dataset.busy === '1';
    }
  };

  const draw = () => {
    const c = conn();
    const account = accountOf(c);
    const q = num(form.quantity) || 0;
    const value = q * refPrice();
    const type = ORDER_TYPES.find(([id]) => id === form.orderType);
    const issues = problems();
    const plan = q > 0 ? {
      connection_id: form.connectionId, symbol: s.symbol, side: form.side, quantity: q,
      stop_price: num(form.stop), forecast21: analysis(s.symbol)?.exp21 ?? null,
      confidence: analysis(s.symbol)?.confidence ?? null, score: analysis(s.symbol)?.score ?? null, sector: s.sector || null,
    } : null;
    const review = plan && !issues.length ? reviewTrade(plan, {
      stock: s, analysis: analysis(s.symbol), connection: c,
      positions: cloud.positionsFor(form.connectionId).map((p) => ({ ...p, sector: p.sector || stock(p.symbol)?.sector || null })),
      tone: newsTone(s.symbol, s.name), tradesToday: 0,
    }) : null;
    const lastFocus = wrap.querySelector(':focus')?.dataset?.f;
    wrap.innerHTML = `<div class="sheet sheet-wide ticket" role="dialog" aria-modal="true" aria-label="Order ticket ${esc(s.symbol)}">
      <div class="trade-pop-head" data-tone="${form.side === 'buy' ? 'up' : 'down'}">
        <span class="trade-pop-kicker">${esc(source === 'assistant' ? 'Assistant order · needs your confirmation' : 'Order ticket')}</span>
        <h3>${esc(s.symbol)} <span class="ticket-px">$${fmtPrice(s.price)}</span></h3>
        <p class="muted-line">${esc(s.name)}${held() ? ` · you hold ${+held().toFixed(4)}` : ''}</p>
      </div>
      <div class="segmented ticket-side" role="group" aria-label="Side">
        <button type="button" data-side="buy" aria-pressed="${form.side === 'buy'}">Buy</button>
        <button type="button" data-side="sell" aria-pressed="${form.side === 'sell'}">Sell</button>
      </div>
      <div class="field-row">
        ${connections.length > 1 ? `<label class="field"><span>Account</span><select class="select" data-f="connectionId">${connections.map((x) => `<option value="${esc(x.id)}" ${x.id === form.connectionId ? 'selected' : ''}>${esc(x.label)} · ${esc(x.environment === 'paper' ? 'paper' : 'live')}</option>`).join('')}</select></label>` : ''}
        <label class="field"><span>Shares</span><input class="input" data-f="quantity" type="text" inputmode="decimal" autocomplete="off" spellcheck="false" placeholder="0" value="${esc(form.quantity)}" /></label>
        <label class="field"><span>Order type</span><select class="select" data-f="orderType">${ORDER_TYPES.map(([id, label]) => `<option value="${id}" ${id === form.orderType ? 'selected' : ''}>${label}</option>`).join('')}</select></label>
        <label class="field"><span>Time in force</span><select class="select" data-f="tif"><option value="day" ${form.tif === 'day' ? 'selected' : ''}>Day</option><option value="gtc" ${form.tif === 'gtc' ? 'selected' : ''}>Good till cancelled</option></select></label>
      </div>
      <p class="fine-print ticket-hint">${esc(type?.[2] || '')}</p>
      <div class="field-row">
        ${form.orderType === 'limit' || form.orderType === 'stop_limit' ? `<label class="field"><span>Limit price (optional)</span><input class="input" data-f="limit" type="text" inputmode="decimal" autocomplete="off" spellcheck="false" placeholder="Current ${fmtPrice(s.price)}" value="${esc(form.limit)}" /></label>` : ''}
        ${form.orderType === 'stop' || form.orderType === 'stop_limit' ? `<label class="field"><span>Stop trigger</span><input class="input" data-f="trigger" type="text" inputmode="decimal" autocomplete="off" spellcheck="false" placeholder="${fmtPrice(s.price)}" value="${esc(form.trigger)}" /></label>` : ''}
        ${form.side === 'buy' ? `<label class="field"><span>Stop loss (optional)</span><input class="input" data-f="stop" type="text" inputmode="decimal" autocomplete="off" spellcheck="false" placeholder="${fmtPrice(s.price * (1 - riskOf(c).stopLossPct / 100))}" value="${esc(form.stop)}" /></label>
        <label class="field"><span>Take profit (optional)</span><input class="input" data-f="take" type="text" inputmode="decimal" autocomplete="off" spellcheck="false" placeholder="${fmtPrice(s.price * 1.1)}" value="${esc(form.take)}" /></label>` : ''}
      </div>
      <div class="ticket-quick">
        ${form.side === 'sell' && held() ? [25, 50, 100].map((p) => `<button class="btn btn-sm" type="button" data-pct="${p}">${p === 100 ? 'All' : `${p}%`}</button>`).join('') : ''}
        ${form.side === 'buy' && Number.isFinite(account.buyingPower) && account.currency === 'USD' ? [10, 25, 50].map((p) => `<button class="btn btn-sm" type="button" data-pct="${p}">${p}% of cash</button>`).join('') : ''}
      </div>
      <div data-live></div>
      <p class="asst-test-result" data-status role="status" aria-live="polite"></p>
      <div class="sheet-actions">
        <button class="btn" type="button" data-cancel>Cancel</button>
        <button class="btn btn-primary ticket-send" type="button" data-send></button>
      </div>
    </div>`;
    paint();
    if (lastFocus) {
      const el = wrap.querySelector(`[data-f="${lastFocus}"]`);
      if (el) { el.focus(); try { const n = el.value.length; el.setSelectionRange(n, n); } catch { /* number inputs have no selection */ } }
    }
  };

  wrap.addEventListener('input', (e) => {
    const f = e.target.dataset?.f;
    if (!f || e.target.tagName === 'SELECT') return;
    // Keep digits, one separator; never rebuild the sheet while typing.
    const clean = e.target.value.replace(/[^0-9.,]/g, '');
    if (clean !== e.target.value) e.target.value = clean;
    form[f] = clean;
    paint();
  });
  wrap.addEventListener('change', (e) => {
    const f = e.target.dataset?.f;
    if (f && e.target.tagName === 'SELECT') { form[f] = e.target.value; draw(); }
  });
  wrap.addEventListener('click', async (e) => {
    const sideBtn = e.target.closest('[data-side]');
    if (sideBtn) { form.side = sideBtn.dataset.side; draw(); return; }
    const pctBtn = e.target.closest('[data-pct]');
    if (pctBtn) {
      const p = Number(pctBtn.dataset.pct) / 100;
      if (form.side === 'sell') form.quantity = String(Math.floor(held() * p * 10000) / 10000);
      else form.quantity = String(Math.floor((accountOf(conn()).buyingPower * p / refPrice()) * 10000) / 10000);
      const qi = wrap.querySelector('[data-f="quantity"]'); if (qi) qi.value = form.quantity;
      paint();
      return;
    }
    if (e.target.closest('[data-cancel]')) { close(); return; }
    const send = e.target.closest('[data-send]');
    if (!send) return;
    const status = wrap.querySelector('[data-status]');
    const issues = problems();
    if (issues.length) { status.dataset.tone = 'down'; status.textContent = issues[0]; return; }
    send.disabled = true;
    send.dataset.busy = '1';
    status.dataset.tone = '';
    status.textContent = 'Sending order…';
    const q = num(form.quantity);
    const a = analysis(s.symbol);
    const typeLabel = ORDER_TYPES.find(([id]) => id === form.orderType)?.[1];
    const proposal = {
      connection_id: form.connectionId, symbol: s.symbol, side: form.side, quantity: q,
      order_type: form.orderType,
      limit_price: form.orderType === 'limit' || form.orderType === 'stop_limit' ? limitOf() : null,
      trigger_price: form.orderType === 'stop' || form.orderType === 'stop_limit' ? num(form.trigger) : null,
      stop_price: form.side === 'buy' ? num(form.stop) : null,
      take_profit: form.side === 'buy' ? num(form.take) : null,
      time_in_force: form.tif, source,
      time_horizon: 21,
      confidence: Number.isFinite(a?.confidence) ? a.confidence : null,
      score: Number.isFinite(a?.score) ? a.score : null,
      forecast21: Number.isFinite(a?.exp21) ? a.exp21 : null,
      sector: s.sector || null,
      label: `${form.side === 'buy' ? 'Buy' : 'Sell'} (${typeLabel})`,
      rationale: `${source === 'assistant' ? 'Placed from the assistant' : 'Placed by hand'}: ${form.side} ${q} ${s.symbol}, ${typeLabel?.toLowerCase()} order, ${form.tif === 'gtc' ? 'good till cancelled' : 'day'}.`,
    };
    try {
      const created = await holdApprovals(() => cloud.createProposal(proposal));
      try {
        const result = await cloud.executeProposal(created.id);
        close();
        openTradeNotice({ ...proposal, ...created }, { title: 'Order sent' });
        if (result?.warning) toast(String(result.warning).slice(0, 160));
        if (state.route.name === 'portfolio') setTimeout(() => cloud.syncAllBrokers().then(() => state.route.name === 'portfolio' && render()).catch(() => {}), 4000);
      } catch (error) {
        try { await cloud.deleteProposal(created.id); } catch { /* may already be marked failed */ }
        throw error;
      }
    } catch (error) {
      status.dataset.tone = 'down';
      status.textContent = String(error.message || error).slice(0, 220);
      send.dataset.busy = '';
      paint();
    }
  });
  draw();
  wrap.querySelector('[data-f="quantity"]')?.focus();
}

document.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-trade]');
  if (!btn) return;
  e.preventDefault();
  openTradeTicket({ symbol: btn.dataset.trade, side: btn.dataset.side || 'buy', connectionId: btn.dataset.connection || null, quantity: btn.dataset.qty || null });
});

/* ------------------------------------------------------------------ */
/* Trade pop-ups                                                      */
/* ------------------------------------------------------------------ */

const DECLINE_KEY = 'finanx.declined.v1';
function declinedRecently(symbol, connectionId) {
  try {
    const map = JSON.parse(localStorage.getItem(DECLINE_KEY) || '{}');
    return Date.now() - Number(map[`${connectionId}:${symbol}`] || 0) < 24 * 60 * 60 * 1000;
  } catch { return false; }
}
function rememberDecline(symbol, connectionId) {
  try {
    const map = JSON.parse(localStorage.getItem(DECLINE_KEY) || '{}');
    map[`${connectionId}:${symbol}`] = Date.now();
    for (const k of Object.keys(map)) if (Date.now() - map[k] > 3 * 864e5) delete map[k];
    localStorage.setItem(DECLINE_KEY, JSON.stringify(map));
  } catch { /* storage may be unavailable */ }
}

function tradeFacts(p) {
  const s = stock(p.symbol);
  const connection = (state.cloud?.connections || []).find((c) => c.id === p.connection_id);
  const currency = accountOf(connection).currency;
  const notional = planNotional(p, s?.price);
  return `<div class="plan-grid">
    <div><span>Order</span><strong>${esc(String(p.order_type || 'market').replace('_', ' '))} · ${esc(p.side)}</strong></div>
    <div><span>Quantity</span><strong class="num">${esc(String(+Number(p.quantity).toFixed(4)))}</strong></div>
    ${notional ? `<div><span>Value</span><strong class="num">${moneyOf(notional, currency)}</strong></div>` : ''}
    ${Number.isFinite(Number(p.stop_price)) ? `<div><span>Stop loss</span><strong class="num">$${fmtPrice(Number(p.stop_price))}</strong></div>` : ''}
    ${Number.isFinite(Number(p.confidence)) ? `<div><span>Confidence</span><strong class="num">${Math.round(Number(p.confidence))}%</strong></div>` : ''}
    ${Number.isFinite(Number(p.score)) ? `<div><span>Score</span><strong class="num">${Math.round(Number(p.score))}</strong></div>` : ''}
  </div>`;
}

/** Small, non-blocking confirmation at the bottom of the screen. */
function openTradeNotice(p, { ok = true, message = '', title = '' } = {}) {
  let stack = document.querySelector('.trade-toasts');
  if (!stack) {
    stack = document.createElement('div');
    stack.className = 'trade-toasts';
    stack.setAttribute('role', 'status');
    stack.setAttribute('aria-live', 'polite');
    document.body.appendChild(stack);
  }
  const qty = +Number(p.quantity).toFixed(4);
  const notional = planNotional(p, stock(p.symbol)?.price);
  const connection = (state.cloud?.connections || []).find((c) => c.id === p.connection_id);
  const money = notional ? moneyOf(notional, accountOf(connection).currency) : '';
  const verb = p.side === 'buy' ? 'bought' : 'sold';
  const queued = ok && !marketSession().open && (p.order_type || 'market') === 'market';
  const head = ok ? `${money ? `${money} ` : `${qty} shares `}${verb} of ${p.symbol}` : `${p.symbol} order failed`;
  const sub = ok ? `${qty} share${qty === 1 ? '' : 's'}${queued ? ' · queued, fills at the next open' : ''}` : message;
  const el = document.createElement('div');
  el.className = 'trade-toast';
  el.dataset.tone = ok ? (p.side === 'buy' ? 'up' : 'down') : 'warn';
  el.innerHTML = `<strong>${esc(head)}</strong><span>${esc(sub)}</span>`;
  stack.appendChild(el);
  while (stack.children.length > 4) stack.firstChild.remove();
  setTimeout(() => { el.classList.add('is-leaving'); setTimeout(() => el.remove(), 300); }, ok ? 5000 : 9000);
}

let approvalHold = 0;
/** While an order is being created and sent, its pending row must not surface as an approval popup. */
async function holdApprovals(fn) {
  approvalHold += 1;
  try { return await fn(); } finally { setTimeout(() => { approvalHold = Math.max(0, approvalHold - 1); }, 1500); }
}

const shownApprovals = new Set();
const approvalQueue = [];
let approvalOpen = false;

/** Ask-first mode: one tap approves and places the order, one tap declines. */
function showApprovalPopup(proposal) {
  if (!proposal || shownApprovals.has(proposal.id) || approvalHold > 0) return;
  const owner = (state.cloud?.connections || []).find((c) => c.id === proposal.connection_id);
  if (owner?.autotrade_mode === 'full' && proposal.source !== 'manual') return;
  shownApprovals.add(proposal.id);
  approvalQueue.push(proposal);
  drainApprovals();
}

function drainApprovals() {
  if (approvalOpen) return;
  const p = approvalQueue.shift();
  if (!p) return;
  if (!cloud.pendingProposals().some((x) => x.id === p.id)) { drainApprovals(); return; }
  approvalOpen = true;
  const connection = (state.cloud?.connections || []).find((c) => c.id === p.connection_id);
  const wrap = document.createElement('div');
  wrap.className = 'sheet-backdrop trade-popup';
  wrap.innerHTML = `<div class="sheet confirm-sheet" role="dialog" aria-modal="true" aria-label="Approve trade">
    <div class="trade-pop-head" data-tone="${p.side === 'buy' ? 'up' : 'down'}">
      <span class="trade-pop-kicker">Trade ready · ${esc(connection?.label || 'Broker')}</span>
      <h3>${esc(p.side === 'buy' ? 'Buy' : 'Sell')} ${esc(String(+Number(p.quantity).toFixed(4)))} ${esc(p.symbol)}</h3>
    </div>
    ${tradeFacts(p)}
    <p class="confirm-copy">${esc(p.rationale || '')}</p>
    ${p.ai_review?.reason ? `<p class="approval-review" data-tone="up">Risk engine · ${esc(p.ai_review.reason)}${Number.isFinite(Number(p.ai_review.confidence)) ? ` · ${Math.round(Number(p.ai_review.confidence))}%` : ''}</p>` : ''}
    <p class="asst-test-result" data-status role="status" aria-live="polite"></p>
    <div class="sheet-actions">
      <button class="btn" type="button" data-decline>Decline</button>
      <button class="btn btn-primary" type="button" data-accept>Approve and place</button>
    </div>
  </div>`;
  document.body.appendChild(wrap);
  const status = wrap.querySelector('[data-status]');
  const finish = () => { wrap.remove(); approvalOpen = false; refreshApprovals(); setTimeout(drainApprovals, 250); };
  wrap.querySelector('[data-decline]').addEventListener('click', async (e) => {
    e.currentTarget.disabled = true;
    rememberDecline(p.symbol, p.connection_id);
    try { await cloud.deleteProposal(p.id); } catch { /* it will be offered again only after a refresh */ }
    finish();
  });
  wrap.querySelector('[data-accept]').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    wrap.querySelector('[data-decline]').disabled = true;
    status.dataset.tone = '';
    status.textContent = 'Placing order…';
    try {
      const result = await cloud.executeProposal(p.id);
      wrap.remove();
      approvalOpen = false;
      openTradeNotice(p);
      if (result?.warning) toast(String(result.warning).slice(0, 160));
      refreshApprovals();
      setTimeout(drainApprovals, 400);
    } catch (error) {
      if (/already been handled/i.test(String(error.message || error))) {
        wrap.remove(); approvalOpen = false; refreshApprovals(); setTimeout(drainApprovals, 250);
        return;
      }
      status.dataset.tone = 'down';
      status.textContent = String(error.message || error).slice(0, 200);
      btn.disabled = false;
      wrap.querySelector('[data-decline]').disabled = false;
    }
  });
}

/* ------------------------------------------------------------------ */
/* Autotrading engine                                                 */
/* ------------------------------------------------------------------ */

const ENGINE_INTERVAL = 20 * 1000;
const MAX_TRADES_PER_MIN = 40;
const tradeStamps = [];
let engineWorker = null;

function tradesLastMinute() {
  const cut = Date.now() - 60000;
  while (tradeStamps.length && tradeStamps[0] < cut) tradeStamps.shift();
  return tradeStamps.length;
}

/** A worker timer keeps ticking in background tabs, where setInterval is throttled to once a minute. */
function startEngineClock() {
  if (engineWorker) return;
  try {
    const blob = new Blob(['setInterval(()=>postMessage(1),' + ENGINE_INTERVAL + ')'], { type: 'text/javascript' });
    engineWorker = new Worker(URL.createObjectURL(blob));
    engineWorker.onmessage = () => runAutotrade();
  } catch {
    engineWorker = null;
    state.autotradeTimer = setInterval(runAutotrade, ENGINE_INTERVAL);
  }
}

function stopEngineClock() {
  if (engineWorker) { engineWorker.terminate(); engineWorker = null; }
  clearInterval(state.autotradeTimer);
  state.autotradeTimer = null;
}

function engineStatusHtml() {
  const e = state.engineInfo;
  if (!e) return '<p class="muted-line engine-line">Engine starting…</p>';
  const mode = e.modes.length ? e.modes.join(', ') : 'off';
  const market = marketSession();
  return `<p class="muted-line engine-line"><strong>${e.running ? 'Running' : 'Idle'}</strong> · mode ${esc(mode)} · checks every ${ENGINE_INTERVAL / 1000}s · last pass ${esc(timeAgo(new Date(e.at).toISOString()))} · ${esc(market.label)}${market.open ? '' : ', orders queue until the next open'}</p>
  <p class="fine-print engine-line">${esc(e.note)}</p>
  ${e.rejected.length ? `<ul class="engine-why">${e.rejected.slice(0, 5).map((r) => `<li><a class="ticker-link" href="#/stock/${esc(r.symbol)}">${esc(r.symbol)}</a><span>${esc(r.reason)}</span></li>`).join('')}</ul>` : ''}`;
}

function paintEngineStatus() {
  const el = $('#engine-status');
  if (el) el.innerHTML = engineStatusHtml();
}

/** Full-automation accounts never wait on a human, so leftover pending rows are dropped. */
function sweepStale() {
  if (approvalHold > 0) return;
  for (const p of cloud.pendingProposals()) {
    const owner = (state.cloud?.connections || []).find((c) => c.id === p.connection_id);
    if (owner?.autotrade_mode === 'full' && p.source !== 'manual' && Date.now() - new Date(p.created_at).getTime() > 2 * 60 * 1000) {
      cloud.deleteProposal(p.id).catch(() => {});
    }
  }
}

function scheduleAutotrade() {
  if (!state.cloud?.signedIn) {
    stopEngineClock();
    return;
  }
  // Anything still waiting from an earlier session is offered straight away.
  cloud.pendingProposals().forEach(showApprovalPopup);
  sweepStale();
  if (engineWorker || state.autotradeTimer) return;
  setTimeout(runAutotrade, 2000);
  startEngineClock();
}

function proposalsTodayFor(connectionId) {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  return (state.cloud?.proposals || []).filter((p) => p.connection_id === connectionId
    && ['submitted', 'filled'].includes(p.status)
    && new Date(p.created_at).getTime() >= start.getTime()).length;
}

/**
 * One engine pass. It ranks every suggestion for each trading connection,
 * runs the local risk review (instant) and acts on the best ones: places
 * them in full mode, pops up an approval in ask mode.
 */
async function runAutotrade() {
  if (state.autotradeBusy || !state.index || !state.cloud?.signedIn) return;
  const connections = cloud.tradingConnections().filter((c) => c.status === 'connected' && ['ask', 'full'].includes(c.autotrade_mode));
  const info = { at: Date.now(), running: connections.length > 0, modes: [...new Set(connections.map((c) => c.autotrade_mode))], rejected: [], note: '' };
  state.engineInfo = info;
  if (!connections.length) {
    info.note = 'No trading connection is set to Ask first or Full automation.';
    paintEngineStatus();
    return;
  }
  state.autotradeBusy = true;
  try {
    const positions = state.cloud?.positions || [];
    const rows = suggestActions({
      stocks: state.index.stocks,
      analysisOf: analysis,
      newsItems: newsItems(),
      watch: [...state.watch],
      limit: 60,
      positionMap: positionsMap(positions),
      active: true,
      floors: riskOf(connections[0]),
    });
    info.note = rows.length
      ? `${rows.length} candidate${rows.length === 1 ? '' : 's'} this pass.`
      : (scoredList().length > 20 ? 'No stock currently meets the suggestion threshold.' : 'Waiting for forecasts to finish loading.');
    let acted = 0;
    for (const connection of connections) {
      const risk = riskOf(connection);
      const account = accountOf(connection);
      let budget = Number(account.buyingPower);
      let placed = 0;
      const pending = cloud.pendingProposals().filter((p) => p.connection_id === connection.id);
      for (const suggestion of rows) {
        if (tradesLastMinute() >= MAX_TRADES_PER_MIN) { info.note += ' Per-minute trade cap reached.'; break; }
        const used = proposalsTodayFor(connection.id) + (connection.autotrade_mode === 'ask' ? pending.length : 0);
        if (used >= Number(risk.maxDailyTrades)) { info.note += ' Daily trade limit reached.'; break; }
        const why = (reason) => info.rejected.push({ symbol: suggestion.symbol, reason });
        if (declinedRecently(suggestion.symbol, connection.id)) { why('Declined by you in the last 24 hours.'); continue; }
        const wantSide = ['buy', 'add'].includes(suggestion.action) ? 'buy' : 'sell';
        if ((state.cloud?.proposals || []).some((p) => p.symbol === suggestion.symbol
          && p.connection_id === connection.id
          && p.side === wantSide
          && Date.now() - new Date(p.created_at).getTime() < 3 * 60 * 60 * 1000)) { why('Same order handled in the last 3 hours.'); continue; }
        const plan = buildTradePlan({
          suggestion,
          stock: stock(suggestion.symbol),
          analysis: analysis(suggestion.symbol),
          connection,
          brokerPosition: brokerPositionFor(positions, connection.id, suggestion.symbol),
          buyingPower: Number.isFinite(budget) ? budget : account.buyingPower,
        });
        if (!plan) { why('Could not size an order with the available cash.'); continue; }
        const review = reviewTradePlan(plan);
        if (review.decision !== 'approve') { why(review.reason); continue; }
        let created;
        try { created = await holdApprovals(() => cloud.createProposal({ ...plan, source: 'engine', ai_review: review })); } catch (error) { why(String(error.message || error).slice(0, 100)); continue; }
        if (!created?.id) continue;
        if (plan.side === 'buy' && Number.isFinite(budget)) budget -= plan.quantity * (stock(plan.symbol)?.price || 0);
        placed += 1;
        acted += 1;
        if (connection.autotrade_mode === 'full') {
          tradeStamps.push(Date.now());
          try {
            const result = await cloud.executeProposal(created.id);
            openTradeNotice({ ...plan, ...created, ai_review: review });
            if (result?.warning) toast(String(result.warning).slice(0, 160));
          } catch (error) {
            openTradeNotice(plan, { ok: false, message: `The ${plan.symbol} order was not placed: ${String(error.message || error).slice(0, 160)}` });
          }
        } else {
          showApprovalPopup({ ...plan, ...created, ai_review: review });
        }
        if (placed >= 8) break;
      }
    }
    if (acted) info.note += ` Acted on ${acted}.`;
    if (acted) refreshApprovals();
  } catch (error) {
    info.note = `Engine error: ${String(error.message || error).slice(0, 120)}`;
  } finally {
    state.autotradeBusy = false;
    paintEngineStatus();
    const feed = $('#trade-feed');
    if (feed) feed.innerHTML = recentTradesHtml();
  }
}

function viewSettings() {
  const theme = currentTheme();
  return `
  <div class="view">
    <div class="view-head">
      <div>
        <h1>Settings</h1>
      </div>
    </div>


    ${sectionHtml('account', { title: 'Account' }, `<div id="account-panel">${accountPanelHtml()}</div>`)}
    <hr class="div" />
    ${sectionHtml('appearance', { title: 'Appearance' }, `
    <section class="panel">
      <div class="panel-head"><h3>Colour theme</h3></div>
      <div class="panel-body">
        <div class="segmented" role="group" aria-label="Colour theme">
          <button type="button" data-theme-set="dark" aria-pressed="${theme === 'dark'}">Dark</button>
          <button type="button" data-theme-set="light" aria-pressed="${theme === 'light'}">Light</button>
        </div>
      </div>
    </section>
    <section class="panel">
      <div class="panel-head"><h3>Stock cards</h3></div>
      <div class="panel-body">
        <div class="segmented" role="group" aria-label="Stock card layout">
          <button type="button" data-card-set="standard" aria-pressed="${currentCardStyle() === 'standard'}">Standard</button>
          <button type="button" data-card-set="compact" aria-pressed="${currentCardStyle() === 'compact'}">Compact</button>
        </div>
      </div>
    </section>`)}
    <hr class="div" />
    ${sectionHtml('assistant', { title: 'Assistant' }, `<div class="asst-settings" id="asst-settings">${assistantSettingsHtml()}</div>`)}
    <hr class="div" />
    ${sectionHtml('brokers', { title: 'Brokers and autotrading' }, `<div id="broker-settings">${brokerSettingsHtml()}</div>`)}
    <hr class="div" />
    ${sectionHtml('cache', { title: 'Cached forecasts' }, `
    <section class="panel">
      <div class="panel-head">
        <h3>On this device</h3>
        <span class="panel-meta" id="cs-stamp">Reading device storage…</span>
      </div>
      <div class="panel-body">
        <div id="cache-summary"></div>
        <div class="table-wrap" style="margin-top:var(--space-4)">
          <table class="data-table data-table-compact" aria-label="Recent cached forecasts">
            <thead>
              <tr>
                <th scope="col">Ticker</th>
                <th scope="col">Last forecast</th>
                <th scope="col" class="col-size">Cache size</th>
                <th scope="col">Expires</th>
              </tr>
            </thead>
            <tbody id="cache-body"></tbody>
          </table>
        </div>
        <div style="display:flex;flex-wrap:wrap;gap:var(--space-2);margin-top:var(--space-4)">
          <a class="btn btn-sm" href="#/cached">Open all cached stocks</a>
          <button class="btn btn-sm" id="cs-clear" type="button">Clear cached forecasts</button>
        </div>
      </div>
    </section>`)}
    <hr class="div" />
    ${sectionHtml('offline', { title: 'Offline and install' }, `
    <section class="panel">
      <div class="panel-head"><h3>Progressive web app</h3></div>
      <div class="panel-body">
      </div>
    </section>`)}
    <hr class="div" />
    ${sectionHtml('about', { title: 'About' }, `
    <section class="panel">
      <div class="panel-head"><h3>Legal and background</h3><span class="panel-meta">last updated ${esc(UPDATED)}</span></div>
      <div class="panel-body">
        <div class="legal-actions">
          <a class="btn btn-sm" href="#/about">About Finanx</a>
          <a class="btn btn-sm" href="#/terms">Terms of service</a>
          <a class="btn btn-sm" href="#/privacy">Privacy policy</a>
        </div>
      </div>
    </section>`)}
  </div>`;
}


/* ------------------------------------------------------------------ */
/* Settings — assistant connection and data access                     */
/* ------------------------------------------------------------------ */

const SHARE_ROWS = [
  ['market', 'Market snapshot', 'Index levels, breadth, sectors and the model rankings.'],
  ['forecasts', 'Cached forecasts', 'Which tickers you have forecasts for and their prices.'],
  ['news', 'Headlines', 'The titles and publishers of recent stories.'],
  ['watchlist', 'Watchlist', 'The tickers you have starred.'],
];

function toggleRow(id, label, hint, on) {
  return `<label class="toggle-row">
    <span class="toggle-copy"><strong>${esc(label)}</strong></span>
    <input class="switch" type="checkbox" data-pref="${esc(id)}" ${on ? 'checked' : ''} role="switch" />
  </label>`;
}

function assistantSettingsHtml() {
  const def = providerDef();
  const own = !def.builtin;
  const keyValue = own ? (prefs.keys[prefs.provider] || '') : '';
  const live = hasAssistant();
  const status = !prefs.enabled
    ? 'Model answers are switched off'
    : live ? `Connected to ${def.short} · ${activeModel()}` : own ? 'Add a key to turn on model answers' : 'Model answers are unavailable in this build';
  return `
    <section class="panel">
      <div class="panel-head"><h3>Model provider</h3><span class="panel-meta" id="asst-status">${esc(status)}</span></div>
      <div class="panel-body asst-form">
        ${toggleRow('enabled', 'Use a model for answers', 'Off means the assistant replies only from cached data on this device.', prefs.enabled)}
        <div class="field-row">
          <label class="field"><span>Provider</span>
            <select class="select" id="asst-provider">
              ${Object.entries(PROVIDERS).map(([id, p]) => `<option value="${id}" ${id === prefs.provider ? 'selected' : ''}>${esc(p.label)}</option>`).join('')}
            </select>
          </label>
          <label class="field"><span>Model</span>
            <input class="input" id="asst-model" type="text" spellcheck="false" autocomplete="off" placeholder="${esc(def.model || 'model name')}" value="${esc(prefs.models[prefs.provider] || '')}" ${def.builtin ? 'disabled' : ''} />
          </label>
        </div>
        ${def.custom ? `<label class="field"><span>Endpoint</span>
          <input class="input" id="asst-endpoint" type="url" spellcheck="false" autocomplete="off" placeholder="https://example.com/v1/chat/completions" value="${esc(prefs.customEndpoint)}" />
        </label>` : ''}
        ${own ? `<label class="field"><span>API key</span>
          <span class="key-row">
            <input class="input" id="asst-key" type="password" spellcheck="false" autocomplete="off" placeholder="${esc(def.keyHint || 'API key')}" value="${esc(keyValue)}" />
            <button class="btn btn-sm" id="asst-key-clear" type="button" ${keyValue ? '' : 'disabled'}>Remove</button>
          </span>
        </label>` : ''}
        <div class="asst-actions">
          <button class="btn btn-sm btn-primary" id="asst-test" type="button">Test connection</button>
          <a class="btn btn-sm" href="#/assistant">Open assistant</a>
          <span class="asst-test-result" id="asst-test-result" role="status" aria-live="polite"></span>
        </div>
      </div>
    </section>

    <section class="panel">
      <div class="panel-head"><h3>Data access</h3></div>
      <div class="panel-body asst-form">
        ${SHARE_ROWS.map(([id, label, hint]) => toggleRow(`share.${id}`, label, hint, prefs.share[id])).join('')}
      </div>
    </section>

    <section class="panel">
      <div class="panel-head"><h3>Your settings</h3></div>
      <div class="panel-body asst-form">
        <label class="field"><span>Answer length</span>
          <span class="segmented" role="group" aria-label="Answer length">
            ${[['concise', 'Concise'], ['balanced', 'Balanced'], ['detailed', 'Detailed']].map(([id, label]) => `<button type="button" data-style="${id}" aria-pressed="${prefs.style === id}">${label}</button>`).join('')}
          </span>
        </label>
        ${toggleRow('briefing', 'Write the daily brief with the model', 'Needs the market snapshot to be shared. Otherwise the brief is built on device.', prefs.briefing)}
        ${toggleRow('actions', 'Let the assistant change settings and open order tickets (“buy 5 AAPL”, confirmed by you)', 'Short commands like “dark mode” or “pause scan” run in the app.', prefs.actions)}
        ${toggleRow('saveHistory', 'Save conversations on this device', 'Off keeps chats in memory only and removes saved ones.', prefs.saveHistory)}
        <div class="asst-actions">
          <button class="btn btn-sm" id="asst-clear-chats" type="button">Delete all conversations</button>
          <button class="btn btn-sm" id="asst-reset" type="button">Reset assistant settings</button>
        </div>
      </div>
    </section>`;
}

function mountAssistantSettings() {
  const root = $('#asst-settings');
  if (!root) return;
  const redraw = () => { root.innerHTML = assistantSettingsHtml(); };
  const status = () => {
    const el = $('#asst-status');
    if (!el) return;
    const def = providerDef();
    el.textContent = !prefs.enabled ? 'Model answers are switched off'
      : hasAssistant() ? `Connected to ${def.short} · ${activeModel()}`
        : def.builtin ? 'Model answers are unavailable in this build' : 'Add a key to turn on model answers';
  };
  const afterChange = () => { savePrefs(prefs); status(); queueCloudPreferences({ assistant: assistantCloudPrefs() }); };

  root.addEventListener('change', (e) => {
    const t = e.target;
    if (t.id === 'asst-provider') {
      prefs.provider = t.value;
      savePrefs(prefs);
      queueCloudPreferences({ assistant: assistantCloudPrefs() });
      redraw();
      return;
    }
    if (t.id === 'asst-model') { prefs.models[prefs.provider] = t.value.trim(); afterChange(); return; }
    if (t.id === 'asst-endpoint') { prefs.customEndpoint = t.value.trim(); afterChange(); return; }
    if (t.id === 'asst-key') {
      prefs.keys[prefs.provider] = t.value.trim();
      savePrefs(prefs);
      const clear = $('#asst-key-clear');
      if (clear) clear.disabled = !t.value.trim();
      status();
      return;
    }
    const pref = t.dataset?.pref;
    if (!pref) return;
    const on = t.checked;
    if (pref.startsWith('share.')) prefs.share[pref.slice(6)] = on;
    else prefs[pref] = on;
    if (pref === 'saveHistory') {
      setPersist(on);
      if (on) saveSessions(chatSessions());
      else clearSavedSessions();
    }
    if (pref === 'enabled') status();
    afterChange();
  });

  root.addEventListener('click', (e) => {
    const style = e.target.closest('[data-style]');
    if (style) {
      prefs.style = style.dataset.style;
      $$('[data-style]', root).forEach((b) => b.setAttribute('aria-pressed', String(b === style)));
      savePrefs(prefs);
      queueCloudPreferences({ assistant: assistantCloudPrefs() });
      return;
    }
    if (e.target.closest('#asst-key-clear')) {
      prefs.keys[prefs.provider] = '';
      savePrefs(prefs);
      redraw();
      toast('API key removed from this device');
      return;
    }
    if (e.target.closest('#asst-clear-chats')) {
      state.chat.sessions = [];
      state.chat.activeId = null;
      clearSavedSessions();
      toast('All conversations deleted');
      return;
    }
    if (e.target.closest('#asst-reset')) {
      const fresh = { ...DEFAULT_PREFS, keys: {}, models: {}, share: { ...DEFAULT_PREFS.share } };
      Object.keys(prefs).forEach((k) => delete prefs[k]);
      Object.assign(prefs, fresh);
      setPersist(true);
      savePrefs(prefs);
      queueCloudPreferences({ assistant: assistantCloudPrefs() });
      redraw();
      toast('Assistant settings reset');
      return;
    }
    if (e.target.closest('#asst-test')) testConnection();
  });

  async function testConnection() {
    const out = $('#asst-test-result');
    const btn = $('#asst-test');
    if (!out) return;
    if (!hasAssistant()) {
      out.dataset.tone = 'down';
      out.textContent = prefs.enabled ? 'Add a key first.' : 'Switch on model answers first.';
      return;
    }
    // Take what was typed even if the field never lost focus.
    const keyEl = $('#asst-key');
    if (keyEl && keyEl.value.trim() !== prefs.keys[prefs.provider]) { prefs.keys[prefs.provider] = keyEl.value.trim(); savePrefs(prefs); }
    btn.disabled = true;
    out.dataset.tone = '';
    out.textContent = 'Contacting…';
    const started = performance.now();
    try {
      const reply = await askZai({ timeout: 20000, thinking: 'off', messages: [{ role: 'user', content: 'Reply with the single word: ready' }] });
      out.dataset.tone = 'up';
      out.textContent = `Working · ${Math.round(performance.now() - started)} ms · “${reply.slice(0, 40)}”`;
    } catch (error) {
      out.dataset.tone = 'down';
      out.textContent = `Failed: ${String(error.message || error).slice(0, 140)}`;
    } finally {
      btn.disabled = false;
    }
  }
}

function cachedRows() {
  const rows = (state.cacheRows || []).map((entry) => {
    let size = Number.isFinite(entry.bytes) && entry.bytes > 0 ? entry.bytes : null;
    if (!size) {
      try { size = JSON.stringify(entry.result).length; } catch { size = null; }
    }
    return {
      symbol: entry.symbol,
      savedAt: Number.isFinite(entry.savedAt) ? entry.savedAt : 0,
      size,
      price: entry.price,
      expiresIn: (Number.isFinite(entry.expiresAt) ? entry.expiresAt : (entry.savedAt || 0) + TTL_MS) - Date.now(),
    };
  });
  const q = state.settings.q.trim().toLowerCase();
  const filtered = q ? rows.filter((r) => r.symbol.toLowerCase().includes(q)) : rows;
  return filtered.sort((a, b) => b.savedAt - a.savedAt);
}

function renderCacheTable(opts = {}) {
  const preview = Boolean(opts.preview);
  const rows = cachedRows();
  const totalBytes = rows.reduce((sum, r) => sum + (Number.isFinite(r.size) ? r.size : 0), 0);
  const newest = rows.length ? rows[0].savedAt : null;
  const oldest = rows.length ? rows[rows.length - 1].savedAt : null;

  const stamp = $('#cs-stamp');
  if (stamp) stamp.textContent = rows.length ? `${rows.length} tickers · ${fmtBytes(totalBytes)}` : 'Nothing cached yet';

  patch($('#cache-summary'), `<dl class="stat-grid" style="border:1px solid var(--divider);border-radius:var(--radius-md);overflow:hidden">
    <div class="stat"><dt>Cached forecasts</dt><dd>${fmtNumber(rows.length)}</dd></div>
    <div class="stat"><dt>Total size</dt><dd>${fmtBytes(totalBytes)}</dd></div>
    <div class="stat"><dt>Newest forecast</dt><dd>${newest ? esc(timeAgo(new Date(newest).toISOString())) : '—'}</dd></div>
    <div class="stat"><dt>Oldest forecast</dt><dd>${oldest ? esc(timeAgo(new Date(oldest).toISOString())) : '—'}</dd></div>
  </dl>${rows.length ? '' : '<p class="scan-status" data-note style="margin-top:var(--space-3)">No forecasts cached yet. They appear here as the engine works through the universe.</p>'}`);

  const body = $('#cache-body');
  const table = body ? body.closest('table') : null;
  if (table) table.hidden = rows.length === 0;

  const limit = preview ? 5 : (Number.isFinite(state.settings.limit) ? state.settings.limit : rows.length);
  const visible = rows.slice(0, limit);
  patch($('#cache-body'), visible.map((r) => `
    <tr data-row="${esc(r.symbol)}">
      <td>
        <a class="row-link" href="#/stock/${esc(r.symbol)}">
          <span class="cell-sym">
            <span class="t">${esc(r.symbol)}</span>
          </span>
        </a>
      </td>
      <td><time datetime="${new Date(r.savedAt).toISOString()}" title="${esc(new Date(r.savedAt).toUTCString())}">
        <span style="display:block">${esc(timeAgo(new Date(r.savedAt).toISOString()))}</span>
        <span class="flat" style="display:block;font-size:0.6875rem">${esc(clockOf(r.savedAt))}</span>
      </time></td>
      <td class="mono col-size">${fmtBytes(r.size)}</td>
      <td>${r.expiresIn > 0 ? `in ${fmtSpan(r.expiresIn)}` : '<span class="flat">cached fallback</span>'}</td>
      ${preview ? '' : `<td class="col-price">${Number.isFinite(r.price) ? `$${fmtPrice(r.price)}` : '<span class="flat">—</span>'}</td>`}
    </tr>`).join('') || `<tr><td colspan="${preview ? 4 : 5}"><div class="table-empty">No forecasts cached on this device yet. They appear as the engine works through the universe.</div></td></tr>`);

  const moreWrap = $('#cs-more-wrap');
  const moreBtn = $('#cs-more');
  if (!preview && moreWrap && moreBtn) {
    moreWrap.hidden = rows.length <= limit;
    moreBtn.textContent = `Show all ${fmtNumber(rows.length)} tickers`;
  }
}

async function loadCacheRows() {
  try {
    state.cacheRows = await listForecasts();
  } catch {
    state.cacheRows = [];
  }
  if (state.route.name === 'settings') renderCacheTable({ preview: true });
  else if (state.route.name === 'cached') renderCacheTable();
  maybeUploadCloudCache();
}

function mountSettings() {
  $$('[data-theme-set]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.themeSet;
      if (next === currentTheme()) return;
      applyTheme(next);
      queueCloudPreferences({ theme: next });
    });
  });

  $$('[data-card-set]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.cardSet;
      if (next === currentCardStyle()) return;
      applyCardStyle(next);
      queueCloudPreferences({ cards: next });
      toast(next === 'compact' ? 'Compact stock cards' : 'Standard stock cards');
    });
  });

  $('#cs-clear')?.addEventListener('click', async () => {
    await clearForecasts();
    state.cacheRows = [];
    renderCacheTable({ preview: true });
    toast('Cached forecasts cleared from this device');
  });

  mountAccountPanel();
  mountBrokerSettings();
  mountAssistantSettings();
  mountApprovals();
  loadCacheRows();
  clearInterval(state.cacheTimer);
  state.cacheTimer = setInterval(loadCacheRows, 20000);
}

function mountCached() {
  $('#cs-q')?.addEventListener('input', debounce((e) => {
    state.settings.q = e.target.value;
    renderCacheTable();
  }, 140));

  $('#cs-more')?.addEventListener('click', () => {
    state.settings.limit = Infinity;
    renderCacheTable();
  });

  $('#cs-clear')?.addEventListener('click', async () => {
    await clearForecasts();
    state.cacheRows = [];
    renderCacheTable();
    toast('Cached forecasts cleared from this device');
  });

  loadCacheRows();
  clearInterval(state.cacheTimer);
  state.cacheTimer = setInterval(loadCacheRows, 20000);
}

function viewModel() {
  const updated = state.index ? new Date(state.index.generatedAt).toUTCString() : '—';
  return `
  <div class="view">
    <div class="view-head">
      <div>
        <h1>How Finanx works</h1>
      </div>
      <div class="view-actions">
        <a class="btn btn-sm" href="#/settings">Settings</a>
      </div>
    </div>

    <section class="panel" style="margin-bottom:var(--space-5)">
      <div class="panel-head"><h2>Data path</h2><span class="panel-meta">source → screen</span></div>
      <div class="panel-body">
        <div class="flow">
          ${[
            ['yfinance', 'Two years of adjusted OHLCV plus company fundamentals for US equities, the major indices and sector ETFs.'],
            ['Universe discovery', 'Every run re-reads live S&P 500 and Nasdaq-100 membership and the Yahoo screeners, so new listings join the scan and the registry only grows.'],
            ['Scheduled snapshot', 'A GitHub Actions job refreshes the JSON dataset on a 30-minute cadence during US market hours, with a full history rebuild each evening.'],
            ['Edge delivery', 'GitHub Pages serves the static bundle. A service worker caches the shell so the app opens instantly and offline.'],
            ['On-device models', 'A Web Worker fits the ensemble per ticker. No price data leaves the browser and no inference cost is paid.'],
            ['Interface', 'Canvas charts, streaming scores and a responsive shell: rail on desktop, bottom tabs on mobile.'],
          ].map(([title, body], i) => `
            <div class="flow-step">
              <span class="n">${String(i + 1).padStart(2, '0')}</span>
              <div><strong>${title}</strong><p>${body}</p></div>
            </div>`).join('')}
        </div>
      </div>
    </section>

    <div class="method-grid" style="margin-bottom:var(--space-5)">
      <article class="method-card">
        <p class="step-no">MODEL 01</p>
        <h3>Ridge regression</h3>
        <p>L2-regularised linear model over 26 standardised technical features. Fast, stable and interpretable — it carries the bulk of the linear signal.</p>
      </article>
      <article class="method-card">
        <p class="step-no">MODEL 02</p>
        <h3>Gradient-boosted stumps</h3>
        <p>45 shallow trees fitted to the forward return. Captures non-linear interactions such as volatility regimes and volume surges without a heavy runtime.</p>
      </article>
      <article class="method-card">
        <p class="step-no">MODEL 03</p>
        <h3>Momentum anchor</h3>
        <p>A no-fit baseline blending 5-day, 21-day and acceleration momentum. It stabilises the ensemble when the learned models disagree in choppy markets.</p>
      </article>
      <article class="method-card">
        <p class="step-no">MODEL 04</p>
        <h3>Stacked weighting</h3>
        <p>Information-coefficient weights are blended with the simplex weights that minimise out-of-sample squared error, so the combination is estimated rather than assumed.</p>
      </article>
    </div>

    <div class="layout-split">
      <section class="panel">
        <div class="panel-head"><h2>Feature set</h2><span class="panel-meta">26 inputs</span></div>
        <div class="panel-body">
          <p class="prose" style="font-size:var(--text-sm)">Returns across six horizons, price relative to the 20/50/200-day averages, MACD histogram, RSI and its slope, Bollinger %B, realised volatility and its term structure, volume surge and volume z-score, ATR, distance from the 52-week extremes, overnight gap, intraday range, 20-day skew, return autocorrelation, momentum acceleration and position in the 20-day range. Everything is computed from the same adjusted series, so there is no look-ahead leakage.</p>
          <div style="display:flex;flex-wrap:wrap;gap:var(--space-2);margin-top:var(--space-4)">
            ${['1D', '5D', '10D', '21D', '63D', '126D', 'SMA 20', 'SMA 50', 'SMA 200', 'MACD', 'RSI 14', 'RSI slope', 'Bollinger %B', 'Realised vol', 'Vol 20/60', 'Volume surge', 'Volume z', 'ATR %', '52w high', '52w low', 'Gap', 'Intraday range', '20d skew', 'Autocorrelation', 'Acceleration', 'Range position'].map((f) => `<span class="chip">${f}</span>`).join('')}
          </div>
        </div>
      </section>
      <section class="panel">
        <div class="panel-head"><h2>Validation</h2><span class="panel-meta">walk-forward</span></div>
        <div class="panel-body">
          <p class="prose" style="font-size:var(--text-sm)">Weights and calibration come from three expanding-window folds: each fold trains only on the past and scores on the block that follows it, so no scoring sample was visible to the model that scored it. The final 20% of history is never used for fitting, weighting or calibration — only for the reported metrics and the backtest, which trades 5-day windows that do not overlap.</p>
          <dl class="stat-grid" style="margin-top:var(--space-4);grid-template-columns:repeat(2,1fr);border:1px solid var(--divider);border-radius:var(--radius-md);overflow:hidden">
            <div class="stat"><dt>Target</dt><dd>5-day return</dd></div>
            <div class="stat"><dt>Folds</dt><dd>3 walk-forward</dd></div>
            <div class="stat"><dt>Holdout</dt><dd>Final 20%</dd></div>
            <div class="stat"><dt>Interval</dt><dd>Empirical 80%</dd></div>
            <div class="stat"><dt>Forecast</dt><dd>Damped drift</dd></div>
            <div class="stat"><dt>Calibration</dt><dd>Per volatility regime</dd></div>
          </dl>
        </div>
      </section>
    </div>

    <section class="panel" style="margin-top:var(--space-5)">
      <div class="panel-head"><h2>Adaptive learning loop</h2><span class="panel-meta">runs while the site is open</span></div>
      <div class="panel-body">
        <p class="prose" style="font-size:var(--text-sm)">Forecasting does not stop when the first pass ends. A background engine works through the universe two tickers at a time, always taking whatever is stalest, and re-ranks the market on predicted return as results land. Opening a ticker jumps it to the front and serves the cached forecast, so a company page never waits on a cold model fit.</p>
        <div class="flow" style="margin-top:var(--space-4)">
          <div class="flow-step"><span class="n">01</span><div><strong>Train on arrival</strong><p>Every fresh bar becomes a training sample; the model refits per symbol on each new snapshot.</p></div></div>
          <div class="flow-step"><span class="n">02</span><div><strong>Calibrate by regime</strong><p>Raw scores are mapped to expected returns separately in quiet and stressed volatility, shrunk toward the pooled estimate.</p></div></div>
          <div class="flow-step"><span class="n">03</span><div><strong>Carry learning forward</strong><p>Ensemble weights, calibration and realised information coefficient are stored per symbol and blended into the next fit, so accuracy compounds across visits.</p></div></div>
          <div class="flow-step"><span class="n">04</span><div><strong>Re-rank continuously</strong><p>Rankings refresh as forecasts complete, ranked by expected 21-day return weighted by model confidence.</p></div></div>
        </div>
      </div>
    </section>

    <section class="panel" style="margin-top:var(--space-5)">
      <div class="panel-head"><h2>Signal construction</h2><span class="panel-meta">score 0–100</span></div>
      <div class="panel-body">
        <p class="prose" style="font-size:var(--text-sm)">The score centres on 50 and moves with the model's expected 30-day return divided by its own residual uncertainty, plus trend confirmation and small valuation and quality adjustments from fundamentals. Above 71 is a strong buy, 58–71 buy, 42–58 hold, 29–42 sell and below 29 a strong sell. Confidence is separate: it measures how consistent the ensemble was out of sample, not how large the expected move is.</p>
      </div>
    </section>

    <div class="disclaimer">
      Data: yfinance (Yahoo Finance). Snapshot generated ${esc(updated)}. Finanx is an educational research tool; it is not a registered investment adviser and nothing here is a recommendation to buy or sell securities. Model output can be wrong, and short-horizon forecasts are especially noisy.
    </div>
  </div>`;
}

/* ------------------------------------------------------------------ */
/* Mounting: charts, events                                           */
/* ------------------------------------------------------------------ */

function destroyCharts() {
  state.charts.forEach((c) => { try { c.destroy(); } catch { /* noop */ } });
  state.charts = [];
  hideTooltip();
}

function hideTooltip() {
  const tt = $('#chart-tooltip');
  if (tt) tt.hidden = true;
}

function showTooltip(html, x, y) {
  const tt = $('#chart-tooltip');
  if (!tt) return;
  tt.innerHTML = html;
  tt.hidden = false;
  const rect = tt.getBoundingClientRect();
  let left = x + 14;
  let top = y - rect.height - 12;
  if (left + rect.width > window.innerWidth - 8) left = x - rect.width - 14;
  if (top < 8) top = y + 16;
  tt.style.left = `${Math.max(8, left)}px`;
  tt.style.top = `${Math.max(8, top)}px`;
}

function priceTooltip(payload) {
  if (payload.forecast) {
    return `<div class="tt-date">Day +${payload.step} · forecast</div>
      <div class="tt-row"><span>Median</span><b>$${fmtPrice(payload.median)}</b></div>
      <div class="tt-row"><span>80% low</span><span>$${fmtPrice(payload.lo)}</span></div>
      <div class="tt-row"><span>80% high</span><span>$${fmtPrice(payload.hi)}</span></div>`;
  }
  const rows = [
    ['Open', payload.open != null ? `$${fmtPrice(payload.open)}` : null],
    ['High', payload.high != null ? `$${fmtPrice(payload.high)}` : null],
    ['Low', payload.low != null ? `$${fmtPrice(payload.low)}` : null],
    ['Close', `$${fmtPrice(payload.close)}`],
    ['Volume', payload.volume ? fmtCompact(payload.volume) : null],
  ].filter(([, v]) => v);
  return `<div class="tt-date">${esc(fmtDate(payload.date))}</div>
    ${rows.map(([k, v]) => `<div class="tt-row"><span>${k}</span><b>${v}</b></div>`).join('')}`;
}

function seriesSma(values, period) {
  const out = new Array(values.length).fill(NaN);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

const RANGE_DAYS = { '1M': 21, '3M': 63, '6M': 126, '1Y': 252, '2Y': 504, Max: 99999 };

async function mountPriceChart(containerId, symbol, { withForecast = false, showMA = true } = {}) {
  const el = document.getElementById(containerId);
  if (!el) return;
  const token = state.loadToken;
  try {
    const bars = await loadHistory(symbol);
    if (token !== state.loadToken || !document.body.contains(el)) return;
    const days = Math.min(RANGE_DAYS[state.range] || 126, bars.close.length);
    const start = Math.max(0, bars.close.length - days);
    const slice = {
      dates: bars.dates.slice(start),
      open: Array.from(bars.open.slice(start)),
      high: Array.from(bars.high.slice(start)),
      low: Array.from(bars.low.slice(start)),
      close: Array.from(bars.close.slice(start)),
      volume: Array.from(bars.volume.slice(start)),
    };
    const overlays = [];
    if (showMA) {
      const sma50 = seriesSma(Array.from(bars.close), 50).slice(start);
      const sma200 = seriesSma(Array.from(bars.close), 200).slice(start);
      overlays.push({ values: sma50, color: '#6ba6ff', label: 'SMA 50' });
      overlays.push({ values: sma200, color: '#a78bfa', label: 'SMA 200' });
    }
    let forecast = null;
    if (withForecast) {
      const a = analysis(symbol);
      if (a) forecast = a.forecast;
    }
    const chart = createChart(el, {
      data: slice,
      overlays,
      forecast,
      height: el.clientHeight || 300,
      fill: containerId === 'market-chart',
      type: slice.close.length <= 70 ? 'candle' : 'line',
      label: `${symbol} price chart`,
      onHover: (payload, x, y) => showTooltip(priceTooltip(payload), x, y),
      onLeave: hideTooltip,
    });
    state.charts.push(chart);
  } catch (error) {
    el.innerHTML = '<p class="table-empty">Chart data unavailable.</p>';
  }
}

async function mountBacktestChart(containerId, symbol) {
  const el = document.getElementById(containerId);
  if (!el) return;
  const a = analysis(symbol);
  if (!a || !a.backtest) {
    el.innerHTML = '<p class="table-empty">Backtest available once the model scan reaches this ticker.</p>';
    return;
  }
  const curve = a.backtest.curve;
  const dates = curve.map((p, i) => p.date || `Step ${i * 5}`);
  const chart = createChart(el, {
    data: {
      dates,
      close: curve.map((p) => p.strategy),
      volume: null,
    },
    overlays: [{ values: curve.map((p) => p.bench), color: '#6ba6ff', label: 'Buy & hold', dash: [4, 3] }],
    height: 190,
    volume: false,
    label: 'Backtest equity curve',
    onHover: (payload, x, y) => {
      if (payload.forecast) return;
      showTooltip(`<div class="tt-date">${esc(dates[payload.index])}</div>
        <div class="tt-row"><span>Strategy</span><b>${payload.close.toFixed(3)}×</b></div>
        <div class="tt-row"><span>Benchmark</span><span>${(curve[payload.index]?.bench || 0).toFixed(3)}×</span></div>`, x, y);
    },
    onLeave: hideTooltip,
  });
  state.charts.push(chart);
}

const PAGE_LABELS = { watchlist: 'Watchlist', portfolio: 'Portfolio', discover: 'Discover', assistant: 'Assistant', news: 'News', settings: 'Settings' };

function trackVisit(route) {
  if (route.name === 'stock') pushRecent({ type: 'stock', id: route.param });
  else if (PAGE_LABELS[route.name]) pushRecent({ type: 'page', id: route.name, label: PAGE_LABELS[route.name], href: `#/${route.name}` });
}

function mountView() {
  state.loadToken++;
  clearInterval(state.cacheTimer);
  clearInterval(state.discoverTimer);
  hideTooltip();
  bindStars();

  const route = state.route;

  if (route.name === 'markets' || route.name === 'discover') {
    requestAnimationFrame(() => {
      $$('.bar-fill[data-w]').forEach((el) => { el.style.width = `${el.dataset.w}%`; });
    });
  }

  if (route.name === 'markets') ensureAiBriefing();

  trackVisit(route);

  if (route.name === 'stock') {
    mountStockView(route.param);
  }

  if (route.name === 'discover') {
    mountDiscover();
  }

  if (route.name === 'cached') {
    mountCached();
  }

  if (route.name === 'assistant') {
    mountAssistant();
  }

  if (route.name === 'news') {
    mountNews();
  }

  if (route.name === 'watchlist') {
    bindStars();
    mountWatchlist();
  }

  if (route.name === 'portfolio') {
    mountPortfolio();
  }

  if (route.name === 'settings') {
    mountSettings();
  }

  prioritiseDisplayed();
}

function mountStockView(symbol) {
  engine.boost(symbol);
  mountPriceChart('stock-chart', symbol, { showMA: true });
  mountPriceChart('stock-forecast', symbol, { withForecast: true, showMA: false });

  $$('[data-range]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.range = btn.dataset.range;
      $$('[data-range]').forEach((b) => b.setAttribute('aria-pressed', String(b === btn)));
      destroyCharts();
      $('#stock-backtest')?.replaceChildren();
      mountPriceChart('stock-chart', symbol, { showMA: true });
      mountPriceChart('stock-forecast', symbol, { withForecast: true, showMA: false });
      mountBacktestChart('stock-backtest', symbol);
    });
  });

  let showMA = true;
  $('#ma-toggle')?.addEventListener('click', (e) => {
    showMA = !showMA;
    e.currentTarget.setAttribute('aria-pressed', String(showMA));
    destroyCharts();
    $('#stock-backtest')?.replaceChildren();
    mountPriceChart('stock-chart', symbol, { showMA });
    mountPriceChart('stock-forecast', symbol, { withForecast: true, showMA: false });
    mountBacktestChart('stock-backtest', symbol);
  });

  const a = analysis(symbol);
  if (!a) {
    analyzeSymbol(symbol, state.fundamentals[symbol]).then(() => {
      if (state.route.name === 'stock' && state.route.param === symbol) {
        render();
      }
    }).catch(() => {});
  } else {
    const hz = $('#stock-horizons');
    if (hz) hz.innerHTML = horizonHtml(a);
  }
  refreshStockLab(symbol);
}

/* Backtest, weights and drivers used to live on a separate lab page. */
function refreshStockLab(symbol) {
  mountBacktestChart('stock-backtest', symbol);
  const a = analysis(symbol);
  if (!a) return;
  const models = $('#stock-models');
  const drivers = $('#stock-drivers');
  const stats = $('#stock-backtest-stats');
  if (models) models.innerHTML = modelsHtml(a);
  if (drivers) drivers.innerHTML = driversHtml(a);
  if (stats) stats.innerHTML = backtestStatsHtml(a);
}


/* ------------------------------------------------------------------ */
/* News                                                              */
/* ------------------------------------------------------------------ */

function newsItems() {
  return (state.news && Array.isArray(state.news.items)) ? state.news.items : [];
}

function newsById(id) {
  return newsItems().find((n) => n.id === id) || null;
}

function newsCardHtml(item, opts = {}) {
  const media = `<span class="news-ph" aria-hidden="true">${esc(initials(item.publisher || 'News', 'FX'))}</span>${item.image
    ? `<img src="${esc(item.image)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" onerror="this.style.display='none'" />`
    : ''}`;
  const meta = [item.publisher, item.publishedAt ? timeAgo(item.publishedAt) : null].filter(Boolean).join(' · ');
  return `<a class="news-card" href="#/news/${esc(item.id)}">
    <span class="news-media">${media}</span>
    <span class="news-copy">
      <span class="news-meta">${esc(meta)}</span>
      <span class="news-title">${esc(item.title)}</span>
      ${opts.summary === false ? '' : `<span class="news-sum">${esc(item.summary || '')}</span>`}
      ${item.author ? `<span class="news-by">By ${esc(item.author)}</span>` : ''}
    </span>
  </a>`;
}

function viewNews() {
  const items = newsItems();
  return `
  <div class="view">
    <div class="view-head">
      <div>
        <h1>News</h1>
      </div>
      <div class="view-actions">
        <a class="btn btn-sm" href="#/discover">Discover</a>
      </div>
    </div>
    ${items.length
      ? `<div class="news-grid news-grid-feed">${items.map((item) => newsCardHtml(item)).join('')}</div>`
      : `<div class="empty"><h3>No stories loaded</h3><p>News arrives with the scheduled data refresh. Check back after the next update.</p></div>`}
    <div class="disclaimer">Headlines, standfirsts and images belong to their publishers and link back to the original story.</div>
  </div>`;
}

function viewArticle() {
  const item = newsById(state.route.param);
  if (!item) {
    return `<div class="empty">
      <h3>That story is no longer in the feed</h3>
      <p>News rotates with each data refresh, and older links expire.</p>
      <a class="btn btn-primary" href="#/news">Open news</a>
    </div>`;
  }
  const tickers = (item.tickers || []).map((sym) => stock(sym)).filter(Boolean).slice(0, 4);
  return `
  <div class="view article-view">
    <a class="back-link" href="#/news">← All news</a>
    <article>
      <header class="article-head">
        <h1>${esc(item.title)}</h1>
        <p class="article-byline">
          ${item.author ? `<span>By ${esc(item.author)}</span>` : ''}
          ${item.publishedAt ? `<time datetime="${esc(item.publishedAt)}">${esc(new Date(item.publishedAt).toUTCString())}</time>` : ''}
        </p>
      </header>
      ${item.image ? `<figure class="article-figure"><img src="${esc(item.image)}" alt="" referrerpolicy="no-referrer" loading="eager" onerror="this.closest('figure').style.display='none'" /></figure>` : ''}
      <div class="article-body">
        <p class="lede">${esc(item.summary || 'The publisher did not include a summary for this story.')}</p>
        <div class="article-source">
          <p>Finanx shows the standfirst and image supplied by ${esc(item.publisher || 'the publisher')}. The full article is published on their site.</p>
          <a class="btn btn-primary" href="${esc(item.url)}" target="_blank" rel="noopener noreferrer">Read the full story on ${esc(item.publisher || 'the source')} ↗</a>
        </div>
        ${tickers.length ? `<section class="article-tickers">
          <h2>Companies in this story</h2>
          <div class="watch-grid">${tickers.map((t) => `
            <a class="watch-card" href="#/stock/${esc(t.symbol)}">
              <span class="watch-name"><span class="w-sym">${esc(t.symbol)}</span><span class="w-co">${esc(t.name)}</span></span>
              <span class="w-px">$${fmtPrice(t.price)}</span>
              <span class="w-ch ${pctClass(t.changePct)}">${fmtPct(t.changePct)}</span>
              <span class="w-spark">${sparkline(t.spark, { width: 96, height: 28 })}</span>
            </a>`).join('')}</div>
        </section>` : ''}
      </div>
    </article>
  </div>`;
}

/* ------------------------------------------------------------------ */
/* Assistant briefing                                                */
/* ------------------------------------------------------------------ */

function briefingFacts() {
  const d = state.index || {};
  const b = d.breadth || {};
  const indices = (d.indices || []).map((i) => ({ ...i, bare: (i.symbol || '').replace('^', '') }));
  const spy = indices.find((i) => i.bare === 'SPY') || indices[0] || null;
  const priced = (d.stocks || []).filter((s) => Number.isFinite(s.changePct));
  const gainers = [...priced].sort((a, b2) => b2.changePct - a.changePct).slice(0, 3);
  const losers = [...priced].sort((a, b2) => a.changePct - b2.changePct).slice(0, 3);
  let picks = engine.top(5).map((r) => ({
    symbol: r.symbol, score: r.score, exp21: Number.isFinite(r.exp21) ? r.exp21 : null, signal: r.signal,
  }));
  if (!picks.length) {
    picks = (d.stocks || [])
      .map((s2) => ({ s: s2, a: analysis(s2.symbol) }))
      .filter((x) => x.a)
      .sort((x, y) => y.a.score - x.a.score)
      .slice(0, 5)
      .map(({ s: s2, a }) => ({ symbol: s2.symbol, score: a.score, exp21: a.exp21, signal: a.signal }));
  }
  const sectors = [...(d.sectors || [])].sort((a, b2) => (b2.changePct || 0) - (a.changePct || 0));
  return { d, b, indices, spy, gainers, losers, picks, sectors, watch: [...state.watch] };
}

function localBriefing() {
  const f = briefingFacts();
  if (!state.index) return '';
  const b = f.b;
  const dir = f.spy && f.spy.changePct >= 0 ? 'higher' : 'lower';
  const leaders = f.gainers.slice(0, 2).map((s) => `$${s.symbol} ${fmtPct(s.changePct)}`).join(' and ');
  const sectorLine = f.sectors.length
    ? `${f.sectors[0].name} leads at ${fmtPct(f.sectors[0].changePct)} while ${f.sectors[f.sectors.length - 1].name} lags.`
    : '';
  const pick = briefPick();
  const open = pick
    ? `The model's strongest idea today is **$${pick.symbol}**, scoring ${Math.round(pick.score)} with a 21-day expected move of ${Number.isFinite(pick.exp21) ? fmtPct(pick.exp21 * 100, 1) : 'n/a'}. A sensible position is ${pick.size}% of a diversified book, not a concentrated bet.`
    : 'The ensemble is still working through the universe, so ranked ideas land shortly.';
  const tape = `The tape is trading ${dir}. ${f.spy ? `The ${f.spy.name} is ${fmtPct(f.spy.changePct)} at ${fmtIndex(f.spy.price)}` : 'Index data is loading'}, with ${b.advancers || 0} names advancing against ${b.decliners || 0} declining and ${Math.round(b.above50dma || 0)}% above their 50-day average. ${leaders ? `Session leaders include ${leaders}. ` : ''}${sectorLine}`;
  return [open, '', tape].join('\n');
}

const BRIEF_KEY = 'finanx.brief.v3';

function readBriefCache() {
  try {
    const raw = localStorage.getItem(BRIEF_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}

function briefingText() {
  const cached = readBriefCache();
  if (cached && cached.text && Number.isFinite(cached.at) && Date.now() - cached.at < BRIEF_EVERY) return cached.text;
  return localBriefing();
}

function briefingContext() {
  const f = briefingFacts();
  const fmtIdx = f.indices.map((i) => `${i.bare} ${fmtPct(i.changePct)} at ${fmtIndex(i.price)}`).join('; ');
  const fmtMovers = (list) => list.map((s) => `${s.symbol} ${fmtPct(s.changePct)} (${s.sector || 'n/a'})`).join(', ');
  const fmtPicks = f.picks.map((p) => `${p.symbol} score ${Math.round(p.score)}${Number.isFinite(p.exp21) ? ` exp21 ${(p.exp21 * 100).toFixed(1)}%` : ''} ${p.signal || ''}`).join('; ');
  return [
    `Snapshot generated ${state.index?.generatedAt || 'unknown'}. Universe ${f.d.stocks.length} US equities.`,
    `Indices: ${fmtIdx}.`,
    `Breadth: ${f.b.advancers || 0} advancing, ${f.b.decliners || 0} declining, ${Math.round(f.b.above50dma || 0)}% above the 50-day.`,
    `Leaders: ${fmtMovers(f.gainers)}. Laggards: ${fmtMovers(f.losers)}.`,
    `Sectors: ${f.sectors.map((s) => `${s.name} ${fmtPct(s.changePct)}`).join(', ')}.`,
    `Model rankings: ${fmtPicks || 'not ready'}.`,
    `Watchlist: ${f.watch.join(', ') || 'empty'}.`,
    `Cached forecasts on this device: ${(state.cacheRows || []).length}. Scanner scored ${engine.status().scanned || 0} of ${engine.status().universe || f.d.stocks.length} names.`,
    `Headlines: ${newsItems().slice(0, 5).map((n) => `${n.title} (${n.publisher || 'wire'})`).join(' | ') || 'none loaded'}.`,
  ].join('\n');
}

function briefPick() {
  const f = briefingFacts();
  const p = f.picks[0];
  if (!p) return null;
  const score = Number(p.score) || 0;
  const size = score >= 72 ? 4 : score >= 64 ? 3 : 2;
  return { ...p, size, name: stock(p.symbol)?.name || p.symbol };
}

const BRIEF_EVERY = 60 * 60 * 1000;

/** Keep the model's wording but strip anything that would render as clutter. */
function cleanBrief(text) {
  return String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*(?:[-*•]|\d+[.)])\s+/gm, '')
    .replace(/\[([^\]]+)\]\((?:https?:\/\/|#)[^)\s]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/\*\*/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function briefIsFresh() {
  const cached = readBriefCache();
  return Boolean(cached && cached.text && Number.isFinite(cached.at) && Date.now() - cached.at < BRIEF_EVERY && (cached.via || 'zai') === prefs.provider);
}

function paintBriefText(text) {
  const target = document.querySelector('#brief-text');
  if (target) target.innerHTML = renderMarkdown(text, knownTicker);
}

async function ensureAiBriefing(force = false) {
  if (!briefingAllowed() || !state.index) return;
  if (!force && briefIsFresh()) { paintBriefText(readBriefCache().text); return; }
  if (state.briefBusy) return;
  if (!force && Date.now() < (state.briefRetryAt || 0)) return;
  state.briefBusy = true;
  const pick = briefPick();
  const sizeNote = pick ? `The model ranks $${pick.symbol} highest today. Suggested position size is ${pick.size}% of a diversified book.` : '';
  try {
    const raw = await askZai({
      timeout: 30000,
      thinking: 'off',
      messages: [
        {
          role: 'system',
          content: 'You are Finanx Assistant writing a short daily brief inside a research app. Use the supplied snapshot only. Write 60 to 90 words as plain prose in one or two short paragraphs. No headings, no bullet lists, no markdown links and no URLs. Write each ticker exactly like $NVDA, with no spaces and no bold. Open with the strongest idea from the model rankings, mention any suggested action for the holdings shown, then the market backdrop and one concrete risk. Never invent share counts or dollar allocations. End with a very short clause that this is not advice.',
        },
        { role: 'user', content: `Write the brief from this snapshot. ${sizeNote}\n\n${briefingContext()}` },
      ],
    });
    const text = cleanBrief(raw);
    if (!text) throw new Error('empty reply');
    try {
      localStorage.setItem(BRIEF_KEY, JSON.stringify({ at: Date.now(), stamp: state.index.generatedAt, text, via: prefs.provider }));
    } catch { /* storage full */ }
    paintBriefText(text);
    state.briefRetryAt = 0;
  } catch {
    state.briefRetryAt = Date.now() + 4 * 60 * 1000;
  } finally {
    state.briefBusy = false;
  }
}

/* Rewrite the brief every hour, on any page, and retry soon after a failure. */
function startBriefClock() {
  clearInterval(state.briefTimer);
  state.briefTimer = setInterval(() => {
    if (!state.index || document.hidden) return;
    if (!briefIsFresh() && Date.now() >= (state.briefRetryAt || 0)) ensureAiBriefing(true);
  }, 60 * 1000);
  setTimeout(() => { if (!briefIsFresh()) ensureAiBriefing(true); }, 4000);
}

/* ------------------------------------------------------------------ */
/* Discover                                                          */
/* ------------------------------------------------------------------ */

function scoredList() {
  if (!state.index) return [];
  return state.index.stocks
    .map((s) => ({ s, a: analysis(s.symbol) }))
    .filter((x) => x.a && Number.isFinite(x.a.score));
}

function scanPanelHtml() {
  return `<div class="scan-block">
    <dl class="stat-line">
      <div><dt>Indexed</dt><dd class="num" data-scan-indexed>0</dd></div>
      <div><dt>Queued</dt><dd class="num" data-scan-queued>0</dd></div>
      <div><dt>In flight</dt><dd class="num" data-scan-inflight>0</dd></div>
      <div><dt>Timeouts</dt><dd class="num" data-scan-timeouts>0</dd></div>
      <div><dt>Re-indexed</dt><dd class="num" data-scan-reindexed>0</dd></div>
    </dl>
    <p class="scan-status"><span class="scan-track"><i data-scan-bar></i></span><span data-scan-text>Scoring…</span></p>
    <div class="btn-row">
      <button class="btn btn-sm" id="scan-pause" type="button">Pause scan</button>
      <button class="btn btn-sm" id="scan-restart" type="button">Hard restart scan</button>
    </div>
  </div>`;
}

function discoverCacheHtml() {
  const rows = (state.cacheRows || []).slice(0, 6);
  if (!rows.length) return '<p class="muted-line">Nothing indexed on this device yet.</p>';
  return `<div class="plain-list">${rows.map((r) => {
    const a = analysis(r.symbol);
    const s = stock(r.symbol);
    return `<a class="plain-row" href="#/stock/${esc(r.symbol)}">
      <span class="pr-sym">${esc(r.symbol)}</span>
      <span class="pr-name">${esc(s?.name || r.symbol)}</span>
      <span class="num">${a ? Math.round(a.score) : '—'}</span>
      <span class="num ${a ? pctClass(a.exp21) : 'flat'}">${a ? fmtPct(a.exp21 * 100, 1) : '—'}</span>
    </a>`;
  }).join('<hr class="mini-div">')}</div>`;
}

function viewDiscover() {
  if (!state.index) return '';
  const hasFollow = forYouRows().length > 0;
  return `
  <div class="view">
    <h1>Discover</h1>
    ${hasFollow ? `${listBlock('foryou', 2, 'For you', 'foryou', '', 'grid')}<hr class="div" />` : ''}
    ${listBlock('recommended', 2, 'Recommended', 'recommended', 'Rankings appear as the scanner scores names.', 'grid')}
    <hr class="div" />
    ${listBlock('opportunities', 2, 'Opportunities', 'opportunities', 'No qualifying setups right now.', 'grid')}
    <hr class="div" />
    <section class="blk" id="sect-movers">
      <div class="blk-head"><h2>Movers</h2></div>
      <div class="cols-2">
        ${listBlock('mv-pos', 3, 'Positive', 'gainers', 'No gainers yet.')}
        ${listBlock('mv-neg', 3, 'Negative', 'losers', 'No decliners yet.')}
      </div>
    </section>
    <hr class="div" />
    ${marketSectorsBlock()}
    <hr class="div" />
    ${newsBlockHtml(6)}
    <hr class="div" />
    <section class="blk" id="sect-scanner">
      <div class="blk-head"><h2>Scanner</h2>${openLink('#/cached', 'Cached stocks')}</div>
      ${scanPanelHtml()}
      <h3 class="sub-h">Just indexed</h3>
      <div id="disc-cache">${discoverCacheHtml()}</div>
    </section>
  </div>`;
}

function marketSectorsBlock(level = 2) {
  const sectors = state.index.sectors || [];
  const max = Math.max(...sectors.map((x) => Math.abs(x.changePct || 0)), 0.5);
  return sectionHtml('sectors', { title: 'Sectors', level }, `<div class="sector-bars">${sectors.map((s) => {
    const w = Math.max(4, (Math.abs(s.changePct || 0) / max) * 100);
    return `<div class="bar-row"><span class="label">${esc(s.name)}</span><span class="bar-track"><i class="bar-fill" data-dir="${s.changePct >= 0 ? 'up' : 'down'}" data-w="${w}" style="width:${w.toFixed(1)}%"></i></span><span class="val num ${pctClass(s.changePct)}">${fmtPct(s.changePct)}</span></div>`;
  }).join('')}</div>`);
}


function viewCached() {
  return `
  <div class="view">
    <div class="view-head">
      <div>
        <h1>Cached stocks</h1>
      </div>
      <div class="view-actions">
        <a class="btn btn-sm" href="#/settings">Settings</a>
      </div>
    </div>

    <section class="panel">
      <div class="panel-head"><h2>Forecast cache</h2><span class="panel-meta" id="cs-stamp">Reading device storage…</span></div>
      <div class="panel-body">
        <div id="cache-summary"></div>
        <div class="filter-bar" style="margin:var(--space-4) 0 var(--space-3)">
          <label class="search-input-wrap">
            <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M16.5 16.5L21 21"/></svg>
            <input class="input" id="cs-q" type="search" placeholder="Filter by ticker" value="${esc(state.settings.q)}" aria-label="Filter cached tickers" />
          </label>
          <button class="btn btn-sm" id="cs-clear" type="button">Clear cached forecasts</button>
        </div>
        <div class="table-wrap">
          <table class="data-table data-table-compact" aria-label="Cached forecasts on this device">
            <thead>
              <tr>
                <th scope="col">Ticker</th>
                <th scope="col">Last forecast</th>
                <th scope="col" class="col-size">Cache size</th>
                <th scope="col">Expires</th>
                <th scope="col" class="col-price">Price at forecast</th>
              </tr>
            </thead>
            <tbody id="cache-body"></tbody>
          </table>
        </div>
        <div id="cs-more-wrap" hidden style="margin-top:var(--space-4)">
          <button class="btn btn-sm" id="cs-more" type="button">Show all</button>
        </div>
        <p class="scan-status" data-note style="margin-top:var(--space-4)">Stored locally in IndexedDB. Clearing it only affects this device; the published market data is untouched.</p>
      </div>
    </section>
  </div>`;
}

/* ------------------------------------------------------------------ */
/* Legal pages                                                       */
/* ------------------------------------------------------------------ */

function legalView({ eyebrow, title, sub, body }) {
  return `
  <div class="view legal-view">
    <a class="back-link" href="#/settings">← Settings</a>
    <div class="view-head">
      <div>
        <h1>${esc(title)}</h1>
      </div>
    </div>
    <article class="panel legal">
      <div class="panel-body prose legal-body">${body}</div>
    </article>
  </div>`;
}

function viewAbout() {
  return legalView({
    eyebrow: 'About',
    title: 'About Finanx',
    sub: 'A browser-only market research workspace, built to explain rather than to sell.',
    body: ABOUT,
  });
}

function viewPrivacy() {
  return legalView({
    eyebrow: 'Legal',
    title: 'Privacy policy',
    sub: 'No accounts, no analytics, no server of our own.',
    body: PRIVACY,
  });
}

function viewTerms() {
  return legalView({
    eyebrow: 'Legal',
    title: 'Terms of service',
    sub: 'What Finanx is, and what it is not.',
    body: TERMS,
  });
}

/* ------------------------------------------------------------------ */
/* Assistant chat                                                    */
/* ------------------------------------------------------------------ */

function chatSessions() {
  if (!state.chat.sessions.length) state.chat.sessions = loadSessions();
  return state.chat.sessions;
}

function activeSession({ create = true } = {}) {
  const sessions = chatSessions();
  let session = sessions.find((s) => s.id === state.chat.activeId);
  if (!session && create) {
    session = sessions[0] || newSession();
    if (!sessions.length) sessions.push(session);
    state.chat.activeId = session.id;
  }
  return session || null;
}

function touchSession(session) {
  if (session.removed) return;
  session.updatedAt = Date.now();
  const sessions = chatSessions();
  const idx = sessions.findIndex((s) => s.id === session.id);
  if (idx === -1) sessions.unshift(session);
  else sessions[idx] = session;
  saveSessions(sessions);
}

function fmtTraceMs(ms) {
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.max(1, Math.round(ms))}ms`;
}

function chatIsBusy(id = state.chat.activeId) {
  return Boolean(id && state.chat.live.has(id));
}

function chatLive(id = state.chat.activeId) {
  return state.chat.live.get(id) || null;
}

function traceStepHtml(step, { live = false } = {}) {
  const label = `<span class="ct-label">${esc(step.label)}${live ? '…' : ''}</span>`;
  const time = Number.isFinite(Number(step.ms)) && !live ? `<span class="ct-ms">${fmtTraceMs(Number(step.ms))}</span>` : '';
  if (!step.detail) return `<div class="ct-row">${label}${time}</div>`;
  return `<details class="ct-step" open>
    <summary>${label}${time}<span class="ct-caret" aria-hidden="true"></span></summary>
    <div class="ct-detail">${renderMarkdown(step.detail, knownTicker)}</div>
  </details>`;
}

function chatTraceHtml(msg) {
  const steps = msg.trace || [];
  if (!steps.length) return '';
  const total = steps.reduce((sum, step) => sum + (Number(step.ms) || 0), 0);
  return `<details class="chat-thoughts">
    <summary>
      <span class="ct-dot" aria-hidden="true"></span>
      <span class="ct-title">Thought process</span>
      <span class="ct-meta">${fmtTraceMs(total)} · ${steps.length} step${steps.length === 1 ? '' : 's'}</span>
      <span class="ct-caret" aria-hidden="true"></span>
    </summary>
    <div class="ct-body">
      <ol class="ct-list">
        ${steps.map((step) => `<li>${traceStepHtml(step)}</li>`).join('')}
      </ol>
    </div>
  </details>`;
}

function liveThoughtsHtml(sessionId = state.chat.activeId) {
  const live = chatLive(sessionId);
  const done = live ? live.trace : [];
  const steps = done.map((step) => `<li>${traceStepHtml(step)}</li>`).join('');
  const pending = live && live.pending
    ? `<li class="is-live">${traceStepHtml({ label: live.pending, detail: live.thought || '' }, { live: true })}</li>`
    : '';
  return `<div class="chat-thoughts is-live"><ol class="ct-list">${steps}${pending}</ol>${live && live.pending ? '' : '<span class="chat-typing"><i></i><i></i><i></i></span>'}</div>`;
}

const knownTicker = (symbol) => Boolean(stock(symbol));

function chatMessageHtml(msg, index) {
  if (msg.role === 'user') {
    return `<div class="chat-msg is-user" data-msg="${index}">
      <div class="chat-bubble">
        <div class="chat-text">${renderMarkdown(msg.content, knownTicker)}</div>
        <div class="chat-tools">
          <button class="chat-tool" type="button" data-chat-edit="${index}">Edit</button>
        </div>
      </div>
    </div>`;
  }
  return `<div class="chat-msg is-ai" data-msg="${index}">
    <div class="chat-avatar" aria-hidden="true">F</div>
    <div class="chat-bubble">
      ${chatTraceHtml(msg)}
      <div class="chat-text">${renderMarkdown(msg.content, knownTicker)}</div>
      <div class="chat-tools">
        <button class="chat-tool" type="button" data-chat-copy="${index}">Copy</button>
        <button class="chat-tool" type="button" data-chat-regen="${index}">Regenerate</button>
      </div>
    </div>
  </div>`;
}

function chatLogHtml(session) {
  const starters = [
    'What is driving the market today?',
    'Compare NVDA and AMD',
    'Which sectors are lagging?',
  ];
  if (!session || !session.messages.length) {
    return `<div class="chat-empty">
      <p class="chat-kicker">Finanx assistant</p>
      <h3>Ask about the market</h3>
      <p>Ask about forecasts, a sector or a specific ticker. Answers use only the data you have chosen to share.</p>
      <div class="chat-starters">${starters.map((t, i) => `<button class="chat-starter" type="button" data-chat-suggest="${esc(t)}">
        <span class="cs-index">${String(i + 1).padStart(2, '0')}</span>
        <span class="cs-text">${esc(t)}</span>
        <span class="cs-arrow" aria-hidden="true">→</span>
      </button>`).join('')}</div>
    </div>`;
  }
  return session.messages.map(chatMessageHtml).join('') + (chatIsBusy(session.id) ? `<div class="chat-msg is-ai"><div class="chat-avatar" aria-hidden="true">F</div><div class="chat-bubble"><div id="chat-live">${liveThoughtsHtml(session.id)}</div></div></div>` : '');
}

const READ_SVG = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.2 8.3l2.5 2.5 6.9-7"/></svg>';

function sessionStatusHtml(session) {
  if (chatIsBusy(session.id)) {
    return '<span class="chat-session-status is-generating" role="img" aria-label="Generating reply"><span class="chat-status-spinner" aria-hidden="true"></span></span>';
  }
  if (session.unread) {
    return '<span class="chat-session-status is-unread" role="img" aria-label="Unread reply"><span class="chat-status-dot" aria-hidden="true"></span></span>';
  }
  return `<span class="chat-session-status is-read" role="img" aria-label="Read">${READ_SVG}</span>`;
}

function openChatSession(id) {
  const session = chatSessions().find((s) => s.id === id);
  if (!session) return;
  state.chat.activeId = id;
  if (session.unread) {
    session.unread = false;
    saveSessions(chatSessions());
  }
  if (window.innerWidth <= 920) state.chat.sidebar = false;
  if (state.route.name === 'assistant') render();
  else location.hash = '#/assistant';
}

function sessionListHtml(sessions) {
  const active = state.chat.activeId;
  return sessions.map((s) => {
    const busy = chatIsBusy(s.id);
    return `
    <div class="chat-session ${s.id === active ? 'is-active' : ''}${busy ? ' is-generating' : ''}${s.unread ? ' is-unread' : ''}">
      ${sessionStatusHtml(s)}
      <button class="chat-session-main" type="button" data-chat-open="${esc(s.id)}" ${s.id === active ? 'aria-current="true"' : ''}>
        <span class="chat-session-title">${esc(s.title || 'New chat')}</span>
        <span class="chat-session-time">${esc(timeAgo(new Date(s.updatedAt || s.createdAt).toISOString()))}</span>
      </button>
      <button class="chat-icon chat-session-del" type="button" data-chat-del="${esc(s.id)}" aria-label="Delete conversation" title="Delete"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 7h14M10 7V5h4v2M7 7l1 12h8l1-12M10.5 11v5M13.5 11v5"/></svg></button>
    </div>`;
  }).join('') || '<p class="chat-sessions-empty">No conversations yet.</p>';
}

const SEND_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19V5M5.5 11.5L12 5l6.5 6.5"/></svg>';
const STOP_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="7" width="10" height="10" rx="1.5"/></svg>';

function viewAssistant() {
  const session = activeSession();
  const sessions = chatSessions();
  const busy = chatIsBusy(session?.id);
  return `
  <div class="view chat-view">
    <div class="chat-layout${state.chat.sidebar === false ? ' is-collapsed' : ''}" id="chat-layout">
      <aside class="chat-list" id="chat-list" aria-label="Conversations">
        <div class="chat-list-head">
          <span class="chat-list-title">Conversations</span>
          <div class="chat-list-tools">
            <button class="chat-icon" id="chat-new" type="button" aria-label="New chat" title="New chat"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg></button>
            <button class="chat-icon" id="chat-rename" type="button" aria-label="Rename this chat" title="Rename this chat"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4L19 9a2.1 2.1 0 0 0-3-3L5 17z"/><path d="M14.5 7.5l3 3"/></svg></button>
            <button class="chat-icon" id="chat-side-close" type="button" aria-label="Hide conversations" title="Hide conversations">
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg>
            </button>
          </div>
        </div>
        <div class="chat-sessions" id="chat-sessions">${sessionListHtml(sessions)}</div>
        <div class="chat-list-foot">
          <a class="chat-list-link" href="#/settings">Settings</a>
        </div>
      </aside>
      <section class="chat-main">
        <div class="chat-head">
          <button class="chat-toggle" id="chat-side-toggle" type="button" aria-label="Show conversations" aria-expanded="false" title="Conversations">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h10"/></svg>
          </button>
          <div class="chat-head-copy">
            <span class="chat-kicker">Assistant</span>
            <h2 id="chat-title">${esc(session?.title || 'New chat')}</h2>
          </div>
        </div>
        <div class="chat-log" id="chat-log" aria-live="polite">${chatLogHtml(session)}</div>
        <div class="chat-composer">
          <form class="chat-form" id="chat-form">
            <label class="sr-only" for="chat-input">Message</label>
            <textarea class="chat-input" id="chat-input" rows="1" placeholder="Ask about a ticker, sector or forecast…" ${busy ? 'disabled' : ''}></textarea>
            <button class="chat-send${busy ? ' is-stop' : ''}" type="submit" id="chat-send" aria-label="${busy ? 'Stop response' : 'Send message'}">
              ${busy ? STOP_SVG : SEND_SVG}
            </button>
          </form>
          <p class="chat-composer-note">Enter to send · Shift + Enter for a new line</p>
        </div>
      </section>
    </div>
  </div>`;
}

function chatSystemPrompt(cachedRows = []) {
  const share = prefs.share;
  const lines = [
    'You are Finanx Assistant, embedded in a browser-based US equity research app.',
    'Use only the supplied context and model output. Do not invent prices, dates or news. If something was not shared with you, say the user has not shared it.',
    'Reply in markdown. Answer as fully as the question needs: be complete and specific, but never pad. Always write a ticker with a dollar sign, like **$NVDA**, on first mention, and use it for every company you name so the app can link each one to its page.',
    'Be direct about uncertainty.',
    prefs.actions
      ? 'Never claim a setting changed unless the app reports it. You can open an order ticket when the user writes a short command such as "buy 5 AAPL" or "sell 10 TSLA at 250"; the user must review and confirm every order, and you must never say an order was sent.'
      : 'You cannot change app settings; if asked, tell the user to use Settings.',
    '',
  ];
  if (share.market) {
    lines.push('Market context:', briefingContext());
    lines.push(suggestionsContext());
  } else lines.push('The user has not shared the market snapshot with you.');
  if (share.forecasts) {
    lines.push(cachedRows.length
      ? `Cached forecasts on this device: ${cachedRows.length}. Newest: ${cachedRows.slice(0, 6).map((row) => `${row.symbol} ${Number.isFinite(row.price) ? `at $${fmtPrice(row.price)}` : ''}`.trim()).join(', ')}.`
      : 'No forecasts cached on this device yet.');
  }
  if (share.news) {
    lines.push(newsItems().length
      ? `Recent headlines: ${newsItems().slice(0, 6).map((n) => `${n.title} (${n.publisher || 'wire'})`).join(' | ')}.`
      : 'No headlines loaded.');
  }
  if (share.watchlist) lines.push(`The user's watchlist: ${[...state.watch].join(', ') || 'empty'}.`);
  return lines.join('\n');
}

function chatCachedLine() {
  const rows = state.cacheRows || [];
  return `Forecasts cached on this device: ${rows.length}. Watchlist: ${[...state.watch].join(', ') || 'empty'}.`;
}

function offlineReply(text) {
  const f = briefingFacts();
  const picks = f.picks.slice(0, 3).map((p) => `**$${p.symbol}** (score ${Math.round(p.score)}${Number.isFinite(p.exp21) ? `, 21-day expected ${fmtPct(p.exp21 * 100, 1)}` : ''})`);
  const lower = text.toLowerCase();
  if (/news|headline/.test(lower)) {
    const items = newsItems().slice(0, 3);
    return items.length
      ? `Here is what the wires are carrying:\n\n${items.map((i) => `- [${i.title}](#/news/${i.id}) — ${i.publisher || 'source'}`).join('\n')}\n\nOpen any story for the full context and the companies involved.`
      : 'No stories are loaded in this session yet. The news feed refreshes with the market snapshot.';
  }
  return [
    `Model answers are off, so this is a read of the cached snapshot rather than a written answer.`,
    ``,
    `- ${f.spy ? `The ${f.spy.name} is ${fmtPct(f.spy.changePct)} at ${fmtIndex(f.spy.price)}` : 'Index data is loading'}, with ${f.b.advancers || 0} advancers against ${f.b.decliners || 0} decliners.`,
    `- ${Math.round(f.b.above50dma || 0)}% of the universe sits above its 50-day average.`,
    `- The ensemble currently favours ${picks.length ? picks.join(', ') : 'nothing strongly; rankings are still filling in'}.`,
    ``,
    chatCachedLine(),
    ``,
    `Connect a model in Settings for written answers.`,
  ].join('\n');
}

async function applyLocalIntent(text) {
  if (!prefs.actions) return null;
  const clean = (text || '').trim();
  /* Only short, direct commands are treated as app actions; long questions
     are always answered by the model. */
  if (!clean || clean.length > 90 || clean.split(/\s+/).length > 14) return null;
  const lower = clean.toLowerCase();

  if (/\b(refresh|update|reload)\b/.test(lower) && /\b(quotes?|prices?|market data|snapshot|data)\b/.test(lower)) {
    try {
      const changed = await refreshQuotes();
      return changed
        ? 'Quotes refreshed from the latest snapshot. Cached forecasts were left intact while the scanner updates what needs it.'
        : 'The quotes are already current. Cached forecasts were left intact.';
    } catch {
      return 'I could not refresh the quotes. Check the connection and try again; the saved forecasts are still available.';
    }
  }

  if (/^(?:show|list|fetch|get|give me|what are)?\s*(?:me\s+)?(?:my\s+|the\s+)?(?:suggested actions?|suggestions?|recommendations?)\??$/i.test(clean)) {
    const list = currentSuggestions();
    if (!list.length) return 'No suggested actions meet the app threshold right now.';
    return [`Here are the current suggested actions:`, '', ...list.map((x) => `- **$${x.symbol}** · ${x.label} — ${x.text}`), '', 'These come from the live rankings and your recorded positions.'].join('\n');
  }

  const trade = clean.match(/^(?:please\s+)?(buy|sell|purchase|short)\s+(?:(\d+(?:\.\d+)?)\s*(?:shares?\s*(?:of\s*)?)?|\$(\d+(?:\.\d+)?)\s*(?:worth\s*)?(?:of\s*)?)?\$?([A-Za-z]{1,5})(?:\s+(?:at|@)\s+\$?(\d+(?:\.\d+)?))?\s*$/i);
  if (trade) {
    const sym = trade[4].toUpperCase();
    const sideWord = trade[1].toLowerCase() === 'sell' || trade[1].toLowerCase() === 'short' ? 'sell' : 'buy';
    const s = stock(sym);
    if (!s) return `I could not find **${sym}** in the scored universe, so I did not open an order.`;
    if (!state.cloud?.signedIn || !cloud.tradingConnections().some((c) => c.status === 'connected')) {
      return 'To place orders from here, sign in and connect a broker with trading access in [Settings](#/settings). Nothing was sent.';
    }
    const qty = trade[2] ? Number(trade[2]) : trade[3] ? Math.floor((Number(trade[3]) / s.price) * 10000) / 10000 : null;
    setTimeout(() => openTradeTicket({ symbol: sym, side: sideWord, quantity: qty, orderType: trade[5] ? 'limit' : 'market', limitPrice: trade[5] || null, source: 'assistant' }), 250);
    return `I opened an order ticket to **${sideWord} ${qty ? `${qty} ` : ''}${sym}**${trade[5] ? ` at $${trade[5]}` : ''}. Nothing is sent until you review it and press the confirm button.`;
  }

  const themeMatch = lower.match(/\b(light|dark)\b/);
  if (themeMatch && /(mode|theme|appearance)/.test(lower)) {
    const next = themeMatch[1];
    if (next !== currentTheme()) {
      document.documentElement.setAttribute('data-theme', next);
      syncThemeChrome(next);
      try { localStorage.setItem('finanx.theme', next); } catch { /* private mode */ }
      refreshPalette();
      $$('[data-theme-set]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.themeSet === next)));
    }
    return `Done — the app is now in ${next} mode.`;
  }

  if (/\b(pause|stop)\b/.test(lower) && /\b(scan|engine|index)/.test(lower)) {
    engine.pause(true);
    updateScanUI();
    return 'Scan paused. Forecasts already cached stay available, and you can restart whenever you like.';
  }
  if (/\b(resume|unpause|restart|start)\b/.test(lower) && /\b(scan|engine|index)/.test(lower)) {
    engine.pause(false);
    updateScanUI();
    return 'Scan resumed. The engine will keep working through the universe in the background.';
  }

  const add = text.match(/\b(?:add|star|watch)\s+\$?([A-Za-z]{1,5})\b/i);
  if (add && /\b(watchlist|watch|track)\b/i.test(text)) {
    const sym = add[1].toUpperCase();
    if (!stock(sym)) return `I could not find **${sym}** in the scored universe, so nothing was added.`;
    if (!state.watch.has(sym)) toggleWatch(sym);
    return `**${sym}** is on your watchlist. Its page is [here](#/stock/${sym}) and it now feeds the For you section in Discover.`;
  }
  const remove = text.match(/\b(?:remove|unstar|drop|delete)\s+\$?([A-Za-z]{1,5})\b/i);
  if (remove && /\b(watchlist|watch|track)\b/i.test(text)) {
    const sym = remove[1].toUpperCase();
    if (state.watch.has(sym)) toggleWatch(sym);
    return `**${sym}** is off your watchlist.`;
  }
  return null;
}

function scrollChat() {
  const log = $('#chat-log');
  if (log) log.scrollTop = log.scrollHeight;
}

function syncChatComposer(session = activeSession()) {
  const busy = chatIsBusy(session?.id);
  const send = $('#chat-send');
  if (send) {
    send.disabled = false;
    send.classList.toggle('is-stop', busy);
    send.innerHTML = busy ? STOP_SVG : SEND_SVG;
    send.setAttribute('aria-label', busy ? 'Stop response' : 'Send message');
  }
  const input = $('#chat-input');
  if (input) input.disabled = busy;
}

function renderChatPanels() {
  const session = activeSession();
  const log = $('#chat-log');
  if (log) {
    log.innerHTML = chatLogHtml(session);
    scrollChat();
  }
  const title = $('#chat-title');
  if (title && session) title.textContent = session.title || 'New chat';
  const list = $('#chat-sessions');
  if (list) list.innerHTML = sessionListHtml(chatSessions());
  syncChatComposer(session);
}

function stopChat(id = state.chat.activeId) {
  const live = chatLive(id);
  if (!live) return;
  live.pending = 'Stopping';
  live.controller.abort();
  const box = document.querySelector('#chat-live');
  if (box) box.innerHTML = liveThoughtsHtml(id);
}

async function requestReply(session) {
  if (!session || chatIsBusy(session.id)) return;
  const trace = [];
  let readyToNotify = false;
  const live = { trace, pending: 'Preparing context', thought: '', controller: new AbortController() };
  state.chat.live.set(session.id, live);
  const isActive = () => state.chat.activeId === session.id;
  const showLive = () => {
    if (!isActive()) return;
    const box = document.querySelector('#chat-live');
    if (box) box.innerHTML = liveThoughtsHtml(session.id);
    scrollChat();
  };
  const finish = () => {
    state.chat.live.delete(session.id);
    if (readyToNotify && !session.removed) {
      if (isActive()) {
        session.unread = false;
      } else {
        session.unread = true;
        toast(`Reply ready · ${session.title || 'New chat'}`, 'default', {
          action: 'Open',
          onAction: () => openChatSession(session.id),
        });
      }
    }
    touchSession(session);
    if (isActive()) renderChatPanels();
    else {
      const list = $('#chat-sessions');
      if (list) list.innerHTML = sessionListHtml(chatSessions());
    }
  };
  if (isActive()) renderChatPanels();

  const timed = async (label, detail, fn) => {
    const started = performance.now();
    live.pending = label;
    showLive();
    const value = await fn();
    const ms = performance.now() - started;
    trace.push({ label, detail: typeof detail === 'function' ? detail(value) : detail, ms });
    live.pending = '';
    showLive();
    return value;
  };

  const lastUser = [...session.messages].reverse().find((m) => m.role === 'user');
  const intent = lastUser
    ? await timed('Checked for an app action', 'theme, scan, watchlist, trades', async () => applyLocalIntent(lastUser.content))
    : null;

  if (intent) {
    session.messages.push({ role: 'assistant', content: intent, trace });
    readyToNotify = true;
    finish();
    return;
  }

  let streamMsg = null;
  let streamIndex = -1;
  let streamBuffer = '';

  try {
    const rows = await timed('Read cached forecasts', (r) => `${(r || []).length} on this device`, () => listForecasts());
    const cached = (rows || []).filter((row) => Number.isFinite(row.savedAt));
    const context = await timed('Built market context', (text) => `${Math.round(text.length / 100) / 10}k characters`, async () => chatSystemPrompt(cached));

    if (!hasAssistant()) {
      const reply = await timed('Composed a reply on device', 'no model key', async () => offlineReply(lastUser?.content || ''));
      session.messages.push({ role: 'assistant', content: reply, trace });
      readyToNotify = true;
    } else {
      const history = session.messages.slice(-14).map((m) => ({ role: m.role, content: m.content }));
      const replyMsg = { role: 'assistant', content: '', trace };
      streamMsg = replyMsg;
      let index = -1;
      let buffer = '';
      let frame = 0;
      let requestStart = 0;
      let firstThoughtAt = 0;
      let firstDeltaAt = 0;
      const paint = () => {
        frame = 0;
        if (index < 0 || !isActive()) return;
        const el = document.querySelector(`.chat-msg[data-msg="${index}"] .chat-text`);
        if (el) el.innerHTML = renderMarkdown(buffer, knownTicker);
        scrollChat();
      };
      const mount = () => {
        if (index >= 0) return;
        session.messages.push(replyMsg);
        index = session.messages.length - 1;
        streamIndex = index;
        if (isActive()) renderChatPanels();
      };
      const onThought = (chunk) => {
        if (live.controller.signal.aborted) return;
        if (!firstThoughtAt) firstThoughtAt = performance.now();
        live.thought += chunk;
        live.pending = 'Reasoning';
        if (index < 0) showLive();
      };
      const onDelta = (chunk) => {
        if (live.controller.signal.aborted) return;
        if (!firstDeltaAt) firstDeltaAt = performance.now();
        buffer += chunk;
        streamBuffer = buffer;
        live.pending = '';
        mount();
        if (!frame) frame = requestAnimationFrame(paint);
      };
      const onReset = () => {
        if (live.controller.signal.aborted) return;
        buffer = '';
        streamBuffer = '';
        if (frame) { cancelAnimationFrame(frame); frame = 0; }
        paint();
      };
      requestStart = performance.now();
      live.pending = `Waiting for ${providerName()}`;
      showLive();
      const reply = await askZai({
        messages: [{ role: 'system', content: context }, ...history],
        thinking: providerDef().native === 'anthropic' || prefs.provider !== 'zai' ? 'off' : 'auto',
        onDelta,
        onThought,
        onReset,
        signal: live.controller.signal,
      });
      if (live.controller.signal.aborted) throw new Error('stopped');
      const endedAt = performance.now();
      const waitingMs = Math.max(1, (firstThoughtAt || firstDeltaAt || endedAt) - requestStart);
      const reasoningMs = firstThoughtAt ? Math.max(1, (firstDeltaAt || endedAt) - firstThoughtAt) : 0;
      const respondingMs = firstDeltaAt ? Math.max(1, endedAt - firstDeltaAt) : 0;
      trace.push({ label: `Waiting for ${providerName()}`, detail: `${history.length} messages sent`, ms: waitingMs });
      if (live.thought.trim()) trace.push({ label: 'Reasoning', detail: live.thought.trim(), ms: reasoningMs });
      trace.push({ label: 'Wrote the reply', detail: `${reply.length} characters streamed`, ms: respondingMs });
      if (index < 0) {
        session.messages.push(replyMsg);
        streamIndex = session.messages.length - 1;
      }
      replyMsg.content = reply;
      replyMsg.trace = trace;
      readyToNotify = true;
    }
  } catch (error) {
    const stopped = live.controller.signal.aborted || /stopped/i.test(error.message || '');
    if (stopped) {
      if (live.thought.trim()) trace.push({ label: 'Reasoning', detail: live.thought.trim() });
      trace.push({ label: 'Stopped', detail: 'You stopped this response.' });
      if (streamMsg && streamIndex >= 0) {
        streamMsg.content = streamBuffer || 'Stopped before a reply was written.';
        streamMsg.trace = trace;
      } else {
        session.messages.push({ role: 'assistant', content: 'Stopped before a reply was written.', trace });
        streamIndex = session.messages.length - 1;
      }
    } else {
      const reason = /fetch|network|cors/i.test(error.message || '')
        ? `the connection to ${providerName()} was blocked or dropped`
        : error.message;
      trace.push({ label: `${providerName()} request failed`, detail: reason, ms: 0 });
      if (streamMsg && streamIndex >= 0) {
        streamMsg.content = streamBuffer || `I could not reach ${providerName()} (${reason}). Your conversation is saved, so you can try again with Regenerate.`;
        streamMsg.trace = trace;
      } else {
        session.messages.push({
          role: 'assistant',
          content: `I could not reach ${providerName()} (${reason}). Your conversation is saved, so you can try again with Regenerate.`,
          trace,
        });
      }
    }
  } finally {
    finish();
  }
}

async function sendChat(raw) {
  const text = (raw || '').trim();
  if (!text) return;
  const session = activeSession();
  if (chatIsBusy(session.id)) return;
  session.unread = false;
  session.messages.push({ role: 'user', content: text });
  if (session.messages.filter((m) => m.role === 'user').length === 1) {
    session.title = text.length > 46 ? `${text.slice(0, 44)}…` : text;
  }
  touchSession(session);
  renderChatPanels();
  await requestReply(session);
}

function beginRename(id) {
  const session = chatSessions().find((s) => s.id === id);
  if (!session) return;
  if (state.chat.activeId !== id) {
    state.chat.activeId = id;
    render();
    return;
  }
  const title = $('#chat-title');
  if (!title) return;
  title.innerHTML = `<input class="input chat-title-input" id="chat-title-input" value="${esc(session.title || '')}" aria-label="Conversation name" />`;
  const input = $('#chat-title-input');
  input.focus();
  input.select();
  const save = () => {
    const value = input.value.trim();
    if (value) session.title = value;
    touchSession(session);
    renderChatPanels();
  };
  input.addEventListener('blur', save);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); input.blur(); }
    if (e.key === 'Escape') { input.removeEventListener('blur', save); renderChatPanels(); }
  });
}

function setChatSidebar(open) {
  state.chat.sidebar = Boolean(open);
  try { localStorage.setItem('finanx.chat.sidebar', open ? '1' : '0'); } catch { /* storage blocked */ }
  syncChatSidebar();
}

function syncChatSidebar() {
  const layout = $('#chat-layout');
  const toggle = $('#chat-side-toggle');
  if (!layout) return;
  const open = state.chat.sidebar !== false;
  layout.classList.toggle('is-collapsed', !open);
  if (toggle) toggle.setAttribute('aria-expanded', String(open));
}

function sizeChat() {
  const layout = $('#chat-layout');
  if (!layout) return;
  const nav = $('.tabbar');
  const navH = nav && getComputedStyle(nav).display !== 'none' ? nav.offsetHeight : 0;
  const top = layout.getBoundingClientRect().top;
  const avail = window.innerHeight - top - navH - 16;
  const height = Math.max(340, Math.round(avail));
  document.documentElement.style.setProperty('--chat-h', `${height}px`);
  if (layout.getBoundingClientRect().height !== height) layout.style.height = `${height}px`;
}

function mountAssistant() {
  if (!state.chat.activeId) activeSession();
  if (window.innerWidth <= 920) {
    state.chat.sidebar = false;
  } else if (state.chat.sidebar === null) {
    let saved = null;
    try { saved = localStorage.getItem('finanx.chat.sidebar'); } catch { /* storage blocked */ }
    state.chat.sidebar = saved === null ? true : saved === '1';
  }
  syncChatSidebar();
  sizeChat();
  renderChatPanels();

  if (!state.chat.sidebarOutside) {
    state.chat.sidebarOutside = true;
    document.addEventListener('click', (e) => {
      if (window.innerWidth > 920 || !state.chat.sidebar) return;
      if (e.target.closest('.chat-list') || e.target.closest('#chat-side-toggle')) return;
      setChatSidebar(false);
    });
  }

  $('#chat-side-toggle')?.addEventListener('click', () => setChatSidebar(true));
  $('#chat-side-close')?.addEventListener('click', () => setChatSidebar(false));

  $('#chat-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const active = activeSession({ create: false });
    if (active && chatIsBusy(active.id)) {
      stopChat(active.id);
      return;
    }
    const input = $('#chat-input');
    if (!input) return;
    const value = input.value;
    input.value = '';
    input.style.height = '';
    sendChat(value);
  });

  $('#chat-input')?.addEventListener('input', (e) => {
    const el = e.target;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 150)}px`;
  });

  $('#chat-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      $('#chat-form')?.requestSubmit();
    }
  });

  $('#chat-new')?.addEventListener('click', () => {
    const session = newSession();
    chatSessions().unshift(session);
    state.chat.activeId = session.id;
    saveSessions(chatSessions());
    if (window.innerWidth <= 920) state.chat.sidebar = false;
    render();
  });

  $('#chat-rename')?.addEventListener('click', () => {
    const session = activeSession({ create: false });
    if (window.innerWidth <= 920) setChatSidebar(false);
    if (session) beginRename(session.id);
  });

  $('#chat-sessions')?.addEventListener('click', (e) => {
    const open = e.target.closest('[data-chat-open]');
    if (open) {
      openChatSession(open.dataset.chatOpen);
      return;
    }
    const del = e.target.closest('[data-chat-del]');
    if (del) {
      const id = del.dataset.chatDel;
      const removing = chatSessions().find((s) => s.id === id);
      if (chatIsBusy(id)) stopChat(id);
      if (removing) removing.removed = true;
      state.chat.sessions = chatSessions().filter((s) => s.id !== id);
      if (state.chat.activeId === id) state.chat.activeId = state.chat.sessions[0]?.id || null;
      saveSessions(state.chat.sessions);
      if (!state.chat.activeId) state.chat.activeId = activeSession().id;
      render();
    }
  });

  $('#chat-log')?.addEventListener('click', (e) => {
    const suggest = e.target.closest('[data-chat-suggest]');
    if (suggest) {
      sendChat(suggest.dataset.chatSuggest);
      return;
    }
    const copy = e.target.closest('[data-chat-copy]');
    if (copy) {
      const session = activeSession({ create: false });
      const msg = session?.messages[Number(copy.dataset.chatCopy)];
      if (msg && navigator.clipboard) navigator.clipboard.writeText(msg.content).then(() => toast('Copied to clipboard')).catch(() => {});
      return;
    }
    const regen = e.target.closest('[data-chat-regen]');
    if (regen) {
      const session = activeSession({ create: false });
      if (!session || chatIsBusy(session.id)) return;
      while (session.messages.length && session.messages[session.messages.length - 1].role === 'assistant') session.messages.pop();
      if (!session.messages.length) return;
      touchSession(session);
      requestReply(session);
      return;
    }
    const edit = e.target.closest('[data-chat-edit]');
    if (edit) {
      const session = activeSession({ create: false });
      if (!session) return;
      const index = Number(edit.dataset.chatEdit);
      const msg = session.messages[index];
      if (!msg) return;
      const bubble = edit.closest('.chat-bubble');
      bubble.innerHTML = `
        <textarea class="input chat-edit" rows="3" aria-label="Edit message">${esc(msg.content)}</textarea>
        <div class="chat-tools">
          <button class="chat-tool" type="button" data-edit-save="1">Save and resend</button>
          <button class="chat-tool" type="button" data-edit-cancel="1">Cancel</button>
        </div>`;
      const area = bubble.querySelector('.chat-edit');
      area.focus();
      bubble.querySelector('[data-edit-cancel]').addEventListener('click', () => renderChatPanels());
      bubble.querySelector('[data-edit-save]').addEventListener('click', () => {
        const value = area.value.trim();
        if (!value) return;
        session.messages[index].content = value;
        session.messages = session.messages.slice(0, index + 1);
        touchSession(session);
        requestReply(session);
      });
    }
  });

  scrollChat();
}

function bindScanControls() {
  $('#scan-pause')?.addEventListener('click', () => {
    const next = !engine.status().paused;
    engine.pause(next);
    updateScanUI();
    toast(next ? 'Scan paused' : 'Scan resumed');
  });
  $('#scan-restart')?.addEventListener('click', () => {
    engine.hardReset();
    updateScanUI();
    toast('Scan restarted from a fresh batch');
  });
  updateScanUI();
}

function mountDiscover() {
  bindScanControls();
  const paint = () => {
    const target = $('#disc-cache');
    if (target) target.innerHTML = discoverCacheHtml();
  };
  loadCacheRows().then(paint);
  clearInterval(state.discoverTimer);
  state.discoverTimer = setInterval(() => { loadCacheRows().then(paint); }, 15000);
}

function mountNews() {
  window.scrollTo({ top: 0 });
}

/* ------------------------------------------------------------------ */
/* Search                                                            */
/* ------------------------------------------------------------------ */

function openSearch() {
  const dialog = $('#search-dialog');
  if (!dialog) return;
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else dialog.setAttribute('open', '');
  const input = $('#search-input');
  input.value = '';
  renderSearch('');
  setTimeout(() => input.focus(), 30);
}

function closeSearch() {
  const dialog = $('#search-dialog');
  if (!dialog) return;
  if (!dialog.open || dialog.classList.contains('is-closing')) return;
  const finish = () => {
    dialog.classList.remove('is-closing');
    if (typeof dialog.close === 'function') dialog.close();
    else dialog.removeAttribute('open');
  };
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) { finish(); return; }
  dialog.classList.add('is-closing');
  setTimeout(finish, 160);
}

function renderSearch(query) {
  const wrap = $('#search-results');
  if (!wrap || !state.index) return;
  const q = query.trim().toLowerCase();
  const all = state.index.stocks;
  const results = (q
    ? all.filter((s) => s.symbol.toLowerCase().includes(q) || (s.name || '').toLowerCase().includes(q))
    : [...all].sort((a, b) => (scoreOf(b.symbol) || 0) - (scoreOf(a.symbol) || 0))
  ).slice(0, 8);

  if (!results.length) {
    wrap.innerHTML = `<p class="search-hint">No match for “${esc(query)}”. Try a ticker like NVDA.</p>`;
    return;
  }
  wrap.innerHTML = results.map((s, i) => `
    <a class="search-item ${i === 0 ? 'is-active' : ''}" href="#/stock/${esc(s.symbol)}" data-search-item>
      <span class="si-main">
        <span class="si-sym" style="display:block">${esc(s.symbol)}</span>
        <span class="si-name" style="display:block">${esc(s.name)}</span>
      </span>
      <span class="si-px">$${fmtPrice(s.price)}<br><span class="${pctClass(s.changePct)}">${fmtPct(s.changePct)}</span></span>
    </a>`).join('');
}

function bindSearch() {
  $('#search-trigger')?.addEventListener('click', openSearch);
  $('#search-close')?.addEventListener('click', closeSearch);
  $('#search-input')?.addEventListener('input', (e) => renderSearch(e.target.value));
  $('#search-input')?.addEventListener('keydown', (e) => {
    const items = $$('[data-search-item]');
    if (!items.length) return;
    const active = document.querySelector('.search-item.is-active');
    let idx = items.indexOf(active);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      idx = (idx + 1) % items.length;
      items.forEach((it) => it.classList.remove('is-active'));
      items[idx].classList.add('is-active');
      items[idx].scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      idx = (idx - 1 + items.length) % items.length;
      items.forEach((it) => it.classList.remove('is-active'));
      items[idx].classList.add('is-active');
      items[idx].scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter') {
      const target = document.querySelector('.search-item.is-active') || items[0];
      e.preventDefault();
      location.hash = target.getAttribute('href');
      closeSearch();
    }
  });
  $('#search-dialog')?.addEventListener('click', (e) => {
    if (e.target.id === 'search-dialog') closeSearch();
    const item = e.target.closest('[data-search-item]');
    if (item) closeSearch();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === '/' && !/input|textarea|select/i.test(document.activeElement?.tagName || '')) {
      e.preventDefault();
      openSearch();
    }
    if ((e.key === 'k' || e.key === 'K') && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      openSearch();
    }
  });
}

/* ------------------------------------------------------------------ */
/* PWA + chrome                                                      */
/* ------------------------------------------------------------------ */

let installPrompt = null;
function bindInstall() {
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    installPrompt = e;
    const btn = $('#install-btn');
    if (btn) btn.hidden = false;
  });
  $('#install-btn')?.addEventListener('click', async () => {
    if (!installPrompt) return;
    installPrompt.prompt();
    const choice = await installPrompt.userChoice;
    if (choice.outcome === 'accepted') {
      $('#install-btn').hidden = true;
      toast('Finanx installed');
    }
    installPrompt = null;
  });
}

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  const controlled = Boolean(navigator.serviceWorker.controller);
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (controlled) window.location.reload();
  });
  const register = () => navigator.serviceWorker.register('sw.js?v=20', { updateViaCache: 'none' }).catch(() => {});
  // Boot is async, so the load event has usually fired already.
  if (document.readyState === 'complete') register();
  else window.addEventListener('load', register, { once: true });
}

/* ------------------------------------------------------------------ */
/* Theme                                                              */
/* ------------------------------------------------------------------ */

const THEME_META = { dark: '#0A0B0D', light: '#F5F6F8' };
const CARD_STYLE_KEY = 'finanx.cards';

function readCardStyle() {
  try {
    return localStorage.getItem(CARD_STYLE_KEY) === 'compact' ? 'compact' : 'standard';
  } catch { return 'standard'; }
}

function currentCardStyle() {
  return state.cards === 'compact' ? 'compact' : 'standard';
}

function applyCardStyle(style) {
  const next = style === 'compact' ? 'compact' : 'standard';
  state.cards = next;
  try { localStorage.setItem(CARD_STYLE_KEY, next); } catch { /* private mode */ }
  render();
}

function currentTheme() {
  return document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
}

function syncThemeChrome(theme = currentTheme()) {
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', THEME_META[theme]);
  $('#theme-toggle')?.setAttribute('aria-pressed', String(theme === 'light'));
}

function applyTheme(theme, { persist = true } = {}) {
  const next = theme === 'light' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', next);
  syncThemeChrome(next);
  if (persist) {
    try { localStorage.setItem('finanx.theme', next); } catch { /* private mode */ }
  }
  refreshPalette();
  render();
}

function bindTheme() {
  syncThemeChrome();
  const btn = $('#theme-toggle');
  if (!btn) return;
  btn.addEventListener('click', () => {
    const next = currentTheme() === 'light' ? 'dark' : 'light';
    applyTheme(next);
    toast(next === 'light' ? 'Light mode' : 'Dark mode');
  });
}

function bindChrome() {
  $('#refresh-btn')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.classList.add('is-spinning');
    try {
      const changed = await refreshQuotes();
      toast(changed ? 'Market data refreshed' : 'Quotes are already current');
    } catch {
      toast('Refresh failed — offline?', 'down');
    } finally {
      setTimeout(() => btn.classList.remove('is-spinning'), 500);
    }
  });

  bindTheme();
  bindSearch();
  bindInstall();
}

/* ------------------------------------------------------------------ */
/* Go                                                                */
/* ------------------------------------------------------------------ */

bindChrome();
boot();

if (new URLSearchParams(location.search).has('debug')) window.finanxDebug = { state, cloud, openTradeTicket, openTradeNotice };
