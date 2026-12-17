# Finanx

A market research workspace for US equities that runs in your browser. It scans more than 800 listings, forecasts each one with a small machine-learning ensemble, and explains the market with news and an optional AI assistant. There is no Finanx server, no account and no tracking.

Live app: https://finanxofficial.github.io/Finanx-Site/

Research tool only. Not investment advice.

## What you get

- **Home**: welcome, suggested actions, an hourly AI daily brief, recent pages, news, positive and negative forecasts and movers, and today's market. Lists show 6 with an Open page of up to 30.
- **Discover**: scan controls, newly indexed names, recommended and opportunistic setups, news.
- **Stock pages**: price chart, 90-day projection with an 80% cone, per-horizon moves, drivers, a held-out backtest, stats and peers.
- **Assistant**: chat with saved conversations. Use the built-in Z.AI model or your own OpenAI, Anthropic, Gemini, OpenRouter, Groq, Mistral, DeepSeek or custom key.
- **Watchlist**: starred names, stored on your device.
- **Settings**: theme, assistant and data-access controls, cached forecasts, offline status, About.

## Use it

1. Open the live app. Nothing to sign up for.
2. Press `/` or Ctrl/Cmd+K to search a ticker, or browse Markets and Discover.
3. Star names to build a watchlist.
4. Ask the Assistant things like "What is driving the market today?" or "Compare NVDA and AMD". It also handles commands such as "dark mode", "pause scan" and "add TSLA to watchlist".
5. To use your own AI account, go to Settings, Assistant, pick a provider and paste a key.

Install as an app: in Chrome or Edge use the install icon in the address bar; on iOS use Share, then Add to Home Screen.

## Install and run your own copy

Option 1: fork on GitHub (recommended)
1. Fork this repo.
2. Settings, Pages, set the source to GitHub Actions.
3. Settings, Actions, allow workflows with read and write permission.
4. Run the workflows "Refresh price history" then "Deploy to GitHub Pages" once. Data then refreshes on its own schedule.

Option 2: run locally
```bash
git clone https://github.com/FinanxOfficial/Finanx-Site.git
cd Finanx-Site
python3 -m http.server 8123      # open http://localhost:8123
```
It must be served over HTTP, not opened as a file, because it uses ES modules, a Web Worker and a service worker.

Option 3: rebuild the data yourself
```bash
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
python scripts/fetch_data.py         # full rebuild of data/
python scripts/fetch_data.py --lite  # quotes, scores and breadth only
python scripts/fetch_data.py --profiles  # company profiles only
python scripts/fetch_news.py         # news feed
```

## How it works

```
yfinance + RSS  ->  GitHub Actions (cron)  ->  JSON in data/  ->  GitHub Pages
                                                                     |
                      Service worker (offline)  <--  browser  -->  Web Worker: ML ensemble
                                                                     |
                                                         Engine: rolling queue and ranking
```

1. Scheduled jobs collect prices, fundamentals and headlines and commit static JSON.
2. The browser loads the JSON and fits the models locally in a Web Worker, so no inference bill and no round trip.
3. An engine forecasts two tickers at a time, stalest first, and re-ranks the market as results land.
4. Each forecast combines ridge regression on 26 technical features, gradient-boosted stumps, a momentum anchor and stacked weights, validated walk-forward with a held-out final 20%.
5. The assistant is optional. It sends your message plus only the data you allow to the provider you choose.

Full details are in the wiki pages under [docs/wiki](docs/wiki/Home.md).

## Data sources

| Data | Source | Refresh |
| --- | --- | --- |
| Prices, quotes, fundamentals | yfinance (Yahoo Finance) | Quotes every 10 min during the US session, history daily after close |
| Reserve batches | Nasdaq Trader symbol lists, staged 2000 names per hourly run and revealed 200 at a time as the browser finishes forecasting | Hourly |
| Index membership | S&P 500 and Nasdaq-100 tables, Yahoo screeners | Each full run |
| News | MarketWatch, Fortune and New York Times RSS | With each quote refresh |
| Assistant answers | Z.AI free model or your own provider | On request |

Only headline, standfirst, image and attribution are stored for news, and readers are sent to the publisher.

## Privacy

Watchlist, theme, cached forecasts, chat history and any API keys stay in your browser. Assistant requests go straight from your browser to the provider. Settings, Assistant lets you choose exactly which data the model can see and delete saved chats.

## Project layout

```
index.html, manifest.webmanifest, sw.js   app shell, PWA metadata, offline cache
assets/css/style.css                      design system
assets/js/app.js                          router, views, settings, assistant UI
assets/js/ml.js, ml-worker.js             features, models, validation, projection
assets/js/engine.js                       continuous forecasting queue and ranking
assets/js/chat.js                         assistant providers, preferences, sessions
assets/js/{api,cache,charts,ui,patch,legal,config}.js
scripts/                                  fetch_data.py, fetch_news.py, universe_seed.py, name_hints.py
data/                                     generated JSON snapshots
.github/workflows/                        data refresh and Pages deploy
docs/wiki/                                full documentation
```

## Limits

- Prices can lag a few minutes during the session.
- Forecasts are probabilistic and the models see price and volume only, plus light valuation inputs. No news, earnings timing or macro data.
- Backtests are short and indicative, not proof of an edge.
- The built-in Z.AI key lives in the public `assets/js/config.js`. Use your own key in Settings, or replace it in your fork.

## Portfolio and suggestions

Mark a stock as bought or sold from any card or from Watchlist (shares, price and date are optional; blank means now). Suggested actions combine your position, the forecast path, confidence and a headline-tone nudge to propose buy, buy more, hold or partial sells. Holdings stay on your device. Forecasts are cached for 3 hours and survive closing the tab; the daily brief is rewritten by the assistant every hour.
