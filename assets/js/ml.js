/**
 * Finanx ML engine.
 *
 * A deliberately small, fast hybrid ensemble that runs on-device:
 *   1. Ridge regression      — linear, well-conditioned, fast to fit.
 *   2. Gradient-boosted stumps — captures non-linear interactions cheaply.
 *   3. Momentum / mean-reversion baseline — regime anchor, no fitting.
 *
 * Models are combined by out-of-sample information coefficient (IC) measured
 * on a chronological holdout, then the ensemble is refit on all samples to
 * produce the live 5-day expected return. That expectation drives a damped
 * geometric forecast path with a sqrt-time confidence cone.
 *
 * Everything here is pure: arrays in, plain objects out. No DOM, no fetch —
 * which is what makes it safe to run inside a Web Worker.
 */

const HORIZON = 5;          // training target: 5 trading days ahead
const MIN_WARMUP = 205;     // bars needed before a sample is usable
const RIDGE_LAMBDA = 24;

/* ------------------------------------------------------------------ */
/* Small numeric helpers                                              */
/* ------------------------------------------------------------------ */

function sma(values, n, i) {
  if (i < n - 1) return NaN;
  let sum = 0;
  for (let k = i - n + 1; k <= i; k++) sum += values[k];
  return sum / n;
}

function smaSeries(values, n) {
  const out = new Float64Array(values.length).fill(NaN);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= n) sum -= values[i - n];
    if (i >= n - 1) out[i] = sum / n;
  }
  return out;
}

function emaSeries(values, n) {
  const out = new Float64Array(values.length).fill(NaN);
  const k = 2 / (n + 1);
  let prev = values[0];
  out[0] = prev;
  for (let i = 1; i < values.length; i++) {
    prev = values[i] * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

function stdev(values, n, i) {
  if (i < n) return NaN;
  let mean = 0;
  for (let k = i - n + 1; k <= i; k++) mean += values[k];
  mean /= n;
  let acc = 0;
  for (let k = i - n + 1; k <= i; k++) acc += (values[k] - mean) ** 2;
  return Math.sqrt(acc / (n - 1));
}

function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
function finite(v, fallback = 0) { return Number.isFinite(v) ? v : fallback; }

function logReturns(closes) {
  const out = new Float64Array(closes.length);
  for (let i = 1; i < closes.length; i++) out[i] = Math.log(closes[i] / closes[i - 1]);
  return out;
}

/* ------------------------------------------------------------------ */
/* Indicator series                                                   */
/* ------------------------------------------------------------------ */

function buildIndicators(bars) {
  const { close, high, low, volume } = bars;
  const n = close.length;
  const logRet = logReturns(close);
  const sma20 = smaSeries(close, 20);
  const sma50 = smaSeries(close, 50);
  const sma200 = smaSeries(close, 200);
  const ema12 = emaSeries(close, 12);
  const ema26 = emaSeries(close, 26);
  const macdLine = new Float64Array(n);
  for (let i = 0; i < n; i++) macdLine[i] = ema12[i] - ema26[i];
  const signalLine = emaSeries(macdLine, 9);

  const rsi = new Float64Array(n).fill(50);
  let gain = 0, loss = 0;
  for (let i = 1; i < n; i++) {
    const diff = close[i] - close[i - 1];
    const g = Math.max(diff, 0), l = Math.max(-diff, 0);
    if (i <= 14) {
      gain += g / 14; loss += l / 14;
      if (i === 14) rsi[i] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
    } else {
      gain = (gain * 13 + g) / 14;
      loss = (loss * 13 + l) / 14;
      rsi[i] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
    }
  }

  const atr = new Float64Array(n).fill(NaN);
  let trSum = 0;
  for (let i = 1; i < n; i++) {
    const tr = Math.max(
      high[i] - low[i],
      Math.abs(high[i] - close[i - 1]),
      Math.abs(low[i] - close[i - 1])
    );
    if (i <= 14) { trSum += tr; if (i === 14) atr[i] = trSum / 14; }
    else atr[i] = (atr[i - 1] * 13 + tr) / 14;
  }

  const vol = new Float64Array(n).fill(NaN);
  for (let i = 20; i < n; i++) vol[i] = stdev(logRet, 20, i) * Math.sqrt(252);

  const bb = new Float64Array(n).fill(NaN);
  for (let i = 19; i < n; i++) {
    const m = sma20[i];
    const sd = stdev(close, 20, i);
    bb[i] = sd > 0 ? (close[i] - (m - 2 * sd)) / (4 * sd) - 0.5 : 0;
  }

  const vol5 = smaSeries(volume, 5);
  const vol60 = smaSeries(volume, 60);

  let hi52 = 0, lo52 = Infinity;
  const high52 = new Float64Array(n).fill(NaN);
  const low52 = new Float64Array(n).fill(NaN);
  for (let i = 0; i < n; i++) {
    hi52 = Math.max(hi52, high[i]);
    lo52 = Math.min(lo52, low[i]);
    if (i >= 252) {
      // Fade the oldest bar out of the window on long series.
      hi52 = Math.max(...high.slice(Math.max(0, i - 251), i + 1));
      lo52 = Math.min(...low.slice(Math.max(0, i - 251), i + 1));
    }
    high52[i] = hi52;
    low52[i] = lo52;
  }

  return { logRet, sma20, sma50, sma200, macdLine, signalLine, rsi, atr, vol, bb, vol5, vol60, high52, low52 };
}

/* ------------------------------------------------------------------ */
/* Feature matrix                                                     */
/* ------------------------------------------------------------------ */

const FEATURE_NAMES = [
  '1d return', '5d return', '21d return', '63d return',
  'price vs SMA20', 'price vs SMA50', 'price vs SMA200',
  'MACD histogram', 'RSI(14)', 'Bollinger %B',
  'realised vol', 'volume surge', 'ATR %',
  'vs 52w high', 'vs 52w low', 'gap', 'intraday range',
];

function buildDataset(bars) {
  const { close, open, high, low } = bars;
  const ind = buildIndicators(bars);
  const rows = [];
  const targets = [];
  const dates = [];
  const n = close.length;
  const warmup = n > 300 ? MIN_WARMUP : Math.min(MIN_WARMUP, Math.floor(n * 0.5));

  for (let i = warmup; i < n - HORIZON; i++) {
    const c = close[i];
    if (!c || !close[i - HORIZON]) continue;
    const atrPct = finite(ind.atr[i], 0) / c;
    const rangeSpan = high[i] - low[i];
    const f = [
      close[i] / close[i - 1] - 1,
      close[i] / close[i - 5] - 1,
      close[i] / close[i - 21] - 1,
      close[i] / close[i - 63] - 1,
      c / ind.sma20[i] - 1,
      c / ind.sma50[i] - 1,
      Number.isFinite(ind.sma200[i]) ? c / ind.sma200[i] - 1 : 0,
      ((ind.macdLine[i] - ind.signalLine[i]) / c) * 100,
      (ind.rsi[i] - 50) / 50,
      finite(ind.bb[i], 0),
      finite(ind.vol[i], 0),
      ind.vol60[i] > 0 ? ind.vol5[i] / ind.vol60[i] - 1 : 0,
      atrPct,
      c / ind.high52[i] - 1,
      c / ind.low52[i] - 1,
      open[i] / close[i - 1] - 1,
      rangeSpan > 0 ? (c - low[i]) / rangeSpan - 0.5 : 0,
    ];
    rows.push(f.map((v) => clamp(finite(v, 0), -3, 3)));
    targets.push(close[i + HORIZON] / c - 1);
    dates.push(i);
  }
  return { rows, targets, dates, indicators: ind, lastIndex: n - 1 };
}

/* ------------------------------------------------------------------ */
/* Models                                                             */
/* ------------------------------------------------------------------ */

function standardise(rows) {
  const d = rows[0].length;
  const mean = new Float64Array(d);
  const sd = new Float64Array(d).fill(1);
  for (const row of rows) for (let j = 0; j < d; j++) mean[j] += row[j];
  for (let j = 0; j < d; j++) mean[j] /= rows.length;
  for (const row of rows) for (let j = 0; j < d; j++) sd[j] += (row[j] - mean[j]) ** 2;
  for (let j = 0; j < d; j++) sd[j] = Math.sqrt(sd[j] / Math.max(1, rows.length - 1)) || 1;
  return { mean, sd };
}

function solveLinear(A, b) {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(M[r][col]) > Math.abs(M[pivot][col])) pivot = r;
    if (Math.abs(M[pivot][col]) < 1e-10) continue;
    [M[col], M[pivot]] = [M[pivot], M[col]];
    const pv = M[col][col];
    for (let c = col; c <= n; c++) M[col][c] /= pv;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = M[r][col];
      if (!factor) continue;
      for (let c = col; c <= n; c++) M[r][c] -= factor * M[col][c];
    }
  }
  return M.map((row) => row[n]);
}

function fitRidge(rows, targets) {
  const { mean, sd } = standardise(rows);
  const d = rows.length ? rows[0].length : FEATURE_NAMES.length;
  const X = rows.map((row) => row.map((v, j) => (v - mean[j]) / sd[j]));
  const yMean = targets.reduce((a, b) => a + b, 0) / Math.max(1, targets.length);
  const y = targets.map((t) => t - yMean);
  const XtX = Array.from({ length: d }, () => new Float64Array(d));
  const Xty = new Float64Array(d);
  for (let i = 0; i < X.length; i++) {
    const row = X[i];
    for (let a = 0; a < d; a++) {
      const va = row[a];
      if (!va) continue;
      Xty[a] += va * y[i];
      for (let b = a; b < d; b++) XtX[a][b] += va * row[b];
    }
  }
  for (let a = 0; a < d; a++) {
    for (let b = 0; b < a; b++) XtX[a][b] = XtX[b][a];
    XtX[a][a] += RIDGE_LAMBDA;
  }
  const beta = solveLinear(XtX.map((r) => [...r]), [...Xty]);
  return {
    predict(features) {
      let acc = yMean;
      for (let j = 0; j < d; j++) acc += ((features[j] - mean[j]) / sd[j]) * beta[j];
      return acc;
    },
    importance: beta.map((b, j) => ({ name: FEATURE_NAMES[j], weight: b })),
  };
}

function quantiles(rows, j, count = 8) {
  const vals = rows.map((r) => r[j]).sort((a, b) => a - b);
  const out = [];
  for (let k = 1; k <= count; k++) out.push(vals[Math.floor((k / (count + 1)) * (vals.length - 1))]);
  return [...new Set(out)];
}

function fitGBM(rows, targets, { trees = 55, lr = 0.07 } = {}) {
  const d = rows.length ? rows[0].length : FEATURE_NAMES.length;
  const base = targets.reduce((a, b) => a + b, 0) / Math.max(1, targets.length);
  const preds = new Float64Array(targets.length).fill(base);
  const thresholds = Array.from({ length: d }, (_, j) => quantiles(rows, j));
  const stumps = [];

  for (let t = 0; t < trees; t++) {
    const resid = targets.map((y, i) => y - preds[i]);
    let best = null;
    for (let j = 0; j < d; j++) {
      for (const thr of thresholds[j]) {
        let nL = 0, nR = 0, sL = 0, sR = 0;
        for (let i = 0; i < rows.length; i++) {
          if (rows[i][j] <= thr) { nL++; sL += resid[i]; } else { nR++; sR += resid[i]; }
        }
        if (nL < 8 || nR < 8) continue;
        const mL = sL / nL, mR = sR / nR;
        let sse = 0;
        for (let i = 0; i < rows.length; i++) {
          const m = rows[i][j] <= thr ? mL : mR;
          sse += (resid[i] - m) ** 2;
        }
        if (!best || sse < best.sse) best = { j, thr, mL, mR, sse };
      }
    }
    if (!best) break;
    const { j, thr, mL, mR } = best;
    stumps.push({ j, thr, mL: mL * lr, mR: mR * lr });
    for (let i = 0; i < rows.length; i++) preds[i] += rows[i][j] <= thr ? mL * lr : mR * lr;
  }

  const gain = new Float64Array(d);
  for (const s of stumps) gain[s.j] += Math.abs(s.mL) + Math.abs(s.mR);

  return {
    predict(features) {
      let acc = base;
      for (const s of stumps) acc += features[s.j] <= s.thr ? s.mL : s.mR;
      return acc;
    },
    importance: [...gain].map((g, j) => ({ name: FEATURE_NAMES[j], weight: g })),
  };
}

function pearson(a, b) {
  const n = Math.min(a.length, b.length);
  if (n < 3) return 0;
  let ma = 0, mb = 0;
  for (let i = 0; i < n; i++) { ma += a[i]; mb += b[i]; }
  ma /= n; mb /= n;
  let num = 0, da = 0, db = 0;
  for (let i = 0; i < n; i++) {
    const x = a[i] - ma, y = b[i] - mb;
    num += x * y; da += x * x; db += y * y;
  }
  return da && db ? num / Math.sqrt(da * db) : 0;
}

function mae(pred, actual) {
  let acc = 0;
  for (let i = 0; i < pred.length; i++) acc += Math.abs(pred[i] - actual[i]);
  return pred.length ? acc / pred.length : 0;
}

function directionHit(pred, actual) {
  let hit = 0, counted = 0;
  for (let i = 0; i < pred.length; i++) {
    if (Math.abs(actual[i]) < 0.0015) continue;
    counted++;
    if (Math.sign(pred[i]) === Math.sign(actual[i])) hit++;
  }
  return counted ? hit / counted : 0;
}

/* ------------------------------------------------------------------ */
/* Backtest                                                           */
/* ------------------------------------------------------------------ */

function runBacktest(signals, actual, tradeDates) {
  // Overlapping 5-day windows are avoided by stepping every HORIZON bars.
  const equity = [1];
  const bench = [1];
  const labels = [tradeDates && tradeDates[0] ? tradeDates[0] : null];
  let wins = 0, trades = 0;
  for (let i = 0; i + HORIZON < signals.length; i += HORIZON) {
    const take = signals[i] > 0;
    const ret = actual[i] > 0 || actual[i] <= 0 ? actual[i] : 0;
    const strat = take ? ret : 0;
    labels.push(tradeDates && tradeDates[i] ? tradeDates[i] : null);
    equity.push(equity[equity.length - 1] * (1 + strat));
    bench.push(bench[bench.length - 1] * (1 + actual[i]));
    if (take) { trades++; if (ret > 0) wins++; }
  }
  const total = equity[equity.length - 1] - 1;
  const benchTotal = bench[bench.length - 1] - 1;
  const periods = Math.max(1, equity.length - 1);
  const meanP = equity.slice(1).reduce((a, v, i) => a + (v / equity[i] - 1), 0) / periods;
  let variance = 0;
  equity.slice(1).forEach((v, i) => { variance += ((v / equity[i] - 1) - meanP) ** 2; });
  variance /= Math.max(1, periods - 1);
  const sd = Math.sqrt(variance);
  let peak = 1, maxDD = 0;
  for (const v of equity) { peak = Math.max(peak, v); maxDD = Math.min(maxDD, v / peak - 1); }
  return {
    totalReturn: total,
    benchReturn: benchTotal,
    sharpe: sd > 0 ? (meanP / sd) * Math.sqrt(252 / HORIZON) : 0,
    hitRate: trades ? wins / trades : 0,
    maxDrawdown: maxDD,
    trades,
    periods,
    curve: equity.map((v, i) => ({ strategy: v, bench: bench[i], date: labels[i] || null })),
  };
}

/* ------------------------------------------------------------------ */
/* Forecast path                                                      */
/* ------------------------------------------------------------------ */

/* Signal decay: a 5-day edge fades with a ~3.5 week half-life, so the expected
   cumulative move saturates instead of compounding linearly forever. */
function pathScale(t) {
  if (t <= HORIZON) return t / HORIZON;
  const norm = 1 - Math.exp(-HORIZON / 18);
  return (1 - Math.exp(-t / 18)) / norm;
}

function projectPath(lastPrice, exp5, residStd, days = 90) {
  const signal = clamp(exp5, -0.06, 0.06);
  const median = [lastPrice];
  const lo = [lastPrice];
  const hi = [lastPrice];
  for (let t = 1; t <= days; t++) {
    const expected = signal * pathScale(t);
    const sigma = residStd * Math.sqrt(t / HORIZON);
    const mid = lastPrice * (1 + expected);
    median.push(mid);
    lo.push(mid * Math.exp(-1.2816 * sigma));
    hi.push(mid * Math.exp(1.2816 * sigma));
  }
  return { median, lo, hi, dailyDrift: Math.log(1 + signal) / HORIZON };
}

/* ------------------------------------------------------------------ */
/* Public analysis entry point                                        */
/* ------------------------------------------------------------------ */

export function analyze(bars, fundamentals = null) {
  const n = bars.close.length;
  if (n < 90) return null;

  const ds = buildDataset(bars);
  const { rows, targets } = ds;
  if (rows.length < 60) return null;

  /* Chronological three-way split:
     train 60% → fit models
     validation 20% → ensemble weights + calibration (never used for fitting)
     test 20% → reported metrics and backtest, untouched by any fit step   */
  const i1 = Math.max(50, Math.floor(rows.length * 0.6));
  const i2 = Math.max(i1 + 20, Math.floor(rows.length * 0.8));
  const trainX = rows.slice(0, i1);
  const trainY = targets.slice(0, i1);
  const valX = rows.slice(i1, i2);
  const valY = targets.slice(i1, i2);
  const testX = rows.slice(i2);
  const testY = targets.slice(i2);

  const ridge0 = fitRidge(trainX, trainY);
  const gbm0 = fitGBM(trainX, trainY);
  const momentum = {
    predict: (f) => 0.3 * f[1] + 0.15 * f[2],
  };

  const valRidge = valX.map((r) => ridge0.predict(r));
  const valBoost = valX.map((r) => gbm0.predict(r));
  const valMom = valX.map((r) => momentum.predict(r));

  const icOf = (p, y) => pearson(p, y);
  const rawWeights = [
    Math.max(0, icOf(valRidge, valY)) + 0.06,
    Math.max(0, icOf(valBoost, valY)) + 0.06,
    Math.max(0, icOf(valMom, valY)) + 0.06,
  ];
  const wSum = rawWeights.reduce((a, b) => a + b, 0);
  const weights = rawWeights.map((w) => w / wSum);

  const rawVal = valX.map((_, i) => weights[0] * valRidge[i] + weights[1] * valBoost[i] + weights[2] * valMom[i]);

  /* Calibration: map raw prediction variance onto realised return variance. */
  const pMean = rawVal.reduce((a, b) => a + b, 0) / Math.max(1, rawVal.length);
  const vMean = valY.reduce((a, b) => a + b, 0) / Math.max(1, valY.length);
  let cov = 0, varP = 0;
  rawVal.forEach((p, i) => {
    cov += (p - pMean) * (valY[i] - vMean);
    varP += (p - pMean) ** 2;
  });
  const cal = varP > 1e-12 ? clamp(cov / varP, 0.12, 1.1) : 0.6;

  // Refit on train + validation, then predict the untouched test window.
  const ridge = fitRidge([...trainX, ...valX], [...trainY, ...valY]);
  const gbm = fitGBM([...trainX, ...valX], [...trainY, ...valY]);
  const ridgeTest = testX.map((r) => ridge.predict(r));
  const gbmTest = testX.map((r) => gbm.predict(r));
  const momTest = testX.map((r) => momentum.predict(r));

  const rawTest = testX.map((_, i) => weights[0] * ridgeTest[i] + weights[1] * gbmTest[i] + weights[2] * momTest[i]);
  const ensembleTest = rawTest.map((p) => clamp((p - pMean) * cal, -0.09, 0.09));

  const models = [
    { key: 'ridge', label: 'Ridge', preds: ridgeTest, ic: icOf(ridgeTest, testY), mae: mae(ridgeTest, testY), dir: directionHit(ridgeTest, testY) },
    { key: 'boost', label: 'Boosted', preds: gbmTest, ic: icOf(gbmTest, testY), mae: mae(gbmTest, testY), dir: directionHit(gbmTest, testY) },
    { key: 'momentum', label: 'Momentum', preds: momTest, ic: icOf(momTest, testY), mae: mae(momTest, testY), dir: directionHit(momTest, testY) },
  ];

  const ensIC = icOf(ensembleTest, testY);
  const ensMAE = mae(ensembleTest, testY);
  const ensDir = directionHit(ensembleTest, testY);
  let sqErr = 0;
  ensembleTest.forEach((p, i) => { sqErr += (p - testY[i]) ** 2; });
  const residStd = Math.sqrt(sqErr / Math.max(1, ensembleTest.length));

  // Refit on every usable sample for the live prediction.
  const ridgeFull = fitRidge(rows, targets);
  const gbmFull = fitGBM(rows, targets);
  const liveFeatures = rows[rows.length - 1];
  const live = [
    weights[0] * ridgeFull.predict(liveFeatures),
    weights[1] * gbmFull.predict(liveFeatures),
    weights[2] * momentum.predict(liveFeatures),
  ];
  const rawLive = live.reduce((a, b) => a + b, 0);
  let exp5 = clamp((rawLive - pMean) * cal, -0.045, 0.045);

  const testDates = ds.dates.slice(i2).map((barIndex) => (bars.dates ? bars.dates[barIndex] : null));
  const backtest = runBacktest(ensembleTest, testY, testDates);
  const lastPrice = bars.close[n - 1];

  // Expected move expressed at each horizon, using the damped path.
  const path = projectPath(lastPrice, exp5, Math.max(residStd, 0.012), 90);
  const horizonMove = (days) => {
    const mid = clamp(clamp(exp5, -0.06, 0.06) * pathScale(days), -0.3, 0.3);
    const sigma = Math.max(residStd, 0.012) * Math.sqrt(days / HORIZON);
    return { exp: mid, lo: Math.exp(Math.log(1 + mid) - 1.2816 * sigma) - 1, hi: Math.exp(Math.log(1 + mid) + 1.2816 * sigma) - 1 };
  };

  const sigma21 = Math.max(residStd, 0.012) * Math.sqrt(21 / HORIZON);
  const exp21 = horizonMove(21).exp;
  const z = exp21 / sigma21;

  const ind = ds.indicators;
  const i = n - 1;
  const trend = (lastPrice / ind.sma50[i] - 1);
  const vol = finite(ind.vol[i], 0.25);

  let score = 50 + 26 * Math.tanh(z * 1.6) + 9 * Math.tanh(trend * 12);
  let valuationAdj = 0;
  let qualityAdj = 0;
  if (fundamentals) {
    const fwdPe = fundamentals.forwardPE;
    if (Number.isFinite(fwdPe) && fwdPe > 0) {
      valuationAdj = clamp((28 - fwdPe) / 20, -1, 1) * 3.5;
    }
    const margin = fundamentals.profitMargins;
    if (Number.isFinite(margin)) qualityAdj = clamp(margin * 8, -1, 1) * 2.5;
  }
  score = clamp(score + valuationAdj + qualityAdj, 2, 98);

  let signal = 'hold';
  if (score >= 71) signal = 'strong-buy';
  else if (score >= 58) signal = 'buy';
  else if (score > 42) signal = 'hold';
  else if (score > 29) signal = 'sell';
  else signal = 'strong-sell';

  const confidence = clamp(
    0.2 + 0.42 * clamp(ensIC / 0.14, 0, 1) + 0.24 * clamp((ensDir - 0.4) / 0.25, 0, 1) +
    0.14 * (1 - clamp(residStd / 0.1, 0, 1)),
    0.08, 0.96
  );

  const importance = ridgeFull.importance
    .map((f) => ({ ...f, weight: f.weight * 0.6 }))
    .concat(gbmFull.importance.map((f) => ({ ...f, weight: Math.sign(f.weight || 1) * Math.min(1, f.weight * 12) * 0.4 })));
  const agg = new Map();
  for (const f of importance) {
    const prev = agg.get(f.name) || 0;
    agg.set(f.name, prev + f.weight);
  }
  const drivers = [...agg.entries()]
    .map(([name, weight]) => ({ name, weight }))
    .filter((d) => Number.isFinite(d.weight) && Math.abs(d.weight) > 1e-4)
    .sort((a, b) => Math.abs(b.weight) - Math.abs(a.weight))
    .slice(0, 5);

  return {
    symbol: bars.symbol || null,
    lastPrice,
    exp5,
    exp21,
    z,
    score,
    signal,
    confidence: confidence * 100,
    valuationAdj,
    qualityAdj,
    trend,
    forecast: {
      days: 90,
      median: path.median,
      lo: path.lo,
      hi: path.hi,
      dailyDrift: path.dailyDrift,
    },
    horizons: [
      { label: '1W', days: 5, ...horizonMove(5) },
      { label: '1M', days: 21, ...horizonMove(21) },
      { label: '3M', days: 63, ...horizonMove(63) },
      { label: '6M', days: 126, ...horizonMove(126) },
    ],
    models: models.map((m, idx) => ({
      key: m.key, label: m.label, weight: weights[idx],
      ic: m.ic, mae: m.mae, dir: m.dir,
    })),
    metrics: {
      ic: ensIC,
      mae: ensMAE,
      direction: ensDir,
      residStd,
      samples: rows.length,
      holdout: testX.length,
    },
    backtest,
    drivers,
    indicators: {
      rsi: finite(ind.rsi[i], 50),
      sma20: ind.sma20[i],
      sma50: ind.sma50[i],
      sma200: finite(ind.sma200[i], NaN),
      macd: finite(ind.macdLine[i] - ind.signalLine[i], 0),
      atrPct: finite(ind.atr[i], 0) / lastPrice,
      volatility: vol,
      bb: finite(ind.bb[i], 0),
      high52: ind.high52[i],
      low52: ind.low52[i],
    },
  };
}

export { FEATURE_NAMES, HORIZON };
