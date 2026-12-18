/* UI helpers: formatting, safe storage, animation, toasts. */

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

export function esc(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function fmtPrice(n, digits) {
  if (!Number.isFinite(n)) return '—';
  const d = digits ?? (Math.abs(n) >= 1000 ? 2 : 2);
  return n.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
}

export function fmtIndex(n) {
  if (!Number.isFinite(n)) return '—';
  return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function fmtPct(n, digits = 2) {
  if (!Number.isFinite(n)) return '—';
  const sign = n > 0 ? '+' : '';
  return `${sign}${n.toFixed(digits)}%`;
}

export function fmtSigned(n, digits = 2) {
  if (!Number.isFinite(n)) return '—';
  const sign = n > 0 ? '+' : '';
  return `${sign}${n.toFixed(digits)}`;
}

export function fmtCompact(n, currency = false) {
  if (!Number.isFinite(n) || n === 0) return '—';
  const abs = Math.abs(n);
  const sign = n < 0 ? '-' : '';
  const units = [
    [1e12, 'T'],
    [1e9, 'B'],
    [1e6, 'M'],
    [1e3, 'K'],
  ];
  for (const [div, suffix] of units) {
    if (abs >= div) {
      const v = abs / div;
      return `${sign}${currency ? '$' : ''}${v.toFixed(v >= 100 ? 0 : v >= 10 ? 1 : 2)}${suffix}`;
    }
  }
  return `${sign}${currency ? '$' : ''}${abs.toFixed(0)}`;
}

export function fmtNumber(n, digits = 0) {
  if (!Number.isFinite(n)) return '—';
  return n.toLocaleString('en-US', { maximumFractionDigits: digits, minimumFractionDigits: digits });
}

export function fmtDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso + (iso.length <= 10 ? 'T00:00:00' : ''));
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
}

export function timeAgo(iso) {
  if (!iso) return '—';
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return '—';
  const diff = Math.max(0, Date.now() - t);
  const min = Math.round(diff / 60000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min}m ago`;
  const hr = Math.round(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const days = Math.round(hr / 24);
  return `${days}d ago`;
}

export function dirOf(n) {
  if (!Number.isFinite(n) || Math.abs(n) < 0.005) return 'flat';
  return n > 0 ? 'up' : 'down';
}

export function pctClass(n) {
  const d = dirOf(n);
  return d === 'up' ? 'up' : d === 'down' ? 'down' : 'flat';
}

export function deltaEl(pct, extra = '') {
  const d = dirOf(pct);
  return `<span class="delta" data-dir="${d}">${fmtPct(pct)}${extra ? ` <span class="flat">${extra}</span>` : ''}</span>`;
}

export function signalLabel(key) {
  return {
    'strong-buy': 'Strong buy',
    buy: 'Buy',
    hold: 'Hold',
    sell: 'Sell',
    'strong-sell': 'Strong sell',
    scan: 'Scanning',
  }[key] || '—';
}

export function signalBadge(key) {
  return `<span class="signal-badge" data-signal="${esc(key)}">${signalLabel(key)}</span>`;
}

export function initials(name, symbol) {
  const clean = (name || symbol || '').replace(/[^A-Za-z ]/g, ' ').trim();
  if (!clean) return (symbol || '?').slice(0, 2).toUpperCase();
  const words = clean.split(/\s+/).filter(Boolean);
  if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase();
  return clean.slice(0, 2).toUpperCase();
}

/* Durable store for small preferences. Cookies work on a static host and
   fall back to memory when the page runs in a sandboxed frame. */
const memoryStore = new Map();
const COOKIE_DAYS = 365;

function readCookie(key) {
  try {
    const hit = document.cookie.split('; ').find((row) => row.startsWith(`${key}=`));
    if (!hit) return null;
    return JSON.parse(decodeURIComponent(hit.slice(key.length + 1)));
  } catch {
    return null;
  }
}

export const store = {
  get(key, fallback) {
    const stored = readCookie(key);
    if (stored !== null) return stored;
    return memoryStore.has(key) ? memoryStore.get(key) : fallback;
  },
  set(key, value) {
    memoryStore.set(key, value);
    try {
      const age = COOKIE_DAYS * 24 * 60 * 60;
      document.cookie = `${key}=${encodeURIComponent(JSON.stringify(value))}; path=/; max-age=${age}; SameSite=Lax`;
    } catch {
      /* memory only */
    }
  },

  /* Larger blobs — model state, cached forecasts — go to local storage when
     the browser allows it, and silently fall back to memory otherwise. */
  bigGet(key) {
    try {
      const raw = window.localStorage.getItem(key);
      if (raw) return JSON.parse(raw);
    } catch { /* blocked or quota */ }
    return bigStore.has(key) ? bigStore.get(key) : null;
  },
  bigSet(key, value) {
    bigStore.set(key, value);
    try {
      window.localStorage.setItem(key, JSON.stringify(value));
      return true;
    } catch {
      return false;
    }
  },
  bigRemove(key) {
    bigStore.delete(key);
    try { window.localStorage.removeItem(key); } catch { /* noop */ }
  },
};

const bigStore = new Map();

export function countUp(el, target, { duration = 620, format = (v) => v.toFixed(2), decimals = 2 } = {}) {
  if (!el) return;
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reduce || !Number.isFinite(target)) {
    el.textContent = format(target);
    return;
  }
  const start = performance.now();
  const from = 0;
  const step = (now) => {
    const t = Math.min(1, (now - start) / duration);
    const eased = 1 - Math.pow(1 - t, 3);
    el.textContent = format(from + (target - from) * eased);
    if (t < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

const TOAST_LIMIT = 2;

export function toast(message, tone = 'default', options = {}) {
  const stack = $('#toast-stack');
  if (!stack) return;
  const { action = '', onAction = null } = options || {};

  // Rapid actions used to pile messages up until they covered the screen.
  // Reuse a visible toast with the same wording and keep the stack short.
  const existing = [...stack.children].find((node) => node.dataset.msg === message);
  if (existing) {
    clearTimeout(Number(existing.dataset.timer));
    dismiss(existing, 1800);
    return;
  }

  while (stack.children.length >= TOAST_LIMIT) stack.firstElementChild.remove();

  const el = document.createElement('div');
  el.className = 'toast';
  el.dataset.msg = message;
  if (tone === 'up') el.style.borderColor = 'rgba(67,211,158,.4)';
  if (tone === 'down') el.style.borderColor = 'rgba(255,107,126,.4)';
  if (typeof onAction === 'function') {
    el.classList.add('is-actionable');
    el.tabIndex = 0;
    el.setAttribute('role', 'button');
    const copy = document.createElement('span');
    copy.className = 'toast-msg';
    copy.textContent = message;
    const link = document.createElement('span');
    link.className = 'toast-action';
    link.textContent = action || 'Open';
    el.append(copy, link);
    const run = () => {
      clearTimeout(Number(el.dataset.timer));
      el.remove();
      onAction();
    };
    el.addEventListener('click', run);
    el.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        run();
      }
    });
  } else {
    el.textContent = message;
  }
  stack.appendChild(el);
  dismiss(el, typeof onAction === 'function' ? 6500 : 2200);
}

function dismiss(el, delay) {
  const timer = setTimeout(() => {
    el.style.transition = 'opacity 300ms, transform 300ms';
    el.style.opacity = '0';
    el.style.transform = 'translateY(6px)';
    setTimeout(() => el.remove(), 320);
  }, delay);
  el.dataset.timer = String(timer);
}

export function marketSession(now = new Date()) {
  // US equities: 09:30–16:00 ET, Mon–Fri.
  const et = new Date(now.toLocaleString('en-US', { timeZone: 'America/New_York' }));
  const day = et.getDay();
  const mins = et.getHours() * 60 + et.getMinutes();
  const weekday = day >= 1 && day <= 5;
  if (weekday && mins >= 570 && mins < 960) return { open: true, label: 'Market open' };
  if (weekday && mins >= 240 && mins < 570) return { open: false, label: 'Pre-market' };
  if (weekday && mins >= 960 && mins < 1200) return { open: false, label: 'After hours' };
  return { open: false, label: 'Market closed' };
}

export const STAR_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4l2.5 5.3 5.5.7-4 4 1 5.5-5-2.8-5 2.8 1-5.5-4-4 5.5-.7z"/></svg>';
export const ARROW_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6"/></svg>';

export function debounce(fn, ms = 160) {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}
