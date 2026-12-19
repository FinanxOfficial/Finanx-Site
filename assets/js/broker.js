/**
 * Broker presentation and trade planning.
 *
 * A plan is deterministic: actual broker position, model forecast, confidence,
 * score, sector, volatility and a hard stop. A local rules engine then
 * reviews that plan in microseconds (no network, no language model) and either
 * approves or rejects it with a plain reason.
 */

export const BROKER_PROVIDERS = {
  trading212: {
    id: 'trading212',
    label: 'Trading 212',
    short: 'Trading 212',
    blurb: 'Stocks and shares ISA or Invest account. Create an API key with the permissions you want to grant.',
    consoleUrl: 'https://app.trading212.com/',
    docsUrl: 'https://docs.trading212.com/api',
    environments: [['live', 'Live account'], ['paper', 'Practice account']],
    keyLabel: 'API key',
    secretLabel: 'API secret',
  },
  alpaca: {
    id: 'alpaca',
    label: 'Alpaca',
    short: 'Alpaca',
    blurb: 'US brokerage API with paper trading. Use paper keys first if you want to test the entire flow.',
    consoleUrl: 'https://app.alpaca.markets/',
    docsUrl: 'https://docs.alpaca.markets/docs/getting-started',
    environments: [['live', 'Live account'], ['paper', 'Paper account']],
    keyLabel: 'API key ID',
    secretLabel: 'Secret key',
  },
};

export const BROKER_SCOPES = [
  ['read_portfolio', 'Read stocks and shares bought', 'Positions, quantities, average cost and market value. Required for the Portfolio tab.', true],
  ['read_account', 'Read cash and account data', 'Cash, buying power, account value and profit or loss.', false],
  ['trade', 'Trading access', 'Place orders from approved trade proposals. This is never on by default.', false],
];

export const DEFAULT_RISK = {
  maxOrder: 200,
  maxDailyTrades: 2,
  stopLossPct: 8,
  minConfidence: 60,
  minScore: 68,
};

export const AUTOTRADE_MODES = [
  ['off', 'Off', 'The engine stays idle. Nothing is proposed or placed.'],
  ['ask', 'Ask first', 'A pop-up appears the moment a trade qualifies. Approve and it is placed instantly.'],
  ['full', 'Full automation', 'The engine places every qualifying order itself and tells you with a pop-up.'],
];

export function providerDef(id) {
  return BROKER_PROVIDERS[id] || { id, label: id, short: id, blurb: '', environments: [['live', 'Live']], keyLabel: 'API key', secretLabel: 'API secret' };
}

export function scopesLabel(scopes = []) {
  return BROKER_SCOPES.filter(([id]) => scopes.includes(id)).map(([, label]) => label);
}

export function riskOf(connection) {
  return { ...DEFAULT_RISK, ...(connection?.risk || {}) };
}

export function accountOf(connection) {
  const s = connection?.account_summary || {};
  return {
    currency: String(s.currency || 'USD'),
    equity: Number.isFinite(Number(s.equity)) ? Number(s.equity) : null,
    cash: Number.isFinite(Number(s.cash)) ? Number(s.cash) : null,
    buyingPower: Number.isFinite(Number(s.buyingPower)) ? Number(s.buyingPower) : null,
    portfolioValue: Number.isFinite(Number(s.portfolioValue)) ? Number(s.portfolioValue) : null,
    dayPl: Number.isFinite(Number(s.dayPl)) ? Number(s.dayPl) : null,
    unrealizedPl: Number.isFinite(Number(s.unrealizedPl)) ? Number(s.unrealizedPl) : null,
  };
}

/** Actual broker positions folded into the shape the app already understands. */
export function positionsMap(rows = []) {
  const out = new Map();
  for (const row of rows) {
    const symbol = String(row.symbol || '').toUpperCase();
    const qty = Number(row.quantity);
    // Suggestions are long-only. A short position is shown in Portfolio but
    // must not turn into a "sell" suggestion for shares the user does not own.
    if (!symbol || !Number.isFinite(qty) || qty < 0.0000001) continue;
    const cost = Number(row.avg_price);
    const existing = out.get(symbol);
    if (existing) {
      const total = existing.shares + qty;
      existing.cost = Number.isFinite(cost) && total > 0
        ? ((existing.cost || cost) * existing.shares + cost * qty) / total
        : existing.cost;
      existing.shares = total;
      existing.open = true;
    } else {
      out.set(symbol, {
        symbol,
        open: true,
        shares: qty,
        known: true,
        cost: Number.isFinite(cost) ? cost : null,
        firstTs: row.updated_at ? new Date(row.updated_at).getTime() : null,
        lastTs: row.updated_at ? new Date(row.updated_at).getTime() : null,
      });
    }
  }
  return out;
}

export function brokerPositionFor(rows = [], connectionId, symbol) {
  return rows.find((p) => p.connection_id === connectionId && String(p.symbol).toUpperCase() === String(symbol).toUpperCase()) || null;
}

function roundQty(n) {
  return Math.max(0, Math.round(n * 10000) / 10000);
}
function roundPrice(n) {
  return Math.round(n * 100) / 100;
}
function pct(n) {
  if (!Number.isFinite(n)) return '—';
  return `${n >= 0 ? '+' : ''}${(n * 100).toFixed(1)}%`;
}

/**
 * Turn a suggested action into an exact, broker-sized order. Returns null when
 * the account cannot support a sensible order, rather than fabricating one.
 */
export function buildTradePlan({ suggestion, stock, analysis, connection, brokerPosition = null, buyingPower = null }) {
  if (!suggestion || !stock || !analysis || !connection) return null;
  const risk = riskOf(connection);
  const price = Number(stock.price);
  if (!Number.isFinite(price) || price <= 0) return null;
  const side = suggestion.action === 'buy' || suggestion.action === 'add' ? 'buy' : 'sell';
  const confidence = Number.isFinite(analysis.confidence) ? analysis.confidence : null;
  const score = Number.isFinite(analysis.score) ? analysis.score : null;
  const forecast21 = Number.isFinite(analysis.exp21) ? analysis.exp21 : null;
  const target = analysis.forecast?.median?.[21];
  const stopPct = risk.stopLossPct / 100;

  let quantity = 0;
  let stopPrice = null;
  let takeProfit = null;
  if (side === 'buy') {
    let budget = Math.max(0, Math.min(
      Number(risk.maxOrder) || DEFAULT_RISK.maxOrder,
      Number.isFinite(buyingPower) && buyingPower > 0 ? buyingPower * 0.95 : Number.POSITIVE_INFINITY,
    ));
    // "Buy more" means a measured add, not a fresh full-size order.
    if (suggestion.action === 'add') {
      const held = Number(brokerPosition?.quantity);
      const fraction = Math.min(1, Math.max(0, Number(suggestion.fraction) || 0.25));
      if (Number.isFinite(held) && held > 0) budget = Math.min(budget, held * price * fraction);
    }
    quantity = roundQty(budget / price);
    stopPrice = roundPrice(price * (1 - stopPct));
    takeProfit = Number.isFinite(target) && target > price
      ? roundPrice(target)
      : forecast21 && forecast21 > 0.02 ? roundPrice(price * (1 + forecast21)) : null;
    if (quantity < 0.0001) return null;
  } else {
    const held = Number(brokerPosition?.quantity);
    if (!Number.isFinite(held) || held <= 0) return null;
    const fraction = Number.isFinite(Number(suggestion.fraction)) && Number(suggestion.fraction) > 0
      ? Math.min(1, Number(suggestion.fraction))
      : 1;
    quantity = roundQty(held * fraction);
    if (quantity < 0.0001) return null;
  }

  const history = analysis.indicators || {};
  const bits = [
    `${suggestion.label || (side === 'buy' ? 'Buy' : 'Sell')} ${quantity} ${quantity === 1 ? 'share' : 'shares'} at market.`,
    forecast21 !== null ? `30-day forecast ${pct(forecast21)}.` : '',
    score !== null ? `Model score ${Math.round(score)}.` : '',
    confidence !== null ? `Confidence ${Math.round(confidence)}%.` : '',
    Number.isFinite(analysis.z) ? `Risk-adjusted strength ${analysis.z.toFixed(1)}.` : '',
    side === 'buy' ? `Hard stop ${Math.round(risk.stopLossPct)}% below entry at $${stopPrice.toFixed(2)}.` : '',
    `Horizon ${21} days.`,
    stock.sector ? `Sector ${stock.sector}.` : '',
    Number.isFinite(stock.ret3m) ? `Three-month return ${pct(stock.ret3m)}.` : '',
    Number.isFinite(history.volatility) ? `Annualised volatility ${(history.volatility * 100).toFixed(0)}%.` : '',
    suggestion.text || '',
  ].filter(Boolean);

  return {
    connection_id: connection.id,
    symbol: stock.symbol,
    side,
    quantity,
    order_type: 'market',
    limit_price: null,
    stop_price: stopPrice,
    take_profit: takeProfit,
    time_horizon: 21,
    confidence,
    score,
    forecast21,
    sector: stock.sector || null,
    label: suggestion.label || (side === 'buy' ? 'Buy' : 'Sell'),
    rationale: bits.join(' '),
  };
}

export function planNotional(plan, price) {
  if (!plan || !Number.isFinite(price)) return null;
  return plan.quantity * price;
}

/**
 * Local risk engine. Every check is deterministic and runs on device, so a
 * decision is instant. Hard failures reject the trade; soft checks lower the
 * engine confidence that is shown to the user.
 *
 * ctx: { stock, analysis, connection, positions, tone, tradesToday, equity }
 */
export function reviewTrade(plan, ctx = {}) {
  const { stock, analysis, connection, positions = [], tone = null, tradesToday = 0 } = ctx;
  const risk = riskOf(connection);
  const account = accountOf(connection);
  const ind = analysis?.indicators || {};
  const price = Number(stock?.price);
  const notional = Number.isFinite(price) ? plan.quantity * price : null;
  const equity = Number.isFinite(account.equity) && account.equity > 0
    ? account.equity
    : positions.reduce((t, p) => t + (Number(p.market_value) || 0), 0) + (account.cash || 0);
  const checks = [];
  let hard = null;
  let softPenalty = 0;
  const hardFail = (name, reason) => { checks.push({ name, ok: false }); if (!hard) hard = reason; };
  const soft = (name, ok, penalty, note) => { checks.push({ name, ok }); if (!ok) { softPenalty += penalty; return note; } return ''; };
  const notes = [];

  if (!Number.isFinite(price) || price <= 0 || !analysis) {
    return { decision: 'reject', confidence: 0, reason: 'No fresh forecast for this stock yet.', checks, at: Date.now() };
  }
  if (tradesToday >= Number(risk.maxDailyTrades)) hardFail('daily limit', 'Daily trade limit reached.');
  if (plan.side === 'buy') {
    if (Number.isFinite(plan.confidence) && plan.confidence < risk.minConfidence) hardFail('confidence', `Confidence ${Math.round(plan.confidence)}% is under your ${risk.minConfidence}% floor.`);
    if (Number.isFinite(plan.score) && plan.score < risk.minScore) hardFail('score', `Score ${Math.round(plan.score)} is under your ${risk.minScore} floor.`);
    if (!(plan.forecast21 > 0.015)) hardFail('forecast', 'Forecast upside is too small to cover costs.');
    if (notional > risk.maxOrder * 1.02) hardFail('size', 'Order is larger than your per-order limit.');
    if (Number.isFinite(account.buyingPower) && notional > account.buyingPower) hardFail('cash', 'Not enough buying power.');
    if (equity > 0) {
      const held = positions.find((p) => String(p.symbol).toUpperCase() === plan.symbol);
      const heldValue = Number(held?.market_value) || (Number(held?.quantity) || 0) * price;
      const after = (heldValue + notional) / equity;
      if (after > 0.25) hardFail('concentration', `This would make ${plan.symbol} ${Math.round(after * 100)}% of the account.`);
      if (plan.sector) {
        const sectorValue = positions.reduce((t, p) => t + (p.sector === plan.sector ? Number(p.market_value) || 0 : 0), 0);
        const sectorAfter = (sectorValue + notional) / equity;
        const n = soft('sector', sectorAfter <= 0.45, 12, `${plan.sector} would be ${Math.round(sectorAfter * 100)}% of the account.`);
        if (n) notes.push(n);
      }
    }
    if (Number.isFinite(ind.rsi)) {
      const n = soft('momentum', ind.rsi < 78, 14, `RSI ${Math.round(ind.rsi)} is stretched.`);
      if (n) notes.push(n);
    }
    if (Number.isFinite(ind.atrPct)) {
      const stopPct = risk.stopLossPct / 100;
      if (ind.atrPct * 2 > stopPct) {
        const n = soft('stop room', false, 12, 'Daily swings are wide for this stop.');
        if (n) notes.push(n);
      } else checks.push({ name: 'stop room', ok: true });
    }
    if (Number.isFinite(ind.volatility)) {
      const n = soft('volatility', ind.volatility < 1.1, 10, 'Very volatile.');
      if (n) notes.push(n);
    }
    if (tone && tone.n >= 2) {
      if (tone.score < -0.35) hardFail('news', 'Recent headlines lean clearly negative.');
      else checks.push({ name: 'news', ok: tone.score > -0.1 });
    }
    if (ind.sma50 && price < ind.sma50 * 0.94) {
      const n = soft('trend', false, 10, 'Trading well under its 50-day average.');
      if (n) notes.push(n);
    }
  } else {
    const held = positions.find((p) => String(p.symbol).toUpperCase() === plan.symbol);
    if (!held || !(Number(held.quantity) > 0)) hardFail('holding', 'No shares held to sell.');
    else if (plan.quantity > Number(held.quantity) + 1e-6) hardFail('holding', 'Sell size is larger than the holding.');
  }

  if (hard) return { decision: 'reject', confidence: 0, reason: hard, checks, at: Date.now() };
  const base = plan.side === 'buy'
    ? 55 + Math.min(25, (Number(plan.score) || 60) - risk.minScore) + Math.min(15, ((Number(plan.confidence) || 60) - risk.minConfidence) / 2)
    : 80;
  const confidence = Math.max(1, Math.min(99, Math.round(base - softPenalty)));
  const approve = confidence >= 50;
  return {
    decision: approve ? 'approve' : 'reject',
    confidence,
    reason: approve
      ? (notes[0] ? `Approved with a caution. ${notes[0]}` : 'Passed every risk check.')
      : (notes.join(' ') || 'Too many soft warnings.'),
    checks,
    at: Date.now(),
  };
}
