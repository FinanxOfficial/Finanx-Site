# Limitations

- Snapshot prices can lag by minutes.
- Models use price and volume plus light valuation inputs. No news, earnings timing or macro data.
- Forecasts are probabilistic. Backtests cover a short held-out window, so hit rates and Sharpe ratios are indicative, not evidence of an edge.
- Data depends on yfinance and Yahoo, which can rate-limit or change without notice.
- US equities only.
- Browser-side assistant calls depend on each provider allowing cross-origin requests.
- Local storage keys are readable by anyone with access to the browser profile.
