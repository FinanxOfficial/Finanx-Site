/**
 * Keyed, in-place DOM patching.
 *
 * The background engine can emit a new forecast every few milliseconds, and a
 * market tape ticks continuously. Replacing whole subtrees on every tick makes
 * the page flicker, loses hover and focus, and restarts animations. Instead we
 * build the new markup off-document, then walk it against what is on screen and
 * change only the handful of text nodes and attributes that actually differ.
 *
 * Nodes are matched by, in order: `data-k`, `data-row`, `href`, then position
 * among same-tag siblings. That keeps cards and table rows stable while their
 * numbers change underneath.
 */

const KEY_ATTRS = ['data-k', 'data-row', 'href'];

function keyOf(node) {
  if (!node || node.nodeType !== 1) return null;
  for (const attr of KEY_ATTRS) {
    const value = node.getAttribute(attr);
    if (value) return `${node.nodeName}|${attr}:${value}`;
  }
  return null;
}

function sameShape(a, b) {
  return a.nodeType === b.nodeType && a.nodeName === b.nodeName;
}

function shouldTick(value) {
  const text = String(value).trim();
  if (!text) return false;
  return /^[-+]?\$?\d/.test(text) || /^[-+]?\d+(\.\d+)?%$/.test(text);
}

function numeric(text) {
  const value = Number(String(text).replace(/[^0-9.+-]/g, ''));
  return Number.isFinite(value) ? value : null;
}

function flash(node, previous, next) {
  const el = node.parentElement;
  if (!el || !el.isConnected) return;
  if (el.closest('.skel, .skeleton, [data-no-tick]')) return;
  const a = numeric(previous);
  const b = numeric(next);
  if (a === null || b === null || a === b) return;
  el.classList.remove('tick-up', 'tick-down');
  void el.offsetWidth; // restart the animation on rapid updates
  el.classList.add(b > a ? 'tick-up' : 'tick-down');
}

function patchNode(from, to, reorder = true) {
  if (from.nodeType === 3) {
    const next = to.nodeValue;
    if (from.nodeValue !== next) {
      const previous = from.nodeValue;
      const animate = shouldTick(next) && shouldTick(previous);
      from.nodeValue = next;
      if (animate) flash(from, previous, next);
    }
    return from;
  }
  if (from.nodeType !== 1) return from;

  const nextAttrs = to.attributes;
  for (let i = 0; i < nextAttrs.length; i++) {
    const { name, value } = nextAttrs[i];
    if (from.getAttribute(name) !== value) from.setAttribute(name, value);
  }
  const stale = [...from.attributes].map((a) => a.name).filter((name) => !to.hasAttribute(name));
  for (const name of stale) from.removeAttribute(name);

  patchChildren(from, to, reorder);
  return from;
}

function patchChildren(parent, nextParent, reorder = false) {
  const fromKids = [...parent.childNodes];
  const toKids = [...nextParent.childNodes];
  const keyed = new Map();
  for (const kid of fromKids) {
    const key = keyOf(kid);
    if (key && !keyed.has(key)) keyed.set(key, kid);
  }

  let cursor = 0;
  const used = new Set();
  const ordered = [];
  for (const to of toKids) {
    let match = null;
    const key = keyOf(to);
    if (key && keyed.has(key)) {
      const candidate = keyed.get(key);
      if (!used.has(candidate)) match = candidate;
    }
    if (!match) {
      for (let i = cursor; i < fromKids.length; i++) {
        const candidate = fromKids[i];
        if (used.has(candidate)) continue;
        if (!sameShape(candidate, to)) continue;
        if (keyOf(candidate) || keyOf(to)) continue;
        match = candidate;
        break;
      }
    }
    if (match) {
      used.add(match);
      patchNode(match, to, reorder);
      ordered.push(match);
      cursor = Math.max(cursor, fromKids.indexOf(match) + 1);
    } else {
      const fresh = document.importNode(to, true);
      parent.appendChild(fresh);
      ordered.push(fresh);
    }
  }

  // Remove anything the fresh markup no longer contains.
  for (const kid of fromKids) {
    if (!used.has(kid)) parent.removeChild(kid);
  }

  // Restore the intended order only when the caller allows it. Ranked lists
  // re-sort on a slow timer so the reader is not watching rows jump around.
  if (reorder) {
    ordered.forEach((node, index) => {
      const current = parent.childNodes[index];
      if (current !== node) parent.insertBefore(node, current || null);
    });
  }
}

/**
 * Patch `container` towards the markup in `html`.
 * Returns true when the content changed structurally enough to count as a
 * rebuild, false when the update was purely numeric.
 */
export function patch(container, html, { reorder = true } = {}) {
  if (!container) return false;
  // A plain div would drop <tr> and <td> fragments; a template keeps table
  // markup intact so the screener body can be patched row by row.
  const tpl = container.ownerDocument.createElement('template');
  tpl.innerHTML = html;
  const holder = tpl.content;
  const before = container.childElementCount;
  patchChildren(container, holder, reorder);
  return before !== container.childElementCount;
}

export default patch;
