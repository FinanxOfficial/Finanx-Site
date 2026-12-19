/**
 * Finanx cloud account, cross-device settings and broker bridge.
 *
 * The browser only ever holds the Supabase publishable key. Broker API keys
 * are sent once to the broker Edge Function, encrypted there, and never come
 * back to the client. Reads of holdings and account cash are cached in small
 * owner-only rows so Portfolio still has something to show while offline.
 */

import { SUPABASE_URL, SUPABASE_KEY } from './config.js';

const SESSION_KEY = 'finanx.cloud.session.v1';
const CACHE_KEY = 'finanx.cloud.cache.v1';
const RECOVERY_KEY = 'finanx.cloud.recovery.v1';
const CACHE_MAX_BYTES = 200000;
const CACHE_MAX_ROWS = 80;
const listeners = new Set();

function readJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch { return fallback; }
}
function writeJson(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage blocked */ }
}
function clearKey(key) {
  try { localStorage.removeItem(key); } catch { /* storage blocked */ }
}

const base = String(SUPABASE_URL || '').replace(/\/+$/, '');
const anon = String(SUPABASE_KEY || '').trim();

let session = readJson(SESSION_KEY, null);
let refreshPromise = null;
let recovering = readJson(RECOVERY_KEY, false) === true;
let writeChain = Promise.resolve();
let bootPromise = null;

const state = {
  ready: false,
  busy: false,
  error: '',
  user: session?.user || null,
  profile: null,
  preferences: {},
  watchlist: [],
  connections: [],
  proposals: [],
  positions: [],
  recovering,
  lastSync: 0,
};

export function cloudConfigured() {
  return Boolean(base && anon);
}

function snapshot() {
  return {
    ...state,
    configured: cloudConfigured(),
    signedIn: Boolean(state.user && session?.access_token),
    hasPortfolio: state.connections.some((c) => c.status !== 'revoked' && (c.scopes || []).includes('read_portfolio')),
    hasTrading: state.connections.some((c) => c.status !== 'revoked' && (c.scopes || []).includes('trade')),
    recovering,
  };
}

function publish(patch = {}) {
  Object.assign(state, patch);
  const view = snapshot();
  for (const fn of listeners) {
    try { fn(view); } catch { /* a view must not break auth */ }
  }
}

export function subscribeCloud(fn) {
  if (typeof fn !== 'function') return () => {};
  listeners.add(fn);
  fn(snapshot());
  return () => listeners.delete(fn);
}

function saveSession(next) {
  session = next || null;
  if (next) writeJson(SESSION_KEY, next);
  else clearKey(SESSION_KEY);
  publish({ user: next?.user || null });
}

function authHeaders(token = null) {
  return {
    apikey: anon,
    Authorization: `Bearer ${token || anon}`,
  };
}

async function parseResponse(res) {
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  if (!res.ok) {
    const message = body?.msg || body?.message || body?.error_description || body?.error || body?.hint || text || `HTTP ${res.status}`;
    const error = new Error(String(message));
    error.status = res.status;
    error.body = body;
    throw error;
  }
  return body;
}

async function refreshSession() {
  if (!session?.refresh_token) return null;
  if (refreshPromise) return refreshPromise;
  refreshPromise = (async () => {
    try {
      const res = await fetch(`${base}/auth/v1/token?grant_type=refresh_token`, {
        method: 'POST',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ refresh_token: session.refresh_token }),
      });
      const body = await parseResponse(res);
      if (!body?.access_token) throw new Error('Session expired');
      const next = {
        access_token: body.access_token,
        refresh_token: body.refresh_token || session.refresh_token,
        expires_at: Date.now() + (Number(body.expires_in) || 3600) * 1000,
        user: body.user || session.user,
      };
      saveSession(next);
      return next;
    } catch {
      saveSession(null);
      publish({ profile: null, preferences: {}, watchlist: [], connections: [], proposals: [], positions: [] });
      return null;
    } finally {
      refreshPromise = null;
    }
  })();
  return refreshPromise;
}

/**
 * Supabase email links return the session in the URL fragment. Capture it
 * before the hash router sees it, verify the user, then replace the fragment
 * with the settings page. Recovery links open the set-password form.
 */
async function captureAuthRedirect() {
  const raw = location.hash.replace(/^#/, '');
  if (!raw.includes('access_token=')) return false;
  const params = new URLSearchParams(raw);
  const access = params.get('access_token');
  const refresh = params.get('refresh_token') || '';
  if (!access) return false;
  try {
    const res = await fetch(`${base}/auth/v1/user`, { headers: authHeaders(access) });
    const user = await parseResponse(res);
    if (!user?.id) throw new Error('Could not verify this email link');
    saveSession({
      access_token: access,
      refresh_token: refresh,
      expires_at: Date.now() + (Number(params.get('expires_in')) || 3600) * 1000,
      user,
    });
    if (params.get('type') === 'recovery') {
      recovering = true;
      writeJson(RECOVERY_KEY, true);
      publish({ recovering: true });
    }
    try { history.replaceState(null, '', `${location.pathname}${location.search}#/settings`); } catch { /* hash can stay */ }
    return true;
  } catch (error) {
    publish({ error: String(error.message || error) });
    return false;
  }
}

async function ensureSession() {
  if (!session?.access_token) return null;
  if (!session.expires_at || session.expires_at < Date.now() + 60000) {
    return refreshSession();
  }
  return session;
}

async function authRequest(path, { method = 'POST', body = null, token = null } = {}) {
  const res = await fetch(`${base}/auth/v1/${path}`, {
    method,
    headers: { ...authHeaders(token), 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return parseResponse(res);
}

async function rest(path, { method = 'GET', body = null, prefer = '', headers = {} } = {}) {
  let active = await ensureSession();
  if (!active) throw new Error('Sign in to sync with the cloud');
  const run = (token) => fetch(`${base}/rest/v1/${path}`, {
    method,
    headers: {
      ...authHeaders(token),
      'Content-Type': 'application/json',
      ...(prefer ? { Prefer: prefer } : {}),
      ...headers,
    },
    body: body === null ? undefined : JSON.stringify(body),
  });
  let res = await run(active.access_token);
  if (res.status === 401) {
    active = await refreshSession();
    if (!active) throw new Error('Session expired. Sign in again.');
    res = await run(active.access_token);
  }
  if (res.status === 204) return null;
  return parseResponse(res);
}

async function edge(action, payload = {}) {
  const active = await ensureSession();
  if (!active) throw new Error('Sign in to connect a broker');
  const res = await fetch(`${base}/functions/v1/broker`, {
    method: 'POST',
    headers: { ...authHeaders(active.access_token), 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, ...payload }),
  });
  const body = await parseResponse(res);
  if (body?.error) throw new Error(body.error);
  return body;
}

function queueWrite(task) {
  writeChain = writeChain.then(task).catch((error) => {
    publish({ error: String(error.message || error) });
  });
  return writeChain;
}

async function loadProfile() {
  const rows = await rest(`profiles?select=id,username,display_name,created_at,updated_at&id=eq.${encodeURIComponent(state.user.id)}`);
  return rows?.[0] || null;
}

async function loadSettings() {
  const rows = await rest(`user_settings?select=preferences,updated_at&user_id=eq.${encodeURIComponent(state.user.id)}`);
  return rows?.[0] || null;
}

async function loadWatchlist() {
  const rows = await rest(`watchlist?select=symbol,created_at&user_id=eq.${encodeURIComponent(state.user.id)}&order=symbol.asc`);
  return (rows || []).map((r) => r.symbol);
}

async function loadConnections() {
  const rows = await rest(`broker_connections?select=*&user_id=eq.${encodeURIComponent(state.user.id)}&order=created_at.asc`);
  return Array.isArray(rows) ? rows : [];
}

async function loadPositions() {
  const rows = await rest(`broker_positions?select=*&user_id=eq.${encodeURIComponent(state.user.id)}&order=symbol.asc`);
  return Array.isArray(rows) ? rows : [];
}

async function loadProposals() {
  const rows = await rest(`trade_proposals?select=*&user_id=eq.${encodeURIComponent(state.user.id)}&order=created_at.desc&limit=60`);
  return Array.isArray(rows) ? rows : [];
}

async function hydrate() {
  if (!cloudConfigured() || !session?.access_token) {
    publish({ ready: true });
    return;
  }
  publish({ busy: true, error: '' });
  try {
    const active = await ensureSession();
    if (!active?.user) throw new Error('Sign in again to sync');
    const [profile, settings, watchlist, connections, positions, proposals] = await Promise.all([
      loadProfile(),
      loadSettings(),
      loadWatchlist(),
      loadConnections(),
      loadPositions(),
      loadProposals(),
    ]);
    publish({
      ready: true,
      busy: false,
      user: active.user,
      profile,
      preferences: settings?.preferences || {},
      watchlist,
      connections,
      positions,
      proposals,
      lastSync: Date.now(),
    });
  } catch (error) {
    publish({ ready: true, busy: false, error: String(error.message || error) });
  }
}

export const cloud = {
  configured: cloudConfigured,
  snapshot,
  subscribe: subscribeCloud,

  init() {
    if (bootPromise) return bootPromise;
    bootPromise = (async () => {
      if (!cloudConfigured()) {
        publish({ ready: true });
        return snapshot();
      }
      await captureAuthRedirect();
      if (session?.access_token) await hydrate();
      else publish({ ready: true });
      return snapshot();
    })();
    return bootPromise;
  },

  async signIn(email, password) {
    if (!cloudConfigured()) throw new Error('Cloud sync is not configured');
    const body = await authRequest('token?grant_type=password', { body: { email, password } });
    if (!body?.access_token) throw new Error('Sign in failed');
    saveSession({
      access_token: body.access_token,
      refresh_token: body.refresh_token,
      expires_at: Date.now() + (Number(body.expires_in) || 3600) * 1000,
      user: body.user,
    });
    await hydrate();
    return snapshot();
  },

  async signUp(email, password, username = '') {
    if (!cloudConfigured()) throw new Error('Cloud sync is not configured');
    const redirect = `${location.origin}${location.pathname}`;
    const body = await authRequest(`signup?redirect_to=${encodeURIComponent(redirect)}`, {
      body: { email, password, data: username ? { username } : {} },
    });
    if (body?.access_token) {
      saveSession({
        access_token: body.access_token,
        refresh_token: body.refresh_token,
        expires_at: Date.now() + (Number(body.expires_in) || 3600) * 1000,
        user: body.user,
      });
      await hydrate();
      return { ...snapshot(), needsConfirmation: false };
    }
    return { ...snapshot(), needsConfirmation: true, email };
  },

  async signOut() {
    const active = session;
    recovering = false;
    clearKey(RECOVERY_KEY);
    saveSession(null);
    publish({ profile: null, preferences: {}, watchlist: [], connections: [], proposals: [], positions: [], recovering: false, error: '' });
    if (active?.access_token && cloudConfigured()) {
      try { await authRequest('logout', { token: active.access_token }); } catch { /* local sign out still wins */ }
    }
  },

  async sendPasswordReset(email) {
    if (!cloudConfigured()) throw new Error('Cloud sync is not configured');
    const redirect = `${location.origin}${location.pathname}`;
    await authRequest(`recover?redirect_to=${encodeURIComponent(redirect)}`, { body: { email } });
    return true;
  },

  async updatePassword(password) {
    if (!session?.access_token) throw new Error('Open the reset link from your email first');
    await authRequest('user', { method: 'PUT', body: { password }, token: session.access_token });
    recovering = false;
    clearKey(RECOVERY_KEY);
    publish({ recovering: false });
    return true;
  },

  cancelRecovery() {
    recovering = false;
    clearKey(RECOVERY_KEY);
    publish({ recovering: false });
  },

  async refresh() {
    await hydrate();
    return snapshot();
  },

  async updateProfile({ username, displayName }) {
    if (!state.user) throw new Error('Sign in first');
    const patch = {};
    if (username !== undefined) patch.username = username ? String(username).trim().toLowerCase() : null;
    if (displayName !== undefined) patch.display_name = String(displayName).trim() || null;
    const rows = await rest(`profiles?id=eq.${encodeURIComponent(state.user.id)}`, {
      method: 'PATCH',
      body: patch,
      prefer: 'return=representation',
    });
    const profile = Array.isArray(rows) ? rows[0] : rows;
    publish({ profile });
    return profile;
  },

  async savePreferences(partial = {}) {
    if (!state.user) return false;
    state.preferences = { ...state.preferences, ...partial };
    publish({ preferences: state.preferences });
    const payload = state.preferences;
    queueWrite(async () => {
      await rest('user_settings?on_conflict=user_id', {
        method: 'POST',
        body: { user_id: state.user.id, preferences: payload, updated_at: new Date().toISOString() },
        prefer: 'resolution=merge-duplicates,return=minimal',
      });
    });
    return true;
  },

  async saveWatchlist(symbols) {
    if (!state.user) return false;
    const list = [...new Set((symbols || []).map((s) => String(s).toUpperCase()).filter(Boolean))].slice(0, 200);
    publish({ watchlist: list });
    queueWrite(async () => {
      await rest(`watchlist?user_id=eq.${encodeURIComponent(state.user.id)}`, { method: 'DELETE', prefer: 'return=minimal' });
      if (list.length) {
        await rest('watchlist', {
          method: 'POST',
          body: list.map((symbol) => ({ user_id: state.user.id, symbol })),
          prefer: 'return=minimal',
        });
      }
    });
    return true;
  },

  async saveRoute(route) {
    if (!state.user || !route) return;
    const clean = String(route).slice(0, 180);
    await this.savePreferences({ lastRoute: clean });
  },

  async uploadCachePack(rows) {
    if (!state.user) return false;
    const pack = [];
    let bytes = 2;
    for (const row of rows || []) {
      if (pack.length >= CACHE_MAX_ROWS) break;
      if (!row?.symbol || !row.result || !Number.isFinite(row.savedAt)) continue;
      const item = {
        symbol: row.symbol,
        savedAt: row.savedAt,
        expiresAt: row.expiresAt,
        price: row.price,
        result: row.result,
      };
      let size = 0;
      try { size = new TextEncoder().encode(JSON.stringify(item)).length + 1; } catch { continue; }
      if (bytes + size > CACHE_MAX_BYTES) break;
      bytes += size;
      pack.push(item);
    }
    await rest('cache_packs?on_conflict=user_id,key', {
      method: 'POST',
      body: {
        user_id: state.user.id,
        key: 'watchlist',
        data: pack,
        bytes,
        updated_at: new Date().toISOString(),
      },
      prefer: 'resolution=merge-duplicates,return=minimal',
    });
    writeJson(CACHE_KEY, { at: Date.now(), bytes, count: pack.length });
    return { count: pack.length, bytes };
  },

  async downloadCachePack() {
    if (!state.user) return null;
    const rows = await rest(`cache_packs?select=data,bytes,updated_at&user_id=eq.${encodeURIComponent(state.user.id)}&key=eq.watchlist`);
    return rows?.[0] || null;
  },

  async connectBroker(payload) {
    const body = await edge('connect', payload);
    await hydrate();
    return body.connection;
  },

  async syncBroker(connectionId) {
    const body = await edge('sync', { connectionId });
    await hydrate();
    return body;
  },

  async syncAllBrokers() {
    const list = state.connections.filter((c) => c.status !== 'revoked' && (c.scopes || []).includes('read_portfolio'));
    for (const connection of list) {
      try { await edge('sync', { connectionId: connection.id }); } catch { /* keep the last good cache */ }
    }
    await hydrate();
    return snapshot();
  },

  async disconnectBroker(connectionId) {
    await edge('disconnect', { connectionId });
    await hydrate();
  },

  async updateBrokerPreferences(connectionId, { autotradeMode, risk }) {
    await edge('update', { connectionId, autotradeMode, risk });
    await hydrate();
  },

  async createProposal(proposal) {
    if (!state.user) throw new Error('Sign in first');
    const rows = await rest('trade_proposals', {
      method: 'POST',
      body: { ...proposal, user_id: state.user.id, status: proposal.status || 'pending' },
      prefer: 'return=representation',
    });
    const row = Array.isArray(rows) ? rows[0] : rows;
    await hydrate();
    return row;
  },

  async deleteProposal(id) {
    await rest(`trade_proposals?id=eq.${encodeURIComponent(id)}&status=eq.pending`, { method: 'DELETE', prefer: 'return=minimal' });
    await hydrate();
  },

  async executeProposal(id) {
    const body = await edge('execute', { proposalId: id });
    await hydrate();
    return body;
  },

  hasScope(scope) {
    return state.connections.some((c) => c.status !== 'revoked' && (c.scopes || []).includes(scope));
  },

  portfolioConnection() {
    return state.connections.find((c) => c.status !== 'revoked' && (c.scopes || []).includes('read_portfolio')) || null;
  },

  tradingConnections() {
    return state.connections.filter((c) => c.status !== 'revoked' && (c.scopes || []).includes('trade'));
  },

  positionsFor(connectionId = null) {
    return state.positions.filter((p) => !connectionId || p.connection_id === connectionId);
  },

  pendingProposals() {
    return state.proposals.filter((p) => p.status === 'pending');
  },

  async restorePack(writeForecast) {
    if (!state.user || typeof writeForecast !== 'function') return 0;
    try {
      const pack = await this.downloadCachePack();
      if (!Array.isArray(pack?.data)) return 0;
      let count = 0;
      for (const row of pack.data.slice(0, CACHE_MAX_ROWS)) {
        if (!row?.symbol || !row.result) continue;
        try {
          await writeForecast(row.symbol, row.result, { savedAt: row.savedAt, expiresAt: row.expiresAt, price: row.price });
          count += 1;
        } catch { /* one bad row should not stop the rest */ }
      }
      writeJson(CACHE_KEY, { at: Date.now(), bytes: pack.bytes || 0, count });
      return count;
    } catch { return 0; }
  },
};

export default cloud;
