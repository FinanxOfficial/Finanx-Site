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
export function renderMarkdown(input) {
  let text = escapeHtml(input);
  const blocks = [];
  text = text.replace(/```([\s\S]*?)```/g, (_, code) => {
    blocks.push(`<pre class="md-code"><code>${code.trim()}</code></pre>`);
    return `\u0000${blocks.length - 1}\u0000`;
  });

  const lines = text.split('\n');
  const out = [];
  let list = null;

  const inline = (value) => value
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (match, label, href) => {
      const safe = safeHref(href);
      if (!safe) return match;
      const external = safe.startsWith('http');
      return `<a href="${safe}"${external ? ' target="_blank" rel="noopener noreferrer"' : ''}>${label}</a>`;
    })
    .replace(/\$([A-Z]{1,5})\b/g, '<a href="#/stock/$1" class="ticker-link">$$$1</a>');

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

export async function callZai({ key, model, messages, timeout = 45000, thinking = 'auto' }) {
  if (!key) throw new Error('missing key');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  const send = async (allowThinking) => {
    const payload = {
      model: (model || DEFAULT_MODEL).trim(),
      messages,
      temperature: 0.6,
      max_tokens: allowThinking ? 2600 : 1200,
      stream: false,
    };
    if (!allowThinking) payload.thinking = { type: 'disabled' };
    const res = await fetch(ZAI_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key.trim()}` },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (!res.ok) {
      let detail = `${res.status}`;
      try {
        const body = await res.json();
        detail = body?.error?.message || body?.message || detail;
      } catch { /* plain text body */ }
      throw new Error(detail);
    }
    const data = await res.json();
    const content = data?.choices?.[0]?.message?.content;
    return typeof content === 'string' ? content.trim() : '';
  };
  try {
    const wantsThinking = thinking !== 'off';
    const first = await send(wantsThinking);
    if (first) return first;
    /* The reasoning pass can consume the whole token budget, leaving no answer. */
    const second = await send(false);
    if (second) return second;
    throw new Error('empty reply');
  } catch (error) {
    if (controller.signal.aborted) throw new Error('request timed out');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
