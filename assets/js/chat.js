/**
 * Assistant storage, message rendering and the Z.AI transport.
 *
 * Conversations stay on this device except when a message is sent, in which
 * case the browser talks to Z.AI directly. The shared key is read from the
 * site config.
 */

const SESSION_KEY = 'finanx.chats.v2';
const MAX_SESSIONS = 24;
const MAX_MESSAGES = 60;
export const DEFAULT_MODEL = 'glm-4.7-flash';
export const ZAI_ENDPOINT = 'https://api.z.ai/api/paas/v4/chat/completions';

/* Model providers. Everything except Anthropic speaks the OpenAI chat format. */
export const PROVIDERS = {
  zai: { label: 'Z.AI (included)', short: 'Z.AI', endpoint: ZAI_ENDPOINT, model: DEFAULT_MODEL, builtin: true },
  openai: { label: 'OpenAI', short: 'OpenAI', endpoint: 'https://api.openai.com/v1/chat/completions', model: 'gpt-4o-mini', keyHint: 'sk-…' },
  anthropic: { label: 'Anthropic', short: 'Anthropic', endpoint: 'https://api.anthropic.com/v1/messages', model: 'claude-3-5-haiku-latest', native: 'anthropic', keyHint: 'sk-ant-…' },
  gemini: { label: 'Google Gemini', short: 'Gemini', endpoint: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions', model: 'gemini-2.0-flash', keyHint: 'AI…' },
  openrouter: { label: 'OpenRouter', short: 'OpenRouter', endpoint: 'https://openrouter.ai/api/v1/chat/completions', model: 'openai/gpt-4o-mini', keyHint: 'sk-or-…' },
  groq: { label: 'Groq', short: 'Groq', endpoint: 'https://api.groq.com/openai/v1/chat/completions', model: 'llama-3.3-70b-versatile', keyHint: 'gsk_…' },
  mistral: { label: 'Mistral', short: 'Mistral', endpoint: 'https://api.mistral.ai/v1/chat/completions', model: 'mistral-small-latest', keyHint: 'API key' },
  deepseek: { label: 'DeepSeek', short: 'DeepSeek', endpoint: 'https://api.deepseek.com/chat/completions', model: 'deepseek-chat', keyHint: 'sk-…' },
  custom: { label: 'Custom (OpenAI-compatible)', short: 'Custom', endpoint: '', model: '', keyHint: 'API key', custom: true },
};

const PREFS_KEY = 'finanx.assistant.v1';
export const DEFAULT_PREFS = {
  provider: 'zai',
  keys: {},
  models: {},
  customEndpoint: '',
  enabled: true,
  briefing: true,
  share: { market: true, watchlist: true, forecasts: true, news: true },
  saveHistory: true,
  actions: true,
  style: 'balanced',
};

export function loadPrefs() {
  try {
    const raw = JSON.parse(localStorage.getItem(PREFS_KEY) || 'null');
    if (raw && typeof raw === 'object') {
      return {
        ...DEFAULT_PREFS, ...raw,
        keys: { ...(raw.keys || {}) },
        models: { ...(raw.models || {}) },
        share: { ...DEFAULT_PREFS.share, ...(raw.share || {}) },
      };
    }
  } catch { /* corrupt or blocked */ }
  return { ...DEFAULT_PREFS, keys: {}, models: {}, share: { ...DEFAULT_PREFS.share } };
}

export function savePrefs(prefs) {
  try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch { /* storage blocked */ }
}

let persistHistory = true;
export function setPersist(value) { persistHistory = Boolean(value); }
export function clearSavedSessions() {
  try { localStorage.removeItem(SESSION_KEY); } catch { /* storage blocked */ }
}

export function newSession(title = 'New chat') {
  const now = Date.now();
  return {
    id: `s${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    title,
    createdAt: now,
    updatedAt: now,
    messages: [],
  };
}

function trim(sessions) {
  return sessions
    .filter((s) => s && Array.isArray(s.messages))
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    .slice(0, MAX_SESSIONS)
    .map((s) => ({ ...s, messages: s.messages.slice(-MAX_MESSAGES) }));
}

export function loadSessions() {
  if (!persistHistory) return [];
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return trim(parsed);
  } catch {
    return [];
  }
}

export function saveSessions(sessions) {
  if (!persistHistory) return;
  try {
    localStorage.setItem(SESSION_KEY, JSON.stringify(trim(sessions)));
  } catch {
    /* quota or private mode: the session stays in memory for this visit */
  }
}

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ESCAPES[ch]);
}

function safeHref(href) {
  const trimmed = href.trim();
  if (trimmed.startsWith('#/')) return trimmed;
  if (/^https:\/\//i.test(trimmed)) return trimmed;
  return null;
}

/** Minimal, safe markdown: headings, lists, bold, code and links. */
export function renderMarkdown(input, isTicker = null) {
  let text = escapeHtml(input);
  const blocks = [];
  text = text.replace(/```([^\n`]*)\n?([\s\S]*?)```/g, (_, info, code) => {
    const lang = String(info || '').trim().split(/\s+/)[0].replace(/[^\w+#.-]/g, '').slice(0, 24);
    const label = lang ? `<span class="md-lang">${lang}</span>` : '';
    blocks.push(`<pre class="md-code">${label}<code>${code.replace(/^\n/, '').trim()}</code></pre>`);
    return `\u0000${blocks.length - 1}\u0000`;
  });

  const lines = text.split('\n');
  const out = [];
  let list = null;

  /* Links are lifted out into placeholders first so a ticker or URL can never
     be wrapped twice, and each one is rendered as a single unbroken unit. */
  const inline = (value) => {
    const holes = [];
    const hold = (html) => { holes.push(html); return `\u0001${holes.length - 1}\u0001`; };
    const short = (url) => {
      const bare = url.replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(/&amp;/g, '&');
      return bare.length > 34 ? `${bare.slice(0, 33)}…` : bare;
    };
    let out = value
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/`([^`]+)`/g, (m, code) => hold(`<code>${code}</code>`))
      .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (match, label, href) => {
        const safe = safeHref(href);
        if (!safe) return match;
        const external = safe.startsWith('http');
        const text = /^\s*\$?[A-Z]{1,5}\s*$/.test(label) ? label.trim() : label;
        return hold(`<a href="${safe}" class="md-link"${external ? ' target="_blank" rel="noopener noreferrer"' : ''}>${text}</a>`);
      })
      .replace(/(^|[\s(])(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])/gi, (m, lead, url) => (
        `${lead}${hold(`<a href="${url}" class="md-link url-link" target="_blank" rel="noopener noreferrer">${short(url)}</a>`)}`
      ))
      .replace(/\$([A-Z]{1,5})\b\$?/g, (m, sym) => hold(`<a href="#/stock/${sym}" class="ticker-link">$${sym}</a>`));
    if (typeof isTicker === 'function') {
      out = out.split(/(<[^>]+>)/g).map((part) => {
        if (part.startsWith('<')) return part;
        return part.replace(/(^|[^$\w\u0001])([A-Z]{2,5})\b(?!\u0001)/g, (match, lead, symbol) => (
          isTicker(symbol) ? `${lead}${hold(`<a href="#/stock/${symbol}" class="ticker-link">${symbol}</a>`)}` : match
        ));
      }).join('');
    }
    // Placeholders can nest (a code span inside a link), so resolve until stable.
    for (let i = 0; i < 3; i++) out = out.replace(/\u0001(\d+)\u0001/g, (m, n) => holes[Number(n)] ?? '');
    return out;
  };

  const flush = () => {
    if (list) { out.push(`<${list.tag}>${list.items.join('')}</${list.tag}>`); list = null; }
  };

  for (const raw of lines) {
    const line = raw.trimEnd();
    if (!line.trim()) { flush(); continue; }
    const code = line.match(/^\u0000(\d+)\u0000$/);
    if (code) { flush(); out.push(blocks[Number(code[1])] || ''); continue; }
    const heading = line.match(/^(#{1,4})\s+(.*)$/);
    if (heading) {
      flush();
      const level = Math.min(4, heading[1].length) + 1;
      out.push(`<h${level} class="md-h">${inline(heading[2])}</h${level}>`);
      continue;
    }
    const bullet = line.match(/^\s*[-*]\s+(.*)$/);
    if (bullet) {
      if (!list || list.tag !== 'ul') { flush(); list = { tag: 'ul', items: [] }; }
      list.items.push(`<li>${inline(bullet[1])}</li>`);
      continue;
    }
    const numbered = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (numbered) {
      if (!list || list.tag !== 'ol') { flush(); list = { tag: 'ol', items: [] }; }
      list.items.push(`<li>${inline(numbered[1])}</li>`);
      continue;
    }
    flush();
    out.push(`<p>${inline(line)}</p>`);
  }
  flush();
  return out.join('');
}

function buildRequest({ provider = 'zai', endpoint, key, model, messages, stream, thinking, maxTokens }) {
  const def = PROVIDERS[provider] || PROVIDERS.custom;
  const url = (endpoint || def.endpoint || '').trim();
  const name = (model || def.model || DEFAULT_MODEL).trim();
  if (!url) throw new Error('no endpoint set');
  if (def.native === 'anthropic') {
    const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
    return {
      url,
      init: {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': key.trim(),
          'anthropic-version': '2023-06-01',
          'anthropic-dangerous-direct-browser-access': 'true',
        },
        body: JSON.stringify({
          model: name,
          system,
          messages: messages.filter((m) => m.role !== 'system'),
          max_tokens: maxTokens,
          temperature: 0.6,
          stream: Boolean(stream),
        }),
      },
    };
  }
  const payload = { model: name, messages, stream: Boolean(stream) };
  if (provider === 'openai') payload.max_completion_tokens = maxTokens;
  else { payload.max_tokens = maxTokens; payload.temperature = 0.6; }
  if (provider === 'zai' && thinking === 'off') payload.thinking = { type: 'disabled' };
  return {
    url,
    init: {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key.trim()}` },
      body: JSON.stringify(payload),
    },
  };
}

async function failure(res) {
  let detail = `${res.status}`;
  try {
    const body = await res.json();
    detail = body?.error?.message || body?.message || (typeof body?.error === 'string' ? body.error : '') || detail;
  } catch { /* plain text body */ }
  return new Error(detail);
}

function replyText(data) {
  const content = data?.choices?.[0]?.message?.content ?? data?.content?.[0]?.text;
  return typeof content === 'string' ? content.trim() : '';
}

export async function callZai({ key, model, messages, timeout = 45000, thinking = 'auto', provider = 'zai', endpoint = '', maxTokens = 1200, signal = null }) {
  if (!key) throw new Error('missing key');
  const controller = new AbortController();
  const relay = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', relay, { once: true });
  }
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeout);
  const send = async (allowThinking) => {
    const { url, init } = buildRequest({
      provider, endpoint, key, model, messages, stream: false,
      thinking: allowThinking ? 'on' : 'off',
      maxTokens: allowThinking && provider === 'zai' ? maxTokens + 1400 : maxTokens,
    });
    const res = await fetch(url, { ...init, signal: controller.signal });
    if (!res.ok) throw await failure(res);
    return replyText(await res.json());
  };
  try {
    const wantsThinking = provider === 'zai' && thinking !== 'off';
    const first = await send(wantsThinking);
    if (first) return first;
    /* The reasoning pass can consume the whole token budget, leaving no answer. */
    const second = await send(false);
    if (second) return second;
    throw new Error('empty reply');
  } catch (error) {
    if (controller.signal.aborted) throw new Error(timedOut ? 'request timed out' : 'stopped');
    throw error;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', relay);
  }
}

/** Streaming transport: yields text as the model writes it. */
export async function streamZai({ key, model, messages, timeout = 45000, onDelta, onThought = null, thinking = 'off', provider = 'zai', endpoint = '', maxTokens = 1200, signal = null }) {
  if (!key) throw new Error('missing key');
  const controller = new AbortController();
  const relay = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', relay, { once: true });
  }
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeout);
  try {
    const { url, init } = buildRequest({ provider, endpoint, key, model, messages, stream: true, thinking, maxTokens: thinking === 'off' || provider !== 'zai' ? maxTokens : maxTokens + 1400 });
    const res = await fetch(url, { ...init, signal: controller.signal });
    if (!res.ok) throw await failure(res);
    if (!res.body) throw new Error('no stream');
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let carry = '';
    let full = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      carry += decoder.decode(value, { stream: true });
      const events = carry.split('\n\n');
      carry = events.pop() || '';
      for (const event of events) {
        for (const line of event.split('\n')) {
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;
          try {
            const chunk = JSON.parse(payload);
            const piece = chunk?.choices?.[0]?.delta?.content
              ?? (chunk?.type === 'content_block_delta' ? chunk?.delta?.text : undefined);
            const thought = chunk?.choices?.[0]?.delta?.reasoning_content
              ?? (chunk?.type === 'content_block_delta' ? chunk?.delta?.thinking : undefined);
            if (typeof thought === 'string' && thought && onThought) onThought(thought);
            if (typeof piece === 'string' && piece) {
              full += piece;
              onDelta && onDelta(piece);
            }
          } catch { /* ignore a malformed frame */ }
        }
      }
    }
    return full.trim();
  } catch (error) {
    if (controller.signal.aborted) throw new Error(timedOut ? 'request timed out' : 'stopped');
    throw error;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', relay);
  }
}
