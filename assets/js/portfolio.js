/**
 * Holdings, recent visits, headline sentiment and suggested actions.
 * Everything here lives on the device. Nothing is sent anywhere.
 */

const HOLD_KEY = 'finanx.holdings.v1';
const RECENT_KEY = 'finanx.recent.v1';
const memory = new Map();

function read(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return memory.has(key) ? memory.get(key) : fallback;
  }
}

function write(key, value) {
  memory.set(key, value);
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage blocked */ }
}

/* Trades and positions */

export function loadTrades() {
  const list = read(HOLD_KEY, []);
  return Array.isArray(list) ? list : [];
}

/** Record a buy or sell. Blank shares mean unspecified; blank date means now. */
export function addTrade({ symbol, kind, shares = null, price = null, ts = null }) {
  const trades = loadTrades();
  const qty = Number(shares);
  const px = Number(price);
  trades.push({
    id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    symbol: String(symbol).toUpperCase(),
    kind: kind === 'sell' ? 'sell' : 'buy',
    shares: Number.isFinite(qty) && qty > 0 ? qty : null,
    price: Number.isFinite(px) && px > 0 ? px : null,
    ts: Number.isFinite(ts) && ts > 0 ? ts : Date.now(),
  });
  write(HOLD_KEY, trades);
  return trades;
}

export function removeTrades(symbol) {
  write(HOLD_KEY, loadTrades().filter((t) => t.symbol !== String(symbol).toUpperCase()));
}

/** Fold the trade log into one position per symbol. shares is unknown when a buy never said how many. */
export function positions() {
  const out = new Map();
  const trades = loadTrades().slice().sort((a, b) => a.ts - b.ts);
  for (const t of trades) {
    let p = out.get(t.symbol);
    if (!p) {
      p = { symbol: t.symbol, open: false, shares: 0, known: true, cost: null, firstTs: null, lastTs: null };
      out.set(t.symbol, p);
    }
    if (t.kind === 'buy') {
      if (!p.open) { p.open = true; p.firstTs = t.ts; p.shares = 0; p.known = true; p.cost = null; }
      p.lastTs = t.ts;
      if (t.shares && p.known) {
        const total = p.shares + t.shares;
        if (t.price) p.cost = p.cost && p.shares ? (p.cost * p.shares + t.price * t.shares) / total : t.price;
        p.shares = total;
      } else {
        p.known = false;
        if (t.price && p.cost === null) p.cost = t.price;
      }
    } else if (p.open) {
      if (t.shares && p.known && t.shares < p.shares) {
        p.shares -= t.shares;
      } else {
        p.open = false;
        p.shares = 0;
      }
      p.lastTs = t.ts;
    }
  }
  return out;
}

export function openPositions() {
  return [...positions().values()].filter((p) => p.open);
}

export function isHeld(symbol) {
  return Boolean(positions().get(String(symbol).toUpperCase())?.open);
}

/* Recently visited */

export function recents() {
  const list = read(RECENT_KEY, []);
  return Array.isArray(list) ? list : [];
}

export function pushRecent(item) {
  if (!item || !item.id) return;
  const key = `${item.type}:${item.id}`;
  write(RECENT_KEY, [item, ...recents().filter((r) => `${r.type}:${r.id}` !== key)].slice(0, 10));
}

/* Headline semantics */

const POS = new Set(['beat', 'beats', 'surge', 'surges', 'soar', 'soars', 'jump', 'jumps', 'rally', 'rallies', 'gain', 'gains',
  'rise', 'rises', 'record', 'upgrade', 'upgrades', 'raises', 'raised', 'strong', 'growth', 'profit', 'profits', 'wins', 'win',
  'approval', 'approved', 'breakthrough', 'boost', 'boosts', 'outperform', 'bullish', 'expands', 'partnership', 'deal',
  'buyback', 'dividend', 'optimism', 'recovers', 'rebound']);
const NEG = new Set(['miss', 'misses', 'plunge', 'plunges', 'slump', 'slumps', 'drop', 'drops', 'fall', 'falls', 'fell', 'cut',
  'cuts', 'downgrade', 'downgrades', 'lawsuit', 'probe', 'investigation', 'recall', 'weak', 'loss', 'losses', 'layoffs', 'fraud',
  'bankruptcy', 'warning', 'warns', 'decline', 'declines', 'slows', 'tariff', 'tariffs', 'fine', 'fined', 'bearish', 'fears',
  'concern', 'concerns', 'halts', 'delay', 'delays', 'selloff']);

export function textSentiment(text) {
  const words = String(text || '').toLowerCase().match(/[a-z][a-z-]+/g) || [];
  let score = 0;
  for (const w of words) {
    if (POS.has(w)) score += 1;
    else if (NEG.has(w)) score -= 1;
  }
  return Math.max(-1, Math.min(1, score / 3));
}

/** Average tone of the headlines that mention a ticker or its company. */
export function newsSentiment(symbol, name, items) {
  const sym = String(symbol).toUpperCase();
  const first = String(name || '').split(/[\s,.]+/).find((w) => w.length >= 4 && !/^(the|inc|corp|group|holdings|company)$/i.test(w));
  const nameRe = first ? new RegExp(`\\b${first.replace(/[^a-z0-9]/gi, '')}\\b`, 'i') : null;
  const symRe = sym.length >= 3 ? new RegExp(`(^|[^A-Za-z])\\$?${sym}([^A-Za-z]|$)`) : null;
  const hits = [];
  for (const item of items || []) {
    const text = `${item.title || ''} ${item.summary || ''}`;
    const tagged = Array.isArray(item.tickers) && item.tickers.includes(sym);
    if (tagged || (nameRe && nameRe.test(text)) || (symRe && symRe.test(item.title || ''))) hits.push(textSentiment(text));
  }
  if (!hits.length) return { score: 0, n: 0 };
  return { score: hits.reduce((t, v) => t + v, 0) / hits.length, n: hits.length };
}

/** Expected 30-day move after a bounded nudge for news tone (at most one point). */
export function tiltedMove(a, sentiment) {
  if (!a || !Number.isFinite(a.exp21)) return null;
  const weight = sentiment && sentiment.n ? Math.min(1, sentiment.n / 2) : 0;
  return a.exp21 + 0.01 * (sentiment?.score || 0) * weight;
}

/* Suggested actions */

function pct(n, d = 1) { return `${n >= 0 ? '+' : ''}${(n * 100).toFixed(d)}%`; }
function usd(n) { return `$${n.toFixed(n >= 100 ? 0 : 2)}`; }

function peakInfo(a, price) {
  const path = a?.forecast?.median;
  if (!Array.isArray(path) || path.length < 8) return null;
  const horizon = Math.min(path.length - 1, 21);
  let max = -Infinity;
  let at = 0;
  for (let i = 1; i <= horizon; i++) if (path[i] > max) { max = path[i]; at = i; }
  return { day: at, gain: max / price - 1, fadeAfter: path[horizon] / max - 1 };
}

/**
 * Turn the forecast, the position and the news tone into plain actions.
 * Several can be returned and a sell can be a fraction of the shares.
 */
export function suggestActions({ stocks, analysisOf, newsItems, watch, limit = 6 }) {
  const held = positions();
  const byIndex = new Map(stocks.map((s) => [s.symbol, s]));
  const out = [];

  const consider = (symbol) => {
    const s = byIndex.get(symbol);
    const a = analysisOf(symbol);
    if (!s || !a || !Number.isFinite(a.exp21) || !Number.isFinite(s.price)) return;
    const pos = held.get(symbol);
    const owned = Boolean(pos && pos.open);
    const sent = newsSentiment(symbol, s.name, newsItems);
    const move = tiltedMove(a, sent);
    const price = s.price;
    const peak = peakInfo(a, price);
    const conf = Number.isFinite(a.confidence) ? a.confidence : 50;
    const z = Number.isFinite(a.z) ? a.z : 0;
    const sellSignal = /sell/.test(a.signal || '');
    const news = sent.n && sent.score > 0.15 ? ' Recent headlines lean positive.' : sent.n && sent.score < -0.15 ? ' Recent headlines lean negative.' : '';
    const view = `30-day forecast ${pct(move)}, score ${Math.round(a.score)}, confidence ${Math.round(conf)}%.`;

    if (!owned) {
      const dip = Number.isFinite(a.exp5) && a.exp5 < -0.01;
      if (move >= 0.025 && z >= 0.45 && conf >= 45 && a.score >= 60 && !sellSignal) {
        if (dip) {
          out.push({ symbol, action: 'wait', label: 'Wait for a dip', tone: 'flat', priority: 40 + move * 100,
            text: `${view} The next week looks soft, so buying a little later may give a better entry.${news}` });
        } else {
          out.push({ symbol, action: 'buy', label: 'Buy', tone: 'up', priority: 60 + move * 150 + (conf - 45) / 5,
            text: `${view} Risk-adjusted strength is ${z.toFixed(1)}.${news}` });
        }
      }
      return;
    }

    const cost = pos.cost;
    const days = pos.firstTs ? (Date.now() - pos.firstTs) / 86_400_000 : 0;
    const pl = cost ? price / cost - 1 : null;
    const since = cost ? `Bought near ${usd(cost)}, now ${usd(price)} (${pct(pl)}).` : `Now ${usd(price)}.`;
    const peaked = peak && peak.day <= 5 && peak.gain < 0.012 && peak.fadeAfter < -0.004;

    if (move <= -0.03 || (move < -0.012 && sellSignal)) {
      out.push({ symbol, action: 'sell', label: 'Sell all', fraction: 1, tone: 'down', priority: 90 + Math.abs(move) * 100,
        text: `${since} ${view} The model expects further weakness.${news}` });
    } else if (peaked || (pl !== null && pl > 0.08 && move < 0.005)) {
      const fraction = move < -0.01 ? 0.75 : 0.5;
      out.push({ symbol, action: 'trim', label: `Sell ${Math.round(fraction * 100)}%`, fraction, tone: 'down', priority: 80,
        text: `${since} ${view} The forecast flattens${peak ? ` about ${peak.day} days out` : ''}, so locking in part of the gain fits.${news}` });
    } else if (pl !== null && pl < -0.05 && move >= 0.02 && a.score >= 58 && conf >= 45 && !sellSignal) {
      out.push({ symbol, action: 'add', label: 'Buy more', fraction: 0.25, tone: 'up', priority: 65 + move * 100,
        text: `${since} ${view} The forecast still points up, so adding about a quarter more lowers your average price.${news}` });
    } else if (move >= 0.008) {
      out.push({ symbol, action: 'hold', label: 'Hold', tone: 'flat', priority: 30 + move * 100,
        text: `${since} ${view} The forecast still rises, so there is no reason to sell yet.${news}` });
    } else if (days > 30) {
      out.push({ symbol, action: 'trim', label: 'Sell 25%', fraction: 0.25, tone: 'down', priority: 55,
        text: `${since} Held for ${Math.round(days)} days with little forecast upside left (${pct(move)}).${news}` });
    } else {
      out.push({ symbol, action: 'hold', label: 'Hold', tone: 'flat', priority: 20, text: `${since} ${view}${news}` });
    }
  };

  const seen = new Set();
  for (const p of held.values()) if (p.open) { consider(p.symbol); seen.add(p.symbol); }
  const pool = [...(watch || [])];
  for (const s of stocks) {
    const a = analysisOf(s.symbol);
    if (a && Number.isFinite(a.exp21) && a.exp21 > 0.02 && a.score >= 60) pool.push(s.symbol);
  }
  for (const sym of pool) {
    if (seen.has(sym)) continue;
    seen.add(sym);
    consider(sym);
  }
  const rank = (x) => x.priority + (x.action === 'hold' ? -15 : 0);
  return out.sort((a, b) => rank(b) - rank(a)).slice(0, limit);
}
