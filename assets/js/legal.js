/**
 * Long-form copy for the dedicated About, Privacy and Terms pages.
 * Kept out of the view layer so the wording can be edited in one place.
 */

export const UPDATED = '17 December 2026';

export const ABOUT = `
  <p class="lede">Finanx is a market research workspace that runs entirely in your browser. It scores US equities with a small machine-learning ensemble, explains what moved, and keeps forecasting in the background while the site is open.</p>

  <h2>What it does</h2>
  <p>Every snapshot brings price history for more than eight hundred US listings, the major indices and the sector ETFs. A per-ticker ensemble combines ridge regression, gradient-boosted stumps and a momentum anchor, then calibrates the result by volatility regime. The output is a score from 0 to 100, an expected return with a confidence cone, and a plain-language verdict.</p>
  <p>The scanner never sits still. It batches through the universe two names at a time, refills its queue as forecasts expire, and re-ranks the market as new results land. Opening a ticker serves the cached forecast instantly, so a company page never waits on a cold model fit.</p>

  <h2>Where the data comes from</h2>
  <p>Prices, fundamentals and index membership are collected from yfinance by a scheduled job and published as static JSON. News headlines, standfirsts and pictures come from publisher RSS feeds, with every story linking back to its original source. Nothing is fetched from a server owned by Finanx, because there is no such server.</p>

  <h2>How it is built</h2>
  <p>A static bundle on GitHub Pages, a service worker for offline use, and a web worker for the models. There are no accounts, no analytics and no tracking. Your watchlist, theme, cached forecasts and assistant conversations stay on your device.</p>

  <div class="legal-actions">
    <a class="btn btn-sm" href="#/how">How Finanx works</a>
    <a class="btn btn-sm" href="#/privacy">Privacy policy</a>
    <a class="btn btn-sm" href="#/terms">Terms of service</a>
  </div>
`;

export const PRIVACY = `
  <p class="lede">Finanx has no accounts and no server of its own. This page explains what is stored, where it lives, and what leaves your device.</p>

  <h2>What stays on your device</h2>
  <p>Your watchlist, colour theme and assistant API key are kept in browser storage. Cached forecasts live in IndexedDB, and assistant conversations are kept in local storage. None of it is uploaded, and none of it is readable by anyone else using this browser profile.</p>
  <p>Clearing site data, or using the clear controls in Settings, removes everything the app has stored. Uninstalling the progressive web app also removes its caches.</p>

  <h2>What leaves your device</h2>
  <p>Market data, news and the application files are requested from GitHub Pages, which may log the IP address and user agent of any request as part of normal web hosting. If you add a Z.AI key and use the assistant, your messages and the market context included with them are sent directly from your browser to Z.AI under their terms. The key is never sent anywhere else and is not stored in the published site.</p>

  <h2>What is not collected</h2>
  <p>There are no analytics, advertising or tracking scripts, no cookies set by Finanx for measurement, and no fingerprinting. The app does not ask for your name, email address or any financial account details.</p>

  <h2>Your choices</h2>
  <p>You can pause or stop the forecasting engine at any time, clear cached forecasts, remove individual assistant conversations, and clear all site data through your browser. Because there is no account, there is no profile to delete on a server.</p>

  <h2>Changes</h2>
  <p>This policy was last updated on ${UPDATED}. Material changes will be reflected on this page, and continued use of the app means you accept the current version.</p>
`;

export const TERMS = `
  <p class="lede">These terms govern your use of Finanx. By opening the app you agree to them.</p>

  <h2>Research tool, not advice</h2>
  <p>Finanx is provided for information and education only. Nothing in the app is investment advice, a personal recommendation, or an offer or solicitation to buy or sell any security. Forecasts, scores, rankings and backtests are statistical estimates, not predictions of what will happen.</p>

  <h2>Accuracy and availability</h2>
  <p>Data is collected from third-party sources and can be delayed, incomplete or wrong. Models can be wrong, especially over short horizons. The app is provided "as is" without warranties of any kind, express or implied, including fitness for a particular purpose, and it may be changed, suspended or unavailable at any time.</p>

  <h2>Your responsibility</h2>
  <p>You are responsible for verifying any figure before acting on it and for your own investment decisions. You should consider your circumstances and, where appropriate, seek regulated professional advice. Finanx does not execute trades and does not hold client money.</p>

  <h2>Limitation of liability</h2>
  <p>To the fullest extent permitted by law, Finanx and its authors are not liable for any loss or damage, including lost profits or trading losses, arising from use of the app or reliance on its output.</p>

  <h2>Third-party content</h2>
  <p>News headlines, summaries and images belong to their publishers and are shown with attribution and a link to the original story. Following that link takes you to a site governed by its own terms and privacy policy.</p>

  <h2>Governing law</h2>
  <p>These terms are governed by the laws of England and Wales. If any provision is found unenforceable, the remaining provisions continue in effect. Continued use after a change to these terms means you accept the updated version.</p>
`;
