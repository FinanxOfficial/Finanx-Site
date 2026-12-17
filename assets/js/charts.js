/**
 * Finanx charts — hand-built canvas renderer.
 * No chart library: keeps the bundle tiny and the frame budget on the GPU.
 */

const PALETTE = {
  grid: 'rgba(255,255,255,0.055)',
  axis: '#79838f',
  price: '#e9ebee',
  priceSoft: 'rgba(233,235,238,0.14)',
  forecast: '#f5b83d',
  cone: 'rgba(245, 184, 61, 0.13)',
  coneLine: 'rgba(245, 184, 61, 0.32)',
  up: '#43d39e',
  down: '#ff6b7e',
  vol: 'rgba(154, 163, 176, 0.28)',
  crosshair: 'rgba(255,255,255,0.28)',
  upVol: 'rgba(67,211,158,0.22)',
  downVol: 'rgba(255,107,126,0.22)',
  upBody: 'rgba(67,211,158,0.75)',
  downBody: 'rgba(255,107,126,0.75)',
  rule: 'rgba(255,255,255,0.12)',
  forecastText: 'rgba(245,184,61,0.75)',
  areaTop: 'rgba(233,235,238,0.13)',
  areaBottom: 'rgba(233,235,238,0)',
  gaugeTrack: 'rgba(255,255,255,0.07)',
};

/**
 * Re-read the palette from CSS custom properties. Called on boot and whenever
 * the colour theme changes so charts match the surrounding surface.
 */
export function refreshPalette() {
  const alpha = (name, fallback) => cssVar(name, fallback);
  PALETTE.grid = cssVar('--grid-line', PALETTE.grid);
  PALETTE.axis = cssVar('--text-faint', PALETTE.axis);
  PALETTE.price = cssVar('--text', PALETTE.price);
  PALETTE.priceSoft = cssVar('--border', PALETTE.priceSoft);
  PALETTE.forecast = cssVar('--primary', PALETTE.forecast);
  PALETTE.cone = cssVar('--primary-soft', PALETTE.cone);
  PALETTE.coneLine = cssVar('--primary-line', PALETTE.coneLine);
  PALETTE.up = cssVar('--up', PALETTE.up);
  PALETTE.down = cssVar('--down', PALETTE.down);
  PALETTE.vol = alpha('--vol-bar', PALETTE.vol);
  PALETTE.crosshair = alpha('--crosshair', PALETTE.crosshair);
  PALETTE.rule = alpha('--rule-line', PALETTE.rule);
  PALETTE.gaugeTrack = cssVar('--grid-line', PALETTE.gaugeTrack);
  const light = document.documentElement.getAttribute('data-theme') === 'light';
  PALETTE.upVol = light ? 'rgba(15,122,86,0.20)' : 'rgba(67,211,158,0.22)';
  PALETTE.downVol = light ? 'rgba(192,47,71,0.18)' : 'rgba(255,107,126,0.22)';
  PALETTE.upBody = light ? 'rgba(15,122,86,0.7)' : 'rgba(67,211,158,0.75)';
  PALETTE.downBody = light ? 'rgba(192,47,71,0.7)' : 'rgba(255,107,126,0.75)';
  PALETTE.forecastText = light ? 'rgba(168,106,6,0.85)' : 'rgba(245,184,61,0.75)';
  PALETTE.areaTop = light ? 'rgba(16,20,26,0.10)' : 'rgba(233,235,238,0.13)';
  PALETTE.areaBottom = light ? 'rgba(16,20,26,0)' : 'rgba(233,235,238,0)';
  return PALETTE;
}

const FONT = '11px "JetBrains Mono", ui-monospace, monospace';
const FONT_SM = '10px "JetBrains Mono", ui-monospace, monospace';

function cssVar(name, fallback) {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}

function fmtPrice(v) {
  if (!Number.isFinite(v)) return '';
  const abs = Math.abs(v);
  if (abs >= 10000) return v.toLocaleString('en-US', { maximumFractionDigits: 0 });
  if (abs >= 100) return v.toFixed(0);
  if (abs >= 10) return v.toFixed(1);
  return v.toFixed(2);
}

function fmtDate(iso) {
  if (!iso) return '';
  if (!/^\d{4}-\d{2}-\d{2}/.test(iso)) return String(iso);
  const d = new Date(iso.slice(0, 10) + 'T00:00:00');
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

export function createChart(container, config) {
  const canvas = document.createElement('canvas');
  canvas.className = 'chart-canvas';
  canvas.style.height = config.height + 'px';
  if (config.fill) { canvas.style.position = 'absolute'; canvas.style.inset = '0'; }
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', config.label || 'Price chart');
  container.innerHTML = '';
  container.appendChild(canvas);
  const ctx = canvas.getContext('2d');
  const state = {
    hover: -1,
    geo: null,
    raf: null,
    destroyed: false,
    progress: 1,
  };

  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

  function resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = container.clientWidth || 600;
    const h = config.fill ? (container.clientHeight || config.height) : config.height;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    canvas.style.width = '100%';
    if (config.fill) canvas.style.height = h + 'px';
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    state.w = w;
    state.h = h;
    draw();
  }

  function buildGeometry() {
    const { data, forecast } = config;
    const w = state.w;
    const h = state.h;
    const padL = 4;
    const padR = 52;
    const padT = 12;
    const volH = config.volume === false ? 0 : Math.min(46, h * 0.2);
    const padB = volH ? 18 : 16;
    const plotW = w - padL - padR;
    const plotH = h - padT - padB - volH;
    const n = data.close.length;
    const fN = forecast ? forecast.median.length - 1 : 0;
    const total = Math.max(1, n - 1 + fN);

    let lo = Infinity, hi = -Infinity;
    for (let i = 0; i < n; i++) {
      lo = Math.min(lo, data.low ? data.low[i] : data.close[i]);
      hi = Math.max(hi, data.high ? data.high[i] : data.close[i]);
    }
    if (forecast) {
      for (let i = 0; i < forecast.lo.length; i++) lo = Math.min(lo, forecast.lo[i]);
      for (let i = 0; i < forecast.hi.length; i++) hi = Math.max(hi, forecast.hi[i]);
    }
    if (config.overlays) {
      for (const o of config.overlays) {
        for (const v of o.values) {
          if (Number.isFinite(v)) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
        }
      }
    }
    const pad = (hi - lo) * 0.08 || hi * 0.02 || 1;
    lo -= pad; hi += pad;

    const x = (i) => padL + (i / total) * plotW;
    const y = (v) => padT + (1 - (v - lo) / (hi - lo)) * plotH;

    let maxVol = 0;
    for (const v of data.volume || []) maxVol = Math.max(maxVol, v);

    return { padL, padR, padT, padB, volH, plotW, plotH, n, fN, total, lo, hi, x: { fn: x, padL, plotW, total }, y: { fn: y }, maxVol, w, h };
  }

  function drawGrid(g) {
    const lines = 4;
    ctx.save();
    ctx.strokeStyle = PALETTE.grid;
    ctx.lineWidth = 1;
    ctx.font = FONT_SM;
    ctx.fillStyle = PALETTE.axis;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    for (let i = 0; i <= lines; i++) {
      const v = g.lo + ((g.hi - g.lo) * i) / lines;
      const yy = Math.round(g.y.fn(v)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(g.padL, yy);
      ctx.lineTo(g.w - g.padR + 6, yy);
      ctx.stroke();
      ctx.fillText(fmtPrice(v), g.w - g.padR + 10, yy);
    }
    // Date axis
    const { data } = config;
    const n = g.n;
    const marks = 4;
    ctx.textAlign = 'center';
    ctx.fillStyle = PALETTE.axis;
    for (let i = 0; i <= marks; i++) {
      const idx = Math.min(n - 1, Math.round((i / marks) * (n - 1)));
      const label = fmtDate(data.dates[idx]);
      const xx = g.x.fn(idx);
      ctx.fillText(label, Math.min(g.w - g.padR, Math.max(24, xx)), g.h - 4);
    }
    ctx.restore();
  }

  function drawVolume(g) {
    if (!g.volH || !config.data.volume) return;
    const base = g.h - 18;
    const top = base - g.volH;
    const barW = Math.max(1, (g.plotW / Math.max(1, g.n - 1)) * 0.62);
    ctx.save();
    for (let i = 0; i < g.n; i++) {
      const v = config.data.volume[i];
      const hh = g.maxVol ? (v / g.maxVol) * g.volH : 0;
      const up = config.data.close[i] >= (config.data.close[i - 1] || config.data.close[i]);
      ctx.fillStyle = up ? PALETTE.upVol : PALETTE.downVol;
      const xx = g.x.fn(i) - barW / 2;
      ctx.fillRect(xx, base - hh, barW, hh);
    }
    ctx.restore();
  }

  function drawCandles(g) {
    const { data } = config;
    const barW = Math.max(1.5, (g.plotW / Math.max(1, g.n - 1)) * 0.64);
    ctx.save();
    for (let i = 0; i < g.n; i++) {
      const o = data.open[i], c = data.close[i], h = data.high[i], l = data.low[i];
      const up = c >= o;
      ctx.strokeStyle = up ? PALETTE.up : PALETTE.down;
      ctx.fillStyle = up ? PALETTE.upBody : PALETTE.downBody;
      const xx = g.x.fn(i);
      ctx.beginPath();
      ctx.moveTo(xx, g.y.fn(h));
      ctx.lineTo(xx, g.y.fn(l));
      ctx.stroke();
      const yTop = g.y.fn(Math.max(o, c));
      const yBot = g.y.fn(Math.min(o, c));
      ctx.fillRect(xx - barW / 2, yTop, barW, Math.max(1, yBot - yTop));
    }
    ctx.restore();
  }

  function linePath(values, xFn, yFn, from = 0, to = values.length, offset = 0) {
    let started = false;
    for (let i = from; i < to; i++) {
      const v = values[i];
      if (!Number.isFinite(v)) continue;
      const px = xFn(i + offset), py = yFn(v);
      if (!started) { ctx.moveTo(px, py); started = true; }
      else ctx.lineTo(px, py);
    }
  }

  function drawForecast(g) {
    const { forecast } = config;
    if (!forecast) return;
    const offset = g.n - 1;
    const xAt = (k) => g.x.fn(offset + k);
    ctx.save();

    // Cone
    ctx.beginPath();
    for (let k = 0; k < forecast.hi.length; k++) {
      const px = xAt(k), py = g.y.fn(forecast.hi[k]);
      if (k === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
    }
    for (let k = forecast.lo.length - 1; k >= 0; k--) ctx.lineTo(xAt(k), g.y.fn(forecast.lo[k]));
    ctx.closePath();
    ctx.fillStyle = PALETTE.cone;
    ctx.fill();

    ctx.setLineDash([3, 3]);
    ctx.strokeStyle = PALETTE.coneLine;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let k = 0; k < forecast.hi.length; k++) {
      const px = xAt(k), py = g.y.fn(forecast.hi[k]);
      if (k === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
    }
    ctx.stroke();
    ctx.beginPath();
    for (let k = 0; k < forecast.lo.length; k++) {
      const px = xAt(k), py = g.y.fn(forecast.lo[k]);
      if (k === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
    }
    ctx.stroke();

    // Median
    ctx.setLineDash([5, 4]);
    ctx.strokeStyle = PALETTE.forecast;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    for (let k = 0; k < forecast.median.length; k++) {
      const px = xAt(k), py = g.y.fn(forecast.median[k]);
      if (k === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
    }
    ctx.stroke();
    ctx.setLineDash([]);

    // Divider + label
    const xd = xAt(0);
    ctx.strokeStyle = PALETTE.rule;
    ctx.setLineDash([2, 4]);
    ctx.beginPath();
    ctx.moveTo(xd, g.padT);
    ctx.lineTo(xd, g.h - g.padB - g.volH);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.font = FONT_SM;
    ctx.fillStyle = PALETTE.forecastText;
    ctx.textAlign = 'left';
    ctx.fillText('FORECAST', Math.min(xd + 6, g.w - g.padR - 58), g.padT + 10);
    ctx.restore();
  }

  function drawSeries(g) {
    const { data } = config;
    const clippedTo = Math.max(2, Math.round(g.n * state.progress));
    const yFn = g.y.fn;
    const xFn = g.x.fn;

    if (config.type === 'candle' && data.open) {
      drawCandles(g);
      return;
    }

    // Area
    ctx.save();
    const grad = ctx.createLinearGradient(0, g.padT, 0, g.padT + g.plotH);
    grad.addColorStop(0, PALETTE.areaTop);
    grad.addColorStop(1, PALETTE.areaBottom);
    ctx.beginPath();
    ctx.moveTo(xFn(0), g.padT + g.plotH);
    let started = false;
    for (let i = 0; i < clippedTo; i++) {
      const v = data.close[i];
      if (!Number.isFinite(v)) continue;
      if (!started) { ctx.lineTo(xFn(i), yFn(v)); started = true; }
      else ctx.lineTo(xFn(i), yFn(v));
    }
    ctx.lineTo(xFn(clippedTo - 1), g.padT + g.plotH);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();

    // Main line
    ctx.beginPath();
    linePath(data.close, xFn, yFn, 0, clippedTo);
    ctx.strokeStyle = PALETTE.price;
    ctx.lineWidth = 1.7;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.stroke();
    ctx.restore();

    // Overlays
    if (config.overlays) {
      for (const o of config.overlays) {
        ctx.save();
        ctx.beginPath();
        linePath(o.values, xFn, yFn, 0, clippedTo);
        ctx.strokeStyle = o.color;
        ctx.lineWidth = 1.2;
        ctx.globalAlpha = 0.85;
        if (o.dash) ctx.setLineDash(o.dash);
        ctx.stroke();
        ctx.restore();
      }
    }
  }

  function drawLastMarker(g) {
    const { data } = config;
    if (state.progress < 1) return;
    const last = data.close[g.n - 1];
    const yy = g.y.fn(last);
    const xx = g.x.fn(g.n - 1);
    ctx.save();
    ctx.beginPath();
    ctx.arc(xx, yy, 3, 0, Math.PI * 2);
    ctx.fillStyle = PALETTE.price;
    ctx.fill();
    ctx.restore();
  }

  function drawCrosshair(g) {
    if (state.hover < 0) return;
    const i = state.hover;
    const isForecast = i >= g.n;
    const px = g.x.fn(i);
    ctx.save();
    ctx.strokeStyle = PALETTE.crosshair;
    ctx.setLineDash([2, 3]);
    ctx.beginPath();
    ctx.moveTo(px, g.padT);
    ctx.lineTo(px, g.h - g.padB - g.volH);
    ctx.stroke();
    ctx.setLineDash([]);

    let value;
    if (isForecast && config.forecast) {
      const k = i - (g.n - 1);
      value = config.forecast.median[k];
      ctx.strokeStyle = PALETTE.forecast;
    } else {
      value = config.data.close[Math.min(i, g.n - 1)];
      ctx.strokeStyle = PALETTE.price;
    }
    if (Number.isFinite(value)) {
      const py = g.y.fn(value);
      ctx.beginPath();
      ctx.arc(px, py, 3.5, 0, Math.PI * 2);
      ctx.fillStyle = ctx.strokeStyle;
      ctx.fill();
      ctx.beginPath();
      ctx.moveTo(g.padL, py);
      ctx.lineTo(g.w - g.padR + 6, py);
      ctx.strokeStyle = PALETTE.rule;
      ctx.stroke();
    }
    ctx.restore();
  }

  function draw() {
    if (state.destroyed || !state.w) return;
    const g = buildGeometry();
    state.geo = g;
    ctx.clearRect(0, 0, state.w, state.h);
    drawGrid(g);
    drawVolume(g);
    drawSeries(g);
    drawForecast(g);
    drawLastMarker(g);
    drawCrosshair(g);
  }

  function animate() {
    if (reduceMotion) { state.progress = 1; draw(); return; }
    const start = performance.now();
    const duration = 620;
    const step = (now) => {
      if (state.destroyed) return;
      const t = Math.min(1, (now - start) / duration);
      state.progress = 1 - Math.pow(1 - t, 3);
      draw();
      if (t < 1) state.raf = requestAnimationFrame(step);
    };
    state.progress = 0;
    state.raf = requestAnimationFrame(step);
  }

  function onPointer(event) {
    const g = state.geo;
    if (!g) return;
    const rect = canvas.getBoundingClientRect();
    const px = event.clientX - rect.left;
    if (px < 0 || px > g.w) { clearHover(); return; }
    const ratio = (px - g.padL) / g.plotW;
    const idx = Math.round(ratio * g.total);
    const clamped = Math.max(0, Math.min(g.n + (config.forecast ? config.forecast.median.length - 1 : 0) - 1, idx));
    if (clamped !== state.hover) {
      state.hover = clamped;
      draw();
    }
    if (config.onHover) {
      const isForecast = clamped >= g.n;
      const payload = isForecast
        ? {
            forecast: true,
            step: clamped - (g.n - 1),
            median: config.forecast.median[clamped - (g.n - 1)],
            lo: config.forecast.lo[clamped - (g.n - 1)],
            hi: config.forecast.hi[clamped - (g.n - 1)],
          }
        : {
            forecast: false,
            index: clamped,
            date: config.data.dates[clamped],
            open: config.data.open ? config.data.open[clamped] : null,
            high: config.data.high ? config.data.high[clamped] : null,
            low: config.data.low ? config.data.low[clamped] : null,
            close: config.data.close[clamped],
            volume: config.data.volume ? config.data.volume[clamped] : null,
          };
      config.onHover(payload, event.clientX, event.clientY);
    }
  }

  function clearHover() {
    if (state.hover !== -1) {
      state.hover = -1;
      draw();
    }
    if (config.onLeave) config.onLeave();
  }

  canvas.addEventListener('pointermove', onPointer);
  canvas.addEventListener('pointerleave', clearHover);

  const ro = new ResizeObserver(() => resize());
  ro.observe(container);

  resize();
  animate();

  return {
    destroy() {
      state.destroyed = true;
      cancelAnimationFrame(state.raf);
      ro.disconnect();
      canvas.remove();
    },
    redraw: draw,
  };
}

/* ---------------------------------------------------------------- */
/* SVG sparkline                                                     */
/* ---------------------------------------------------------------- */

export function sparkline(values, { width = 88, height = 26, color, fill = true } = {}) {
  if (!values || values.length < 2) return '';
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  const step = width / (values.length - 1);
  const y = (v) => height - 2 - ((v - min) / span) * (height - 4);
  let d = '';
  values.forEach((v, i) => { d += `${i ? 'L' : 'M'}${(i * step).toFixed(1)} ${y(v).toFixed(1)} `; });
  const dir = values[values.length - 1] >= values[0] ? 'up' : 'down';
  const stroke = color || (dir === 'up' ? PALETTE.up : PALETTE.down);
  const id = 'sg' + Math.random().toString(36).slice(2, 8);
  const area = fill
    ? `<path d="${d}L${width} ${height} L0 ${height} Z" fill="url(#${id})" opacity=".5"/>
       <defs><linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1">
         <stop offset="0" stop-color="${stroke}" stop-opacity=".24"/>
         <stop offset="1" stop-color="${stroke}" stop-opacity="0"/>
       </linearGradient></defs>`
    : '';
  return `<svg viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" aria-hidden="true">${area}<path d="${d}" fill="none" stroke="${stroke}" stroke-width="1.4" stroke-linejoin="round" stroke-linecap="round"/></svg>`;
}

/* ---------------------------------------------------------------- */
/* Gauge (score dial)                                               */
/* ---------------------------------------------------------------- */

export function gaugeSvg(value, { size = 128, label = 'Score' } = {}) {
  const r = 52;
  const cx = 64, cy = 64;
  const circumference = 2 * Math.PI * r;
  const pct = Math.max(0, Math.min(100, value)) / 100;
  const color = value >= 58 ? PALETTE.up : value <= 42 ? PALETTE.down : PALETTE.forecast;
  return `<svg viewBox="0 0 128 128" aria-hidden="true">
    <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${PALETTE.gaugeTrack}" stroke-width="7"/>
    <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${color}" stroke-width="7"
      stroke-linecap="round" stroke-dasharray="${(circumference * pct).toFixed(2)} ${circumference.toFixed(2)}"
      style="transition: stroke-dasharray 800ms cubic-bezier(.16,1,.3,1)"/>
  </svg>`;
}

export { PALETTE };
