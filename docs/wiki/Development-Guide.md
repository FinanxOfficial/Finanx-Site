# Development Guide

## Setup
```bash
python3 -m http.server 8123
```
No build step. Edit and reload. Syntax check: `node --check assets/js/app.js`.

## Conventions
- ES modules, no framework, no bundler.
- Views are functions returning template strings. Re-renders go through `patch.js`, which overwrites attributes, so derive state like the active nav item from `state`.
- Sections use `sectionNavHtml`, `sectionHtml` and `mountSectionNav`, with lists such as `MARKET_SECTIONS`, `DISCOVER_SECTIONS` and `SETTINGS_SECTIONS`.
- Headings use the serif display font, UI text the sans font, numbers and tickers the mono font. Use the CSS tokens (`--primary`, `--surface`, `--space-*`, `--radius-*`, `--font-display`).
- Motion respects `prefers-reduced-motion`.

## Add a settings section
Add an entry to `SETTINGS_SECTIONS`, a `sectionHtml('id', ...)` block in `viewSettings`, and mount code in `mountSettings`.

## Add an AI provider
Add an entry to `PROVIDERS` in `chat.js` with label, short name, endpoint, default model and key hint. OpenAI-compatible providers need nothing else. Others need a branch in `buildRequest` and the stream parser.

## Model changes
Edit `ml.js`. Keep the held-out 20% out of any fitting.

## Releasing
1. Bump `VERSION` in `sw.js`.
2. Push to `main`. `deploy.yml` publishes.
3. Reload twice to pick up the new worker.

## Data smoke test
`FINANX_UNIVERSE_LIMIT=40 python scripts/fetch_data.py`
