# Data Pipeline

| Workflow | Schedule (UTC) | Work |
| --- | --- | --- |
| `refresh-quotes.yml` | Every 10 min, 13:00 to 21:59, Mon to Fri | `fetch_data.py --lite`, then `fetch_news.py`. Commits `index.json`, `status.json`, `news.json` and `assets/news` |
| `refresh-history.yml` | 22:10 Mon to Fri | Full `fetch_data.py`: price history and incremental company profiles. Commits `data/` |
| `refresh-pool.yml` | Hourly at :20 | `fetch_data.py --pool`: downloads up to 2000 new names (10 batches of 200) into `data/pool` and `data/history`. Screened-out names are remembered so they are not downloaded twice. Stops growing once every listed name has been screened |
| `deploy.yml` | Push to `main`, or dispatch | Publishes the repo root to GitHub Pages |

Commits made with the workflow token do not trigger other workflows, so the refresh jobs dispatch `deploy.yml` themselves when data changed. Both refresh jobs share a concurrency group so they never overlap.

## Scripts
| Script | Purpose |
| --- | --- |
| `fetch_data.py` | Downloads batches, builds per-symbol history, summarises quotes, scores and breadth, fetches profiles. Modes: full, `--lite`, `--profiles` |
| `fetch_news.py` | Reads RSS, keeps stories with usable images, resolves tickers, writes `news.json` |
| `universe_seed.py` | Universe resolution and fallback seed |
| `name_hints.py` | Company name hints for matching |

## Lite mode
Rewrites only index and status files so intraday commits stay small.

## Profile backfill
Yahoo can rate-limit the fundamentals endpoint during large rebuilds. Profiles are filled in under a budget over several runs, and the UI degrades cleanly until then.

## Manual runs
Actions tab, pick a workflow, Run workflow.
