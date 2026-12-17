# Architecture

```
yfinance + RSS -> GitHub Actions -> data/*.json -> GitHub Pages -> browser
                                                                    |-- service worker (offline shell)
                                                                    |-- Web Worker (ML ensemble)
                                                                    |-- Engine (queue, ranking)
```

| Layer | Choice | Why |
| --- | --- | --- |
| Shell | Static HTML, CSS, ES modules | No build step, fast first paint |
| Routing | Hash router (`#/markets`, `#/stock/AAPL`) | Works on any static host |
| Rendering | Template strings plus keyed DOM patching (`patch.js`) | Updates without losing scroll or focus |
| Charts | Canvas renderer in `charts.js` | No chart library |
| Models | Web Worker (`ml-worker.js`) | Keeps UI responsive |
| Engine | Rolling queue in `engine.js` | Continuous forecasting |
| Storage | IndexedDB for forecasts, localStorage for preferences | See [Privacy and Data Storage](Privacy-and-Data-Storage) |
| Offline | `sw.js` | Cache-first assets, network-first navigation |
| Fonts | Source Serif 4 headings, Satoshi body, JetBrains Mono numbers | Typographic hierarchy |

## Routes
`markets`, `discover`, `watchlist`, `assistant`, `settings`, `cached`, `news`, `about`, `privacy`, `terms`, `how`, `stock/TICKER`, `news/ID`. Unknown routes go to Markets.

## Source files
| File | Role |
| --- | --- |
| `app.js` | Router, views, sections, settings, assistant UI, polling |
| `ml.js` | Features, models, walk-forward validation, calibration, projection |
| `ml-worker.js` | Worker wrapper |
| `engine.js` | Queue, ranking, adaptive state |
| `chat.js` | Providers, request building, streaming, preferences, sessions |
| `api.js` | Data loading and analysis cache |
| `cache.js` | IndexedDB forecast store |
| `charts.js` | Canvas charts and sparklines |
| `ui.js` | Formatting, storage helpers, toasts, session clock |
| `patch.js` | DOM patching |
| `legal.js` | About, Privacy, Terms copy |
| `config.js` | Z.AI key and model |
