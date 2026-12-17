# Stock Pages

Open with search, a list row or `#/stock/TICKER`.

- **Price chart** with crosshair, drawn on a hand-written canvas renderer.
- **Projection**: a 90-day path with an 80% cone built from empirical residual quantiles of out-of-sample predictions.
- **Per-horizon moves**: expected change over several horizons.
- **Score**: centred on 50. It moves with the expected 30-day return divided by its own residual uncertainty, plus trend confirmation and small valuation and quality adjustments.
- **Confidence**: how consistent the ensemble was out of sample. It is not the size of the expected move.
- **Ensemble weights**: how much each component contributes.
- **Drivers**: the features pushing the forecast.
- **Backtest**: trades non-overlapping 5-day windows over the held-out final 20% of history. Hit rate and Sharpe are indicative only.
- **Statistics and peers**: fundamentals and similar names.

Opening a ticker moves it to the front of the forecast queue and serves any cached forecast immediately.
