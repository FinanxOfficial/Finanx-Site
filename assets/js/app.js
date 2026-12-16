import {
  $, $$, esc, fmtPrice, fmtIndex, fmtPct, fmtCompact, fmtNumber, fmtDate, timeAgo,
  dirOf, deltaEl, signalBadge, signalLabel, initials, store, countUp, toast, marketSession,
  STAR_SVG, debounce,
} from './ui.js';
import {
  loadIndex, loadFundamentals, loadStatus, loadHistory, analyzeSymbol, cachedAnalysis,
  getHistory, scanUniverse, resetCaches, hydrateAnalyses,
} from './api.js';
import { createChart, sparkline, gaugeSvg, refreshPalette } from './charts.js';
import { patch } from './patch.js';
import { pruneForecasts, listForecasts, clearForecasts, TTL_MS } from './cache.js';
import engine from './engine.js';

const state = {
  index: null,
  fundamentals: {},
  scan: { done: 0, total: 0, running: false },
  watch: new Set(store.get('finanx.watchlist', ['AAPL', 'NVDA', 'MSFT', 'JPM'])),
  route: { name: 'markets', param: null },
  range: '6M',
  fcSymbol: null,
  lastNav: 'markets',
  screener: { sort: 'score', dir: 'desc', sector: 'all', signal: 'all', q: '', limit: 120 },
  timers: [],
  settings: { q: '', limit: 40 },
  cacheRows: null,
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

/* Symbols the pipeline has published beyond the current index. The engine asks
   for them two hundred at a time once it has worked through what it knows. */
let candidatePool = null;
async function nextCandidates(limit) {
  if (candidatePool === null) {
    try {
      const res = await fetch('data/candidates.json', { cache: 'no-store' });
      if (!res.ok) {
        candidatePool = [];
        return [];
      }
      const doc = await res.json();
      const known = new Set((state.index?.stocks || []).map((s) => s.symbol));
      candidatePool = (Array.isArray(doc.symbols) ? doc.symbols : []).filter((sym) => !known.has(sym));
    } catch {
      candidatePool = [];
    }
  }
  return candidatePool.splice(0, limit);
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
      if (state.route.name === 'screener') debouncedStreamRefresh();
      return;
    }
    if (type === 'result') {
      const { symbol } = payload;
      updateScanUI();
      if (['markets', 'screener', 'watchlist', 'forecast'].includes(state.route.name)) {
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
  if (state.route.name === 'screener') refreshScreenerRows();
  if (state.route.name === 'markets') refreshMarketLists();
  if (state.route.name === 'watchlist') refreshWatchlist();
  if (state.route.name === 'forecast') refreshForecastPanels();
}, 300);

/* ------------------------------------------------------------------ */
/* Live status                                                        */
/* ------------------------------------------------------------------ */

function updateScanUI() {
  const status = engine.status();
  const pct = status.universe ? Math.round((status.scanned / status.universe) * 100) : 0;
  const warming = status.running && status.scanned < status.universe;
  $$('[data-scan-text]').forEach((el) => {
    el.textContent = warming
      ? `Forecasting ${fmtNumber(status.scanned)}/${fmtNumber(status.universe)}`
      : status.running
        ? `Rescanning · pass ${fmtNumber(status.batchIndex)}`
        : `${fmtNumber(status.universe)} tickers forecast`;
  });
  $$('[data-scan-bar]').forEach((el) => { el.style.width = `${status.running ? pct : 100}%`; });
  const chip = $('#scan-chip');
  if (chip) chip.textContent = status.running ? `Engine ${pct}%` : 'Models ready';
  $$('[data-engine-ranked]').forEach((el) => { el.textContent = fmtNumber(status.ranks); });
  $$('[data-engine-coverage]').forEach((el) => { el.textContent = `${pct}%`; });
  $$('[data-engine-rate]').forEach((el) => { el.textContent = `${status.perMinute.toFixed(0)}/min`; });
  $$('[data-engine-adaptive]').forEach((el) => { el.textContent = fmtNumber(status.adaptive); });
  $$('[data-engine-queue]').forEach((el) => { el.textContent = fmtNumber(status.queued); });
  $$('[data-scan-indexed]').forEach((el) => { el.textContent = fmtNumber(status.scanned); });
  $$('[data-scan-queued]').forEach((el) => { el.textContent = fmtNumber(status.queued); });
  $$('[data-scan-inflight]').forEach((el) => { el.textContent = fmtNumber(status.inFlight); });
  $$('[data-scan-timeouts]').forEach((el) => { el.textContent = fmtNumber(status.timeouts); });
  $$('[data-scan-reindexed]').forEach((el) => { el.textContent = fmtNumber(status.driftReindex); });
  const scanState = $('#scan-state');
  if (scanState) scanState.textContent = status.paused ? 'paused' : status.running ? 'running on this device' : 'idle';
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
        const fresh = await loadIndex({ bust: true });
        state.index = fresh;
        resetCaches();
        engine.invalidate(fresh.generatedAt);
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
  if (['markets', 'screener', 'forecast', 'watchlist', 'model', 'settings'].includes(parts[0])) {
    return { name: parts[0], param: null };
  }
  return { name: 'markets', param: null };
}

function setActiveNav() {
  if (['markets', 'screener', 'forecast', 'watchlist'].includes(state.route.name)) {
    state.lastNav = state.route.name;
  }
  const name = state.route.name === 'stock' ? state.lastNav : state.route.name;
  $$('[data-nav]').forEach((a) => {
    if (a.dataset.nav === name) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
}

function viewFor(name) {
  return {
    markets: viewMarkets,
    screener: viewScreener,
    forecast: viewForecast,
    watchlist: viewWatchlist,
    stock: viewStock,
    model: viewModel,
    settings: viewSettings,
  }[name] || viewMarkets;
}

/* A fresh market snapshot should change numbers, not throw the page away.
   Patching keeps scroll position, focus, chart canvases and every listener. */
function softRender() {
  if (!state.index) return;
  const main = $('#main');
  if (!main || state.route.name === 'settings') return;
  patch(main, viewFor(state.route.name)());
  bindStars();
  updateScanUI();
}

function render() {
  destroyCharts();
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

window.addEventListener('hashchange', render);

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
/* Views — Markets                                                    */
/* ------------------------------------------------------------------ */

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

    <div class="index-strip stagger card-grid">
      ${d.indices.map((i) => `
        <article class="index-card">
          <div>
            <p class="name">${esc(i.name)}</p>
            <p class="row"><span class="val">${fmtIndex(i.price)}</span></p>
            <p class="row">${deltaEl(i.changePct)}<span class="muted" style="font-size:11px;color:var(--text-faint)">${esc(i.symbol.replace('^', ''))}</span></p>
          </div>
          <div class="spark">${sparkline(i.spark, { color: i.changePct >= 0 ? 'var(--up)' : 'var(--down)' })}</div>
        </article>`).join('')}
    </div>

    <div class="layout-split" style="margin-bottom:var(--space-5)">
      <section class="panel" aria-labelledby="pulse-title">
        <div class="panel-head">
          <h2 id="pulse-title">Market pulse · SPY</h2>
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
            <h2 id="breadth-title">Market breadth</h2>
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
            <h2 id="sector-title">Sector session</h2>
            <a class="panel-head-link" href="#/screener">Screener →</a>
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
    </div>

    <div class="layout-split-even" style="margin-bottom:var(--space-5)">
      <section class="panel" aria-labelledby="picks-title">
        <div class="panel-head">
          <h2 id="picks-title">Live recommendations</h2>
          <span class="panel-meta" data-rank-meta>ranked on predicted return</span>
        </div>
        <div id="ml-picks">${topPicksHtml()}</div>
        <div class="engine-foot">
          <span><b data-engine-ranked>0</b> ranked</span>
          <span><b data-engine-coverage>0%</b> scanned</span>
          <span><b data-engine-rate>0/min</b> forecasts</span>
          <span><b data-engine-queue>0</b> queued</span>
        </div>
      </section>

      <div class="stack">
        <section class="panel" aria-labelledby="gain-title">
          <div class="panel-head">
            <h2 id="gain-title"><span class="up">▲</span> Session leaders</h2>
            <a class="panel-head-link" href="#/screener">All →</a>
          </div>
          <div class="mover-list">${gainers.map(moverRow).join('')}</div>
        </section>
        <section class="panel" aria-labelledby="lose-title">
          <div class="panel-head">
            <h2 id="lose-title"><span class="down">▼</span> Session laggards</h2>
          </div>
          <div class="mover-list">${losers.map(moverRow).join('')}</div>
        </section>
      </div>
    </div>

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
/* Views — Screener                                                   */
/* ------------------------------------------------------------------ */

function viewScreener() {
  if (!state.index) return '';
  const sectors = [...new Set(state.index.stocks.map((s) => s.sector).filter(Boolean))].sort();
  return `
  <div class="view">
    <div class="view-head">
      <div>
        <p class="eyebrow">Universe · ${state.index.stocks.length} equities</p>
        <h1>ML screener</h1>
        <p class="view-sub">Every ticker is scored by the hybrid ensemble. Sort by conviction, expected return or risk-adjusted signal strength.</p>
      </div>
      <div class="view-actions">
        <span class="chip" data-tone="amber" id="scan-chip">${engine.status().running ? 'Engine live' : 'Models ready'}</span>
      </div>
    </div>

    <div class="filter-bar">
      <label class="search-input-wrap">
        <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M16.5 16.5L21 21"/></svg>
        <input class="input" id="screen-q" type="search" placeholder="Filter by ticker or name" value="${esc(state.screener.q)}" data-testid="input-screen-search" />
      </label>
      <label class="sr-only" for="screen-sector">Sector</label>
      <select class="select" id="screen-sector">
        <option value="all">All sectors</option>
        ${sectors.map((s) => `<option value="${esc(s)}" ${state.screener.sector === s ? 'selected' : ''}>${esc(s)}</option>`).join('')}
      </select>
      <label class="sr-only" for="screen-signal">Signal</label>
      <select class="select" id="screen-signal">
        ${[['all', 'All signals'], ['buy', 'Buy +'], ['strong-buy', 'Strong buy'], ['hold', 'Hold'], ['sell', 'Sell']]
          .map(([v, l]) => `<option value="${v}" ${state.screener.signal === v ? 'selected' : ''}>${l}</option>`).join('')}
      </select>
      <span class="spacer"></span>
      <span class="scan-status"><span class="scan-track"><i data-scan-bar></i></span><span data-scan-text>Scoring…</span></span>
      <span class="result-count" id="screen-count"></span>
    </div>

    <section class="panel">
      <div class="table-wrap">
        <table class="data-table" aria-label="Stock screener results">
          <thead>
            <tr>
              <th scope="col">Company</th>
              ${[
                ['price', 'Price'], ['changePct', 'Chg'], ['ret1m', '1M'], ['score', 'Score'],
                ['signal', 'Signal'], ['exp21', '30d fc'], ['confidence', 'Conf'], ['ret1y', '1Y'],
              ].map(([key, label]) => `<th scope="col" data-sort="${key}" tabindex="0" role="button">${label}<span class="sort-caret">↕</span></th>`).join('')}
              <th scope="col">90d</th>
            </tr>
          </thead>
          <tbody id="screen-body"></tbody>
        </table>
      </div>
    </section>

    <div class="screen-more" id="screen-more-wrap" hidden>
      <button class="btn btn-sm" id="screen-more">Show every result</button>
    </div>

    <div class="disclaimer">Signals combine price-derived features with valuation and quality inputs. Confidence reflects out-of-sample consistency of the ensemble, not a guarantee. Do your own research.</div>
  </div>`;
}

function screenerRows() {
  if (!state.index) return { rows: [], filtered: [] };
  const { q, sector, signal, sort, dir } = state.screener;
  let rows = state.index.stocks.map((s) => ({ s, a: analysis(s.symbol) }));

  const query = q.trim().toLowerCase();
  if (query) {
    rows = rows.filter(({ s }) => s.symbol.toLowerCase().includes(query) || (s.name || '').toLowerCase().includes(query));
  }
  if (sector !== 'all') rows = rows.filter(({ s }) => s.sector === sector);
  if (signal !== 'all') {
    rows = rows.filter(({ a }) => {
      if (!a) return false;
      if (signal === 'buy') return a.signal === 'buy' || a.signal === 'strong-buy';
      if (signal === 'sell') return a.signal === 'sell' || a.signal === 'strong-sell';
      return a.signal === signal;
    });
  }

  const val = ({ s, a }, key) => {
    switch (key) {
      case 'price': return s.price;
      case 'changePct': return s.changePct;
      case 'ret1m': return s.ret1m;
      case 'ret1y': return s.ret1y;
      case 'score': return a ? a.score : -1;
      case 'signal': return a ? a.score : -1;
      case 'exp21': return a ? a.exp21 : -Infinity;
      case 'confidence': return a ? a.confidence : -1;
      default: return 0;
    }
  };
  rows.sort((x, y) => {
    const vx = val(x, sort), vy = val(y, sort);
    return dir === 'desc' ? vy - vx : vx - vy;
  });
  return { rows, filtered: rows };
}

function refreshScreenerRows() {
  const body = $('#screen-body');
  if (!body) return;
  const { rows } = screenerRows();
  const count = $('#screen-count');
  if (count) count.textContent = `${fmtNumber(rows.length)} match${rows.length === 1 ? '' : 'es'}`;
  const limit = Number.isFinite(state.screener.limit) ? state.screener.limit : rows.length;
  const visible = rows.slice(0, limit);
  const moreWrap = $('#screen-more-wrap');
  const moreBtn = $('#screen-more');
  if (moreWrap && moreBtn) {
    moreWrap.hidden = rows.length <= limit;
    moreBtn.textContent = `Show all ${fmtNumber(rows.length)} results`;
  }
  patch(body, visible.map(({ s, a }) => `
    <tr data-row="${esc(s.symbol)}">
      <td>
        <a class="row-link" href="#/stock/${esc(s.symbol)}">
          <span class="cell-sym">
            <span class="logo">${esc(initials(s.name, s.symbol))}</span>
            <span style="min-width:0">
              <span class="t" style="display:block">${esc(s.symbol)}</span>
              <span class="n" style="display:block">${esc(s.name)}</span>
            </span>
          </span>
        </a>
      </td>
      <td>$${fmtPrice(s.price)}</td>
      <td class="${pctClass(s.changePct)}">${fmtPct(s.changePct)}</td>
      <td class="${pctClass(s.ret1m)}">${fmtPct(s.ret1m, 1)}</td>
      <td>${scoreCell(a ? a.score : null)}</td>
      <td>${signalBadge(a ? a.signal : 'scan')}</td>
      <td>${a ? forecastCell(a.exp21) : '<span class="flat">—</span>'}</td>
      <td>${a ? `${Math.round(a.confidence)}%` : '<span class="flat">—</span>'}</td>
      <td class="${pctClass(s.ret1y)}">${fmtPct(s.ret1y, 1)}</td>
      <td class="spark-cell">${sparkline(s.spark, { width: 88, height: 26 })}</td>
    </tr>`).join('') || `<tr><td colspan="10"><div class="table-empty">No tickers match those filters.</div></td></tr>`, { reorder: allowReorder('screener', 20000) });
}

/* ------------------------------------------------------------------ */
/* Views — Forecast lab                                               */
/* ------------------------------------------------------------------ */

function forecastSymbol() {
  if (state.fcSymbol && stock(state.fcSymbol)) return state.fcSymbol;
  return state.index?.stocks[0]?.symbol || 'AAPL';
}

function viewForecast() {
  if (!state.index) return '';
  const symbol = forecastSymbol();
  const s = stock(symbol);
  return `
  <div class="view">
    <div class="view-head">
      <div>
        <p class="eyebrow">Ensemble forecast</p>
        <h1>Forecast lab</h1>
        <p class="view-sub">A 90-day projection with an 80% confidence cone, built from the live ensemble on ${state.index.stocks.length} tickers.</p>
      </div>
      <div class="view-actions">
        <button class="btn btn-sm" id="fc-prev" aria-label="Previous ticker">←</button>
        <select class="select" id="fc-symbol" aria-label="Select ticker" data-testid="select-forecast-symbol">
          ${state.index.stocks.map((x) => `<option value="${esc(x.symbol)}" ${x.symbol === symbol ? 'selected' : ''}>${esc(x.symbol)} — ${esc(x.name)}</option>`).join('')}
        </select>
        <button class="btn btn-sm" id="fc-next" aria-label="Next ticker">→</button>
        ${starButton(symbol)}
      </div>
    </div>

    <section class="panel" style="margin-bottom:var(--space-5)">
      <div class="panel-head">
        <h2>${esc(s?.name || symbol)} <span class="mono" style="color:var(--text-faint);font-weight:400">${esc(symbol)}</span></h2>
        <div class="view-actions">
          <span class="chip" id="fc-price">$${fmtPrice(s?.price)}</span>
          ${deltaEl(s?.changePct)}
        </div>
      </div>
      <div class="chart-wrap" id="fc-chart" style="min-height:320px"></div>
      <div class="chart-legend">
        <span style="color:#e9ebee"><i class="legend-dash" style="background:currentColor"></i> Price</span>
        <span style="color:var(--primary)"><i class="legend-dash" style="background:currentColor"></i> Median forecast</span>
        <span style="color:var(--primary)"><i class="legend-dash" style="background:currentColor;opacity:.5"></i> 80% cone</span>
      </div>
    </section>

    <div class="layout-split" style="margin-bottom:var(--space-5)">
      <section class="panel">
        <div class="panel-head"><h2>Expected path</h2><span class="panel-meta">model-implied</span></div>
        <div class="panel-body" id="fc-horizons">${horizonSkeleton()}</div>
      </section>
      <section class="panel">
        <div class="panel-head"><h2>Ensemble weights</h2><span class="panel-meta">by out-of-sample IC</span></div>
        <div class="panel-body" id="fc-models">${skeletonBlock(3)}</div>
      </section>
    </div>

    <div class="layout-split-even">
      <section class="panel">
        <div class="panel-head"><h2>Walk-forward backtest</h2><span class="panel-meta">holdout period</span></div>
        <div class="chart-wrap" id="fc-backtest" style="min-height:200px"></div>
        <div class="panel-body" id="fc-backtest-stats" style="padding-top:0">${skeletonBlock(2)}</div>
      </section>
      <section class="panel">
        <div class="panel-head"><h2>Signal drivers</h2><span class="panel-meta">largest feature effects</span></div>
        <div class="panel-body" id="fc-drivers">${skeletonBlock(3)}</div>
      </section>
    </div>
  </div>`;
}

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

function refreshForecastPanels() {
  const symbol = forecastSymbol();
  const a = analysis(symbol);
  patch($('#fc-horizons'), horizonHtml(a));
  patch($('#fc-models'), modelsHtml(a));
  patch($('#fc-drivers'), driversHtml(a));
  patch($('#fc-backtest-stats'), backtestStatsHtml(a));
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
      <p>Finanx covers ${state.index?.stocks.length || 0} US equities and keeps widening coverage. Try the screener to browse the full list.</p>
      <a class="btn btn-primary" href="#/screener">Open screener</a>
    </div>`;
  }
  const f = state.fundamentals[symbol] || {};
  const a = analysis(symbol);

  return `
  <div class="view">
    <div class="stock-head">
      <div class="stock-id">
        <span class="stock-logo">${esc(initials(s.name, symbol))}</span>
        <div style="min-width:0">
          <h1>${esc(s.name)}</h1>
          <div class="meta">
            <span class="sym">${esc(symbol)}</span>
            <span class="chip">${esc(s.sector || '—')}</span>
            ${s.industry || f.industry ? `<span class="chip">${esc(f.industry || s.industry)}</span>` : ''}
            <a class="panel-head-link" href="#/forecast" data-set-fc="${esc(symbol)}">Forecast lab →</a>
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
        <a class="btn btn-sm" href="#/screener">Add tickers</a>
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
      <p>Star a ticker from the screener or any stock page to track its signal here.</p>
      <a class="btn btn-primary" href="#/screener">Browse the screener</a>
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

function viewSettings() {
  const theme = currentTheme();
  return `
  <div class="view">
    <div class="view-head">
      <div>
        <p class="eyebrow">This device</p>
        <h1>Settings</h1>
        <p class="view-sub">What Finanx keeps on this device, how much space it takes, and when each forecast was last rebuilt.</p>
      </div>
    </div>

    <section class="panel" style="margin-bottom:var(--space-5)">
      <div class="panel-head"><h2>Appearance</h2><span class="panel-meta">follows your system until you choose</span></div>
      <div class="panel-body">
        <div class="segmented" role="group" aria-label="Colour theme">
          <button type="button" data-theme-set="dark" aria-pressed="${theme === 'dark'}">Dark</button>
          <button type="button" data-theme-set="light" aria-pressed="${theme === 'light'}">Light</button>
        </div>
      </div>
    </section>

    <section class="panel" style="margin-bottom:var(--space-5)">
      <div class="panel-head"><h2>Scan control</h2><span class="panel-meta" id="scan-state">running on this device</span></div>
      <div class="panel-body">
        <p class="prose" style="font-size:var(--text-sm);margin-bottom:var(--space-4)">The engine batches through the universe two tickers at a time, refilling its queue as forecasts expire and asking for newly discovered names every couple of minutes. Every forecast carries a seven-second ceiling, and every data read carries a twelve-second ceiling, so nothing can hang.</p>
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
    </section>

    <section class="panel">
      <div class="panel-head">
        <h2>Forecast cache</h2>
        <span class="panel-meta" id="cs-stamp">Reading device storage…</span>
      </div>
      <div class="panel-body">
        <p class="prose" style="font-size:var(--text-sm);margin-bottom:var(--space-4)">Each forecast is stored in this browser for twelve hours, or until the live price moves far enough to invalidate it. Sizes are the saved record for that ticker.</p>
        <div id="cache-summary"></div>
        <div class="filter-bar" style="margin:var(--space-4) 0 var(--space-3)">
          <label class="search-input-wrap">
            <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M16.5 16.5L21 21"/></svg>
            <input class="input" id="cs-q" type="search" placeholder="Filter by ticker" value="${esc(state.settings.q)}" aria-label="Filter cached tickers" />
          </label>
          <button class="btn btn-sm" id="cs-clear" type="button">Clear cached forecasts</button>
        </div>
        <div class="table-wrap">
          <table class="data-table" aria-label="Cached forecasts on this device">
            <thead>
              <tr>
                <th scope="col">Ticker</th>
                <th scope="col">Last forecast</th>
                <th scope="col">Cache size</th>
                <th scope="col">Expires</th>
                <th scope="col">Price at forecast</th>
              </tr>
            </thead>
            <tbody id="cache-body"></tbody>
          </table>
        </div>
        <div id="cs-more-wrap" hidden style="margin-top:var(--space-4)">
          <button class="btn btn-sm" id="cs-more" type="button">Show all</button>
        </div>
        <p class="scan-status" style="margin-top:var(--space-4)">Stored locally in IndexedDB. Clearing it only affects this device; the published market data is untouched.</p>
      </div>
    </section>

    <section class="panel" style="margin-top:var(--space-5)">
      <div class="panel-head"><h2>About</h2><span class="panel-meta">app, privacy, terms</span></div>
      <div class="panel-body">
        <button class="btn btn-sm" id="about-toggle" type="button" aria-expanded="false" aria-controls="about-body">About Finanx</button>
        <div id="about-body" hidden style="margin-top:var(--space-4)">
          <p class="prose" style="font-size:var(--text-sm)">Finanx is an educational market research tool. It scores US equities with a small machine-learning ensemble that runs entirely in your browser, over price history published from yfinance. It is not a broker, it does not hold money, and it cannot place orders.</p>
          <p style="margin-top:var(--space-3)"><a class="btn btn-sm" href="#/model">How Finanx works</a></p>

          <h3 style="margin-top:var(--space-5)">Privacy policy</h3>
          <p class="prose" style="font-size:var(--text-sm)">Last updated 16 December 2026. Finanx has no accounts, no sign-in and no server of its own. The app is served as static files from GitHub Pages, which may log the IP address and user agent of any request as part of normal web hosting.</p>
          <p class="prose" style="font-size:var(--text-sm);margin-top:var(--space-3)">Everything you create stays on your device. Your watchlist, theme choice and cached forecasts are stored in your browser's local storage and IndexedDB, and are never uploaded. Forecasts are computed locally, so no price data or portfolio information leaves your browser.</p>
          <p class="prose" style="font-size:var(--text-sm);margin-top:var(--space-3)">There are no analytics, advertising or tracking scripts, and no cookies are set by Finanx. Clearing your browser data, or using the clear button above, removes everything the app has stored. Market data is requested from the same GitHub Pages origin that serves the app.</p>

          <h3 style="margin-top:var(--space-5)">Terms of service</h3>
          <p class="prose" style="font-size:var(--text-sm)">Last updated 16 December 2026. By using Finanx you agree to these terms. Finanx is provided for information and education only. Nothing in the app is investment advice, a recommendation, or an offer to buy or sell any security, and no output should be relied on as the basis for a financial decision.</p>
          <p class="prose" style="font-size:var(--text-sm);margin-top:var(--space-3)">Model output is statistical and can be wrong. Forecasts, scores, rankings and backtests are estimates built from historical data, they can be incomplete or delayed, and past performance does not indicate future results. You are responsible for your own decisions and for verifying any figure before acting on it.</p>
          <p class="prose" style="font-size:var(--text-sm);margin-top:var(--space-3)">The app is provided "as is", without warranties of any kind, express or implied, including fitness for a particular purpose. To the fullest extent permitted by law, Finanx and its authors are not liable for any loss or damage arising from use of the app or reliance on its output. These terms are governed by the laws of England and Wales. Continued use after a change to these terms means you accept the updated version.</p>
        </div>
      </div>
    </section>
  </div>`;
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

function renderCacheTable() {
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
  </dl>`);

  const limit = Number.isFinite(state.settings.limit) ? state.settings.limit : rows.length;
  const visible = rows.slice(0, limit);
  patch($('#cache-body'), visible.map((r) => `
    <tr data-row="${esc(r.symbol)}">
      <td>
        <a class="row-link" href="#/stock/${esc(r.symbol)}">
          <span class="cell-sym">
            <span class="logo">${esc(initials(stock(r.symbol)?.name, r.symbol))}</span>
            <span class="t">${esc(r.symbol)}</span>
          </span>
        </a>
      </td>
      <td><time datetime="${new Date(r.savedAt).toISOString()}" title="${esc(new Date(r.savedAt).toUTCString())}">
        <span style="display:block">${esc(timeAgo(new Date(r.savedAt).toISOString()))}</span>
        <span class="flat" style="display:block;font-size:0.6875rem">${esc(clockOf(r.savedAt))}</span>
      </time></td>
      <td class="mono">${fmtBytes(r.size)}</td>
      <td>${r.expiresIn > 0 ? `in ${fmtSpan(r.expiresIn)}` : '<span class="flat">expired</span>'}</td>
      <td>${Number.isFinite(r.price) ? `$${fmtPrice(r.price)}` : '<span class="flat">—</span>'}</td>
    </tr>`).join('') || `<tr><td colspan="5"><div class="table-empty">No forecasts cached on this device yet. They appear as the engine works through the universe.</div></td></tr>`);

  const moreWrap = $('#cs-more-wrap');
  const moreBtn = $('#cs-more');
  if (moreWrap && moreBtn) {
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
  if (state.route.name === 'settings') renderCacheTable();
}

function mountSettings() {
  $$('[data-theme-set]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.themeSet;
      if (next === currentTheme()) return;
      applyTheme(next);
    });
  });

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

  $('#about-toggle')?.addEventListener('click', (e) => {
    const body = $('#about-body');
    if (!body) return;
    const open = body.hidden;
    body.hidden = !open;
    e.currentTarget.setAttribute('aria-expanded', String(open));
    e.currentTarget.textContent = open ? 'Hide about' : 'About Finanx';
  });

  updateScanUI();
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

  if (route.name === 'screener') {
    refreshScreenerRows();
    $$('.data-table thead th[data-sort]').forEach((th) => {
      const activate = () => {
        const key = th.dataset.sort;
        if (state.screener.sort === key) state.screener.dir = state.screener.dir === 'desc' ? 'asc' : 'desc';
        else { state.screener.sort = key; state.screener.dir = 'desc'; }
        $$('.data-table thead th').forEach((h) => h.removeAttribute('aria-sort'));
        th.setAttribute('aria-sort', state.screener.dir === 'desc' ? 'descending' : 'ascending');
        refreshScreenerRows();
      };
      th.addEventListener('click', activate);
      th.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); activate(); } });
    });
    $('#screen-more')?.addEventListener('click', () => {
      state.screener.limit = Infinity;
      refreshScreenerRows();
    });
    $('#screen-q')?.addEventListener('input', debounce((e) => {
      state.screener.q = e.target.value;
      refreshScreenerRows();
    }, 140));
    $('#screen-sector')?.addEventListener('change', (e) => { state.screener.sector = e.target.value; refreshScreenerRows(); });
    $('#screen-signal')?.addEventListener('change', (e) => { state.screener.signal = e.target.value; refreshScreenerRows(); });
  }

  if (route.name === 'forecast') {
    mountForecastView();
  }

  if (route.name === 'stock') {
    mountStockView(route.param);
  }

  if (route.name === 'watchlist') {
    bindStars();
  }

  if (route.name === 'settings') {
    mountSettings();
  }
}

function mountForecastView() {
  const symbol = forecastSymbol();
  refreshForecastPanels();
  mountPriceChart('fc-chart', symbol, { withForecast: true, showMA: false });
  mountBacktestChart('fc-backtest', symbol);
  const select = $('#fc-symbol');
  select?.addEventListener('change', (e) => {
    state.fcSymbol = e.target.value;
    render();
  });
  const list = state.index.stocks.map((s) => s.symbol);
  const step = (delta) => {
    const idx = list.indexOf(forecastSymbol());
    const next = list[(idx + delta + list.length) % list.length];
    state.fcSymbol = next;
    render();
  };
  $('#fc-prev')?.addEventListener('click', () => step(-1));
  $('#fc-next')?.addEventListener('click', () => step(1));

  // Upgrade the chart once its analysis lands.
  const a = analysis(symbol);
  if (!a) {
    analyzeSymbol(symbol, state.fundamentals[symbol]).then(() => {
      if (state.route.name === 'forecast' && forecastSymbol() === symbol) {
        destroyCharts();
        refreshForecastPanels();
        mountPriceChart('fc-chart', symbol, { withForecast: true, showMA: false });
        mountBacktestChart('fc-backtest', symbol);
      }
    }).catch(() => {});
  }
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
      mountPriceChart('stock-chart', symbol, { showMA: true });
      mountPriceChart('stock-forecast', symbol, { withForecast: true, showMA: false });
    });
  });

  let showMA = true;
  $('#ma-toggle')?.addEventListener('click', (e) => {
    showMA = !showMA;
    e.currentTarget.setAttribute('aria-pressed', String(showMA));
    destroyCharts();
    mountPriceChart('stock-chart', symbol, { showMA });
    mountPriceChart('stock-forecast', symbol, { withForecast: true, showMA: false });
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
  if (typeof dialog.close === 'function') dialog.close();
  else dialog.removeAttribute('open');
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
      <span class="si-logo">${esc(initials(s.name, s.symbol))}</span>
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
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  });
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
      const fresh = await loadIndex({ bust: true });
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
