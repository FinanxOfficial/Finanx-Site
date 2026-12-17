# Continuous Engine

`engine.js` keeps forecasting after the first pass.

| Setting | Value |
| --- | --- |
| Concurrency | 2 tickers at a time, stalest first |
| Ranking pass | every 6 seconds |
| Idle wait | 1.4 seconds when the queue is empty |
| Discovery batch | 200 names |
| Forecast timeout | 7 seconds per forecast |
| Forecast lifetime | 3 hours, kept on the device after the tab or app closes |
| Retry | 20 seconds base, parked for an hour after 3 failures |
| Drift sweep | every 90 seconds, re-checks prices against forecasts |
| Discovery poll | every 2 minutes |
| Refill | when the queue falls under 8 |

- Pauses when the tab is hidden and resumes on visibility.
- Opening a ticker jumps it to the front of the queue.
- Pause and resume from Discover or ask the Assistant.
- Status reads "N tickers forecast, up to date", "Refreshing forecasts, N left" or "Scan paused".

## Batches and expiry
- The pipeline stages 2000 names an hour as ten batches of 200. The browser reveals them 200 at a time.
- The queue holds names that are unforecasted or expired, 200 at a time, unforecasted first and then the stalest.
- Fresh forecasts are never re-queued. A forecast joins the list again only when its 3 hours run out or its price drifts too far.
- New market snapshots do not reset forecasts. Names added to the universe by the pipeline are picked up automatically.
- When everything is forecast and nothing has expired, the engine immediately reveals the next 200-name batch from the staged reserve (`data/pool`) and forecasts it. It repeats until the reserve is empty, then idles and checks for new batches and expiries.
- Revealed batches are remembered on the device and restored on the next visit.
