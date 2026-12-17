# FAQ

**Is this investment advice?** No. It is a research tool.

**Does it cost anything?** No. Your own AI provider may bill you if you connect one.

**Do I need an account?** No.

**Where is my data?** In your browser. See [Privacy and Data Storage](Privacy-and-Data-Storage).

**Why do forecasts take time at first?** The browser fits models for each ticker and queues stalest first. Opening a ticker moves it to the front.

**Why is the 30-day cone so wide?** Honest uncertainty. The signal decays quickly and volatile names can move tens of percent.

**Which markets?** US equities, five indices, sector and market ETFs.

**Can I use other AI providers?** Yes, see [AI Providers and API Keys](AI-Providers-and-API-Keys).

**Can I use it offline?** Yes, with the last snapshot.

**Can I add my own tickers?** Names enter through index membership and Yahoo screeners. In a fork you can add symbols to `data/universe.json`.

**How often does it update?** Quotes every 10 minutes during the US session, history after the close.
