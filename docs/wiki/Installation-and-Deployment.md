# Installation and Deployment

Finanx is a static site. Any static host works, but the included workflows target GitHub Pages.

## Deploy your own on GitHub Pages
1. Fork `FinanxOfficial/Finanx-Site`.
2. Settings, Pages: set Source to GitHub Actions.
3. Settings, Actions, General: Workflow permissions set to read and write.
4. Actions tab: run "Refresh price history", which rebuilds `data/` and company profiles. It then dispatches the deploy.
5. Your site is at `https://<user>.github.io/<repo>/`.
6. Scheduled refreshes now run automatically. Scheduled workflows only run on the default branch and GitHub pauses them after 60 days without repository activity.

## Run locally
```bash
git clone https://github.com/FinanxOfficial/Finanx-Site.git
cd Finanx-Site
python3 -m http.server 8123
```
Open http://localhost:8123. Do not open `index.html` as a file.

## Rebuild data locally
```bash
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
python scripts/fetch_data.py
```
Requirements: Python 3.11, yfinance 0.2.55 or later, pandas 2.1 or later.

Useful flags and variables:
| Option | Effect |
| --- | --- |
| `--lite` | Quotes, scores and breadth only. Small, fast commits |
| `--profiles` | Fill in company profiles without touching history |
| `FINANX_UNIVERSE_LIMIT=50` | Limit the universe for a quick smoke test |

## Other hosts
Netlify, Cloudflare Pages or any static server work. Serve the repo root, keep `sw.js` at the root, and run the fetch scripts on your own scheduler. The app uses relative paths, so a sub-path deployment is fine.

## Updating the service worker
When you change cached files, bump `VERSION` in `sw.js` so clients drop the old cache.
