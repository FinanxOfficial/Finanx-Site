# Finanx

An ML market terminal for the US equity market: continuous scanning, scoring, forecasting and recommendation, with every model running in the browser. Data comes from yfinance through a scheduled GitHub Actions pipeline, and the whole app is a static PWA served by GitHub Pages.

Research tool only. Not investment advice.

## What it does

- **Markets** — an assistant briefing for the session, index strip, breadth, sector rotation, headlines, live recommendations and movers from one snapshot.
- **Discover** — scan controls, the names indexed most recently, recommended and opportunistic setups, watchlist-driven ideas, and news.
- **Screener** — the whole universe ranked by a 0–100 ensemble score, with signal, 30-day expected move, confidence and one-year return.
- **Stock pages** — price action, a 90-day projection with an empirical 80% cone, per-horizon moves, ensemble weights, feature drivers, a held-out backtest, statistics and peers.
- **News** — publisher stories with pictures, attribution and links to the original article, plus the companies involved.
- **Assistant** — a chat with saved sessions, market context and optional model-written answers through your own Z.AI key.
- **Watchlist** — starred names with aggregate stats, stored on the device.
- **Settings and legal** — cache preview, assistant key, theme, dedicated About, Terms and Privacy pages.

## Architecture

```
yfinance ──► GitHub Actions ──► JSON snapshots ──► GitHub Pages ──► Service worker
                  (cron)           (data/)          (static)          (offline shell)
                                                                          │
                                                              Web Worker ─┴─ ML ensemble
                                                                          │
                                                              Engine loop ─┴─ continuous ranking
```

There is no Finanx server and no Finanx account. The browser downloads price history once per symbol and fits the models locally, so scoring a ticker costs no network round trip and no inference bill. The optional assistant key is yours, stored on your device, and only ever sent to Z.AI.

| Layer | Choice | Why |
| --- | --- | --- |
| Shell | Static HTML, CSS, ES modules | Nothing to hydrate, first paint from cache |
| Charts | Hand-written canvas renderer | No 100 KB chart library, full control of the cone and crosshair |
| Models | Web Worker | Keeps the main thread free while hundreds of tickers are fitted |
| Engine | Rolling in-page queue | Keeps forecasting after the first pass and re-ranks as results land |
| Data | JSON snapshots | Cheap to serve, easy to diff, cacheable |
| Offline | Service worker | Cache-first assets, network-first data |

## Universe discovery

The scanned universe is not a fixed list. Every pipeline run resolves it from three sources and merges them into a registry that only grows:

1. live S&P 500 and Nasdaq-100 membership, including company names and GICS sectors;
2. everything discovered on earlier runs, persisted in `data/universe.json`;
3. fresh names surfaced by the Yahoo screeners (most active, gainers, losers), filtered for price and liquidity.

A name found once stays in the scan even if it later leaves an index, so coverage widens over time rather than drifting with the index committee.

## The model

Four components, combined out of sample:

1. **Ridge regression** over 26 standardised technical features — multi-horizon returns, distance from SMA 20/50/200, MACD histogram, RSI and its slope, Bollinger %B, realised volatility and its term structure, volume surge and z-score, ATR, 52-week extremes, gap, intraday range, 20-day skew, return autocorrelation, momentum acceleration and range position.
2. **Gradient-boosted stumps** — 45 shallow trees fitted to the forward return, which picks up non-linear interactions such as volatility regimes and volume spikes.
3. **Momentum anchor** — a no-fit baseline blending 5-day, 21-day and acceleration momentum. It carries weight when the learned models disagree in choppy tape.
4. **Stacked weighting** — information-coefficient weights blended with the simplex weights that minimise out-of-sample squared error, so the combination is estimated rather than assumed.

Validation is walk-forward. Three expanding-window folds train only on the past and score on the block that follows, which is where the ensemble weights and the calibration come from. The final 20% of history is never used for fitting, weighting or calibration; it exists only for the reported metrics and the backtest, which trades non-overlapping 5-day windows.

Calibration is regime aware: the mapping from raw score to expected return is estimated separately in quiet and stressed volatility and shrunk toward the pooled estimate. The forecast cone uses empirical residual quantiles from the walk-forward predictions rather than an assumed normal distribution.

The forecast path decays the 5-day signal with a roughly 3.5-week half-life while uncertainty widens with the square root of time. That is why a 30-day view is a modest drift inside a wide cone, not a straight line to a target.

The score centres on 50 and moves with the expected 30-day return divided by its own residual uncertainty, plus trend confirmation and small valuation and quality adjustments from yfinance fundamentals. Confidence is separate: it measures how consistent the ensemble was out of sample, not how large the expected move is.

## Continuous engine and adaptive learning

A background engine keeps working after the first pass. It holds a rolling queue over the universe, forecasts two tickers at a time, always taking whatever is stalest, and re-ranks the market within seconds of new results. It pauses when the tab is hidden and resumes on visibility.

Each symbol carries state between fits: ensemble weights, calibration and realised information coefficient are stored on the device and blended into the next forecast, so accuracy compounds across visits instead of resetting. Opening a ticker jumps it to the front of the queue and serves the cached forecast immediately.

## Data pipeline

| Workflow | Schedule | Work |
| --- | --- | --- |
| `refresh-quotes.yml` | Every 30 min, 13:00–21:00 UTC, Mon–Fri | `fetch_data.py --lite`: quotes, scores, breadth. Writes `index.json` and `status.json` only. |
| `refresh-history.yml` | 22:10 UTC, Mon–Fri | Full rebuild of price history, plus incremental company profiles (budgeted, so a wide universe fills in over several runs). |
| `deploy.yml` | On push to `main` | Publishes the repository root to GitHub Pages. |

`fetch_data.py --profiles` enriches company profiles on their own, patching names, sectors and valuation fields into the published snapshot without touching price history. It is useful when Yahoo rate-limits the fundamentals endpoint during a large rebuild.

The lite mode keeps intraday commits small instead of rewriting the full history every half hour.

## Local development

```bash
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
python scripts/fetch_data.py          # rebuild data/ and company profiles
python3 -m http.server 8123           # serve from the repo root
```

Open `http://localhost:8123`. It must be served over HTTP, not opened as a file, because the app uses ES modules, a Web Worker and a service worker.

## Project layout

```
index.html                 app shell, dialogs, navigation
manifest.webmanifest       PWA metadata and shortcuts
sw.js                      cache strategy
assets/css/style.css       design system, layout, responsive rules
assets/js/ml.js            features, models, walk-forward validation, calibration, projection
assets/js/ml-worker.js     worker wrapper
assets/js/engine.js        continuous forecasting queue, ranking, adaptive state
assets/js/charts.js        canvas charts and sparklines
assets/js/api.js           data loading, analysis cache
assets/js/ui.js            formatting, storage, toasts, session clock
assets/js/app.js           router, views, mounts, polling
scripts/fetch_data.py      yfinance to JSON pipeline
scripts/universe_seed.py   universe discovery and fallback seed
data/                      generated snapshots (committed)
.github/workflows/         data refresh and Pages deploy
```

## Notes and limits

- Snapshot prices are end-of-day closes plus the latest quote yfinance returns; during the session the tape can lag by a few minutes.
- Forecasts are probabilistic. The cone is the honest part: a 90-day view on a high-volatility name can span tens of percent either way.
- Backtests cover a short held-out window per ticker, so hit rates and Sharpe ratios are indicative, not evidence of a durable edge.
- The model has no news, earnings-timing or macro inputs. It sees price and volume only, plus a light valuation and quality adjustment.
- Company descriptions depend on Yahoo's fundamentals endpoint. The pipeline fills them in over successive runs when that endpoint rate-limits, and the UI degrades cleanly until then.
