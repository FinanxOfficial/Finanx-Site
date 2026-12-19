/**
 * Broker presentation and trade planning.
 *
 * A plan is deterministic: actual broker position, model forecast, confidence,
 * score, sector, volatility and a hard stop. The optional AI reviewer only
 * sees that plan and can approve or reject it; it never invents a size.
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
  ['off', 'Off', 'No automatic proposals. You can still review a suggestion yourself.'],
  ['ask', 'Ask first', 'Build the trade and queue it for your approval.'],
  ['full', 'Full automation', 'Place qualifying orders automatically within the limits below.'],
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

export function tradeReviewMessages(plan, context = {}) {
  const payload = {
    symbol: plan.symbol,
    side: plan.side,
    quantity: plan.quantity,
    notional: context.notional,
    stopPrice: plan.stop_price,
    takeProfit: plan.take_profit,
    horizonDays: plan.time_horizon,
    forecast21: plan.forecast21,
    confidence: plan.confidence,
    score: plan.score,
    sector: plan.sector,
    label: plan.label,
    rationale: plan.rationale,
    history: context.history || {},
    portfolio: context.portfolio || {},
    newsTone: context.newsTone || null,
  };
  return [
    {
      role: 'system',
      content: 'You are the risk reviewer for a personal investing app. Judge only the supplied trade plan. Be conservative. Reject a plan if the forecast, confidence, score, stop loss, position size or portfolio concentration does not justify it. Reply with JSON only, no markdown: {"decision":"approve" or "reject","confidence":0-100,"reason":"one short sentence"}. This is not financial advice.',
    },
    {
      role: 'user',
      content: `Review this proposed order and return the JSON:\n${JSON.stringify(payload).slice(0, 6000)}`,
    },
  ];
}

export function parseTradeReview(text) {
  const raw = String(text || '');
  const match = raw.match(/\{[\s\S]*?\}/);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[0]);
    const decision = String(parsed.decision || '').toLowerCase();
    if (decision !== 'approve' && decision !== 'reject') return null;
    return {
      decision,
      confidence: Number.isFinite(Number(parsed.confidence)) ? Math.max(0, Math.min(100, Number(parsed.confidence))) : null,
      reason: String(parsed.reason || '').slice(0, 240),
      at: Date.now(),
    };
  } catch {
    return null;
  }
}
