# Finanx

An ML market terminal for 64 large-cap US equities: scanning, scoring, forecasting and recommending, with every model running in the browser. Data comes from yfinance through a scheduled GitHub Actions pipeline, and the whole app is a static PWA served by GitHub Pages.

Research tool only. Not investment advice.

## What it does

- **Markets** — index strip, S&P 500 breadth, sector rotation, top picks and movers, all derived from the same snapshot.
- **Screener** — every ticker ranked by a 0–100 ensemble score, with signal, 30-day expected move, confidence and one-year return.
- **Forecast lab** — a 90-day projection with an 80% confidence cone, per-horizon expected moves, ensemble weights, feature drivers and a held-out backtest.
- **Watchlist** — starred names with aggregate stats, stored locally on the device.
- **How it works** — the model, the feature set and the validation method, in plain language.

## Architecture

```
yfinance ──► GitHub Actions ──► JSON snapshots ──► GitHub Pages ──► Service worker
                  (cron)           (data/)          (static)          (offline shell)
                                                                          │
                                                              Web Worker ─┴─ ML ensemble
```

There is no server and no API key. The browser downloads price history once per symbol and fits the models locally, so scoring a ticker costs no network round trip and no inference bill.

| Layer | Choice | Why |
| --- | --- | --- |
| Shell | Static HTML, CSS, ES modules | Nothing to hydrate, first paint from cache |
| Charts | Hand-written canvas renderer | No 100 KB chart library, full control of the cone and crosshair |
| Models | Web Worker | Keeps the main thread free while 64 tickers are fitted |
| Data | JSON snapshots | Cheap to serve, easy to diff, cacheable |
| Offline | Service worker | Cache-first assets, network-first data |

## The model

Three learners, combined by out-of-sample skill:

1. **Ridge regression** over 17 standardised technical features (multi-horizon returns, distance from SMA 20/50/200, MACD histogram, RSI, Bollinger %B, realised volatility, volume surge, ATR, 52-week extremes, overnight gap, intraday range).
2. **Gradient-boosted stumps** — 55 shallow trees fitted to the ridge residuals, which picks up non-linear interactions such as volatility regimes and volume spikes.
3. **Momentum anchor** — a no-fit baseline blending 5-day and 21-day returns. It carries weight when the learned models disagree in choppy tape.

Each ticker is split chronologically. 60% of samples trains the models, 20% tunes the ensemble weights and the prediction calibration, and the final 20% is never seen during fitting. The backtest trades only on that untouched tail, in non-overlapping 5-day windows.

Predictions are calibrated on the validation slice, so the expected move is scaled to realised return variance rather than the model's own. The forecast path decays the 5-day signal with a roughly 3.5-week half-life while uncertainty widens with the square root of time. That is why a 30-day view is a modest drift inside a wide cone, not a straight line to a target.

The score centres on 50 and moves with the expected 30-day return divided by its own residual uncertainty, plus trend confirmation and small valuation and quality adjustments from yfinance fundamentals. Confidence is separate: it measures how consistent the ensemble was out of sample, not how large the expected move is.

## Data pipeline

| Workflow | Schedule | Work |
| --- | --- | --- |
| `refresh-quotes.yml` | Every 30 min, 13:00–21:00 UTC, Mon–Fri | `fetch_data.py --lite`: quotes, scores, breadth. Writes `index.json` and `status.json` only. |
| `refresh-history.yml` | 22:10 UTC, Mon–Fri | `fetch_data.py`: full rebuild of price history and company profiles. |
| `deploy.yml` | On push to `main` | Publishes the repository root to GitHub Pages. |

The lite mode keeps intraday commits to roughly 85 KB instead of rewriting 2.3 MB of history every half hour.

Universe: 64 large caps across 11 sectors, 5 indices, 11 sector ETFs, plus SPY and QQQ for the market chart.

## Local development

```bash
python3 -m venv .venv && source .venv/bin/activate
pip install yfinance pandas
python scripts/fetch_data.py          # rebuild data/ (~25 s)
python3 -m http.server 8123           # serve from the repo root
```

Open `http://localhost:8123`. It must be served over HTTP, not opened as a file, because the app uses ES modules, a Web Worker and a service worker.

## Project layout

```
index.html                 app shell, dialogs, navigation
manifest.webmanifest       PWA metadata and shortcuts
sw.js                      cache strategy
assets/css/style.css       design system, layout, responsive rules
assets/js/ml.js            feature engineering, ridge, boosted stumps, backtest, projection
assets/js/ml-worker.js     worker wrapper
assets/js/charts.js        canvas charts and sparklines
assets/js/api.js           data loading, analysis cache, scan queue
assets/js/ui.js            formatting, storage, toasts, session clock
assets/js/app.js           router, views, mounts, polling
scripts/fetch_data.py      yfinance to JSON pipeline
data/                      generated snapshots (committed)
.github/workflows/         data refresh and Pages deploy
```

## Notes and limits

- Snapshot prices are end-of-day closes plus the latest quote yfinance returns; during the session the tape can lag by a few minutes.
- Forecasts are probabilistic. The cone is the honest part: a 30-day view on a high-volatility name can span ±20%.
- Backtests cover a short held-out window per ticker, so hit rates and Sharpe ratios are indicative, not evidence of a durable edge.
- The model has no news, earnings-timing or macro inputs. It sees price and volume only, plus a light valuation and quality adjustment.
