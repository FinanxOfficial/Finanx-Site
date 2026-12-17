# Data Sources

| Data | Source |
| --- | --- |
| Prices, quotes, volume, fundamentals | yfinance, which reads Yahoo Finance |
| Index membership | Live S&P 500 and Nasdaq-100 tables |
| Reserve batches | Nasdaq Trader symbol directories. Each hourly run stages up to 10 batches of 200 liquid common stocks (price at least 2, 30-day average volume at least 150,000) under `data/pool`; the browser reveals them one at a time | 
| Extra names | Yahoo screeners: most active, gainers, losers, filtered for price and liquidity |
| News | RSS: MarketWatch, Fortune, New York Times Business |
| Assistant | Z.AI free model, or the provider you connect |

## Universe
Resolved each full run from index membership, everything in `data/universe.json` and fresh screener finds. It only grows: a name found once stays even if it leaves an index. If membership tables are unreachable, a static fallback of long-standing large caps is used. About 850 symbols at present, plus five indices, sector ETFs and market ETFs.

## News handling
Only feeds whose images can be downloaded directly are used. Stored: headline, standfirst, image and attribution. Article text is never copied. Tickers in headlines are matched against the universe with a stop-list of ordinary words.

## Freshness
Quote data is end-of-day closes plus the latest quote yfinance returns, so it can lag by a few minutes. `status.json` records when each snapshot was generated.

## Terms
yfinance is an unofficial reader of Yahoo data. Check Yahoo's terms before any commercial use.
