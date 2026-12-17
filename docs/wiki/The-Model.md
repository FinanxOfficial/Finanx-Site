# The Model

Each ticker gets its own ensemble, fitted in the browser.

## Features (26)
1d, 5d, 10d, 21d, 63d and 126d returns; price vs SMA 20, 50 and 200; MACD histogram; RSI(14) and its 5-day change; Bollinger %B; realised volatility and the 20d/60d term structure; volume surge and z-score; ATR %; distance from 52-week high and low; gap; intraday range; 20-day skew; return autocorrelation; momentum acceleration; 20-day range position.

## Components
1. Ridge regression over standardised features.
2. Gradient-boosted stumps: 45 shallow trees on the forward return, for non-linear interactions.
3. Momentum anchor: a no-fit blend of 5-day, 21-day and acceleration momentum.
4. Stacked weighting: information-coefficient weights blended with simplex weights that minimise out-of-sample squared error.

Target: return 5 trading days ahead.

## Validation
- Three expanding-window walk-forward folds train on the past and score on the next block. Ensemble weights and calibration come from these.
- The final 20% of history is never used for fitting, weighting or calibration. It is only for reported metrics and the backtest of non-overlapping 5-day windows.

## Calibration
Score to expected return is estimated separately in quiet and stressed volatility regimes and shrunk toward the pooled estimate.

## Projection
The 5-day signal decays with roughly a 3.5-week half-life while uncertainty widens with the square root of time. The cone uses empirical residual quantiles from walk-forward predictions, not a normal assumption. A 30-day view is therefore a modest drift in a wide cone.

## Score and confidence
Score centres on 50 and scales with expected 30-day return over its residual uncertainty, plus trend confirmation and small valuation and quality adjustments from fundamentals. Confidence measures out-of-sample consistency.

## Adaptive state
Weights, calibration and realised information coefficient per symbol are stored on the device (`finanx.adaptive`) and blended into the next fit.

## What it does not see
News, earnings timing and macro data.
