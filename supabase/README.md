# Finanx cloud setup

Accounts, cross-device preferences, the watchlist, broker connections and the
broker-backed Portfolio use Supabase. The browser only receives the public
publishable (anon) key. Broker API secrets are encrypted by the `broker` Edge
Function with AES-GCM and are never returned to the client.

## 1. Create the project

Create a free Supabase project, then copy its Project URL and publishable anon
key into `assets/js/config.js`:

```js
export const SUPABASE_URL = 'https://<project-ref>.supabase.co';
export const SUPABASE_KEY = '<publishable-anon-key>';
```

The anon key is designed to be public. Never put a service role key in the
site bundle.

## 2. Add the redirect URLs

In Authentication → URL Configuration set the Site URL to the deployed site and
add every origin that can sign in:

- `https://finanxofficial.github.io/Finanx-Site/`
- `http://localhost:8123/` for local testing

Email confirmation and password recovery links return to the site root; the app
then opens Settings. Keep email confirmation enabled on the free plan.

## 3. Apply the schema

Using the Supabase CLI:

```bash
supabase link --project-ref <project-ref>
supabase db push
```

Or paste `migrations/202612190001_finanx_cloud.sql` into the SQL editor and run
it once. It creates profiles, preferences, watchlists, broker connections,
encrypted secrets, cached positions, trade proposals and a small offline cache
pack, with row level security on every user-owned table.

## 4. Deploy the broker bridge

```bash
supabase functions deploy broker --project-ref <project-ref>
```

Keep JWT verification on. The function also verifies the caller itself and
checks that every broker connection belongs to that user.

`SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are provided to Edge Functions by
Supabase. If the service role key is ever rotated, reconnect brokers because the
AES key is derived from it.

## 5. Connect a broker

Settings → Brokers and autotrading:

- Trading 212: create an API key for the live or practice account.
- Alpaca: use paper keys first; live keys work the same way.

Choose read access to stocks and shares bought, optional cash/account access,
and optional trading access. Trading access also enables account reads so an
order can be sized and reconciled. Autotrading is off by default; “Ask first”
queues proposals for approval, while “Full automation” requires an explicit
confirmation and an approving AI review within the configured risk limits.

## Free-plan limits

The client keeps cloud cache packs to 80 forecasts, 200 KB and 200 watchlist
symbols. Full market history stays on the device, so the database is not used
for bulk caching. The schema also enforces a maximum preferences size and cache
pack size.

## Verification

1. Sign up, confirm the email and sign in.
2. Change the theme and username, then reload on another device.
3. Star a ticker; the watchlist should follow the account.
4. Connect a paper broker with portfolio read access; Portfolio should list the
   actual positions and hide the manual recording controls.
5. Disconnect the broker; Portfolio should return to its connect state.
