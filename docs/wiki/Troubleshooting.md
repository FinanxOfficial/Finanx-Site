# Troubleshooting

| Problem | Fix |
| --- | --- |
| Old version after an update | Reload twice, hard refresh, or unregister the service worker |
| Blank page locally | Serve over HTTP, do not open the file directly |
| Prices look stale | Check `status.json` `generatedAt`. Markets are closed outside the session, and snapshots refresh every 10 minutes while open |
| No forecasts appear | The engine may be paused. Resume it in Discover. Hidden tabs pause it |
| Company descriptions missing | Yahoo rate limits fundamentals. They fill in over later runs |
| Assistant says model answers are off | Turn on "Use a model for answers" or add a key in Settings |
| Test connection fails with a network error | The provider may block browser calls. Try OpenRouter, a proxy, or check the key and model name |
| 401 or 403 from a provider | Wrong or expired key, or the model is not on your plan |
| 429 | Provider rate limit. Wait, or use your own key |
| Chats vanish | Saving may be off in Settings, or site data was cleared |
| Workflows not running on a fork | Enable Actions, set read and write permissions, and note scheduled jobs pause after 60 idle days |
| Pages shows 404 | Set Pages source to GitHub Actions and run the deploy workflow |
