/**
 * Finanx broker bridge.
 *
 * Runs with the service role, but every call is tied to a verified Supabase
 * user. Credentials are encrypted with AES-GCM before they reach Postgres and
 * are never included in a response. The client only receives connection
 * metadata, cached positions and order identifiers.
 */

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.49.8';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') || '';
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
const admin = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });

type Scope = 'read_portfolio' | 'read_account' | 'trade';
type Provider = 'trading212' | 'alpaca';

interface Credentials { key: string; secret: string }
interface BrokerPosition {
  symbol: string;
  name: string | null;
  quantity: number;
  avgPrice: number | null;
  currentPrice: number | null;
  marketValue: number | null;
  unrealizedPl: number | null;
  currency: string;
}
interface BrokerSnapshot {
  summary: Record<string, unknown>;
  positions: BrokerPosition[];
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}
function fail(message: string, status = 400) {
  return json({ error: message }, status);
}
function number(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}
function round(value: number, places = 6) {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

function bytesToBase64(bytes: Uint8Array) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}
function base64ToBytes(value: string) {
  const binary = atob(value);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

async function encryptionKey() {
  const seed = new TextEncoder().encode(`${SERVICE_KEY}:finanx-broker-aes-v1`);
  const digest = await crypto.subtle.digest('SHA-256', seed);
  return crypto.subtle.importKey('raw', digest, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

async function encryptCredentials(credentials: Credentials) {
  const key = await encryptionKey();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plain = new TextEncoder().encode(JSON.stringify(credentials));
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain);
  return { encrypted: bytesToBase64(new Uint8Array(cipher)), iv: bytesToBase64(iv) };
}

async function decryptCredentials(encrypted: string, iv: string): Promise<Credentials> {
  const key = await encryptionKey();
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: base64ToBytes(iv) },
    key,
    base64ToBytes(encrypted),
  );
  const parsed = JSON.parse(new TextDecoder().decode(plain));
  if (!parsed?.key || !parsed?.secret) throw new Error('Stored credentials are unreadable');
  return { key: String(parsed.key), secret: String(parsed.secret) };
}

async function brokerFetch(url: string, init: RequestInit = {}) {
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(18000),
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...(init.headers || {}) },
  });
  const text = await res.text();
  let body: any = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  if (!res.ok) {
    const detail = body?.message || body?.error || body?.errorMessage || body?.title || text || `HTTP ${res.status}`;
    throw new Error(String(detail).slice(0, 240));
  }
  return body;
}

function alpacaBase(environment: string) {
  return environment === 'paper' ? 'https://paper-api.alpaca.markets' : 'https://api.alpaca.markets';
}

function alpacaHeaders(credentials: Credentials) {
  return {
    'APCA-API-KEY-ID': credentials.key,
    'APCA-API-SECRET-KEY': credentials.secret,
  };
}

async function alpacaSnapshot(environment: string, credentials: Credentials, scopes: Scope[]): Promise<BrokerSnapshot> {
  const headers = alpacaHeaders(credentials);
  // Never read cash or account value unless that permission was granted.
  const wantsAccount = scopes.includes('read_account') || scopes.includes('trade');
  const wantsPositions = scopes.includes('read_portfolio');
  const [account, positions] = await Promise.all([
    wantsAccount ? brokerFetch(`${alpacaBase(environment)}/v2/account`, { headers }) : null,
    wantsPositions ? brokerFetch(`${alpacaBase(environment)}/v2/positions`, { headers }) : null,
  ]);
  if (!account && !positions) throw new Error('No readable broker permission was granted');
  const currency = String(account?.currency || 'USD');
  const openPl = (Array.isArray(positions) ? positions : [])
    .map((p: any) => number(p.unrealized_pl))
    .filter((value): value is number => value !== null);
  return {
    summary: {
      provider: 'alpaca',
      environment,
      currency,
      ...(wantsAccount ? {
        accountId: account?.account_number || null,
        equity: number(account?.equity),
        cash: number(account?.cash),
        buyingPower: number(account?.buying_power),
        portfolioValue: number(account?.portfolio_value),
        unrealizedPl: openPl.length ? round(openPl.reduce((total, value) => total + value, 0), 2) : null,
        dayPl: number(account?.equity) !== null && number(account?.last_equity) !== null
          ? round(number(account!.equity)! - number(account!.last_equity)!)
          : null,
        status: account?.status || null,
      } : {}),
    },
    positions: (Array.isArray(positions) ? positions : []).map((p: any) => ({
      symbol: String(p.symbol || '').toUpperCase(),
      name: p.asset_id ? null : null,
      quantity: number(p.qty) || 0,
      avgPrice: number(p.avg_entry_price),
      currentPrice: number(p.current_price),
      marketValue: number(p.market_value),
      unrealizedPl: number(p.unrealized_pl),
      currency,
    })).filter((p: BrokerPosition) => p.symbol),
  };
}

function t212Base(environment: string) {
  return environment === 'paper' ? 'https://demo.trading212.com/api/v0' : 'https://live.trading212.com/api/v0';
}

function t212Headers(credentials: Credentials) {
  return { Authorization: `Basic ${btoa(`${credentials.key}:${credentials.secret}`)}` };
}

function t212Symbol(ticker: string) {
  return String(ticker || '').split('_')[0].toUpperCase();
}

const t212Instruments = new Map<string, { at: number; rows: any[] }>();

async function t212InstrumentList(environment: string, credentials: Credentials) {
  const cached = t212Instruments.get(environment);
  if (cached && Date.now() - cached.at < 10 * 60 * 1000) return cached.rows;
  const rows = await brokerFetch(`${t212Base(environment)}/equity/metadata/instruments`, { headers: t212Headers(credentials) });
  const entry = { at: Date.now(), rows: Array.isArray(rows) ? rows : [] };
  t212Instruments.set(environment, entry);
  return entry.rows;
}

async function t212Snapshot(environment: string, credentials: Credentials, scopes: Scope[]): Promise<BrokerSnapshot> {
  const headers = t212Headers(credentials);
  const wantsAccount = scopes.includes('read_account') || scopes.includes('trade');
  const wantsPositions = scopes.includes('read_portfolio');
  if (!wantsAccount && !wantsPositions) throw new Error('No readable broker permission was granted');
  const [cash, info, positions, instruments] = await Promise.all([
    wantsAccount ? brokerFetch(`${t212Base(environment)}/equity/account/cash`, { headers }) : null,
    wantsAccount ? brokerFetch(`${t212Base(environment)}/equity/account/info`, { headers }).catch(() => null) : null,
    wantsPositions ? brokerFetch(`${t212Base(environment)}/equity/portfolio`, { headers }) : null,
    t212InstrumentList(environment, credentials).catch(() => []),
  ]);
  const byTicker = new Map((instruments || []).map((i: any) => [String(i.ticker || ''), i]));
  const currency = String(info?.currencyCode || 'USD');
  return {
    summary: {
      provider: 'trading212',
      environment,
      currency,
      ...(wantsAccount ? {
        accountId: info?.id ? String(info.id) : null,
        equity: number(cash?.total),
        cash: number(cash?.free),
        buyingPower: number(cash?.free),
        portfolioValue: number(cash?.invested),
        invested: number(cash?.invested),
        unrealizedPl: number(cash?.ppl),
        realisedPl: number(cash?.result),
        status: 'active',
      } : {}),
    },
    positions: (Array.isArray(positions) ? positions : []).map((p: any) => {
      const instrument = byTicker.get(String(p.ticker || ''));
      const quantity = number(p.quantity) || 0;
      const current = number(p.currentPrice);
      return {
        symbol: t212Symbol(p.ticker),
        name: instrument?.name || instrument?.shortName || null,
        quantity,
        avgPrice: number(p.averagePrice),
        currentPrice: current,
        marketValue: current !== null ? round(current * quantity, 4) : null,
        unrealizedPl: number(p.ppl),
        currency: instrument?.currencyCode || currency,
      };
    }).filter((p: BrokerPosition) => p.symbol && p.quantity !== 0),
  };
}

async function snapshotFor(provider: Provider, environment: string, credentials: Credentials, scopes: Scope[]): Promise<BrokerSnapshot> {
  if (provider === 'alpaca') return alpacaSnapshot(environment, credentials, scopes);
  if (provider === 'trading212') return t212Snapshot(environment, credentials, scopes);
  throw new Error('Unsupported broker');
}

async function saveSnapshot(userId: string, connectionId: string, snapshot: BrokerSnapshot) {
  const now = new Date().toISOString();
  const { error: clearError } = await admin.from('broker_positions').delete().eq('connection_id', connectionId);
  if (clearError) throw new Error(clearError.message);
  if (snapshot.positions.length) {
    const rows = snapshot.positions.map((p) => ({
      connection_id: connectionId,
      user_id: userId,
      symbol: p.symbol,
      name: p.name,
      quantity: p.quantity,
      avg_price: p.avgPrice,
      current_price: p.currentPrice,
      market_value: p.marketValue,
      unrealized_pl: p.unrealizedPl,
      currency: p.currency,
      updated_at: now,
    }));
    const { error } = await admin.from('broker_positions').insert(rows);
    if (error) throw new Error(error.message);
  }
  const { error } = await admin.from('broker_connections').update({
    status: 'connected',
    last_error: null,
    last_synced_at: now,
    account_summary: snapshot.summary,
  }).eq('id', connectionId).eq('user_id', userId);
  if (error) throw new Error(error.message);
}

function safeConnection(row: any) {
  if (!row) return null;
  return {
    id: row.id,
    provider: row.provider,
    environment: row.environment,
    label: row.label,
    status: row.status,
    scopes: row.scopes || [],
    autotrade_mode: row.autotrade_mode,
    risk: row.risk,
    account_summary: row.account_summary,
    last_synced_at: row.last_synced_at,
    last_error: row.last_error,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

async function authenticatedUser(req: Request) {
  const auth = req.headers.get('Authorization') || '';
  const token = auth.replace(/^Bearer\s+/i, '').trim();
  if (!token) return null;
  const { data, error } = await admin.auth.getUser(token);
  if (error || !data?.user) return null;
  return data.user;
}

async function loadOwnedConnection(userId: string, connectionId: string) {
  const { data, error } = await admin.from('broker_connections').select('*').eq('id', connectionId).eq('user_id', userId).maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) throw new Error('Broker connection not found');
  return data;
}

async function loadCredentials(connectionId: string) {
  const { data, error } = await admin.from('broker_secrets').select('encrypted_payload,iv').eq('connection_id', connectionId).maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) throw new Error('This connection has no stored credentials. Reconnect the broker.');
  return decryptCredentials(data.encrypted_payload, data.iv);
}

function sanitizeScopes(input: unknown): Scope[] {
  const allowed = new Set<Scope>(['read_portfolio', 'read_account', 'trade']);
  const list = Array.isArray(input) ? input : [];
  const out = [...new Set(list.map((s) => String(s)).filter((s): s is Scope => allowed.has(s as Scope)))];
  if (!out.includes('read_portfolio')) out.unshift('read_portfolio');
  if (out.includes('trade')) {
    // An order cannot be sized or reconciled without seeing the position.
    if (!out.includes('read_account')) out.push('read_account');
  }
  return out;
}

function sanitizeRisk(input: unknown) {
  const source = (input && typeof input === 'object') ? input as Record<string, unknown> : {};
  const clamp = (value: unknown, fallback: number, min: number, max: number) => {
    const n = Number(value);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
  };
  return {
    maxOrder: clamp(source.maxOrder, 200, 10, 100000),
    maxDailyTrades: Math.round(clamp(source.maxDailyTrades, 2, 1, 20)),
    stopLossPct: clamp(source.stopLossPct, 8, 1, 50),
    minConfidence: clamp(source.minConfidence, 60, 0, 100),
    minScore: clamp(source.minScore, 68, 0, 100),
  };
}

async function handleConnect(userId: string, body: any) {
  const provider = String(body.provider || '') as Provider;
  if (!['alpaca', 'trading212'].includes(provider)) return fail('Unsupported broker');
  const environment = body.environment === 'paper' ? 'paper' : 'live';
  const key = String(body.key || '').trim();
  const secret = String(body.secret || '').trim();
  if (!key || !secret) return fail('API key and secret are required');
  const scopes = sanitizeScopes(body.scopes);
  const mode = scopes.includes('trade') && ['off', 'ask', 'full'].includes(body.autotradeMode) ? body.autotradeMode : 'off';
  const risk = sanitizeRisk(body.risk);

  let snapshot: BrokerSnapshot;
  try {
    snapshot = await snapshotFor(provider, environment, { key, secret }, scopes);
  } catch (error) {
    return fail(`Could not verify these credentials: ${String((error as Error).message || error)}`, 400);
  }

  const label = String(body.label || (provider === 'alpaca' ? 'Alpaca' : 'Trading 212')).slice(0, 48);
  const { data: connection, error } = await admin.from('broker_connections').upsert({
    user_id: userId,
    provider,
    environment,
    label,
    status: 'connected',
    scopes,
    autotrade_mode: mode,
    risk,
    account_summary: snapshot.summary,
    last_error: null,
  }, { onConflict: 'user_id,provider,environment' }).select('*').single();
  if (error) throw new Error(error.message);

  const encrypted = await encryptCredentials({ key, secret });
  const { error: secretError } = await admin.from('broker_secrets').upsert({
    connection_id: connection.id,
    user_id: userId,
    encrypted_payload: encrypted.encrypted,
    iv: encrypted.iv,
    key_version: 1,
  }, { onConflict: 'connection_id' });
  if (secretError) throw new Error(secretError.message);

  await saveSnapshot(userId, connection.id, snapshot);
  return json({ connection: safeConnection(connection) });
}

async function handleSync(userId: string, body: any) {
  const connection = await loadOwnedConnection(userId, String(body.connectionId || ''));
  const credentials = await loadCredentials(connection.id);
  try {
    const snapshot = await snapshotFor(connection.provider, connection.environment, credentials, connection.scopes || []);
    await saveSnapshot(userId, connection.id, snapshot);
    return json({ ok: true, summary: snapshot.summary, positions: snapshot.positions.length });
  } catch (error) {
    const message = String((error as Error).message || error).slice(0, 300);
    await admin.from('broker_connections').update({ status: 'error', last_error: message }).eq('id', connection.id).eq('user_id', userId);
    return fail(message, 502);
  }
}

async function handleDisconnect(userId: string, body: any) {
  const connection = await loadOwnedConnection(userId, String(body.connectionId || ''));
  await admin.from('trade_proposals').delete().eq('connection_id', connection.id).eq('user_id', userId).eq('status', 'pending');
  const { error } = await admin.from('broker_connections').delete().eq('id', connection.id).eq('user_id', userId);
  if (error) throw new Error(error.message);
  return json({ ok: true });
}

async function handleUpdate(userId: string, body: any) {
  const connection = await loadOwnedConnection(userId, String(body.connectionId || ''));
  const mode = ['off', 'ask', 'full'].includes(body.autotradeMode) ? body.autotradeMode : 'off';
  if (mode !== 'off' && !(connection.scopes || []).includes('trade')) {
    return fail('Enable trading access before turning on autotrading');
  }
  const risk = sanitizeRisk(body.risk);
  const { data, error } = await admin.from('broker_connections').update({
    autotrade_mode: mode,
    risk,
  }).eq('id', connection.id).eq('user_id', userId).select('*').single();
  if (error) throw new Error(error.message);
  return json({ connection: safeConnection(data) });
}

async function executeAlpaca(connection: any, credentials: Credentials, proposal: any) {
  const headers = alpacaHeaders(credentials);
  const qty = Number(proposal.quantity);
  const side = proposal.side === 'sell' ? 'sell' : 'buy';
  const kind = ['market', 'limit', 'stop', 'stop_limit'].includes(proposal.order_type) ? proposal.order_type : 'market';
  const order: Record<string, unknown> = {
    symbol: proposal.symbol,
    qty: String(round(qty, 6)),
    side,
    type: kind,
    time_in_force: proposal.time_in_force === 'gtc' ? 'gtc' : 'day',
    client_order_id: `finanx-${proposal.id}`,
  };
  if (kind === 'limit' || kind === 'stop_limit') {
    if (!number(proposal.limit_price)) throw new Error('A limit price is required for this order type');
    order.limit_price = String(round(number(proposal.limit_price)!, 2));
  }
  if (kind === 'stop' || kind === 'stop_limit') {
    if (!number(proposal.trigger_price)) throw new Error('A stop trigger price is required for this order type');
    order.stop_price = String(round(number(proposal.trigger_price)!, 2));
  }
  // Brackets are only attached to market and limit entries; stop-style entries
  // are sent plain and the protective stop is reported as not attached.
  const bracketable = (kind === 'market' || kind === 'limit') && side === 'buy' && Number.isInteger(qty);
  const hasStop = bracketable && number(proposal.stop_price);
  const wantsBracket = hasStop && number(proposal.take_profit);
  const wantsOto = hasStop && !wantsBracket;
  if (wantsBracket || wantsOto) {
    order.order_class = wantsBracket ? 'bracket' : 'oto';
    if (wantsBracket) order.take_profit = { limit_price: String(round(number(proposal.take_profit)!, 2)) };
    order.stop_loss = { stop_price: String(round(number(proposal.stop_price)!, 2)) };
  }
  const unattached = side === 'buy' && number(proposal.stop_price) && !(wantsBracket || wantsOto)
    ? 'Order submitted without an attached protective stop (only whole-share market or limit buys support one).'
    : '';
  try {
    const result = await brokerFetch(`${alpacaBase(connection.environment)}/v2/orders`, {
      method: 'POST', headers, body: JSON.stringify(order),
    });
    return { id: String(result?.id || ''), warning: unattached };
  } catch (error) {
    if (!(wantsBracket || wantsOto)) throw error;
    delete order.order_class;
    delete order.take_profit;
    delete order.stop_loss;
    const result = await brokerFetch(`${alpacaBase(connection.environment)}/v2/orders`, {
      method: 'POST', headers, body: JSON.stringify(order),
    });
    return { id: String(result?.id || ''), warning: 'Entry submitted without an attached bracket stop.' };
  }
}

async function resolveT212Ticker(connection: any, credentials: Credentials, symbol: string) {
  const rows = await t212InstrumentList(connection.environment, credentials);
  const upper = symbol.toUpperCase();
  const exact = rows.find((r: any) => String(r.ticker || '').toUpperCase() === upper)
    || rows.find((r: any) => t212Symbol(r.ticker) === upper)
    || rows.find((r: any) => String(r.shortName || '').toUpperCase() === upper);
  if (!exact?.ticker) throw new Error(`Trading 212 could not resolve ${symbol}. Check that it is available on this account.`);
  return String(exact.ticker);
}

async function executeT212(connection: any, credentials: Credentials, proposal: any) {
  const headers = t212Headers(credentials);
  const ticker = await resolveT212Ticker(connection, credentials, proposal.symbol);
  const qty = Number(proposal.quantity);
  const signed = proposal.side === 'sell' ? -Math.abs(qty) : Math.abs(qty);
  const kind = ['market', 'limit', 'stop', 'stop_limit'].includes(proposal.order_type) ? proposal.order_type : 'market';
  const validity = proposal.time_in_force === 'gtc' ? 'GOOD_TILL_CANCEL' : 'DAY';
  const body: Record<string, unknown> = { ticker, quantity: round(signed, 6) };
  if (kind === 'market') body.extendedHours = true;
  else body.timeValidity = validity;
  if (kind === 'limit' || kind === 'stop_limit') {
    if (!number(proposal.limit_price)) throw new Error('A limit price is required for this order type');
    body.limitPrice = round(number(proposal.limit_price)!, 4);
  }
  if (kind === 'stop' || kind === 'stop_limit') {
    if (!number(proposal.trigger_price)) throw new Error('A stop trigger price is required for this order type');
    body.stopPrice = round(number(proposal.trigger_price)!, 4);
  }
  const path = kind === 'market' ? 'market' : kind === 'limit' ? 'limit' : kind === 'stop' ? 'stop' : 'stop_limit';
  const result = await brokerFetch(`${t212Base(connection.environment)}/equity/orders/${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  let warning = '';
  if (proposal.side === 'buy' && number(proposal.stop_price)) {
    try {
      await brokerFetch(`${t212Base(connection.environment)}/equity/orders/stop`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ ticker, quantity: round(-Math.abs(qty), 6), stopPrice: round(number(proposal.stop_price)!, 4), timeValidity: 'GOOD_TILL_CANCEL' }),
      });
    } catch (error) {
      warning = `Entry accepted, but the protective stop was not: ${String((error as Error).message || error).slice(0, 160)}`;
    }
  }
  return { id: String(result?.id || ''), warning };
}

async function handleExecute(userId: string, body: any) {
  const proposalId = String(body.proposalId || '');
  if (!proposalId) return fail('Missing proposal');
  const { data: proposal, error } = await admin.from('trade_proposals').select('*').eq('id', proposalId).eq('user_id', userId).maybeSingle();
  if (error) throw new Error(error.message);
  if (!proposal) return fail('Trade proposal not found', 404);
  if (proposal.status !== 'pending') return fail('This proposal has already been handled', 409);
  if (!proposal.connection_id) return fail('This proposal has no broker connection', 409);
  const connection = await loadOwnedConnection(userId, proposal.connection_id);
  if (!(connection.scopes || []).includes('trade')) return fail('Trading access is not enabled for this connection', 403);
  if (connection.status === 'revoked') return fail('Reconnect this broker before trading', 409);
  const credentials = await loadCredentials(connection.id);

  // Claim the proposal before touching the broker so a double click cannot
  // submit two orders.
  const { data: claimed, error: claimError } = await admin.from('trade_proposals')
    .update({ status: 'submitted' })
    .eq('id', proposal.id).eq('user_id', userId).eq('status', 'pending')
    .select('id').maybeSingle();
  if (claimError) throw new Error(claimError.message);
  if (!claimed) return fail('This proposal has already been handled', 409);

  try {
    const result = connection.provider === 'alpaca'
      ? await executeAlpaca(connection, credentials, proposal)
      : await executeT212(connection, credentials, proposal);
    await admin.from('trade_proposals').update({
      status: 'submitted',
      broker_order_id: result.id || null,
      error: result.warning || null,
      executed_at: new Date().toISOString(),
    }).eq('id', proposal.id);
    return json({ ok: true, orderId: result.id, warning: result.warning });
  } catch (error) {
    const message = String((error as Error).message || error).slice(0, 300);
    await admin.from('trade_proposals').update({ status: 'failed', error: message }).eq('id', proposal.id);
    return fail(message, 502);
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return fail('Method not allowed', 405);
  if (!SUPABASE_URL || !SERVICE_KEY) return fail('Broker bridge is not configured', 500);

  const user = await authenticatedUser(req);
  if (!user) return fail('Sign in required', 401);

  let body: any;
  try { body = await req.json(); } catch { return fail('Invalid JSON'); }
  try {
    switch (body?.action) {
      case 'connect': return await handleConnect(user.id, body);
      case 'sync': return await handleSync(user.id, body);
      case 'disconnect': return await handleDisconnect(user.id, body);
      case 'update': return await handleUpdate(user.id, body);
      case 'execute': return await handleExecute(user.id, body);
      default: return fail('Unknown action');
    }
  } catch (error) {
    return fail(String((error as Error).message || error).slice(0, 300), 500);
  }
});
