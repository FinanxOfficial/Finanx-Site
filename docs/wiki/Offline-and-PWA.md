# Offline and PWA

`sw.js` caches the app shell. Current cache name is in `VERSION`.

- Install: pre-caches the shell files.
- Activate: deletes caches whose name differs from `VERSION`, then claims clients.
- Navigations: network first, cached `index.html` as fallback.
- Same-origin assets and data: served from cache with network refresh.
- Registered at boot. When a new worker takes control after an update, the page reloads once.

The manifest provides name, icons (192, 512, maskable), standalone display and shortcuts.

Offline you keep: the app, the last snapshot, cached forecasts, watchlist, chat history and cached-data assistant replies. You lose: new quotes, news and model answers.

## Forcing an update
Bump `VERSION`, deploy, then reload twice. Or clear site data, or unregister the worker in DevTools, Application, Service Workers.
