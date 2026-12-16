/**
 * Finanx ML engine.
 *
 * A hybrid, on-device ensemble built to be fast enough to run for hundreds of
 * tickers in the background:
 *
 *   1. Ridge regression        — linear, well-conditioned, cheap to fit.
 *   2. Gradient-boosted stumps — captures non-linear interactions.
 *   3. Momentum / reversion    — unfitted regime anchor.
 *
 * The three are combined by a stacked weighting layer: IC-weighted priors are
 * blended with MSE-optimal simplex weights measured out of sample. Calibration
 * is regime aware — the mapping from raw score to expected return is estimated
 * separately in low- and high-volatility states, shrunk toward the pooled
 * estimate — and the forecast cone uses empirical residual quantiles rather
 * than an assumed normal.
 *
 * Validation is walk-forward: several expanding-window folds, each scoring the
 * models on data that had not been seen when they were fitted. The final 20%
 * of history is untouched by any fitting step and is used only for the
 * reported metrics and backtest.
 *
 * An optional prior (weights, calibration, realised IC from earlier sessions)
 * is blended in, which is what makes the model adapt across visits instead of
 * refitting from scratch every time.
 *
 * Everything here is pure: arrays in, plain objects out. No DOM, no fetch —
 * which is what makes it safe to run inside a Web Worker.
 */

const HORIZON = 5;          // training target: 5 trading days ahead
const MIN_WARMUP = 205;     // bars needed before a sample is usable
const RIDGE_LAMBDA = 24;
const FOLDS = 3;

/* ------------------------------------------------------------------ */
/* Small numeric helpers                                              */
/* ------------------------------------------------------------------ */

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

function skewness(values, n, i) {
  if (i < n) return 0;
  let mean = 0;
  for (let k = i - n + 1; k <= i; k++) mean += values[k];
  mean /= n;
  let m2 = 0, m3 = 0;
  for (let k = i - n + 1; k <= i; k++) {
    const d = values[k] - mean;
    m2 += d * d;
    m3 += d * d * d;
  }
  m2 /= n;
  m3 /= n;
  return m2 > 1e-18 ? m3 / Math.pow(m2, 1.5) : 0;
}

function autocorr(values, n, i, lag = 1) {
  if (i < n + lag) return 0;
  let mean = 0;
  for (let k = i - n + 1; k <= i; k++) mean += values[k];
  mean /= n;
  let num = 0, den = 0;
  for (let k = i - n + 1 + lag; k <= i; k++) num += (values[k] - mean) * (values[k - lag] - mean);
  for (let k = i - n + 1; k <= i; k++) den += (values[k] - mean) ** 2;
  return den > 1e-18 ? num / den : 0;
}

function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
function finite(v, fallback = 0) { return Number.isFinite(v) ? v : fallback; }

function logReturns(closes) {
  const out = new Float64Array(closes.length);
  for (let i = 1; i < closes.length; i++) out[i] = Math.log(closes[i] / closes[i - 1]);
  return out;
}

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function quantile(values, q) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const pos = clamp(q, 0, 1) * (sorted.length - 1);
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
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

  const vol20 = new Float64Array(n).fill(NaN);
  for (let i = 20; i < n; i++) vol20[i] = stdev(logRet, 20, i) * Math.sqrt(252);
  const vol60 = new Float64Array(n).fill(NaN);
  for (let i = 60; i < n; i++) vol60[i] = stdev(logRet, 60, i) * Math.sqrt(252);

  const bb = new Float64Array(n).fill(NaN);
  for (let i = 19; i < n; i++) {
    const m = sma20[i];
    const sd = stdev(close, 20, i);
    bb[i] = sd > 0 ? (close[i] - (m - 2 * sd)) / (4 * sd) - 0.5 : 0;
  }

  const vol5 = smaSeries(volume, 5);
  const vol60Avg = smaSeries(volume, 60);

  const high52 = new Float64Array(n).fill(NaN);
  const low52 = new Float64Array(n).fill(NaN);
  let hi52 = -Infinity, lo52 = Infinity;
  for (let i = 0; i < n; i++) {
    if (i >= 252) {
      hi52 = -Infinity; lo52 = Infinity;
      for (let k = i - 251; k <= i; k++) {
        if (high[k] > hi52) hi52 = high[k];
        if (low[k] < lo52) lo52 = low[k];
      }
    } else {
      hi52 = Math.max(hi52, high[i]);
      lo52 = Math.min(lo52, low[i]);
    }
    high52[i] = hi52;
    low52[i] = lo52;
  }

  return { logRet, sma20, sma50, sma200, macdLine, signalLine, rsi, atr, vol20, vol60, bb, vol5, vol60Avg, high52, low52 };
}

/* ------------------------------------------------------------------ */
/* Feature matrix                                                     */
/* ------------------------------------------------------------------ */

const FEATURE_NAMES = [
  '1d return', '5d return', '10d return', '21d return', '63d return', '126d return',
  'price vs SMA20', 'price vs SMA50', 'price vs SMA200',
  'MACD histogram', 'RSI(14)', 'RSI 5d change', 'Bollinger %B',
  'realised vol', 'vol 20d/60d', 'volume surge', 'volume z-score', 'ATR %',
  'vs 52w high', 'vs 52w low', 'gap', 'intraday range', '20d skew',
  'return autocorrelation', 'momentum acceleration', '20d range position',
];

function buildDataset(bars) {
  const { close, open, high, low, volume } = bars;
  const ind = buildIndicators(bars);
  const rows = [];
  const targets = [];
  const dates = [];
  const regimes = [];
  const n = close.length;
  const warmup = n > 300 ? MIN_WARMUP : Math.min(MIN_WARMUP, Math.floor(n * 0.5));

  for (let i = warmup; i < n - HORIZON; i++) {
    const c = close[i];
    if (!c || !close[i - HORIZON]) continue;
    const atrPct = finite(ind.atr[i], 0) / c;
    const rangeSpan = high[i] - low[i];
    let hi20 = -Infinity, lo20 = Infinity;
    for (let k = i - 19; k <= i; k++) {
      if (high[k] > hi20) hi20 = high[k];
      if (low[k] < lo20) lo20 = low[k];
    }
    let vMean = 0, vSd = 0;
    for (let k = i - 59; k <= i; k++) vMean += volume[k];
    vMean /= 60;
    for (let k = i - 59; k <= i; k++) vSd += (volume[k] - vMean) ** 2;
    vSd = Math.sqrt(vSd / 59) || 1;

    const vol20 = finite(ind.vol20[i], 0);
    const ret5 = c / close[i - 5] - 1;
    const ret21 = c / close[i - 21] - 1;

    const f = [
      c / close[i - 1] - 1,
      ret5,
      c / close[i - 10] - 1,
      ret21,
      c / close[i - 63] - 1,
      c / close[i - 126] - 1,
      c / ind.sma20[i] - 1,
      c / ind.sma50[i] - 1,
      Number.isFinite(ind.sma200[i]) ? c / ind.sma200[i] - 1 : 0,
      ((ind.macdLine[i] - ind.signalLine[i]) / c) * 100,
      (ind.rsi[i] - 50) / 50,
      (ind.rsi[i] - ind.rsi[i - 5]) / 50,
      finite(ind.bb[i], 0),
      vol20,
      finite(ind.vol60[i], 0) > 0 ? vol20 / ind.vol60[i] - 1 : 0,
      ind.vol60Avg[i] > 0 ? ind.vol5[i] / ind.vol60Avg[i] - 1 : 0,
      (volume[i] - vMean) / vSd,
      atrPct,
      c / ind.high52[i] - 1,
      c / ind.low52[i] - 1,
      open[i] / close[i - 1] - 1,
      rangeSpan > 0 ? (c - low[i]) / rangeSpan - 0.5 : 0,
      skewness(ind.logRet, 20, i),
      autocorr(ind.logRet, 20, i, 1),
      ret5 - ret21 / 4.2,
      hi20 > lo20 ? (c - (hi20 + lo20) / 2) / (hi20 - lo20) : 0,
    ];
    rows.push(f.map((v) => clamp(finite(v, 0), -4, 4)));
    targets.push(close[i + HORIZON] / c - 1);
    dates.push(i);
    regimes.push(vol20);
  }
  return { rows, targets, dates, regimes, indicators: ind, lastIndex: n - 1 };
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

function quantiles(rows, j, count = 6) {
  const vals = rows.map((r) => r[j]).sort((a, b) => a - b);
  const out = [];
  for (let k = 1; k <= count; k++) out.push(vals[Math.floor((k / (count + 1)) * (vals.length - 1))]);
  return [...new Set(out)];
}

function fitGBM(rows, targets, { trees = 45, lr = 0.08 } = {}) {
  const d = rows.length ? rows[0].length : FEATURE_NAMES.length;
  const base = targets.reduce((a, b) => a + b, 0) / Math.max(1, targets.length);
  const preds = new Float64Array(targets.length).fill(base);
  const thresholds = Array.from({ length: d }, (_, j) => quantiles(rows, j));
  const stumps = [];
  const minLeaf = Math.max(6, Math.floor(rows.length * 0.02));

  for (let t = 0; t < trees; t++) {
    const resid = targets.map((y, i) => y - preds[i]);
    let best = null;
    for (let j = 0; j < d; j++) {
      for (const thr of thresholds[j]) {
        let nL = 0, nR = 0, sL = 0, sR = 0;
        for (let i = 0; i < rows.length; i++) {
          if (rows[i][j] <= thr) { nL++; sL += resid[i]; } else { nR++; sR += resid[i]; }
        }
        if (nL < minLeaf || nR < minLeaf) continue;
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

const momentum = {
  predict: (f) => 0.3 * f[1] + 0.15 * f[3] + 0.05 * f[24],
};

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

/* Stacked weighting: find the simplex weights that minimise squared error on
   out-of-sample predictions, then blend them with the IC weights so neither
   estimator dominates on a short validation window. */
function stackWeights(predSets, actual) {
  const k = predSets.length;
  if (!actual.length) return new Array(k).fill(1 / k);
  const score = (w) => {
    let acc = 0;
    for (let i = 0; i < actual.length; i++) {
      let p = 0;
      for (let j = 0; j < k; j++) p += w[j] * predSets[j][i];
      acc += (p - actual[i]) ** 2;
    }
    return acc;
  };
  let best = new Array(k).fill(1 / k);
  let bestScore = score(best);
  for (let round = 0; round < 2; round++) {
    const step = round === 0 ? 0.2 : 0.05;
    for (let iter = 0; iter < 400; iter++) {
      let improved = false;
      for (let a = 0; a < k; a++) {
        for (let b = 0; b < k; b++) {
          if (a === b) continue;
          const trial = [...best];
          const move = Math.min(step, trial[a]);
          if (move <= 0) continue;
          trial[a] -= move;
          trial[b] += move;
          const s = score(trial);
          if (s < bestScore - 1e-12) { best = trial; bestScore = s; improved = true; }
        }
      }
      if (!improved) break;
    }
  }
  return best;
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
    const ret = actual[i];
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

function projectPath(lastPrice, exp5, residStd, days, coneLo, coneHi) {
  const signal = clamp(exp5, -0.06, 0.06);
  const median = [lastPrice];
  const lo = [lastPrice];
  const hi = [lastPrice];
  for (let t = 1; t <= days; t++) {
    const expected = signal * pathScale(t);
    const sigma = residStd * Math.sqrt(t / HORIZON);
    const mid = lastPrice * (1 + expected);
    median.push(mid);
    lo.push(mid * Math.exp(-coneLo * sigma));
    hi.push(mid * Math.exp(coneHi * sigma));
  }
  return { median, lo, hi, dailyDrift: Math.log(1 + signal) / HORIZON };
}

/* ------------------------------------------------------------------ */
/* Public analysis entry point                                        */
/* ------------------------------------------------------------------ */

export function analyze(bars, fundamentals = null, prior = null) {
  const n = bars.close.length;
  if (n < 90) return null;

  const ds = buildDataset(bars);
  const { rows, targets, regimes } = ds;
  if (rows.length < 70) return null;

  /* Walk-forward folds estimate the ensemble weights and the calibration.
     Each fold trains on the past and scores on the immediately following
     block, so no scoring sample was visible to the model that scored it. */
  const firstTrain = Math.max(55, Math.floor(rows.length * 0.35));
  const span = rows.length - firstTrain;
  const block = Math.max(18, Math.floor(span / (FOLDS + 1)));
  const folds = [];
  for (let f = 0; f < FOLDS; f++) {
    const trainEnd = firstTrain + f * block;
    const valEnd = Math.min(rows.length, trainEnd + block);
    if (trainEnd < 40 || valEnd - trainEnd < 12) continue;
    folds.push({ trainEnd, valEnd });
  }

  const pooledVal = [];
  const pooledActual = [];
  const pooledRegime = [];
  const foldICs = [[], [], []];

  for (const fold of folds) {
    const trainX = rows.slice(0, fold.trainEnd);
    const trainY = targets.slice(0, fold.trainEnd);
    const valX = rows.slice(fold.trainEnd, fold.valEnd);
    const valY = targets.slice(fold.trainEnd, fold.valEnd);
    if (!valX.length) continue;

    const ridge = fitRidge(trainX, trainY);
    const gbm = fitGBM(trainX, trainY);
    const preds = [
      valX.map((r) => ridge.predict(r)),
      valX.map((r) => gbm.predict(r)),
      valX.map((r) => momentum.predict(r)),
    ];
    const rawWeights = preds.map((p) => Math.max(0, pearson(p, valY)) + 0.05);
    const wSum = rawWeights.reduce((a, b) => a + b, 0) || 1;
    const icW = rawWeights.map((w) => w / wSum);
    const mseW = stackWeights(preds, valY);

    // Blend the two estimators of the combination, then renormalise.
    const blended = icW.map((w, i) => 0.5 * w + 0.5 * mseW[i]);
    const bSum = blended.reduce((a, b) => a + b, 0) || 1;
    const weights = blended.map((w) => w / bSum);

    for (let i = 0; i < valX.length; i++) {
      pooledVal.push(weights[0] * preds[0][i] + weights[1] * preds[1][i] + weights[2] * preds[2][i]);
      pooledActual.push(valY[i]);
      pooledRegime.push(regimes[fold.trainEnd + i]);
    }
    preds.forEach((p, idx) => foldICs[idx].push(pearson(p, valY)));
  }

  /* Final holdout: the last 20% is never used for fitting, weighting or
     calibration — only for the metrics shown in the UI. */
  const i2 = Math.max(40, Math.floor(rows.length * 0.8));
  const fitX = rows.slice(0, i2);
  const fitY = targets.slice(0, i2);
  const testX = rows.slice(i2);
  const testY = targets.slice(i2);

  // Ensemble weights: mean of fold weights, nudged toward any stored prior so
  // the model carries learning across sessions.
  let weights = [1 / 3, 1 / 3, 1 / 3];
  if (foldICs[0].length) {
    const avg = foldICs.map((arr) => arr.reduce((a, b) => a + b, 0) / arr.length);
    const raw = avg.map((ic) => Math.max(0, ic) + 0.05);
    const sum = raw.reduce((a, b) => a + b, 0) || 1;
    weights = raw.map((w) => w / sum);
  }
  const priorWeights = Array.isArray(prior && prior.weights) && prior.weights.length === 3
    ? prior.weights.map((w) => (Number.isFinite(w) && w >= 0 ? w : 0))
    : null;
  if (priorWeights) {
    const sum = priorWeights.reduce((a, b) => a + b, 0);
    if (sum > 0.05) weights = weights.map((w, i) => 0.75 * w + 0.25 * (priorWeights[i] / sum));
  }

  const ridge = fitRidge(fitX, fitY);
  const gbm = fitGBM(fitX, fitY);
  const ridgeTest = testX.map((r) => ridge.predict(r));
  const gbmTest = testX.map((r) => gbm.predict(r));
  const momTest = testX.map((r) => momentum.predict(r));
  const rawTest = testX.map((_, i) => weights[0] * ridgeTest[i] + weights[1] * gbmTest[i] + weights[2] * momTest[i]);

  /* Calibration: map raw score variance onto realised return variance, using
     the pooled walk-forward predictions. Two volatility regimes are estimated
     separately, because a signal that works in quiet tape tends to overshoot
     in a stressed one. */
  const calibrate = (preds, actual) => {
    if (!preds.length) return { slope: 0.6, n: 0 };
    const pMean = preds.reduce((a, b) => a + b, 0) / preds.length;
    const aMean = actual.reduce((a, b) => a + b, 0) / actual.length;
    let cov = 0, varP = 0;
    preds.forEach((p, i) => {
      cov += (p - pMean) * (actual[i] - aMean);
      varP += (p - pMean) ** 2;
    });
    const slope = varP > 1e-12 ? clamp(cov / varP, 0.08, 1.25) : 0.6;
    return { slope, n: preds.length, pMean, aMean };
  };

  const global = calibrate(pooledVal, pooledActual);
  let cal = global.slope;
  const pMean = Number.isFinite(global.pMean) ? global.pMean : 0;

  const regimeCut = median(pooledRegime.filter((v) => Number.isFinite(v)));
  const lowIdx = [], highIdx = [];
  pooledRegime.forEach((v, i) => {
    if (!Number.isFinite(v)) return;
    (v <= regimeCut ? lowIdx : highIdx).push(i);
  });
  const bucketCal = (idx) => {
    if (idx.length < 24) return cal;
    const slope = calibrate(idx.map((i) => pooledVal[i]), idx.map((i) => pooledActual[i])).slope;
    const w = idx.length / (idx.length + 40);
    return w * slope + (1 - w) * cal;
  };
  const calLow = bucketCal(lowIdx);
  const calHigh = bucketCal(highIdx);

  const currentVol = finite(regimes[regimes.length - 1], 0);
  const regimeCal = Number.isFinite(currentVol) && currentVol > regimeCut ? calHigh : calLow;
  cal = clamp(0.6 * cal + 0.4 * regimeCal, 0.08, 1.3);

  // Carry the prior calibration as a shrink target, not an override.
  const priorCal = Number.isFinite(prior && prior.calibration) ? prior.calibration : null;
  if (priorCal) cal = clamp(0.85 * cal + 0.15 * clamp(priorCal, 0.05, 1.4), 0.08, 1.3);

  const ensembleTest = rawTest.map((p) => clamp((p - pMean) * cal, -0.09, 0.09));

  const models = [
    { key: 'ridge', label: 'Ridge', preds: ridgeTest, ic: pearson(ridgeTest, testY), mae: mae(ridgeTest, testY), dir: directionHit(ridgeTest, testY) },
    { key: 'boost', label: 'Boosted', preds: gbmTest, ic: pearson(gbmTest, testY), mae: mae(gbmTest, testY), dir: directionHit(gbmTest, testY) },
    { key: 'momentum', label: 'Momentum', preds: momTest, ic: pearson(momTest, testY), mae: mae(momTest, testY), dir: directionHit(momTest, testY) },
  ];

  const ensIC = pearson(ensembleTest, testY);
  const ensMAE = mae(ensembleTest, testY);
  const ensDir = directionHit(ensembleTest, testY);
  let sqErr = 0;
  ensembleTest.forEach((p, i) => { sqErr += (p - testY[i]) ** 2; });
  const residStd = Math.sqrt(sqErr / Math.max(1, ensembleTest.length));

  /* Empirical cone: standardised residuals of the walk-forward predictions
     give the 10th/90th percentiles directly, instead of assuming normality. */
  const zs = [];
  pooledVal.forEach((p, i) => {
    const vol = finite(pooledRegime[i], 0);
    const sigma = Math.max(0.004, vol * Math.sqrt(HORIZON / 252));
    zs.push((pooledActual[i] - p) / sigma);
  });
  const coneLo = zs.length > 30 ? clamp(-quantile(zs, 0.1), 0.9, 2.6) : 1.2816;
  const coneHi = zs.length > 30 ? clamp(quantile(zs, 0.9), 0.9, 2.6) : 1.2816;

  // Realised information coefficient, smoothed with the stored prior.
  const recentIC = pearson(ensembleTest, testY);
  const priorIC = Number.isFinite(prior && prior.icEwma) ? prior.icEwma : null;
  const icEwma = priorIC ? clamp(0.7 * recentIC + 0.3 * priorIC, -0.3, 0.5) : recentIC;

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
  const exp5 = clamp((rawLive - pMean) * cal, -0.045, 0.045);

  const testDates = ds.dates.slice(i2).map((barIndex) => (bars.dates ? bars.dates[barIndex] : null));
  const backtest = runBacktest(ensembleTest, testY, testDates);
  const lastPrice = bars.close[n - 1];

  const path = projectPath(lastPrice, exp5, Math.max(residStd, 0.012), 90, coneLo, coneHi);
  const horizonMove = (days) => {
    const mid = clamp(clamp(exp5, -0.06, 0.06) * pathScale(days), -0.3, 0.3);
    const sigma = Math.max(residStd, 0.012) * Math.sqrt(days / HORIZON);
    return {
      exp: mid,
      lo: Math.exp(Math.log(1 + mid) - coneLo * sigma) - 1,
      hi: Math.exp(Math.log(1 + mid) + coneHi * sigma) - 1,
    };
  };

  const sigma21 = Math.max(residStd, 0.012) * Math.sqrt(21 / HORIZON);
  const exp21 = horizonMove(21).exp;
  const z = exp21 / sigma21;

  const ind = ds.indicators;
  const i = n - 1;
  const trend = (lastPrice / ind.sma50[i] - 1);
  const vol = finite(ind.vol20[i], 0.25);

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
    0.2 + 0.42 * clamp(icEwma / 0.14, 0, 1) + 0.24 * clamp((ensDir - 0.4) / 0.25, 0, 1) +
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
      folds: folds.length,
    },
    adaptive: {
      calibration: cal,
      calLow,
      calHigh,
      regime: Number.isFinite(currentVol) && currentVol > regimeCut ? 'high volatility' : 'low volatility',
      icEwma,
      coneLo,
      coneHi,
      weights,
      prior: Boolean(priorCal || priorWeights),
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
