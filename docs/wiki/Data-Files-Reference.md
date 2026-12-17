# Data Files Reference

| File | Content |
| --- | --- |
| `data/index.json` | Indices, stocks with quote, returns and score, breadth, sectors. Includes `generatedAt` and `source` |
| `data/status.json` | `generatedAt`, `source`, counts of `stocks`, `indices`, `universe`, `discovered`, `profiled`, `historyDays`, `lastDiscovery` |
| `data/universe.json` | Persistent registry of every symbol ever scanned, with name, sector and `discoveredAt` |
| `data/fundamentals.json` | Company profiles and valuation fields |
| `data/news.json` | `generatedAt`, `source` and `items` with id, title, summary, url, publisher, image and tickers |
| `data/history/SYMBOL.json` | Per-symbol arrays of dates and OHLCV values, about 500 trading days |
| `assets/news/` | Downloaded news images |

All files are plain JSON, easy to diff and cacheable.
