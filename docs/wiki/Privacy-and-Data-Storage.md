# Privacy and Data Storage

No accounts, no analytics, no tracking, no Finanx server.

## Stored in your browser
| Key or store | Content |
| --- | --- |
| IndexedDB `finanx`, store `forecasts` | Cached forecasts |
| `finanx.adaptive` | Per-symbol ensemble weights and calibration |
| `finanx.watchlist` | Watchlist |
| `finanx.theme` | Theme choice |
| `finanx.chats.v2` | Conversations (if saving is on) |
| `finanx.chat.sidebar` | Sidebar open or closed |
| `finanx.brief.v2` | Cached daily brief |
| `finanx.assistant.v1` | Assistant preferences, data-access choices and your API keys |
| Cache Storage | App shell |

## What leaves your device
- Page, data and news file requests to GitHub Pages.
- Assistant messages, only if model answers are on, to the provider you pick. They include the message and whichever data categories you allowed.
- Nothing else.

## Control
Settings, Assistant: choose shared data, stop saving chats, delete all chats, remove keys, reset. Clearing site data removes everything.
