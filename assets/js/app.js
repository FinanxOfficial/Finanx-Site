import {
  $, $$, esc, fmtPrice, fmtIndex, fmtPct, fmtCompact, fmtNumber, fmtDate, timeAgo,
  dirOf, deltaEl, signalBadge, signalLabel, initials, store, countUp, toast, marketSession,
  STAR_SVG, debounce,
} from './ui.js';
import {
  loadIndex, loadFundamentals, loadStatus, loadHistory, analyzeSymbol, cachedAnalysis,
  getHistory, scanUniverse, resetCaches, resetHistoryCache, hydrateAnalyses, loadNews,
} from './api.js';
import { createChart, sparkline, gaugeSvg, refreshPalette } from './charts.js';
import { patch } from './patch.js';
import { pruneForecasts, listForecasts, clearForecasts, TTL_MS } from './cache.js';
import engine from './engine.js';
import { ABOUT, PRIVACY, TERMS, UPDATED } from './legal.js';
import {
  newSession, loadSessions, saveSessions, renderMarkdown, callZai, streamZai, DEFAULT_MODEL,
  PROVIDERS, DEFAULT_PREFS, loadPrefs, savePrefs, setPersist, clearSavedSessions,
} from './chat.js';
import { ZAI_KEY, ZAI_KEYS, ZAI_MODEL } from './config.js';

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
  return prefs.style === 'detailed' ? 2200 : prefs.style === 'concise' ? 700 : 1200;
}

async function askZai({ messages, timeout = 45000, thinking = 'auto', onDelta = null, onReset = null }) {
  const keys = activeKeys();
  if (!keys.length) throw new Error('no key');
  const base = { provider: prefs.provider, endpoint: activeEndpoint(), model: activeModel(), messages, timeout, maxTokens: maxTokensFor() };
  const start = keyCursor++ % keys.length;
  let lastError = null;
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[(start + i) % keys.length];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        if (typeof onDelta === 'function') return await streamZai({ ...base, key, onDelta });
        return await callZai({ ...base, key, thinking });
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
  watch: new Set(store.get('finanx.watchlist', ['AAPL', 'NVDA', 'MSFT', 'JPM'])),
  route: { name: 'markets', param: null },
  range: '6M',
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
  chat: { sessions: [], activeId: null, busy: false, editing: null, sidebar: null },
  charts: [],
  loadToken: 0,
};

/* ------------------------------------------------------------------ */
/* Boot                                                               */
/* ------------------------------------------------------------------ */

async function boot() {
  try {
    refreshPalette();
    const [index, fundamentals] = await Promise.all([loadIndex(), loadFundamentals()]);
    state.index = index;
    state.fundamentals = fundamentals;
    await restorePool().catch(() => {});
    loadNews().then((news) => { state.news = news; if (state.route.name !== 'stock') softRender(); }).catch(() => {});
    state.scan.total = index.stocks.length;
    state.fcSymbol = index.stocks[0]?.symbol || 'AAPL';
    startEngine();
    render();
    updateLiveMeta();
    // Warm the board from the on-device forecast store while the network
    // wakes up, so a returning visitor sees last session's analysis at once.
    pruneForecasts().catch(() => {});
    hydrateAnalyses().then((count) => {
      if (count > 0) {
        debouncedStreamRefresh();
        updateScanUI();
      }
    });
    loadStatus().then((status) => { state.pipeline = status; updateLiveMeta(); }).catch(() => {});
    startPolling();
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
  if (state.route.name === 'discover') softRender();
}, 300);

/* ------------------------------------------------------------------ */
/* Live status                                                        */
/* ------------------------------------------------------------------ */

let lastBriefRanks = -1;
let lastBriefAt = 0;

function refreshBriefPanel(status) {
  if (state.route.name !== 'markets' || !state.index) return;
  const body = document.querySelector('#brief-body');
  if (!body) return;
  const stamp = document.querySelector('#brief-stamp');
  const aiShown = stamp && /written by|busy|unavailable|writing with/.test(stamp.textContent || '');
  if (status.ranks === lastBriefRanks && Date.now() - lastBriefAt < 20000) return;
  if (aiShown) return;
  lastBriefRanks = status.ranks;
  lastBriefAt = Date.now();
  const hero = briefCallHtml();
  const existing = body.querySelector('.brief-call');
  if (hero && existing) existing.outerHTML = hero;
  else if (hero) body.insertAdjacentHTML('afterbegin', hero);
  const text = document.querySelector('#brief-text');
  if (text && !text.querySelector('.brief-note')) {
    text.innerHTML = renderMarkdown(localBriefing(), knownTicker);
    ensureBriefToggle();
  }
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
        // Forecasts keep their own twelve-hour lifetime. The engine picks up new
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

function startScanReset() {
  engine.invalidate(String(Date.now()));
  updateScanUI();
}

/* ------------------------------------------------------------------ */
/* Router                                                             */
/* ------------------------------------------------------------------ */

function parseRoute() {
  const hash = location.hash.replace(/^#/, '') || '/markets';
  const parts = hash.split('/').filter(Boolean);
  if (parts[0] === 'stock' && parts[1]) return { name: 'stock', param: decodeURIComponent(parts[1]).toUpperCase() };
  if (parts[0] === 'news' && parts[1]) return { name: 'article', param: decodeURIComponent(parts[1]) };
  if (parts[0] === 'screener') return { name: 'markets', param: null };
  const known = ['markets', 'watchlist', 'model', 'settings', 'discover', 'cached', 'news', 'about', 'privacy', 'terms', 'how', 'assistant'];
  if (known.includes(parts[0])) return { name: parts[0], param: null };
  return { name: 'markets', param: null };
}

/* Which top-level tab should look selected for a given route. */
const NAV_PARENT = {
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
  if (['markets', 'discover', 'watchlist', 'assistant', 'settings'].includes(state.route.name)) {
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
    watchlist: viewWatchlist,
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
  patch(main, viewFor(state.route.name)());
  bindStars();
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
  if (state.watch.has(symbol)) state.watch.delete(symbol);
  else state.watch.add(symbol);
  store.set('finanx.watchlist', [...state.watch]);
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
/* Section menu: a sticky horizontal jump bar shared by long pages     */
/* ------------------------------------------------------------------ */

function sectionNavHtml(view, items) {
  const active = state.spy[view] || items[0][0];
  return `<nav class="sect-nav" data-spy-nav="${view}" aria-label="Jump to section">
    <div class="sect-nav-in">${items.map(([id, label]) => `<button class="sect-link" type="button" data-jump="${id}" aria-current="${id === active ? 'true' : 'false'}">${esc(label)}</button>`).join('')}</div>
  </nav>`;
}

function sectionHtml(id, { eyebrow = '', title, meta = '', actions = '' }, body) {
  return `<section class="sect" id="sect-${id}" data-sect="${id}" aria-labelledby="sect-${id}-title">
    <div class="section-head">
      <div>
        ${eyebrow ? `<p class="eyebrow">${esc(eyebrow)}</p>` : ''}
        <h2 id="sect-${id}-title">${esc(title)}</h2>
        ${meta ? `<p class="section-meta">${esc(meta)}</p>` : ''}
      </div>
      ${actions}
    </div>
    ${body}
  </section>`;
}

let spyCleanup = null;
function mountSectionNav(view) {
  if (spyCleanup) { spyCleanup(); spyCleanup = null; }
  const nav = document.querySelector(`[data-spy-nav="${view}"]`);
  if (!nav) return;
  const setActive = (id) => {
    state.spy[view] = id;
    nav.querySelectorAll('[data-jump]').forEach((btn) => {
      const on = btn.dataset.jump === id;
      btn.setAttribute('aria-current', on ? 'true' : 'false');
      if (on) {
        const box = nav.querySelector('.sect-nav-in');
        const target = btn.offsetLeft - (box.clientWidth - btn.offsetWidth) / 2;
        if (box.scrollWidth > box.clientWidth) box.scrollTo({ left: target, behavior: 'smooth' });
      }
    });
  };
  let lock = 0;
  let settle = 0;
  nav.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-jump]');
    if (!btn) return;
    const el = document.getElementById(`sect-${btn.dataset.jump}`);
    if (!el) return;
    lock = Date.now() + 700;
    setActive(btn.dataset.jump);
    clearTimeout(settle);
    settle = setTimeout(() => { lock = 0; onScroll(); }, 900);
    el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
  let frame = 0;
  const onScroll = () => {
    if (frame || Date.now() < lock) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      const sects = [...document.querySelectorAll('[data-sect]')];
      if (!sects.length) return;
      let current = sects[0].dataset.sect;
      for (const el of sects) {
        if (el.getBoundingClientRect().top <= Math.max(200, window.innerHeight * 0.3)) current = el.dataset.sect;
      }
      if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 40) {
        current = sects[sects.length - 1].dataset.sect;
      }
      if (current !== state.spy[view]) setActive(current);
    });
  };
  window.addEventListener('scroll', onScroll, { passive: true });
  spyCleanup = () => { window.removeEventListener('scroll', onScroll); cancelAnimationFrame(frame); clearTimeout(settle); };
  onScroll();
}

/* ------------------------------------------------------------------ */
/* Views — Markets                                                    */
/* ------------------------------------------------------------------ */

const MARKET_SECTIONS = [
  ['brief', 'Daily brief'],
  ['news', 'News'],
  ['market', 'Today’s market'],
  ['picks', 'Recommendations'],
  ['movers', 'Movers'],
];

function viewMarkets() {
  const d = state.index;
  if (!d) return '';
  const breadth = d.breadth || {};
  const advancingPct = breadth.universe ? (breadth.advancers / breadth.universe) * 100 : 0;
  const session = marketSession();
  const stocksByChange = [...d.stocks].filter((s) => Number.isFinite(s.changePct));
  const gainers = [...stocksByChange].sort((a, b) => b.changePct - a.changePct).slice(0, 5);
  const losers = [...stocksByChange].sort((a, b) => a.changePct - b.changePct).slice(0, 5);

  return `
  <div class="view">
    <div class="ticker-tape" aria-label="Index ticker tape">
      ${d.indices.map((i) => `
        <span class="tape-item">
          <span class="sym">${esc(i.symbol.replace('^', ''))}</span>
          <span class="px">${fmtIndex(i.price)}</span>
          <span class="ch ${pctClass(i.changePct)}">${fmtPct(i.changePct)}</span>
        </span><span class="tape-sep" aria-hidden="true"></span>`).join('')}
      <span class="tape-item"><span class="sym">UNIVERSE</span><span class="px">${d.stocks.length}</span><span class="ch flat">tickers</span></span>
    </div>

    <div class="view-head">
      <div>
        <p class="eyebrow">US equities · ${esc(session.label)}</p>
        <h1>Market overview</h1>
        <p class="view-sub">Hybrid ML scores on ${d.stocks.length} US equities. The scan finds new names on every data refresh, and the models keep forecasting on your device.</p>
        <p class="view-sub" data-discovery style="color:var(--text-faint);font-size:var(--text-xs)"></p>
      </div>
      <div class="view-actions">
        <span class="chip" id="scan-chip" data-tone="amber">${engine.status().running ? 'Engine live' : 'Models ready'}</span>
        <span class="chip">${scanBadge()}</span>
      </div>
    </div>

    ${sectionNavHtml('markets', MARKET_SECTIONS)}

    ${sectionHtml('brief', { eyebrow: 'Assistant', title: 'Daily brief', meta: 'What matters in the market, written fresh from the latest snapshot.' }, briefingPanelHtml())}

    ${newsSectionHtml(5)}

    ${sectionHtml('market', { eyebrow: 'Live snapshot', title: 'Today’s market', meta: `Indices, the S&P 500 trend, breadth and sector performance for the ${session.label.toLowerCase()} session.` }, `
    <div class="index-strip stagger card-grid">
      ${d.indices.map((i) => `
        <article class="watch-card idx-card">
          <div class="top">
            <div style="min-width:0">
              <div class="sym">${esc(i.name)}</div>
              <div class="nm">${esc(i.symbol.replace('^', ''))}</div>
            </div>
          </div>
          <div class="px">${fmtIndex(i.price)} ${deltaEl(i.changePct)}</div>
          <div class="spark">${sparkline(i.spark, { width: 220, height: 34, color: i.changePct >= 0 ? 'var(--up)' : 'var(--down)' })}</div>
        </article>`).join('')}
    </div>

    <div class="layout-split">
      <section class="panel panel-fill" aria-labelledby="pulse-title">
        <div class="panel-head">
          <h3 id="pulse-title">Market pulse · SPY</h3>
          <div class="segmented" role="group" aria-label="Chart range">
            ${['1M', '3M', '6M', '1Y'].map((r) => `<button data-market-range="${r}" aria-pressed="${state.range === r}">${r}</button>`).join('')}
          </div>
        </div>
        <div class="chart-wrap" id="market-chart"></div>
        <div class="chart-legend">
          <span style="color:var(--text-muted)"><i class="legend-dash" style="background:#e9ebee"></i> S&amp;P 500 ETF</span>
          <span style="color:var(--blue)"><i class="legend-dash" style="background:currentColor"></i> SMA 50</span>
          <span style="color:var(--violet)"><i class="legend-dash" style="background:currentColor"></i> SMA 200</span>
        </div>
      </section>

      <div class="stack">
        <section class="panel" aria-labelledby="breadth-title">
          <div class="panel-head">
            <h3 id="breadth-title">Market breadth</h3>
            <span class="panel-meta">${breadth.universe || 0} equities</span>
          </div>
          <div class="panel-body breadth-body">
            <div class="breadth-figure">
              <div class="gauge" style="width:112px;height:112px">
                ${gaugeSvg(breadth.above50dma || 0, { size: 112 })}
                <div class="gauge-val"><div><strong>${Math.round(breadth.above50dma || 0)}%</strong><span>above 50d</span></div></div>
              </div>
            </div>
            <div class="breadth-stats">
              <div class="breadth-stat"><span>Advancing</span><strong class="up">${breadth.advancers || 0}</strong></div>
              <div class="breadth-stat"><span>Declining</span><strong class="down">${breadth.decliners || 0}</strong></div>
              <div class="breadth-stat"><span>Unchanged</span><strong class="flat">${breadth.unchanged || 0}</strong></div>
              <div class="breadth-stat"><span>Advance share</span><strong>${advancingPct.toFixed(0)}%</strong></div>
            </div>
          </div>
        </section>

        <section class="panel" aria-labelledby="sector-title">
          <div class="panel-head">
            <h3 id="sector-title">Sector session</h3>
          </div>
          <div class="panel-body" style="padding-block:var(--space-2)">
            ${(d.sectors || []).map((s) => {
              const max = Math.max(...d.sectors.map((x) => Math.abs(x.changePct || 0)), 0.5);
              const w = Math.max(4, (Math.abs(s.changePct || 0) / max) * 100);
              return `<div class="bar-row">
                <span class="label">${esc(s.name)}</span>
                <span class="bar-track"><i class="bar-fill" data-dir="${s.changePct >= 0 ? 'up' : 'down'}" data-w="${w}"></i></span>
                <span class="val ${pctClass(s.changePct)}">${fmtPct(s.changePct)}</span>
              </div>`;
            }).join('')}
          </div>
        </section>
      </div>
    </div>`)}

    ${sectionHtml('picks', { eyebrow: 'Model output', title: 'Recommendations', meta: 'Ranked on predicted 21-day return as the on-device engine finishes forecasts.' }, `
    <section class="panel" aria-labelledby="picks-title">
      <div class="panel-head">
        <h3 id="picks-title">Live recommendations</h3>
        <span class="panel-meta" data-rank-meta>ranked on predicted return</span>
      </div>
      <div id="ml-picks">${topPicksHtml()}</div>
      <div class="engine-foot">
        <span><b data-engine-ranked>0</b> ranked</span>
        <span><b data-engine-coverage>0%</b> scanned</span>
        <span><b data-engine-rate>0/min</b> forecasts</span>
        <span><b data-engine-queue>0</b> queued</span>
      </div>
    </section>`)}

    ${sectionHtml('movers', { eyebrow: 'Session', title: 'Movers', meta: 'The biggest gains and falls across the universe today.' }, `
    <div class="layout-split-even">
      <section class="panel" aria-labelledby="gain-title">
        <div class="panel-head">
          <h3 id="gain-title"><span class="up">▲</span> Session leaders</h3>
        </div>
        <div class="mover-list">${gainers.map(moverRow).join('')}</div>
      </section>
      <section class="panel" aria-labelledby="lose-title">
        <div class="panel-head">
          <h3 id="lose-title"><span class="down">▼</span> Session laggards</h3>
        </div>
        <div class="mover-list">${losers.map(moverRow).join('')}</div>
      </section>
    </div>`)}

    <div class="disclaimer">
      Finanx is a research and visualisation tool. Scores and forecasts are statistical estimates derived from price history and company data, not investment advice. Markets involve risk; past behaviour does not guarantee future results.
    </div>
  </div>`;
}

function moverRow(s) {
  return `<a class="mover-row" href="#/stock/${esc(s.symbol)}">
    <span style="min-width:0">
      <span class="sym" style="display:block">${esc(s.symbol)}</span>
      <span class="co" style="display:block">${esc(s.name)}</span>
    </span>
    <span class="px">$${fmtPrice(s.price)}</span>
    <span class="ch ${pctClass(s.changePct)}">${fmtPct(s.changePct)}</span>
  </a>`;
}

function topPicksHtml() {
  if (!state.index) return '';
  const ranked = engine.top(6);
  if (ranked.length) {
    return `<div class="pick-list">${ranked.map((r) => {
      const s = stock(r.symbol) || { name: r.symbol, symbol: r.symbol };
      return `<a class="pick-row" href="#/stock/${esc(r.symbol)}">
        <span class="psym">${esc(r.symbol)}</span>
        <span class="pname">${esc(s.name)}</span>
        <span class="pscore">${Math.round(r.score)}</span>
        <span class="pfc ${pctClass(r.exp21)}">${fmtPct(r.exp21 * 100, 1)}</span>
        ${signalBadge(r.signal)}
      </a>`;
    }).join('')}</div>
    <p class="pick-note">Ranked by expected 21-day return, weighted by model confidence. Re-ranks as the background engine finishes forecasts.</p>`;
  }

  const scored = state.index.stocks
    .map((s) => ({ stock: s, a: analysis(s.symbol) }))
    .filter((x) => x.a)
    .sort((x, y) => y.a.score - x.a.score)
    .slice(0, 5);

  if (!scored.length) {
    return `<div class="panel-body">
      <div class="skel skel-line" style="width:70%"></div>
      <div class="skel skel-line" style="width:90%"></div>
      <div class="skel skel-line" style="width:55%"></div>
      <p class="scan-status" style="margin-top:var(--space-4)"><span class="scan-track"><i data-scan-bar></i></span><span data-scan-text>Scoring…</span></p>
    </div>`;
  }

  return `<div class="pick-list">${scored.map(({ stock: s, a }) => `
    <a class="pick-row" href="#/stock/${esc(s.symbol)}">
      <span class="psym">${esc(s.symbol)}</span>
      <span class="pname">${esc(s.name)}</span>
      <span class="pscore">${Math.round(a.score)}</span>
      <span class="pfc ${pctClass(a.exp21)}">${fmtPct(a.exp21 * 100, 1)}</span>
      ${signalBadge(a.signal)}
    </a>`).join('')}</div>`;
}

function refreshMarketLists() {
  patch($('#ml-picks'), topPicksHtml(), { reorder: allowReorder('picks', 15000) });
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
        <div style="margin-top:var(--space-3);display:flex;gap:var(--space-2);justify-content:inherit">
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
            ${['1M', '3M', '6M', '1Y', '2Y'].map((r) => `<button data-range="${r}" aria-pressed="${state.range === r}">${r}</button>`).join('')}
          </div>
        </div>
      </div>
      <div class="chart-wrap" id="stock-chart" style="min-height:310px"></div>
      <div class="chart-legend">
        <span style="color:#e9ebee"><i class="legend-dash" style="background:currentColor"></i> Close</span>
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
/* Views — Watchlist                                                  */
/* ------------------------------------------------------------------ */

function viewWatchlist() {
  const symbols = [...state.watch].filter((s) => stock(s));
  return `
  <div class="view">
    <div class="view-head">
      <div>
        <p class="eyebrow">Tracked names</p>
        <h1>Watchlist</h1>
        <p class="view-sub">Your saved tickers with live model signals. Stored on this device.</p>
      </div>
      <div class="view-actions">
        <button class="btn btn-sm" type="button" data-open-search>Add tickers</button>
      </div>
    </div>
    <div id="watch-content">${watchContent(symbols)}</div>
  </div>`;
}

function watchContent(symbols) {
  if (!symbols.length) {
    return `<div class="empty">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4l2.5 5.3 5.5.7-4 4 1 5.5-5-2.8-5 2.8 1-5.5-4-4 5.5-.7z"/></svg>
      <h3>Your watchlist is empty</h3>
      <p>Star a ticker from any stock page to track its signal here.</p>
      <button class="btn btn-primary" type="button" data-open-search>Search stocks</button>
    </div>`;
  }
  const rows = symbols.map((sym) => ({ sym, s: stock(sym), a: analysis(sym) }));
  const scored = rows.filter((r) => r.a);
  const avgScore = scored.length ? scored.reduce((t, r) => t + r.a.score, 0) / scored.length : null;
  const bulls = scored.filter((r) => r.a.score >= 58).length;
  const avg30 = scored.length ? scored.reduce((t, r) => t + r.a.exp21, 0) / scored.length : null;
  const leader = rows.slice().sort((x, y) => y.s.changePct - x.s.changePct)[0];

  const summary = `<section class="panel" style="margin-bottom:var(--space-5)">
    <div class="panel-head"><h2>Watchlist summary</h2><span class="panel-meta">${scored.length} of ${symbols.length} scored</span></div>
    <dl class="stat-grid">
      <div class="stat"><dt>Average score</dt><dd>${avgScore === null ? '—' : Math.round(avgScore)}</dd></div>
      <div class="stat"><dt>Bullish signals</dt><dd>${bulls} / ${scored.length || 0}</dd></div>
      <div class="stat"><dt>Average 30d forecast</dt><dd class="${avg30 === null ? '' : pctClass(avg30)}">${avg30 === null ? '—' : fmtPct(avg30 * 100, 1)}</dd></div>
      <div class="stat"><dt>Today's leader</dt><dd>${esc(leader.s.symbol)} <span class="${pctClass(leader.s.changePct)}">${fmtPct(leader.s.changePct)}</span></dd></div>
    </dl>
  </section>`;

  return `${summary}<div class="watch-grid stagger card-grid">${symbols.map((sym) => {
    const s = stock(sym);
    const a = analysis(sym);
    return `<a class="watch-card" href="#/stock/${esc(sym)}">
      <div class="top">
        <div style="min-width:0">
          <div class="sym">${esc(sym)}</div>
          <div class="nm">${esc(s.name)}</div>
        </div>
        ${starButton(sym)}
      </div>
      <div class="px">$${fmtPrice(s.price)} ${deltaEl(s.changePct)}</div>
      <div class="spark">${sparkline(s.spark, { width: 220, height: 34 })}</div>
      <div class="foot">
        ${signalBadge(a ? a.signal : 'scan')}
        <span class="mono" style="font-size:0.6875rem;color:${a && a.exp21 >= 0 ? 'var(--up)' : a ? 'var(--down)' : 'var(--text-faint)'}">
          ${a ? `30d ${fmtPct(a.exp21 * 100, 1)}` : 'scoring…'}
        </span>
      </div>
    </a>`;
  }).join('')}</div>`;
}

function refreshWatchlist() {
  const el = $('#watch-content');
  if (!el) return;
  const symbols = [...state.watch].filter((s) => stock(s));
  patch(el, watchContent(symbols));
  bindStars();
}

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

const SETTINGS_SECTIONS = [
  ['appearance', 'Appearance'],
  ['assistant', 'Assistant'],
  ['cache', 'Cached forecasts'],
  ['offline', 'Offline'],
  ['about', 'About'],
];

function viewSettings() {
  const theme = currentTheme();
  return `
  <div class="view">
    <div class="view-head">
      <div>
        <p class="eyebrow">This device</p>
        <h1>Settings</h1>
        <p class="view-sub">What Finanx keeps on this device, how much space it takes, and how the assistant talks to its model.</p>
      </div>
    </div>

    ${sectionNavHtml('settings', SETTINGS_SECTIONS)}

    ${sectionHtml('appearance', { eyebrow: 'Display', title: 'Appearance' }, `
    <section class="panel">
      <div class="panel-head"><h3>Colour theme</h3><span class="panel-meta">follows your system until you choose</span></div>
      <div class="panel-body">
        <div class="segmented" role="group" aria-label="Colour theme">
          <button type="button" data-theme-set="dark" aria-pressed="${theme === 'dark'}">Dark</button>
          <button type="button" data-theme-set="light" aria-pressed="${theme === 'light'}">Light</button>
        </div>
      </div>
    </section>`)}

    ${sectionHtml('assistant', { eyebrow: 'Chat and briefings', title: 'Assistant' }, `<div class="asst-settings" id="asst-settings">${assistantSettingsHtml()}</div>`)}

    ${sectionHtml('cache', { eyebrow: 'Storage', title: 'Cached forecasts' }, `
    <section class="panel">
      <div class="panel-head">
        <h3>On this device</h3>
        <span class="panel-meta" id="cs-stamp">Reading device storage…</span>
      </div>
      <div class="panel-body">
        <p class="prose" style="font-size:var(--text-sm);margin-bottom:var(--space-4)">Each forecast is stored in this browser for twelve hours, or until the live price moves far enough to invalidate it. The newest few are previewed here.</p>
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

    ${sectionHtml('offline', { eyebrow: 'App', title: 'Offline and install' }, `
    <section class="panel">
      <div class="panel-head"><h3>Progressive web app</h3><span class="panel-meta">progressive web app</span></div>
      <div class="panel-body">
        <p class="prose" style="font-size:var(--text-sm)">Installing Finanx keeps the app shell, the latest market snapshot and your cached forecasts available without a connection. Use your browser's install control, or the install button in the header when it appears.</p>
      </div>
    </section>`)}

    ${sectionHtml('about', { eyebrow: 'Finanx', title: 'About' }, `
    <section class="panel">
      <div class="panel-head"><h3>Legal and background</h3><span class="panel-meta">last updated ${esc(UPDATED)}</span></div>
      <div class="panel-body">
        <p class="prose" style="font-size:var(--text-sm);margin-bottom:var(--space-4)">Finanx is an educational market research tool. It scores US equities with a machine-learning ensemble that runs entirely in your browser, over price history published from yfinance. It is not a broker, it does not hold money, and it cannot place orders.</p>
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
    <span class="toggle-copy"><strong>${esc(label)}</strong><small>${esc(hint)}</small></span>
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
        <p class="scan-status" data-note>${def.builtin
          ? 'The included Z.AI free-tier model needs nothing from you. Pick another provider to use your own account instead.'
          : `Your key is saved only in this browser and is sent only to ${def.custom ? 'the endpoint above' : def.short}. It is never sent to Finanx. Providers bill your own account. ${def.native ? 'Calls go straight from the browser.' : ''}`}</p>
        <div class="asst-actions">
          <button class="btn btn-sm btn-primary" id="asst-test" type="button">Test connection</button>
          <a class="btn btn-sm" href="#/assistant">Open assistant</a>
          <span class="asst-test-result" id="asst-test-result" role="status" aria-live="polite"></span>
        </div>
      </div>
    </section>

    <section class="panel">
      <div class="panel-head"><h3>Data access</h3><span class="panel-meta">what the model can see</span></div>
      <div class="panel-body asst-form">
        <p class="scan-status" data-note>Your messages and anything switched on below are sent from this browser to ${esc(def.custom ? 'your endpoint' : def.short)} with each request. Anything switched off is never included.</p>
        ${SHARE_ROWS.map(([id, label, hint]) => toggleRow(`share.${id}`, label, hint, prefs.share[id])).join('')}
      </div>
    </section>

    <section class="panel">
      <div class="panel-head"><h3>Your settings</h3><span class="panel-meta">behaviour and privacy</span></div>
      <div class="panel-body asst-form">
        <label class="field"><span>Answer length</span>
          <span class="segmented" role="group" aria-label="Answer length">
            ${[['concise', 'Concise'], ['balanced', 'Balanced'], ['detailed', 'Detailed']].map(([id, label]) => `<button type="button" data-style="${id}" aria-pressed="${prefs.style === id}">${label}</button>`).join('')}
          </span>
        </label>
        ${toggleRow('briefing', 'Write the daily brief with the model', 'Needs the market snapshot to be shared. Otherwise the brief is built on device.', prefs.briefing)}
        ${toggleRow('actions', 'Let the assistant change app settings', 'Short commands like “dark mode” or “pause scan” run in the app.', prefs.actions)}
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
  const afterChange = () => { savePrefs(prefs); status(); };

  root.addEventListener('change', (e) => {
    const t = e.target;
    if (t.id === 'asst-provider') {
      prefs.provider = t.value;
      savePrefs(prefs);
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
      expiresIn: (entry.savedAt || 0) + TTL_MS - Date.now(),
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
      <td>${r.expiresIn > 0 ? `in ${fmtSpan(r.expiresIn)}` : '<span class="flat">expired</span>'}</td>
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
}

function mountSettings() {
  $$('[data-theme-set]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.themeSet;
      if (next === currentTheme()) return;
      applyTheme(next);
    });
  });

  $('#cs-clear')?.addEventListener('click', async () => {
    await clearForecasts();
    state.cacheRows = [];
    renderCacheTable({ preview: true });
    toast('Cached forecasts cleared from this device');
  });

  mountAssistantSettings();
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
        <p class="eyebrow">Architecture</p>
        <h1>How Finanx works</h1>
        <p class="view-sub">A static-first PWA: yfinance snapshots on a schedule, machine learning in a Web Worker, zero server in the loop.</p>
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

const RANGE_DAYS = { '1M': 21, '3M': 63, '6M': 126, '1Y': 252, '2Y': 99999 };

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

function mountView() {
  state.loadToken++;
  if (spyCleanup) { spyCleanup(); spyCleanup = null; }
  clearInterval(state.cacheTimer);
  clearInterval(state.discoverTimer);
  hideTooltip();
  bindStars();

  const route = state.route;

  if (route.name === 'markets') {
    mountPriceChart('market-chart', 'SPY', { showMA: true });
    $$('[data-market-range]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.range = btn.dataset.marketRange;
        $$('[data-market-range]').forEach((b) => b.setAttribute('aria-pressed', String(b === btn)));
        destroyCharts();
        mountPriceChart('market-chart', 'SPY', { showMA: true });
      });
    });
    requestAnimationFrame(() => {
      $$('.bar-fill[data-w]').forEach((el) => { el.style.width = `${el.dataset.w}%`; });
    });
  }

  if (route.name === 'markets') {
    $('#brief-follow')?.addEventListener('click', () => startBriefFollowUp());
    $('#brief-more')?.addEventListener('click', () => {
      const text = $('#brief-text');
      if (!text) return;
      text.classList.toggle('is-clamped');
      ensureBriefToggle();
    });
    ensureBriefToggle();
    ensureAiBriefing();
  }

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
  }

  if (route.name === 'settings') {
    mountSettings();
  }

  if (['markets', 'discover', 'settings'].includes(route.name)) mountSectionNav(route.name);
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

function newsSectionHtml(limit = 5) {
  const items = newsItems().slice(0, limit);
  return sectionHtml('news', {
    eyebrow: 'From the wires',
    title: 'Market news',
    actions: '<a class="btn btn-sm" href="#/news">Open news</a>',
  }, items.length
    ? `<div class="news-grid">${items.map((i) => newsCardHtml(i)).join('')}</div>`
    : `<div class="panel"><div class="panel-body"><div class="skel skel-line" style="width:70%"></div><div class="skel skel-line" style="width:45%"></div><div class="skel skel-line" style="width:55%"></div></div></div>`);
}

function viewNews() {
  const items = newsItems();
  return `
  <div class="view">
    <div class="view-head">
      <div>
        <p class="eyebrow">Headlines · ${items.length} stories</p>
        <h1>News</h1>
        <p class="view-sub">Business and market reporting from the wires, with the Finanx context attached to every story.</p>
      </div>
      <div class="view-actions">
        <a class="btn btn-sm" href="#/discover">Discover</a>
      </div>
    </div>
    ${items.length
      ? `<div class="news-grid news-grid-wide">${items.map((i) => newsCardHtml(i)).join('')}</div>`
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
        <p class="eyebrow">${esc(item.publisher || 'News')}</p>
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
  const risk = 'The risk is breadth: if advancers roll over, single-name strength rarely holds. Sizes are guidance, and forecasts are ranges rather than promises.';
  return [open, '', tape, '', risk].join('\n');
}

const BRIEF_KEY = 'finanx.brief.v2';

function readBriefCache() {
  try {
    const raw = localStorage.getItem(BRIEF_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}

function briefingText() {
  const cached = readBriefCache();
  if (cached && cached.stamp && cached.stamp === state.index?.generatedAt && cached.text) return cached.text;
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

function briefSummaryText() {
  const el = document.querySelector('#brief-text');
  if (!el) return briefingText();
  const clone = el.cloneNode(true);
  clone.querySelectorAll('.brief-note').forEach((node) => node.remove());
  const blocks = [...clone.querySelectorAll('p, li')]
    .map((node) => node.textContent.trim())
    .filter(Boolean);
  const text = (blocks.length ? blocks.join('\n\n') : clone.textContent.trim()).trim();
  return text || briefingText();
}

function startBriefFollowUp() {
  const summary = briefSummaryText();
  const session = newSession('Briefing follow up');
  session.messages.push({
    role: 'user',
    content: `Here is today's Finanx briefing:\n\n${summary}\n\nWhat should I watch from here?`,
  });
  state.chat.sessions.unshift(session);
  state.chat.activeId = session.id;
  saveSessions(state.chat.sessions);
  if (location.hash === '#/assistant') render();
  else location.hash = '#/assistant';
  window.setTimeout(() => requestReply(session), 120);
}

function briefToggleHtml() {
  return `<button class="link-btn brief-more" id="brief-more" type="button">Show full text</button>`;
}

function briefCallHtml() {
  const pick = briefPick();
  if (!pick) return '';
  const exp = Number.isFinite(pick.exp21) ? fmtPct(pick.exp21 * 100, 1) : '—';
  return `<div class="brief-call">
    <div class="brief-call-main">
      <span class="brief-call-label">Top model pick</span>
      <a class="brief-call-sym" href="#/stock/${esc(pick.symbol)}">$${esc(pick.symbol)}</a>
      <span class="brief-call-name">${esc(pick.name)}</span>
    </div>
    <dl class="brief-call-stats">
      <div><dt>Score</dt><dd>${Math.round(pick.score)}</dd></div>
      <div><dt>30d view</dt><dd class="${pctClass(pick.exp21)}">${exp}</dd></div>
      <div><dt>Suggested size</dt><dd>${pick.size}%</dd></div>
    </dl>
    <p class="brief-call-note">Position size is guidance for a diversified book, not a recommendation to concentrate.</p>
  </div>`;
}

function ensureBriefToggle() {
  const text = document.querySelector('#brief-text');
  const more = document.querySelector('#brief-more');
  if (!text || !more) return;
  const overflows = text.scrollHeight - text.clientHeight > 4;
  more.hidden = !overflows && text.classList.contains('is-clamped');
  if (!text.classList.contains('is-clamped')) more.hidden = true;
  more.textContent = text.classList.contains('is-clamped') ? 'Show full text' : 'Show less';
}

function paintBriefText(text, { note = '' } = {}) {
  const target = document.querySelector('#brief-text');
  if (!target) return;
  target.classList.add('is-clamped');
  target.innerHTML = renderMarkdown(text, knownTicker) + note;
  ensureBriefToggle();
}

async function ensureAiBriefing(force = false) {
  if (!briefingAllowed() || !state.index) return;
  const cached = readBriefCache();
  const hasCache = cached && cached.stamp === state.index.generatedAt && cached.text && (cached.via || 'zai') === prefs.provider;
  if (!force && hasCache) {
    paintBriefText(cached.text);
    const stamp = document.querySelector('#brief-stamp');
    if (stamp) stamp.textContent = `written by ${providerName()}`;
    return;
  }
  if (state.briefBusy) return;
  if (!force && Date.now() < (state.briefRetryAt || 0)) return;
  const body = document.querySelector('#brief-body');
  if (!body) return;
  state.briefBusy = true;
  body.setAttribute('data-busy', 'true');
  const stampBusy = document.querySelector('#brief-stamp');
  if (stampBusy) stampBusy.textContent = `writing with ${providerName()}…`;
  const pick = briefPick();
  const sizeNote = pick ? `The model ranks $${pick.symbol} highest today. Suggested position size is ${pick.size}% of a diversified book.` : '';
  try {
    const text = await askZai({
      timeout: 30000,
      thinking: 'off',
      messages: [
        {
          role: 'system',
          content: 'You are Finanx Assistant, an equity market analyst writing the compact opening briefing inside a research app. Use the supplied snapshot only. Write 90 to 120 words in two short paragraphs, no headings and no bullet lists. Open with the single strongest idea from the model rankings and the suggested position size as a percentage of a diversified book. Never invent share counts or dollar allocations. Then the market backdrop and one concrete risk. Bold every ticker like **$NVDA**. Be specific with numbers from the snapshot. No disclaimers beyond a short closing clause.',
        },
        { role: 'user', content: `Write today's compact briefing from this snapshot. ${sizeNote}\n\n${briefingContext()}` },
      ],
    });
    try {
      localStorage.setItem(BRIEF_KEY, JSON.stringify({ stamp: state.index.generatedAt, text, via: prefs.provider }));
    } catch { /* storage full */ }
    const stamp = document.querySelector('#brief-stamp');
    if (stamp) stamp.textContent = `written by ${providerName()}`;
    paintBriefText(text);
    state.briefRetryAt = 0;
  } catch (error) {
    const busy = /429|overloaded|1305|rate limit|timed out/i.test(error?.message || '');
    const stamp = document.querySelector('#brief-stamp');
    if (stamp) stamp.textContent = busy ? `${providerName()} busy` : `${providerName()} unavailable`;
    const note = `<p class="brief-note">${busy ? `${providerName()} is busy right now, so this is the on-device summary.` : `${providerName()} could not be reached just now, so this is the on-device summary.`}</p>`;
    const target = document.querySelector('#brief-text');
    if (target && !target.querySelector('.brief-note')) target.insertAdjacentHTML('beforeend', note);
    state.briefRetryAt = Date.now() + 4 * 60 * 1000;
  } finally {
    state.briefBusy = false;
    body.removeAttribute('data-busy');
  }
}

function briefingPanelHtml() {
  return `<section class="panel assistant-panel brief-panel" aria-labelledby="brief-title">
    <div class="panel-head">
      <h3 id="brief-title">Finanx Assistant</h3>
      <span class="panel-meta" id="brief-stamp">${briefingAllowed() ? 'market briefing' : 'on-device summary'}</span>
    </div>
    <div class="panel-body brief-body" id="brief-body">
      ${briefCallHtml()}
      <div class="brief-text is-clamped" id="brief-text">${renderMarkdown(briefingText(), knownTicker)}</div>
      ${briefToggleHtml()}
    </div>
    <div class="panel-foot">
      <button class="btn btn-sm btn-primary" id="brief-follow" type="button">Follow up</button>
      <span class="panel-foot-note">Opens a chat with this briefing</span>
    </div>
  </section>`;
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

function discoverCardHtml(row, reason = '') {
  const { s, a } = row;
  const score = a && Number.isFinite(a.score) ? Math.round(a.score) : null;
  const exp = a && Number.isFinite(a.exp21) ? fmtPct(a.exp21 * 100, 1) : null;
  return `<a class="watch-card disc-card" href="#/stock/${esc(s.symbol)}">
    <div class="top">
      <div style="min-width:0">
        <div class="sym">${esc(s.symbol)}</div>
        <div class="nm">${esc(s.name)}</div>
      </div>
      ${score === null ? '' : `<span class="disc-score" title="Model score">${score}</span>`}
    </div>
    <div class="px">$${fmtPrice(s.price)} ${deltaEl(s.changePct)}</div>
    <div class="spark">${sparkline(s.spark, { width: 220, height: 34 })}</div>
    <div class="foot">
      ${signalBadge(a ? a.signal : 'scan')}
      <span class="disc-exp ${a && a.exp21 >= 0 ? 'up' : a ? 'down' : ''}">${exp ? `30d ${exp}` : 'scoring…'}</span>
    </div>
    ${reason ? `<p class="disc-reason">${esc(reason)}</p>` : ''}
  </a>`;
}

function discGridHtml(rows, empty, reasonOf = null) {
  if (!rows.length) return `<p class="disc-empty">${esc(empty)}</p>`;
  return `<div class="watch-grid stagger">${rows.map((row) => discoverCardHtml(row, reasonOf ? reasonOf(row) : '')).join('')}</div>`;
}

function scanPanelHtml() {
  return `<section class="panel" aria-labelledby="scan-title">
    <div class="panel-head"><h3 id="scan-title">Scan engine</h3><span class="panel-meta" id="scan-state">running on this device</span></div>
    <div class="panel-body">
      <p class="prose" style="font-size:var(--text-sm);margin-bottom:var(--space-4)">The engine batches through the universe two tickers at a time, refills its queue as forecasts expire and asks for newly discovered names every couple of minutes. Every forecast carries a seven-second ceiling and every data read twelve, so nothing can hang.</p>
      <dl class="stat-grid" style="border:1px solid var(--divider);border-radius:var(--radius-md);overflow:hidden;margin-bottom:var(--space-4)">
        <div class="stat"><dt>Indexed</dt><dd data-scan-indexed>0</dd></div>
        <div class="stat"><dt>Queued</dt><dd data-scan-queued>0</dd></div>
        <div class="stat"><dt>In flight</dt><dd data-scan-inflight>0</dd></div>
        <div class="stat"><dt>Timeouts</dt><dd data-scan-timeouts>0</dd></div>
        <div class="stat"><dt>Re-indexed</dt><dd data-scan-reindexed>0</dd></div>
      </dl>
      <div style="display:flex;flex-wrap:wrap;gap:var(--space-2)">
        <button class="btn btn-sm" id="scan-pause" type="button">Pause scan</button>
        <button class="btn btn-sm" id="scan-restart" type="button">Hard restart scan</button>
      </div>
    </div>
  </section>`;
}

function discoverCacheHtml() {
  const rows = (state.cacheRows || []).slice(0, 6);
  if (!rows.length) {
    return `<div class="panel-body"><p class="scan-status" data-note>Nothing indexed on this device yet. Forecasts appear here as the scanner works through the universe.</p></div>`;
  }
  return `<div class="pick-list">${rows.map((r) => {
    const a = analysis(r.symbol);
    const s = stock(r.symbol);
    return `<a class="pick-row" href="#/stock/${esc(r.symbol)}">
      <span class="psym">${esc(r.symbol)}</span>
      <span class="pname">${esc(s?.name || r.symbol)}</span>
      <span class="pscore">${a ? Math.round(a.score) : '—'}</span>
      <span class="pfc ${a ? pctClass(a.exp21) : 'flat'}">${a ? fmtPct(a.exp21 * 100, 1) : '—'}</span>
      <span class="pick-when">${esc(timeAgo(new Date(r.savedAt).toISOString()))}</span>
    </a>`;
  }).join('')}</div>`;
}

const DISCOVER_SECTIONS = [
  ['foryou', 'For you'],
  ['today', 'Today'],
  ['ideas', 'Ideas'],
  ['news', 'News'],
  ['scanner', 'Scanner'],
];

function viewDiscover() {
  if (!state.index) return '';
  const d = state.index;
  const scored = scoredList().sort((x, y) => y.a.score - x.a.score);
  const recommended = scored.slice(0, 6);
  const opportunities = scored
    .filter(({ s }) => Number.isFinite(s.high52) && s.high52 > 0 && Number.isFinite(s.price))
    .map((row) => ({ ...row, off: ((row.s.high52 - row.s.price) / row.s.high52) * 100 }))
    .filter((row) => row.off >= 12 && row.a.exp21 > 0 && row.a.score >= 52 && !/sell/.test(row.a.signal || ''))
    .sort((x, y) => y.off - x.off)
    .slice(0, 6);
  const sectors = new Set([...state.watch].map((sym) => stock(sym)?.sector).filter(Boolean));
  const forYou = scored.filter(({ s }) => sectors.has(s.sector) && !state.watch.has(s.symbol)).slice(0, 6);
  const priced = (d.stocks || []).filter((s) => Number.isFinite(s.changePct));
  const gainers = [...priced].sort((a, b) => b.changePct - a.changePct).slice(0, 4);
  const losers = [...priced].sort((a, b) => a.changePct - b.changePct).slice(0, 4);
  const sectorRows = [...(d.sectors || [])].sort((a, b) => (b.changePct || 0) - (a.changePct || 0));

  const section = (title, meta, body) => `
    <div class="disc-section">
      <div class="disc-head">
        <h3>${esc(title)}</h3>
        ${meta ? `<span class="disc-meta">${esc(meta)}</span>` : ''}
      </div>
      ${body}
    </div>`;

  const forYouBody = forYou.length
    ? discGridHtml(forYou, '', ({ s }) => `${s.sector ? `${s.sector} · you follow` : 'A fresh idea'}`)
    : `<div class="disc-hero">
        <h3>Make this yours</h3>
        <p>Star a few tickers and Discover fills with ideas from those sectors, screened by the same model that ranks the market.</p>
        <button class="btn btn-sm" type="button" data-open-search>Search stocks</button>
      </div>${discGridHtml(recommended.slice(0, 3), 'Rankings appear as the scanner scores names.')}`;

  const todayBody = `<div class="disc-stack">
    ${section('Leaders', 'biggest gains today', discGridHtml(
      gainers.map((s) => ({ s, a: analysis(s.symbol) })),
      'Price data is still loading.',
    ))}
    ${section('Laggards', 'biggest falls today', discGridHtml(
      losers.map((s) => ({ s, a: analysis(s.symbol) })),
      'Price data is still loading.',
    ))}
    ${section('Sectors', 'session order', sectorRows.length ? `<div class="sector-list">${sectorRows.map((row) => `
      <div class="sector-line">
        <span class="sector-name">${esc(row.name)}</span>
        <span class="sector-val ${pctClass(row.changePct)}">${fmtPct(row.changePct)}</span>
      </div>`).join('')}</div>` : '<p class="disc-empty">Sector data is loading.</p>')}</div>`;

  const ideasBody = `<div class="disc-stack">
    ${section('Recommended', 'highest model score', discGridHtml(recommended, 'Rankings appear as the scanner scores names.'))}
    ${section('Opportunities', 'double-digit off the high', discGridHtml(opportunities, 'No qualifying setups right now. The screen needs a double-digit discount and a positive model view.', (row) => `${row.off.toFixed(0)}% below the 52-week high`))}</div>`;

  const newsBody = newsItems().length
    ? `<div class="news-grid">${newsItems().slice(0, 6).map((i) => newsCardHtml(i)).join('')}</div>`
    : `<p class="disc-empty">Headlines are loading.</p><div class="skel skel-line" style="width:70%"></div><div class="skel skel-line" style="width:45%"></div>`;

  const scannerBody = `<div class="disc-stack">
    ${scanPanelHtml()}
    <section class="panel" aria-labelledby="indexed-title" style="margin-top:var(--space-5)">
      <div class="panel-head">
        <h3 id="indexed-title">Just indexed</h3>
        <a class="panel-head-link" href="#/cached">All cached stocks →</a>
      </div>
      <div id="disc-cache">${discoverCacheHtml()}</div>
    </section></div>`;

  return `
  <div class="view">
    <div class="view-head">
      <div>
        <p class="eyebrow">Scanner · discovery · ideas</p>
        <h1>Discover</h1>
        <p class="view-sub">What the engine is indexing, what it ranks highest, and what is worth a look from where you already are.</p>
      </div>
      <div class="view-actions">
        <span class="chip" id="scan-chip" data-tone="amber">${engine.status().running ? 'Engine live' : 'Models ready'}</span>
        <a class="btn btn-sm" href="#/cached">Cached stocks</a>
      </div>
    </div>

    ${sectionNavHtml('discover', DISCOVER_SECTIONS)}

    ${sectionHtml('foryou', { eyebrow: 'Personal', title: 'For you', meta: 'Ideas from the sectors you follow.' }, forYouBody)}
    ${sectionHtml('today', { eyebrow: 'Session', title: 'Today', meta: 'Leaders, laggards and sector order.' }, todayBody)}
    ${sectionHtml('ideas', { eyebrow: 'Model output', title: 'Ideas', meta: 'Highest scores and discounted setups.' }, ideasBody)}
    ${sectionHtml('news', { eyebrow: 'From the wires', title: 'News', actions: '<a class="btn btn-sm" href="#/news">Open news</a>' }, newsBody)}
    ${sectionHtml('scanner', { eyebrow: 'Engine', title: 'Scanner', meta: 'Live status of the on-device forecasting engine.' }, scannerBody)}

    <div class="disclaimer" style="margin-top:var(--space-5)">
      Rankings are model output on end-of-day data, not investment advice. A high score means the ensemble favours the setup, not that the price must rise.
    </div>
  </div>`;
}

function viewCached() {
  return `
  <div class="view">
    <div class="view-head">
      <div>
        <p class="eyebrow">This device</p>
        <h1>Cached stocks</h1>
        <p class="view-sub">Every forecast Finanx has saved in this browser, with its size and expiry.</p>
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
        <p class="eyebrow">${esc(eyebrow)}</p>
        <h1>${esc(title)}</h1>
        <p class="view-sub">${esc(sub)}</p>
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

function chatTraceHtml(msg) {
  const steps = msg.trace || [];
  if (!steps.length) return '';
  const total = steps.reduce((sum, step) => sum + (Number(step.ms) || 0), 0);
  return `<details class="chat-thoughts">
    <summary><span class="ct-dot" aria-hidden="true"></span>Thought for ${fmtTraceMs(total)} · ${steps.length} step${steps.length === 1 ? '' : 's'}</summary>
    <ol class="ct-list">
      ${steps.map((step) => `<li><span class="ct-label">${esc(step.label)}</span>${step.detail ? `<span class="ct-detail">${esc(step.detail)}</span>` : ''}<span class="ct-ms">${fmtTraceMs(Number(step.ms) || 0)}</span></li>`).join('')}
    </ol>
  </details>`;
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
  if (!session || !session.messages.length) {
    return `${chatIntroHtml()}<div class="chat-empty">
      <h3>Ask about the market</h3>
      <p>Ask about a stock, the market, or an app setting. Every ticker it names links to its page.</p>
      <div class="chat-suggest">${[
        'What is driving the market today?',
        'Which names does the model rank highest?',
        'Compare NVDA and AMD on the forecast.',
        'Switch to light mode',
      ].map((q) => `<button class="chip chip-btn" type="button" data-chat-suggest="${esc(q)}">${esc(q)}</button>`).join('')}</div>
    </div>`;
  }
  return chatIntroHtml() + session.messages.map(chatMessageHtml).join('') + (state.chat.busy ? `<div class="chat-msg is-ai"><div class="chat-avatar" aria-hidden="true">F</div><div class="chat-bubble"><span class="chat-typing"><i></i><i></i><i></i></span></div></div>` : '');
}

function sessionListHtml(sessions) {
  const active = state.chat.activeId;
  return sessions.map((s) => `
    <div class="chat-session ${s.id === active ? 'is-active' : ''}">
      <button class="chat-session-main" type="button" data-chat-open="${esc(s.id)}" ${s.id === active ? 'aria-current="true"' : ''}>
        <span class="chat-session-title">${esc(s.title || 'New chat')}</span>
        <span class="chat-session-time">${esc(timeAgo(new Date(s.updatedAt || s.createdAt).toISOString()))}</span>
      </button>
      <button class="chat-icon chat-session-del" type="button" data-chat-del="${esc(s.id)}" aria-label="Delete conversation" title="Delete"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 7h14M10 7V5h4v2M7 7l1 12h8l1-12M10.5 11v5M13.5 11v5"/></svg></button>
    </div>`).join('') || '<p class="chat-sessions-empty">No conversations yet.</p>';
}

function viewAssistant() {
  const session = activeSession();
  const sessions = chatSessions();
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
          <h2 id="chat-title">${esc(session?.title || 'New chat')}</h2>
        </div>
        <div class="chat-log" id="chat-log" aria-live="polite">${chatLogHtml(session)}</div>
        <form class="chat-form" id="chat-form">
          <label class="sr-only" for="chat-input">Message</label>
          <textarea class="chat-input" id="chat-input" rows="1" placeholder="Message Assistant…" ${state.chat.busy ? 'disabled' : ''}></textarea>
          <button class="chat-send" type="submit" id="chat-send" aria-label="Send message" ${state.chat.busy ? 'disabled' : ''}>
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19V5M5.5 11.5L12 5l6.5 6.5"/></svg>
          </button>
        </form>
      </section>
    </div>
  </div>`;
}

function chatIntroHtml() {
  return `<div class="chat-intro">
    <p class="eyebrow">Finanx Assistant</p>
    <h1>Assistant</h1>
    <p class="chat-intro-sub">${hasAssistant() ? `Answers come from ${esc(providerName())} ${esc(activeModel())}, reading only the data you have shared in Settings. Tickers it names link to their pages.` : 'Model answers are off, so replies come from cached data and on-device analysis. You can connect a provider in Settings.'}</p>
  </div>`;
}

function chatSystemPrompt(cachedRows = []) {
  const share = prefs.share;
  const length = prefs.style === 'concise' ? 'under 90 words' : prefs.style === 'detailed' ? 'up to 380 words with short sections when helpful' : 'under 200 words unless the user asks for depth';
  const lines = [
    'You are Finanx Assistant, embedded in a browser-based US equity research app.',
    'Use only the supplied context and model output. Do not invent prices, dates or news. If something was not shared with you, say the user has not shared it.',
    `Reply in markdown, ${length}. Always write a ticker with a dollar sign, like **$NVDA**, on first mention, and use it for every company you name so the app can link each one to its page.`,
    'Be direct about uncertainty.',
    prefs.actions
      ? 'Never claim a setting changed unless the app reports it.'
      : 'You cannot change app settings; if asked, tell the user to use Settings.',
    '',
  ];
  if (share.market) lines.push('Market context:', briefingContext());
  else lines.push('The user has not shared the market snapshot with you.');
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

function applyLocalIntent(text) {
  if (!prefs.actions) return null;
  const clean = (text || '').trim();
  /* Only short, direct commands are treated as app actions; long questions
     are always answered by the model. */
  if (!clean || clean.length > 90 || clean.split(/\s+/).length > 14) return null;
  const lower = clean.toLowerCase();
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
  const send = $('#chat-send');
  if (send) send.disabled = state.chat.busy;
  const input = $('#chat-input');
  if (input) input.disabled = state.chat.busy;
}

async function requestReply(session) {
  state.chat.busy = true;
  renderChatPanels();

  const trace = [];
  const timed = async (label, detail, fn) => {
    const started = performance.now();
    const value = await fn();
    const ms = performance.now() - started;
    trace.push({ label, detail: typeof detail === 'function' ? detail(value) : detail, ms });
    return value;
  };

  const lastUser = [...session.messages].reverse().find((m) => m.role === 'user');
  const intent = lastUser
    ? await timed('Checked for an app action', 'theme, scan, watchlist', async () => applyLocalIntent(lastUser.content))
    : null;

  if (intent) {
    session.messages.push({ role: 'assistant', content: intent, trace });
    state.chat.busy = false;
    touchSession(session);
    renderChatPanels();
    return;
  }

  try {
    const rows = await timed('Read cached forecasts', (r) => `${(r || []).length} on this device`, () => listForecasts());
    const cached = (rows || []).filter((row) => Number.isFinite(row.savedAt));
    const context = await timed('Built market context', (text) => `${Math.round(text.length / 100) / 10}k characters`, async () => chatSystemPrompt(cached));

    if (!hasAssistant()) {
      const reply = await timed('Composed a reply on device', 'no model key', async () => offlineReply(lastUser?.content || ''));
      session.messages.push({ role: 'assistant', content: reply, trace });
    } else {
      const history = session.messages.slice(-14).map((m) => ({ role: m.role, content: m.content }));
      const replyMsg = { role: 'assistant', content: '', trace };
      let index = -1;
      let buffer = '';
      let frame = 0;
      const paint = () => {
        frame = 0;
        if (index < 0) return;
        const el = document.querySelector(`.chat-msg[data-msg="${index}"] .chat-text`);
        if (el) el.innerHTML = renderMarkdown(buffer, knownTicker);
        scrollChat();
      };
      const mount = () => {
        if (index >= 0) return;
        session.messages.push(replyMsg);
        index = session.messages.length - 1;
        renderChatPanels();
      };
      const onDelta = (chunk) => {
        buffer += chunk;
        mount();
        if (!frame) frame = requestAnimationFrame(paint);
      };
      const onReset = () => {
        buffer = '';
        if (frame) { cancelAnimationFrame(frame); frame = 0; }
        paint();
      };
      const started = performance.now();
      const reply = await askZai({
        messages: [{ role: 'system', content: context }, ...history],
        thinking: 'off',
        onDelta,
        onReset,
      });
      const ms = performance.now() - started;
      trace.push({
        label: `Asked ${providerName()} ${activeModel()}`,
        detail: `${history.length} messages streamed`,
        ms,
      });
      if (index < 0) {
        session.messages.push(replyMsg);
        index = session.messages.length - 1;
      }
      replyMsg.content = reply;
      replyMsg.trace = trace;
    }
  } catch (error) {
    const reason = /fetch|network|cors/i.test(error.message || '')
      ? `the connection to ${providerName()} was blocked or dropped`
      : error.message;
    trace.push({ label: `${providerName()} request failed`, detail: reason, ms: 0 });
    session.messages.push({
      role: 'assistant',
      content: `I could not reach ${providerName()} (${reason}). Your conversation is saved, so you can try again with Regenerate.`,
      trace,
    });
  } finally {
    state.chat.busy = false;
    touchSession(session);
    renderChatPanels();
  }
}

async function sendChat(raw) {
  const text = (raw || '').trim();
  if (!text || state.chat.busy) return;
  const session = activeSession();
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
  if (state.chat.sidebar === null) {
    let saved = null;
    try { saved = localStorage.getItem('finanx.chat.sidebar'); } catch { /* storage blocked */ }
    state.chat.sidebar = saved === null ? window.innerWidth > 920 : saved === '1';
  }
  syncChatSidebar();
  sizeChat();
  renderChatPanels();

  $('#chat-side-toggle')?.addEventListener('click', () => setChatSidebar(true));
  $('#chat-side-close')?.addEventListener('click', () => setChatSidebar(false));

  $('#chat-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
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
      state.chat.activeId = open.dataset.chatOpen;
      if (window.innerWidth <= 920) state.chat.sidebar = false;
      render();
      return;
    }
    const del = e.target.closest('[data-chat-del]');
    if (del) {
      const id = del.dataset.chatDel;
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
      if (!session || state.chat.busy) return;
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
  const register = () => navigator.serviceWorker.register('sw.js').catch(() => {});
  // Boot is async, so the load event has usually fired already.
  if (document.readyState === 'complete') register();
  else window.addEventListener('load', register, { once: true });
}

/* ------------------------------------------------------------------ */
/* Theme                                                              */
/* ------------------------------------------------------------------ */

const THEME_META = { dark: '#0A0B0D', light: '#F5F6F8' };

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
      const fresh = mergePool(await loadIndex({ bust: true }));
      if (fresh.generatedAt !== state.index.generatedAt) {
        state.index = fresh;
        resetCaches();
        softRender();
        startScanReset();
        toast('Market data refreshed');
      } else {
        toast('Already on the latest snapshot');
      }
      updateLiveMeta();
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
