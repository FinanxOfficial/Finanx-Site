# Continuous Engine

`engine.js` keeps forecasting after the first pass.

| Setting | Value |
| --- | --- |
| Concurrency | 2 tickers at a time, stalest first |
| Ranking pass | every 6 seconds |
| Idle wait | 1.4 seconds when the queue is empty |
| Discovery batch | 200 names |
| Forecast timeout | 7 seconds per forecast |
| Forecast lifetime | 12 hours |
| Retry | 20 seconds base, parked for an hour after 3 failures |
| Drift sweep | every 90 seconds, re-checks prices against forecasts |
| Discovery poll | every 2 minutes |
| Refill | when the queue falls under 8 |

- Pauses when the tab is hidden and resumes on visibility.
- Opening a ticker jumps it to the front of the queue.
- Pause and resume from Discover or ask the Assistant.
- Status reads "N tickers forecast, up to date", "Refreshing forecasts, N left" or "Scan paused".
