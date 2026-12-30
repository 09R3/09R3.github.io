/* ── SCADA Dashboard ─────────────────────────────────────────────────────────
 * Depends on app.js globals: el(), api(), showToast(), setPanelNav(), escHtml(),
 * showScreen()
 * ──────────────────────────────────────────────────────────────────────────── */

// ── Module state ─────────────────────────────────────────────────────────────
let _scadaConfig     = null;
let _scadaCurrent    = {};
let _scadaView       = 'overview'; // 'overview' | 'trends' | 'runtime' | 'plant:pp1'
let _scadaES         = null;
let _scadaChart        = null;
let _scadaChartKey     = null;
let _scadaRuntimeChart = null;
let _scadaDetailTag  = null;   // selected tag in plant detail view
let _scadaDetailFlowGroup = null;  // plant group key when charting total flow
let _scadaDetailFlowSite  = null;  // restrict that flow chart to one side (id) or null
let _scadaDetailRange = '24h';
let _scadaDetailCustomStart = localStorage.getItem('scadaDetailCustomStart') || '';
let _scadaDetailCustomEnd   = localStorage.getItem('scadaDetailCustomEnd') || '';
let _scadaLastUpdate = 0;
let _scadaStatusTimer = null;

// Trends — multi-select tags, plant selection, range — all persisted
let _scadaTrendTags         = new Set(JSON.parse(localStorage.getItem('scadaTrendTags') || '[]'));
let _scadaTrendPlant        = localStorage.getItem('scadaTrendPlant') || '';
let _scadaTrendRange        = localStorage.getItem('scadaTrendRange') || '24h';
let _scadaTrendCustomStart  = localStorage.getItem('scadaTrendCustomStart') || '';
let _scadaTrendCustomEnd    = localStorage.getItem('scadaTrendCustomEnd') || '';

// Runtime — plant + range persisted
let _scadaRuntimePlant       = localStorage.getItem('scadaRuntimePlant') || '';
let _scadaRuntimeRange       = localStorage.getItem('scadaRuntimeRange') || '24h';
let _scadaRuntimeCustomStart = localStorage.getItem('scadaRuntimeCustomStart') || '';
let _scadaRuntimeCustomEnd   = localStorage.getItem('scadaRuntimeCustomEnd') || '';
let _scadaRuntimeSubTab      = localStorage.getItem('scadaRuntimeSubTab') || 'runtime';

// Overview charts — mini FBLvl trend per plant card
let _overviewRange       = localStorage.getItem('scadaOverviewRange') || '24h';
let _overviewCustomStart = localStorage.getItem('scadaOverviewCustomStart') || '';
let _overviewCustomEnd   = localStorage.getItem('scadaOverviewCustomEnd') || '';
let _overviewCharts  = new Map();   // groupKey → Chart instance
// Plant page Steps section: its range starts as the Overview's range each time
// a plant is opened, and can be changed there without touching the Overview.
let _stepsRange = '24h', _stepsCustomStart = '', _stepsCustomEnd = '';
let _stepsLoadGen = 0;
let _overviewLoadGen = 0;           // cancel stale loads on range change

function destroyOverviewCharts() {
  _overviewCharts.forEach(c => { try { c.destroy(); } catch { /* */ } });
  _overviewCharts.clear();
}

// ── Chart vendor (loaded once from /vendor, works offline) ───────────────────
const SCADA_VENDOR = [
  '/vendor/chart.umd.js',
  '/vendor/chartjs-adapter-date-fns.bundle.min.js',
];
const SCADA_COLORS = ['#38b6ff','#2ecc71','#f1c40f','#e67e22','#9b59b6','#e74c3c','#1abc9c','#fd79a8'];
const SCADA_STATUS_RE = /\.(Run|Fail|Enable)$/;

// Pump flow capacity in CFS, keyed by influxSite then pump letter.
const PUMP_CFS_TABLE = {
  'CVC_PP1A': {A:31,  B:70,  C:180, D:180, E:180, F:180, G:70,  H:31},
  'CVC_PP2A': {A:31,  B:70,  C:180, D:180, E:180, F:180, G:70,  H:31},
  'CVC_PP3A': {A:31,  B:70,  C:180, D:180, E:180, F:70,  G:31,  H:70,  J:31},
  'CVC_PP4A': {A:31,  B:70,  C:180, D:180, E:180, F:70,  G:31,  H:70,  J:31},
  'CVC_PP5A': {A:31,  B:70,  C:180, D:180, E:180, F:70,  G:31,  H:70,  J:31},
  'CVC_PP6A': {A:31,  B:70,  C:180, D:180, E:180, F:70,  G:70,  H:31},
  'CVC_PP7A': {A:31,  B:70,  C:70,  D:70,  E:70,  F:31},
  'CVC_PP1B': {A:200, B:200, C:200},
  'CVC_PP2B': {A:200, B:200, C:200},
  'CVC_PP3B': {A:200, B:200, C:200},
  'CVC_PP4B': {A:200, B:200, C:200},
  'CVC_PP5B': {A:200, B:200, C:200},
  'CVC_PP6B': {A:45,  B:200, C:200, D:90},
};

// Reverse-flow CFS per pump (A plants only) — used when a plant runs in reverse
// mode and a pump's siphon breaker is closed. Keyed by influxSite then letter.
const REVERSE_CFS_TABLE = {
  'CVC_PP1A': {A:25, B:56, C:140, D:140, E:140, F:140, G:55, H:25},
  'CVC_PP2A': {A:25, B:56, C:140, D:140, E:140, F:140, G:55, H:25},
  'CVC_PP3A': {A:25, B:56, C:140, D:140, E:140, F:55,  G:25, H:55, J:25},
  'CVC_PP4A': {A:25, B:56, C:140, D:140, E:140, F:55,  G:25, H:55, J:25},
  'CVC_PP5A': {A:25, B:56, C:140, D:140, E:140, F:55,  G:25, H:55, J:25},
  'CVC_PP6A': {A:25, B:56, C:140, D:140, E:140, F:55,  G:25, H:25},
  'CVC_PP7A': {A:25, B:56, C:56,  D:56,  E:56,  F:25},
};

// Pump motor HP per pump, keyed by influxSite then pump letter. This is a static
// label only (no calculations depend on it), hard-coded from the published chart.
// B-plant pumps use their actual letters (A/B/C/D); they display as K/L/M/N.
const PUMP_HP_TABLE = {
  'CVC_PP1A': {A:100, B:250, C:565, D:565, E:565, F:565, G:250, H:100},
  'CVC_PP2A': {A:100, B:250, C:565, D:565, E:565, F:565, G:250, H:100},
  'CVC_PP3A': {A:100, B:250, C:565, D:565, E:565, F:250, G:100, H:250, J:100},
  'CVC_PP4A': {A:100, B:250, C:565, D:565, E:565, F:250, G:100, H:250, J:100},
  'CVC_PP5A': {A:100, B:250, C:565, D:565, E:565, F:250, G:100, H:250, J:100},
  'CVC_PP6A': {A:100, B:250, C:565, D:565, E:565, F:250, G:250, H:100},
  'CVC_PP7A': {A:100, B:250, C:250, D:250, E:250, F:100},
  'CVC_PP1B': {A:800, B:800, C:800},
  'CVC_PP2B': {A:700, B:700, C:700},
  'CVC_PP3B': {A:700, B:700, C:700},
  'CVC_PP4B': {A:700, B:700, C:700},
  'CVC_PP5B': {A:700, B:700, C:700},
  'CVC_PP6B': {A:250, B:700, C:700, D:400},
};

let _scadaVendorLoaded = null;
function loadScadaVendor() {
  if (window.Chart) return Promise.resolve();
  if (_scadaVendorLoaded) return _scadaVendorLoaded;
  const one = src => new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src; s.onload = resolve;
    s.onerror = () => reject(new Error('Failed to load chart library'));
    document.head.appendChild(s);
  });
  _scadaVendorLoaded = SCADA_VENDOR.reduce((chain, src) => chain.then(() => one(src)), Promise.resolve());
  return _scadaVendorLoaded;
}

function scadaThemeColors() {
  const cs = getComputedStyle(document.documentElement);
  const v = (n, fb) => cs.getPropertyValue(n).trim() || fb;
  return {
    text:    v('--text',     '#dce8f2'),
    dim:     v('--text-dim', '#7d96aa'),
    grid:    v('--border',   '#1f3447'),
    surface: v('--surface',  '#18293a'),
  };
}

function scadaGradientFill(color) {
  return ctx => {
    const { ctx: cx, chartArea } = ctx.chart;
    if (!chartArea) return color + '20';
    const g = cx.createLinearGradient(0, chartArea.top, 0, chartArea.bottom);
    g.addColorStop(0, color + '40'); g.addColorStop(1, color + '00');
    return g;
  };
}

// Converts a datetime-local string (local time) to a UTC ISO string for the API.
function localDtToISO(dt) { return dt ? new Date(dt).toISOString() : ''; }

// Build the range query string — preset ('1h'…'30d') or custom { start, end }.
function scadaRangeQS(range) {
  if (typeof range === 'object')
    return `start=${encodeURIComponent(localDtToISO(range.start))}&end=${encodeURIComponent(localDtToISO(range.end))}`;
  return `range=${encodeURIComponent(range)}`;
}

// ── Drag-select statistics ────────────────────────────────────────────────────
// Drag horizontally across a chart to measure that span: high, low, the
// difference between them, standard deviation, mean and sample count.

// Shades the selected span. Selection is stored in value (time) space on the
// chart instance so it survives resizes and axis rescaling.
const scadaSelPlugin = {
  id: 'scadaSel',
  afterDatasetsDraw(chart) {
    const sel = chart.$scadaSel;
    if (!sel || sel.from == null || sel.to == null) return;
    const { ctx, chartArea, scales } = chart;
    let a = scales.x.getPixelForValue(Math.min(sel.from, sel.to));
    let b = scales.x.getPixelForValue(Math.max(sel.from, sel.to));
    a = Math.max(a, chartArea.left);
    b = Math.min(b, chartArea.right);
    if (b - a < 1) return;
    ctx.save();
    ctx.fillStyle = 'rgba(59,130,246,0.15)';
    ctx.fillRect(a, chartArea.top, b - a, chartArea.bottom - chartArea.top);
    ctx.strokeStyle = 'rgba(59,130,246,0.75)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(a, chartArea.top); ctx.lineTo(a, chartArea.bottom);
    ctx.moveTo(b, chartArea.top); ctx.lineTo(b, chartArea.bottom);
    ctx.stroke();
    ctx.restore();
  },
};

// Single pass so it stays cheap and avoids spreading large arrays into Math.min.
function scadaSelStats(dataset, lo, hi) {
  let n = 0, sum = 0, min = Infinity, max = -Infinity;
  const vals = [];
  for (const pt of dataset.data || []) {
    const t = pt?.x, v = pt?.y;
    if (t == null || v == null || !isFinite(v)) continue;
    if (t < lo || t > hi) continue;
    n++; sum += v; vals.push(v);
    if (v < min) min = v;
    if (v > max) max = v;
  }
  if (!n) return null;
  const mean = sum / n;
  let ss = 0;
  for (const v of vals) ss += (v - mean) ** 2;
  // Sample standard deviation (n-1); 0 when a single point is selected.
  const sd = n > 1 ? Math.sqrt(ss / (n - 1)) : 0;
  return { n, min, max, range: max - min, mean, sd };
}

// Pick a sensible precision from the magnitude of the values on screen.
function scadaSelFmt(v, extra = 0) {
  const a = Math.abs(v);
  const dp = a >= 1000 ? 0 : a >= 100 ? 1 : 2;
  return Number(v).toFixed(dp + extra);
}

// Seconds an on/off (stepped) series was on between lo and hi: each point's
// value holds until the next point. null when the series has no points there.
function scadaOnSeconds(dataset, lo, hi) {
  const pts = (dataset.data || []).filter(p => p?.x != null && p.y != null);
  let on = 0, any = false;
  for (let i = 0; i < pts.length - 1; i++) {
    const a = Math.max(pts[i].x, lo), b = Math.min(pts[i + 1].x, hi);
    if (b <= a) continue;
    any = true;
    if (pts[i].y >= 0.5) on += (b - a) / 1000;
  }
  return any ? on : null;
}
function scadaSelStatsEl(canvas) {
  const wrap = canvas.closest('.scada-chart-wrap') || canvas.parentElement;
  let box = wrap.nextElementSibling;
  if (!box || !box.classList.contains('scada-sel-stats')) {
    box = document.createElement('div');
    box.className = 'scada-sel-stats';
    wrap.after(box);
  }
  return box;
}

function renderScadaSelStats(canvas, chart) {
  const box = scadaSelStatsEl(canvas);
  // Track the chart's own visibility — the detail/trends wraps get hidden when
  // nothing is selected, and a stray stats panel below them looks broken.
  if (canvas.closest('.scada-chart-wrap')?.classList.contains('hidden')) {
    box.classList.add('hidden');
    return;
  }
  box.classList.remove('hidden');
  if (!chart) {
    box.innerHTML = '<div class="scada-sel-hint">Drag across the chart to measure a span.</div>';
    return;
  }

  // With no drag-selection, report on everything plotted; a selection narrows it.
  const sel = chart.$scadaSel;
  let lo, hi;
  if (sel) {
    lo = Math.min(sel.from, sel.to);
    hi = Math.max(sel.from, sel.to);
  } else {
    lo = Infinity; hi = -Infinity;
    chart.data.datasets.forEach(ds => (ds.data || []).forEach(pt => {
      if (pt?.x == null) return;
      if (pt.x < lo) lo = pt.x;
      if (pt.x > hi) hi = pt.x;
    }));
    if (!isFinite(lo)) { box.innerHTML = '<div class="scada-sel-hint">No data to summarise.</div>'; return; }
  }
  const rows = [], onRows = [];
  chart.data.datasets.forEach(ds => {
    if (ds.yAxisID === 'yStatus') {            // on/off band — report time on instead
      const on = scadaOnSeconds(ds, lo, hi);
      if (on == null) return;
      const pct = hi > lo ? Math.round(on * 1000 / (hi - lo) * 100) : 0;
      onRows.push(`<tr>
        <td><span class="scada-sel-swatch" style="background:${escHtml(String(ds.borderColor))}"></span>${escHtml(ds.label || '')}</td>
        <td class="report-num"><strong>${fmtStepTime(on)}</strong></td>
        <td class="report-num">${pct}%</td>
      </tr>`);
      return;
    }
    const s = scadaSelStats(ds, lo, hi);
    if (!s) return;
    rows.push(`<tr>
      <td><span class="scada-sel-swatch" style="background:${escHtml(String(ds.borderColor))}"></span>${escHtml(ds.label || '')}</td>
      <td class="report-num">${scadaSelFmt(s.max)}</td>
      <td class="report-num">${scadaSelFmt(s.min)}</td>
      <td class="report-num"><strong>${scadaSelFmt(s.range)}</strong></td>
      <td class="report-num">${scadaSelFmt(s.sd, 1)}</td>
      <td class="report-num">${scadaSelFmt(s.mean)}</td>
      <td class="report-num">${s.n}</td>
    </tr>`);
  });
  if (!rows.length && !onRows.length) { box.innerHTML = '<div class="scada-sel-hint">No data points in that span.</div>'; return; }

  const fmtT = ms => new Date(ms).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const mins = Math.round((hi - lo) / 60000);
  const span = mins >= 120 ? `${(mins / 60).toFixed(1)} h` : `${mins} min`;
  box.innerHTML = `
    <div class="scada-sel-head">
      <span>${sel ? '' : '<strong>Full range</strong> · '}${escHtml(fmtT(lo))} → ${escHtml(fmtT(hi))} <span class="scada-sel-span">(${span})</span></span>
      ${sel ? '<button class="btn btn-secondary btn-xs scada-sel-clear">Clear</button>'
            : '<span class="scada-sel-span">drag to measure a span</span>'}
    </div>
    ${rows.length ? `<div class="scada-sel-tablewrap"><table class="report-table scada-sel-table">
      <thead><tr><th>Series</th><th class="report-num">High</th><th class="report-num">Low</th>
        <th class="report-num">Diff</th><th class="report-num">Std Dev</th>
        <th class="report-num">Mean</th><th class="report-num">Pts</th></tr></thead>
      <tbody>${rows.join('')}</tbody></table></div>` : ''}
    ${onRows.length ? `<div class="scada-sel-tablewrap"><table class="report-table scada-sel-table">
      <thead><tr><th>On / Active</th><th class="report-num">Time</th><th class="report-num">Of span</th></tr></thead>
      <tbody>${onRows.join('')}</tbody></table></div>` : ''}`;
  // Clearing reverts to whole-chart stats rather than blanking the panel.
  box.querySelector('.scada-sel-clear')?.addEventListener('click', () => {
    chart.$scadaSel = null;
    chart.render();
    renderScadaSelStats(canvas, chart);
  });
}

// Wired once per canvas; the live chart is looked up each time because
// drawScadaChart replaces the Chart instance on every range/tag change.
function wireScadaChartSelect(canvas) {
  if (canvas.dataset.selWired) return;
  canvas.dataset.selWired = '1';
  let dragging = false, startVal = null, moved = false, startX = 0;
  const DRAG_PX = 4;   // ignore jitter so a tap still reads as a tap

  const valAt = (chart, clientX) => {
    const rect = canvas.getBoundingClientRect();
    const px = Math.min(Math.max(clientX - rect.left, chart.chartArea.left), chart.chartArea.right);
    return chart.scales.x.getValueForPixel(px);
  };
  const live = () => window.Chart?.getChart?.(canvas) || null;

  canvas.addEventListener('pointerdown', e => {
    const chart = live();
    if (!chart) return;
    const rect = canvas.getBoundingClientRect();
    const y = e.clientY - rect.top;
    if (y < chart.chartArea.top || y > chart.chartArea.bottom) return;
    dragging = true; moved = false; startX = e.clientX;
    startVal = valAt(chart, e.clientX);
    chart.$scadaSel = { from: startVal, to: startVal };
    // Suppress the hover tooltip while dragging so it doesn't chase the cursor.
    if (chart.options.plugins?.tooltip) chart.options.plugins.tooltip.enabled = false;
    try { canvas.setPointerCapture(e.pointerId); } catch { /* not fatal */ }
  });

  canvas.addEventListener('pointermove', e => {
    if (!dragging) return;
    const chart = live();
    if (!chart) return;
    // Vertical movement is ignored entirely — only the horizontal position
    // matters, so a wobbly finger doesn't disturb the span being selected.
    if (Math.abs(e.clientX - startX) >= DRAG_PX) moved = true;
    chart.$scadaSel = { from: startVal, to: valAt(chart, e.clientX) };
    chart.render();
  });

  const finish = () => {
    if (!dragging) return;
    dragging = false;
    const chart = live();
    if (!chart) return;
    if (chart.options.plugins?.tooltip) chart.options.plugins.tooltip.enabled = true;
    // A tap (no real drag) clears the selection, falling back to whole-chart stats.
    if (!moved) chart.$scadaSel = null;
    chart.render();
    renderScadaSelStats(canvas, chart);
  };
  canvas.addEventListener('pointerup', finish);
  canvas.addEventListener('pointercancel', finish);
}

// Draw one or more tags on canvas. Single-series gets gradient fill; multi gets legend.
// range: preset string OR { start, end } (datetime-local strings) for custom.
async function drawScadaChart(canvas, tagPaths, range) {
  if (!canvas || !tagPaths.length) {
    if (_scadaChart) { _scadaChart.destroy(); _scadaChart = null; }
    return;
  }
  const isCustom = typeof range === 'object';
  if (isCustom && (!range.start || !range.end)) return; // incomplete custom range
  const key = tagPaths.join('|') + '@' + (isCustom ? `${range.start}~${range.end}` : range);
  _scadaChartKey = key;
  try {
    await loadScadaVendor();
    const qs = scadaRangeQS(range);

    // Separate regular tag paths from synthetic computed-sum and step tags
    const regPaths = tagPaths.filter(p => !p.startsWith('~sum~') && !p.startsWith('~step~'));
    const sumTags  = tagPaths.filter(p =>  p.startsWith('~sum~'));
    const stepTags = tagPaths.filter(p =>  p.startsWith('~step~'));

    let series = {};
    if (regPaths.length === 1) {
      const arr = await api('GET', `/api/scada/history?tag=${encodeURIComponent(regPaths[0])}&${qs}`);
      series[regPaths[0]] = arr;
    } else if (regPaths.length > 1) {
      const r = await api('GET', `/api/scada/history?tags=${encodeURIComponent(regPaths.join(','))}&${qs}`);
      series = r.series || {};
    }

    // Fetch constituent paths for each sum tag and merge by timestamp
    for (const sumTag of sumTags) {
      const parsed = parseSumTag(sumTag);
      if (!parsed || !parsed.paths.length) continue;
      const r = await api('GET', `/api/scada/history?tags=${encodeURIComponent(parsed.paths.join(','))}&${qs}`);
      const s = r.series || {};
      const pts = new Map();
      parsed.paths.forEach(p => { (s[p] || []).forEach(([t, v]) => pts.set(t, (pts.get(t) || 0) + v)); });
      series[sumTag] = [...pts.entries()].sort((a, b) => a[0] < b[0] ? -1 : 1);
    }

    // Step tags: 1 while the plant's Skid.Seq equals that step, else 0. One
    // Seq history per plant serves all of its steps.
    if (stepTags.length) {
      const seqPaths = [...new Set(stepTags.map(t => parseStepTag(t)?.seqPath).filter(Boolean))];
      const r = await api('GET', `/api/scada/history?tags=${encodeURIComponent(seqPaths.join(','))}&${qs}`);
      const s = r.series || {};
      for (const t of stepTags) {
        const st = parseStepTag(t);
        if (st) series[t] = (s[st.seqPath] || []).map(([ts, v]) => [ts, Math.round(Number(v)) === st.n ? 1 : 0]);
      }
    }

    if (_scadaChartKey !== key) return; // selection changed while fetching

    const c = scadaThemeColors();
    const single = tagPaths.length === 1;
    const isStatusTag = p => SCADA_STATUS_RE.test(p) || p.startsWith('~step~');
    const anyStatus = tagPaths.some(isStatusTag);
    const allStatus = tagPaths.every(isStatusTag);
    const datasets = tagPaths.map((p, i) => {
      const color = SCADA_COLORS[i % SCADA_COLORS.length];
      const status = isStatusTag(p);
      if (status) {
        // On/off state: filled stepped band on a hidden 0–1 axis so it reads as a
        // solid bar while running (empty when off) and never distorts the level scale.
        return {
          label: scadaTagLabel(p),
          data: (series[p] || []).map(([t, v]) => ({ x: t, y: v >= 0.5 ? 1 : 0 })),
          yAxisID: 'yStatus',
          borderColor: color,
          backgroundColor: color + '33',
          borderWidth: 1, pointRadius: 0,
          stepped: true, fill: 'origin',
        };
      }
      return {
        label: scadaTagLabel(p),
        data: (series[p] || []).map(([t, v]) => ({ x: t, y: v })),
        borderColor: color,
        backgroundColor: single ? scadaGradientFill(color) : color + '22',
        borderWidth: 1.8, pointRadius: 0,
        tension: 0.25,
        fill: single,
      };
    });

    if (_scadaChart) { _scadaChart.destroy(); _scadaChart = null; }
    _scadaChart = new window.Chart(canvas.getContext('2d'), {
      type: 'line',
      plugins: [scadaSelPlugin],
      data: { datasets },
      options: {
        responsive: true, maintainAspectRatio: false, animation: false,
        interaction: { mode: 'nearest', axis: 'x', intersect: false },
        plugins: {
          legend: { display: !single, labels: { color: c.text, boxWidth: 14, usePointStyle: true } },
          tooltip: { backgroundColor: c.surface, titleColor: c.text, bodyColor: c.text, borderColor: c.grid, borderWidth: 1 },
        },
        scales: {
          x: { type: 'time', time: { tooltipFormat: 'MMM d, h:mm a' },
               ticks: { color: c.dim, maxTicksLimit: 8, autoSkip: true }, grid: { color: c.grid } },
          // Only on/off bands plotted → the value axis has nothing to show
          y: { display: !allStatus, ticks: { color: c.dim }, grid: { color: c.grid } },
          ...(anyStatus ? { yStatus: { display: false, min: 0, max: 1, position: 'right' } } : {}),
        },
      },
    });
    // New Chart instance ⇒ no selection; the panel starts on whole-chart stats.
    wireScadaChartSelect(canvas);
    renderScadaSelStats(canvas, _scadaChart);
  } catch (err) {
    showToast(err.message || 'Chart failed to load', 'error');
  }
}

// Total plant flow over time. There's no flow tag in Influx — flow is derived —
// so this replays the same calculation the live tile uses against the history of
// its inputs: pump Run states, siphon-breaker positions and the plant's
// forward/reverse mode, carried forward between samples.
async function drawScadaFlowChart(canvas, g, range, siteId = null) {
  const all = g.b ? [g.a, g.b] : [g.a];
  const sites = siteId ? all.filter(s => s.id === siteId) : all;
  if (!sites.length) return;
  const key = `~flow~${g.key}~${siteId || 'all'}@${typeof range === 'object' ? `${range.start}~${range.end}` : range}`;
  _scadaChartKey = key;
  try {
    await loadScadaVendor();
    const qs = scadaRangeQS(range);

    const tags = [];
    sites.forEach(site => site.pumps.forEach(p => {
      tags.push(scadaPumpPath(site, p, 'MTR.Cntrl.Run'),
                scadaPumpPath(site, p, 'SBVlv.Cntrl.O_Cmd'));
    }));
    // Only A-plants carry FRmode, and the two sides are independent: an A plant
    // can be reversing while its B plant pumps forward, so mode is per-site.
    const frTagOf = {};
    sites.forEach(site => {
      if (!/A$/.test(site.influxSite)) return;
      frTagOf[site.influxSite] = `${site.influxSite}.Skid.FRmode`;
      tags.push(frTagOf[site.influxSite]);
    });

    // The history endpoint accepts at most 8 tags per call.
    const series = {};
    for (let i = 0; i < tags.length; i += 8) {
      const chunk = tags.slice(i, i + 8);
      const r = await api('GET', `/api/scada/history?tags=${encodeURIComponent(chunk.join(','))}&${qs}`);
      Object.assign(series, r.series || {});
      if (_scadaChartKey !== key) return;   // user moved on mid-fetch
    }

    const maps = {}, times = new Set();
    tags.forEach(t => {
      const m = new Map();
      (series[t] || []).forEach(([ts, v]) => { m.set(ts, v); times.add(ts); });
      maps[t] = m;
    });
    const sorted = [...times].sort((a, b) => a - b);
    if (!sorted.length) {
      showToast('No flow history for this range', 'info');
      return;
    }

    const cur = {};
    const data = sorted.map(ts => {
      tags.forEach(t => { const v = maps[t].get(ts); if (v != null) cur[t] = v; });
      let flow = 0;
      sites.forEach(site => {
        const frTag = frTagOf[site.influxSite];
        const rev = frTag ? (cur[frTag] || 0) > 0.5 : false;
        const tbl = (rev ? REVERSE_CFS_TABLE : PUMP_CFS_TABLE)[site.influxSite] || {};
        site.pumps.forEach(p => {
          if (rev) {
            if ((cur[scadaPumpPath(site, p, 'SBVlv.Cntrl.O_Cmd')] || 0) > 0.5) flow -= tbl[p] || 0;
          } else if ((cur[scadaPumpPath(site, p, 'MTR.Cntrl.Run')] || 0) > 0.5) {
            flow += tbl[p] || 0;
          }
        });
      });
      return { x: ts, y: flow };
    });

    const c = scadaThemeColors();
    const color = SCADA_COLORS[0];
    if (_scadaChart) { _scadaChart.destroy(); _scadaChart = null; }
    _scadaChart = new window.Chart(canvas.getContext('2d'), {
      type: 'line',
      plugins: [scadaSelPlugin],
      data: { datasets: [{
        label: `${siteId ? shortSiteName(sites[0]) : g.name} Flow (cfs)`,
        data, borderColor: color, backgroundColor: scadaGradientFill(color),
        borderWidth: 1.8, pointRadius: 0, stepped: true, fill: true,
      }] },
      options: {
        responsive: true, maintainAspectRatio: false, animation: false,
        interaction: { mode: 'nearest', axis: 'x', intersect: false },
        plugins: {
          legend: { display: false },
          tooltip: { backgroundColor: c.surface, titleColor: c.text, bodyColor: c.text, borderColor: c.grid, borderWidth: 1 },
        },
        scales: {
          x: { type: 'time', time: { tooltipFormat: 'MMM d, h:mm a' },
               ticks: { color: c.dim, maxTicksLimit: 8, autoSkip: true }, grid: { color: c.grid } },
          y: { ticks: { color: c.dim }, grid: { color: c.grid } },
        },
      },
    });
    wireScadaChartSelect(canvas);
    renderScadaSelStats(canvas, _scadaChart);
  } catch (err) {
    showToast(err.message || 'Flow chart failed to load', 'error');
  }
}

// ── Entry point ───────────────────────────────────────────────────────────────
async function initScadaScreen() {
  _scadaView = 'overview';
  setPanelNav(el('screen-scada'), () => showScreen('dashboard'), 'SCADA Dashboard');
  if (!_scadaConfig) {
    el('scada-body').innerHTML = '<div class="placeholder-msg">Loading…</div>';
    try {
      _scadaConfig = await api('GET', '/api/scada/config');
    } catch (err) {
      el('scada-body').innerHTML =
        `<div class="placeholder-msg">SCADA source unavailable.<br><span style="font-size:.85rem">${escHtml(err.message || '')}</span></div>`;
      return;
    }
  }
  showScadaTab('overview');
  startScadaStream();
  startScadaAlarmPoll();   // keeps the Alarms tab badge current
}

// ── SSE stream ────────────────────────────────────────────────────────────────
function startScadaStream() {
  stopScadaStream();
  try { _scadaES = new EventSource('/api/scada/stream'); } catch { return; }
  _scadaES.addEventListener('current', e => {
    try { applyScadaCurrent(JSON.parse(e.data)); } catch { /* ignore */ }
  });
  _scadaES.addEventListener('sourceError', () => setScadaStatus(false));
  _scadaES.onerror = () => setScadaStatus(false);
  clearInterval(_scadaStatusTimer);
  _scadaStatusTimer = setInterval(refreshScadaStatusLabel, 1000);
}

function stopScadaStream() {
  if (_scadaES) { _scadaES.close(); _scadaES = null; }
  clearInterval(_scadaStatusTimer); _scadaStatusTimer = null;
  if (_scadaChart) { _scadaChart.destroy(); _scadaChart = null; _scadaChartKey = null; }
  _scadaDetailTag = null;
  stopScadaPower();
  stopScadaAlarmPoll();
}

function applyScadaCurrent(data) {
  Object.assign(_scadaCurrent, data);
  _scadaLastUpdate = Date.now();
  setScadaStatus(true);
  if (_scadaView === 'overview') patchScadaOverview();
  else if (_scadaView.startsWith('plant:')) patchScadaPlantDetail();
  else if (_scadaView === 'alarms') patchScadaAlarms();
  // trends / runtime: historical data — leave charts alone
}

function setScadaStatus(online) {
  const bar = el('scada-status-bar');
  if (!bar) return;
  bar.classList.toggle('hidden', online);
  if (!online) refreshScadaStatusLabel();
}

function refreshScadaStatusLabel() {
  const bar = el('scada-status-bar');
  if (!bar || bar.classList.contains('hidden')) return;
  const ago = _scadaLastUpdate ? Math.round((Date.now() - _scadaLastUpdate) / 1000) : null;
  bar.textContent = ago == null ? 'Offline — no data received yet' : `Offline — last update ${ago}s ago`;
}

// ── Tag / value helpers ───────────────────────────────────────────────────────
function scadaSensorPath(site, sensor) { return `${site.influxSite}.${sensor}.SCL.PV`; }
function scadaPumpPath(site, letter, suffix) { return `${site.influxSite}.${letter}.${suffix}`; }
function scadaVal(path) { const o = _scadaCurrent[path]; return o ? o.v : null; }
function pumpLabel(site, letter) { return (site.pumpLabels && site.pumpLabels[letter]) || letter; }
function isOn(v) { return v != null && v >= 0.5; }

function fmtSensor(sensor, v) {
  if (v == null) return '—';
  const kind = _scadaConfig.sensorMeta?.[sensor]?.kind;
  if (kind === 'temp') return Math.round(v).toString();
  return Number(v).toFixed(2);
}

// Returns inline color style when a temperature reading is critically high.
function tempColorStyle(sensor, v) {
  return sensor === 'InTmp' && v != null && v > 85 ? '#ef4444' : '';
}

// Decodes a synthetic computed-sum tag: '~sum~Label~unit~path1,path2,...'
function parseSumTag(tag) {
  if (!tag.startsWith('~sum~')) return null;
  const parts = tag.slice(5).split('~'); // ['Label', 'unit', 'path1,path2']
  return { label: parts[0], unit: parts[1] || '', paths: (parts[2] || '').split(',').filter(Boolean) };
}

// Synthetic step tag "~step~CVC_PP7A~3": step 3 active (Skid.Seq == 3) at PP 7A.
const scadaStepTag = (site, n) => `~step~${site.influxSite}~${n}`;
function parseStepTag(tag) {
  const m = /^~step~([A-Za-z0-9_]+)~([1-9])$/.exec(tag);
  return m ? { site: m[1], n: Number(m[2]), seqPath: `${m[1]}.Skid.Seq` } : null;
}

// Skid-level status helpers (A plants expose these tags).
function siteReverseMode(site) { return isOn(scadaVal(`${site.influxSite}.Skid.FRmode`)); }
function siteOverridesDisabled(site) { return isOn(scadaVal(`${site.influxSite}.Skid.DSDis`)); }
// Siphon breaker O_Cmd: true = closed.
function siphonClosed(site, p) { return isOn(scadaVal(scadaPumpPath(site, p, 'SBVlv.Cntrl.O_Cmd'))); }

// Rated flow for one pump: the forward chart value normally, or the reverse
// chart value while the plant is in reverse mode. Returns the markup so the
// card and its live patch stay in sync.
function pumpRatedCfs(site, p) {
  const rev = siteReverseMode(site);
  const val = rev
    ? (REVERSE_CFS_TABLE[site.influxSite] || {})[p]
    : (PUMP_CFS_TABLE[site.influxSite] || {})[p];
  if (val == null) return { html: '' };
  return { html: `CFS <strong>${val}</strong>${rev ? ' <span class="scada-cfs-rev">rev</span>' : ''}` };
}

// Plant-group flow total (used for the live overview flow line). In reverse mode
// (FRmode true) a plant's flow is the reverse-chart CFS of every pump whose siphon
// breaker is closed, shown NEGATIVE since water moves the opposite direction;
// otherwise it's the forward CFS of every running pump.
function siteFlow(site) {
  let total = 0;
  if (siteReverseMode(site)) {
    const rev = REVERSE_CFS_TABLE[site.influxSite] || {};
    site.pumps.forEach(p => { if (siphonClosed(site, p)) total -= rev[p] || 0; });
  } else {
    const cfs = PUMP_CFS_TABLE[site.influxSite] || {};
    site.pumps.forEach(p => {
      if (isOn(scadaVal(scadaPumpPath(site, p, 'MTR.Cntrl.Run')))) total += cfs[p] || 0;
    });
  }
  return total;
}

function plantGroupFlow(g) {
  return (g.b ? [g.a, g.b] : [g.a]).reduce((sum, site) => sum + siteFlow(site), 0);
}

// Plants whose A and B sides discharge to different places, so a combined total
// would be meaningless — report each side separately instead.
const SCADA_SPLIT_FLOW = new Set(['pp6']);

// One entry per flow figure a plant should show: either a single combined total
// or one per side. siteId is null for the combined case.
function groupFlows(g) {
  if (g.b && SCADA_SPLIT_FLOW.has(g.key)) {
    return [
      { label: shortSiteName(g.a), value: siteFlow(g.a), siteId: g.a.id },
      { label: shortSiteName(g.b), value: siteFlow(g.b), siteId: g.b.id },
    ];
  }
  return [{ label: 'Flow', value: plantGroupFlow(g), siteId: null }];
}

function flowLinesHtml(g) {
  return groupFlows(g).map(f =>
    `<div>${escHtml(f.label)}&nbsp;=&nbsp;<strong>${f.value} cfs</strong></div>`).join('');
}

// One clickable total per flow figure on the plant detail screen.
function detailFlowBtnsHtml(g) {
  return groupFlows(g).map(f =>
    `<button type="button" class="scada-flow-total" data-flow-site="${escHtml(f.siteId || '')}"
      title="Show flow over time">${escHtml(f.label)} <strong>${f.value}</strong> cfs ${icon('history', 13)}</button>`
  ).join('');
}

// "CVC PP 1A" → "PP 1A"
function shortSiteName(site) { return site.name.replace('CVC ', ''); }

function scadaSiteByInflux(influx) { return _scadaConfig.sites.find(s => s.influxSite === influx); }

// Human-readable label for any tag path (including synthetic ~sum~ tags).
function scadaTagLabel(path) {
  if (path.startsWith('~step~')) {
    const st = parseStepTag(path);
    const site = st ? scadaSiteByInflux(st.site) : null;
    return st ? `${site ? shortSiteName(site) : st.site} · Step ${st.n}` : path;
  }
  if (path.startsWith('~sum~')) {
    const parsed = parseSumTag(path);
    if (!parsed) return path;
    const firstSite = parsed.paths[0] ? scadaSiteByInflux(parsed.paths[0].split('.')[0]) : null;
    const sn = firstSite ? shortSiteName(firstSite) : '';
    return sn ? `${sn} · ${parsed.label}` : parsed.label;
  }
  const parts = path.split('.');
  const site = scadaSiteByInflux(parts[0]);
  const sn = site ? shortSiteName(site) : parts[0];
  if (parts.length === 4 && parts[2] === 'SCL' && parts[3] === 'PV') {
    return `${sn} · ${_scadaConfig.sensorMeta?.[parts[1]]?.label || parts[1]}`;
  }
  // Pump labels carry their HP for clarity, e.g. "PP 6A · Pump A Run (100hp)".
  if (parts[2] === 'MTR' && (parts[3] === 'Spd' || (parts[3] === 'Cntrl' && parts[4] === 'Run'))) {
    const hp = site ? (PUMP_HP_TABLE[site.influxSite] || {})[parts[1]] : null;
    const suffix = hp != null ? ` (${hp}hp)` : '';
    const kind = parts[3] === 'Spd' ? 'RPM' : 'Run';
    return `${sn} · Pump ${site ? pumpLabel(site, parts[1]) : parts[1]} ${kind}${suffix}`;
  }
  return path;
}

// ── Plant groups (pair A + B plants) ─────────────────────────────────────────
function scadaPlantGroups() {
  const sites = _scadaConfig.sites;
  const groups = [], seen = new Set();
  for (const site of sites) {
    if (seen.has(site.id)) continue;
    const ma = site.id.match(/^(pp(\d+))a$/);
    if (ma) {
      const bSite = sites.find(s => s.id === ma[1] + 'b');
      groups.push({ key: ma[1], num: ma[2], name: `Pumping Plant ${ma[2]}`, a: site, b: bSite || null });
      seen.add(site.id);
      if (bSite) seen.add(bSite.id);
    } else if (!seen.has(site.id)) {
      groups.push({ key: site.id, num: site.id, name: site.name, a: site, b: null });
      seen.add(site.id);
    }
  }
  return groups;
}

// ── Tabs ─────────────────────────────────────────────────────────────────────
function scadaTabsHtml(active) {
  const tabs = [['overview','Overview'],['trends','Trends'],['runtime','Runtime']];
  if (_scadaConfig?.power) tabs.push(['power','Power']);
  tabs.push(['alarms','Alarms']);
  return `<div class="scada-tabs">${tabs.map(([k,l]) =>
    `<button class="scada-tab${active===k?' active':''}" data-scada-tab="${k}">${l}${k === 'alarms' && scadaAlarmUnacked()
      ? `<span class="scada-tab-badge">${scadaAlarmUnacked() > 99 ? '99+' : scadaAlarmUnacked()}</span>` : ''}</button>`
  ).join('')}</div>`;
}

function wireScadaTabs() {
  el('scada-body').querySelectorAll('[data-scada-tab]').forEach(b =>
    b.addEventListener('click', () => showScadaTab(b.dataset.scadaTab)));
}

function showScadaTab(tab) {
  setPanelNav(el('screen-scada'), () => showScreen('dashboard'), 'SCADA Dashboard');
  if (_scadaChart) { _scadaChart.destroy(); _scadaChart = null; _scadaChartKey = null; }
  _scadaDetailTag = null;
  destroyOverviewCharts();
  stopScadaPower(); // tear down power timer + charts when leaving Power tab
  if (tab === 'trends') renderScadaTrends();
  else if (tab === 'runtime') renderScadaRuntime();
  else if (tab === 'power') renderScadaPower();
  else if (tab === 'alarms') renderScadaAlarms();
  else renderScadaOverview();
}

// ── Overview (paired plant cards) ─────────────────────────────────────────────
function renderScadaOverview() {
  _scadaView = 'overview';
  destroyOverviewCharts();
  const groups = scadaPlantGroups();
  const cards = groups.map(g => {
    const sides = g.b
      ? `${compactSideHtml(g.a)}<div style="width:1px;background:var(--border);margin:0 4px;flex-shrink:0"></div>${compactSideHtml(g.b)}`
      : compactSideHtml(g.a);
    const revMode = siteReverseMode(g.a);
    return `<div class="scada-plant-card" style="display:flex;align-items:stretch;padding:0;overflow:hidden" data-plant="${g.key}">
      <div style="flex:1;min-width:0;padding:8px 10px">
        <div class="scada-plant-title" style="margin-bottom:4px">${escHtml(g.name)}${dwrTitleHtml(g)}</div>
        <div data-ov-revmode="${escHtml(g.a.influxSite)}" style="font-size:0.72rem;font-weight:700;color:#ef4444;margin-bottom:3px${revMode ? '' : ';display:none'}">(Reverse Mode)</div>
        <div style="display:flex;gap:0;align-items:flex-start">${sides}${bldgTempColHtml(g)}</div>
        <div style="font-size:0.7rem;color:var(--text-dim);margin-top:3px" data-ov-flow="${escHtml(g.key)}">${flowLinesHtml(g)}</div>
        ${stepLineHtml(g)}
      </div>
      <div style="flex:0 0 38%;border-left:1px solid var(--border);position:relative;min-height:88px">
        <canvas data-ov-plant="${g.key}" style="position:absolute;inset:0;width:100%;height:100%"></canvas>
      </div>
    </div>`;
  }).join('');

  el('scada-body').innerHTML = scadaTabsHtml('overview') + `
    <div class="seg-group" id="scada-ov-range" style="margin-bottom:8px">${scadaRangeBtnsHtml(_overviewRange)}</div>
    ${scadaCustomRangeHtml(_overviewCustomStart, _overviewCustomEnd, 'scada-ov', _overviewRange !== 'custom')}
    <div class="scada-overview-grid">${cards}</div>`;

  wireScadaTabs();

  el('scada-ov-range').querySelectorAll('.seg-btn').forEach(b =>
    b.addEventListener('click', () => {
      el('scada-ov-range').querySelectorAll('.seg-btn').forEach(x => x.classList.remove('active'));
      b.classList.add('active');
      _overviewRange = b.dataset.range;
      localStorage.setItem('scadaOverviewRange', _overviewRange);
      el('scada-ov-custom').classList.toggle('hidden', _overviewRange !== 'custom');
      if (_overviewRange !== 'custom') loadOverviewCharts();
    }));

  el('scada-ov-apply').addEventListener('click', () => {
    _overviewCustomStart = el('scada-ov-from').value;
    _overviewCustomEnd   = el('scada-ov-to').value;
    localStorage.setItem('scadaOverviewCustomStart', _overviewCustomStart);
    localStorage.setItem('scadaOverviewCustomEnd',   _overviewCustomEnd);
    loadOverviewCharts();
  });

  el('scada-body').querySelectorAll('[data-plant]').forEach(c =>
    c.addEventListener('click', () => openScadaPlant(c.dataset.plant)));

  loadOverviewCharts();
}

// Title suffix showing live DWR total flow, for plants that define a computed flow sum.
function dwrTitleHtml(g) {
  const sites = g.b ? [g.a, g.b] : [g.a];
  const site = sites.find(s => (s.computedSensors || []).some(c => c.kind === 'flow' || /flow|dwr/i.test(c.label)));
  if (!site) return '';
  const comp  = site.computedSensors.find(c => c.kind === 'flow' || /flow|dwr/i.test(c.label));
  const paths = comp.sum.map(s => scadaSensorPath(site, s));
  const vals  = paths.map(scadaVal);
  const total = vals.every(v => v != null) ? vals.reduce((a, b) => a + b, 0) : null;
  return ` <span style="font-weight:500;font-size:0.8rem;color:var(--accent)"
    data-ov-dwr="${escHtml(paths.join(','))}" data-ov-dwr-unit="${escHtml(comp.unit || '')}">— DWR ${total == null ? '—' : total.toFixed(1)} ${escHtml(comp.unit || '')}</span>`;
}

// ── Flow steps (A plants) ─────────────────────────────────────────────────────
// Skid.Seq is the active flow step (0 = none, 1–5); step n's flow is Skid.Flw(n+1).
const SCADA_STEPS = [1, 2, 3, 4, 5];
const scadaStepSeqPath  = site => `${site.influxSite}.Skid.Seq`;
const scadaStepFlowPath = (site, n) => `${site.influxSite}.Skid.Flw${n + 1}`;
const scadaHasSteps     = site => /A$/.test(site.influxSite);
function scadaStepNow(site) {
  const v = scadaVal(scadaStepSeqPath(site));
  return v == null || isNaN(Number(v)) ? null : Math.round(Number(v));
}
// "Current Step: 3" under the overview card's flow line
function stepLineHtml(g) {
  if (!scadaHasSteps(g.a)) return '';
  const n = scadaStepNow(g.a);
  return `<div style="font-size:0.7rem;color:var(--text-dim)">Current Step:&nbsp;<strong data-ov-step="${escHtml(g.a.influxSite)}">${n == null ? '—' : n}</strong></div>`;
}
function fmtStepFlow(v) {
  return v == null || isNaN(Number(v)) ? '—' : Number(v).toLocaleString('en-US', { maximumFractionDigits: 1 });
}
// 2h 05m / 45m / 0m
function fmtStepTime(sec) {
  const mins = Math.round((sec || 0) / 60);
  const h = Math.floor(mins / 60), m = mins % 60;
  return h ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m`;
}

// Building-temp column (right side of the readings block) — one row per site in the group.
function bldgTempColHtml(g) {
  const sites = g.b ? [g.a, g.b] : [g.a];
  const rows = sites.map(s => {
    const path  = scadaSensorPath(s, 'InTmp');
    const tag   = shortSiteName(s).replace('PP ', '');
    const v     = scadaVal(path);
    const color = tempColorStyle('InTmp', v);
    const style = color ? ` style="color:${color}"` : '';
    return `<div>${escHtml(tag)}&nbsp;<strong data-scada-sensor="InTmp" data-scada-tag="${path}"${style}>${fmtSensor('InTmp', v)}</strong>°</div>`;
  }).join('');
  const dsDis = siteOverridesDisabled(g.a);
  // text-align:right keeps the temp rows on a fixed right edge so the wider
  // "Overrides Disabled" text below doesn't shift them.
  return `<div style="flex:0 0 auto;padding-left:10px;font-size:0.73rem;line-height:1.55;color:var(--text-dim);text-align:right">
    <div style="font-size:0.62rem;text-transform:uppercase;letter-spacing:.04em;opacity:.8">Bldg °F</div>
    ${rows}
    <div data-ov-dsdis="${escHtml(g.a.influxSite)}" style="font-size:0.66rem;font-weight:700;color:#ef4444;margin-top:2px${dsDis ? '' : ';display:none'}">Overrides Disabled</div>
  </div>`;
}

function compactSideHtml(site) {
  const total = site.pumps.length;
  let running = 0, faulted = 0;
  site.pumps.forEach(p => {
    if (isOn(scadaVal(scadaPumpPath(site, p, 'MTR.Cntrl.Run')))) running++;
    if (isOn(scadaVal(scadaPumpPath(site, p, 'MTR.Cntrl.Fail')))) faulted++;
  });
  const dot = faulted ? 'alarm' : (running ? 'ok' : 'idle');
  const fbPath = scadaSensorPath(site, 'FBLvl');
  const trPath = scadaSensorPath(site, 'TRLvl');
  const abPath = scadaSensorPath(site, 'ABLvl');
  return `<div style="flex:1;min-width:0" data-ov-site="${escHtml(site.influxSite)}">
    <div style="display:flex;align-items:center;gap:3px;margin-bottom:3px">
      <span class="scada-dot scada-dot-${dot}"></span>
      <span style="font-size:0.78rem;font-weight:700;white-space:nowrap">${escHtml(shortSiteName(site))}</span>
      <span class="scada-pump-count" style="font-size:0.7rem;color:var(--text-dim)">${running}/${total}</span>
    </div>
    <div style="font-size:0.73rem;line-height:1.55;color:var(--text-dim)">
      <div>FB&nbsp;<strong data-scada-sensor="FBLvl" data-scada-tag="${fbPath}">${fmtSensor('FBLvl', scadaVal(fbPath))}</strong></div>
      <div>TR&nbsp;<strong data-scada-sensor="TRLvl" data-scada-tag="${trPath}">${fmtSensor('TRLvl', scadaVal(trPath))}</strong></div>
      <div>AB&nbsp;<strong data-scada-sensor="ABLvl" data-scada-tag="${abPath}">${fmtSensor('ABLvl', scadaVal(abPath))}</strong></div>
      ${overviewRowsHtml(site)}
    </div>
  </div>`;
}

// Extra named readings a site adds to its Overview card, from "overviewRows" in
// scada-config.json — e.g. PP 7A's Downstream Level shown as CAWELO. They carry
// data-scada-sensor/-tag, so patchScadaOverview() keeps them live like FB/TR/AB.
function overviewRowsHtml(site) {
  return (site.overviewRows || []).map(r => {
    const path = scadaSensorPath(site, r.sensor);
    return `<div>${escHtml(r.label)}&nbsp;<strong data-scada-sensor="${escHtml(r.sensor)}" data-scada-tag="${escHtml(path)}">${fmtSensor(r.sensor, scadaVal(path))}</strong></div>`;
  }).join('');
}

function patchScadaOverview() {
  const body = el('scada-body');
  body.querySelectorAll('[data-scada-sensor]').forEach(elm => {
    const sensor = elm.dataset.scadaSensor;
    const v = scadaVal(elm.dataset.scadaTag);
    elm.textContent = fmtSensor(sensor, v);
    const color = tempColorStyle(sensor, v);
    elm.style.color = color || '';
  });
  body.querySelectorAll('[data-ov-site]').forEach(div => {
    const site = _scadaConfig?.sites.find(s => s.influxSite === div.dataset.ovSite);
    if (!site) return;
    let running = 0, faulted = 0;
    site.pumps.forEach(p => {
      if (isOn(scadaVal(scadaPumpPath(site, p, 'MTR.Cntrl.Run')))) running++;
      if (isOn(scadaVal(scadaPumpPath(site, p, 'MTR.Cntrl.Fail')))) faulted++;
    });
    const dot = faulted ? 'alarm' : (running ? 'ok' : 'idle');
    const dotEl = div.querySelector('.scada-dot');
    const cntEl = div.querySelector('.scada-pump-count');
    if (dotEl) dotEl.className = `scada-dot scada-dot-${dot}`;
    if (cntEl) cntEl.textContent = `${running}/${site.pumps.length}`;
  });
  body.querySelectorAll('[data-ov-dwr]').forEach(elm => {
    const vals = elm.dataset.ovDwr.split(',').map(p => scadaVal(p));
    const total = vals.every(v => v != null) ? vals.reduce((a, b) => a + b, 0) : null;
    elm.textContent = `— DWR ${total == null ? '—' : total.toFixed(1)} ${elm.dataset.ovDwrUnit || ''}`;
  });
  const flowGroups = scadaPlantGroups();  // built once per tick, not per card
  body.querySelectorAll('[data-ov-flow]').forEach(elm => {
    const g = flowGroups.find(x => x.key === elm.dataset.ovFlow);
    if (g) elm.innerHTML = flowLinesHtml(g);
  });
  body.querySelectorAll('[data-ov-step]').forEach(elm => {
    const site = scadaSiteByInflux(elm.dataset.ovStep);
    const n = site ? scadaStepNow(site) : null;
    elm.textContent = n == null ? '—' : n;
  });
  body.querySelectorAll('[data-ov-revmode]').forEach(elm => {
    const site = _scadaConfig?.sites.find(s => s.influxSite === elm.dataset.ovRevmode);
    elm.style.display = site && siteReverseMode(site) ? '' : 'none';
  });
  body.querySelectorAll('[data-ov-dsdis]').forEach(elm => {
    const site = _scadaConfig?.sites.find(s => s.influxSite === elm.dataset.ovDsdis);
    elm.style.display = site && siteOverridesDisabled(site) ? '' : 'none';
  });
}

async function loadOverviewCharts() {
  const gen = ++_overviewLoadGen;
  try { await loadScadaVendor(); } catch { return; }
  if (gen !== _overviewLoadGen) return;

  const groups = scadaPlantGroups();
  const custom = _overviewRange === 'custom';
  if (custom && (!_overviewCustomStart || !_overviewCustomEnd)) return; // wait for Apply
  const qs = custom
    ? `start=${encodeURIComponent(localDtToISO(_overviewCustomStart))}&end=${encodeURIComponent(localDtToISO(_overviewCustomEnd))}`
    : `range=${encodeURIComponent(_overviewRange)}`;

  await Promise.all(groups.map(async g => {
    const canvas = el('scada-body').querySelector(`[data-ov-plant="${g.key}"]`);
    if (!canvas) return;
    if (_overviewCharts.has(g.key)) { _overviewCharts.get(g.key).destroy(); _overviewCharts.delete(g.key); }

    // Chart shows only the A-side Forebay and Trash Rack levels for at-a-glance view.
    const siteA = g.a;
    try {
      const [fbData, trData] = await Promise.all([
        api('GET', `/api/scada/history?tag=${encodeURIComponent(scadaSensorPath(siteA, 'FBLvl'))}&${qs}`),
        api('GET', `/api/scada/history?tag=${encodeURIComponent(scadaSensorPath(siteA, 'TRLvl'))}&${qs}`),
      ]);
      if (gen !== _overviewLoadGen || !canvas.isConnected) return;

      const tc = scadaThemeColors();
      const datasets = [
        {
          label: 'FB',
          data: fbData.map(([t, v]) => ({ x: t, y: v })),
          borderColor: SCADA_COLORS[0],
          backgroundColor: 'transparent',
          borderWidth: 1.5,
          pointRadius: 0,
          tension: 0,
        },
        {
          label: 'TR',
          data: trData.map(([t, v]) => ({ x: t, y: v })),
          borderColor: SCADA_COLORS[2],
          backgroundColor: 'transparent',
          borderWidth: 1.5,
          pointRadius: 0,
          tension: 0,
        },
      ];

      const chart = new window.Chart(canvas.getContext('2d'), {
        type: 'line',
        data: { datasets },
        options: {
          animation: false,
          responsive: true,
          maintainAspectRatio: false,
          events: [],
          plugins: {
            legend: {
              display: true,
              labels: { color: tc.dim, boxWidth: 10, font: { size: 9 }, padding: 4 },
            },
          },
          scales: {
            x: {
              type: 'time',
              ticks: { color: tc.dim, maxTicksLimit: 3, font: { size: 9 } },
              grid: { color: tc.grid },
            },
            y: {
              ticks: { color: tc.dim, maxTicksLimit: 3, font: { size: 9 } },
              grid: { color: tc.grid },
            },
          },
        },
      });
      _overviewCharts.set(g.key, chart);
    } catch { /* skip — no data or offline */ }
  }));
}

// ── Plant detail (A+B combined view) ─────────────────────────────────────────
function openScadaPlant(groupKey) {
  const g = scadaPlantGroups().find(x => x.key === groupKey);
  if (!g) return;
  _scadaView = 'plant:' + groupKey;
  _scadaDetailTag = null;
  destroyOverviewCharts();
  if (_scadaChart) { _scadaChart.destroy(); _scadaChart = null; }
  setPanelNav(el('screen-scada'), () => showScadaTab('overview'), 'SCADA – ' + g.name);
  _stepsRange = _overviewRange;
  _stepsCustomStart = _overviewCustomStart;
  _stepsCustomEnd   = _overviewCustomEnd;
  renderScadaPlantDetail(g);
}

function sensorColHtml(site) {
  const sensors = site.sensors || _scadaConfig.defaultSensors || [];
  const tiles = sensors.map(s => {
    const meta  = _scadaConfig.sensorMeta?.[s] || { label: s, unit: '' };
    const path  = scadaSensorPath(site, s);
    const v     = scadaVal(path);
    const color = tempColorStyle(s, v);
    const style = color ? ` style="color:${color}"` : '';
    return `<div class="scada-sensor-tile" data-scada-tag="${path}" data-selectable>
      <div class="scada-sensor-label">${escHtml(meta.label)}</div>
      <div class="scada-sensor-value" data-scada-sensor="${s}" data-scada-tag="${path}"${style}>${fmtSensor(s, v)}</div>
      <div class="scada-sensor-unit">${escHtml(meta.unit || '')}</div>
    </div>`;
  }).join('');

  const computed = (site.computedSensors || []).map(c => {
    const paths = c.sum.map(s => scadaSensorPath(site, s));
    const vals  = paths.map(p => scadaVal(p));
    const total = vals.every(v => v != null) ? vals.reduce((a, b) => a + b, 0) : null;
    const key   = paths.join(',');
    return `<div class="scada-sensor-tile scada-sensor-computed">
      <div class="scada-sensor-label">${escHtml(c.label)}</div>
      <div class="scada-sensor-value" data-scada-computed="${escHtml(key)}">${total == null ? '—' : total.toFixed(2)}</div>
      <div class="scada-sensor-unit">${escHtml(c.unit || '')}</div>
    </div>`;
  }).join('');

  return `<div class="scada-detail-col">
    <div class="scada-col-hdr">${escHtml(shortSiteName(site))}</div>
    <div class="scada-sensor-grid">${tiles}${computed}</div>
  </div>`;
}

function pumpCardHtml(site, p) {
  const runPath  = scadaPumpPath(site, p, 'MTR.Cntrl.Run');
  const failPath = scadaPumpPath(site, p, 'MTR.Cntrl.Fail');
  const spdPath  = scadaPumpPath(site, p, 'MTR.Spd.SCL.PV');
  const sbPath   = scadaPumpPath(site, p, 'SBVlv.Cntrl.O_Cmd');
  const run = isOn(scadaVal(runPath)), fail = isOn(scadaVal(failPath));
  const spd = scadaVal(spdPath);
  const hp  = (PUMP_HP_TABLE[site.influxSite] || {})[p]; // static label, from chart
  const sbClosed = siphonClosed(site, p);
  const cfs = pumpRatedCfs(site, p);
  return `<div class="scada-pump-card${run?' run':' stop'}" data-scada-tag="${spdPath}" data-run-path="${runPath}" data-selectable>
    <div class="scada-pump-head">
      <span class="scada-pump-label">Pump ${escHtml(pumpLabel(site, p))}</span>
      <span class="scada-fault-badge${fail?'':' hidden'}" data-scada-fail="${failPath}">FAULT</span>
    </div>
    <span class="scada-run-pill ${run?'running':'stopped'}" data-scada-run="${runPath}">${run?'RUNNING':'STOPPED'}</span>
    <div class="scada-pump-meta">
      <span>RPM <strong data-scada-tag="${spdPath}" data-scada-int="1">${spd==null?'—':Math.round(spd)}</strong></span>
      ${hp!=null?`<span>HP <strong>${hp}</strong></span>`:''}
      <span data-scada-cfs="${escHtml(site.influxSite)}|${escHtml(p)}">${cfs.html}</span>
    </div>
    <div class="scada-pump-siphon" data-scada-siphon="${sbPath}">Siphon <strong>${sbClosed ? 'Closed' : 'Open'}</strong></div>
  </div>`;
}

function renderScadaPlantDetail(g) {
  const sites = g.b ? [g.a, g.b] : [g.a];

  const sensorSection = `<div class="scada-detail-split">
    ${sites.map(sensorColHtml).join('')}
  </div>`;

  const pumpCards = sites.flatMap(s => s.pumps.map(p => pumpCardHtml(s, p))).join('');

  el('scada-body').innerHTML = `<div class="scada-detail">
    <div class="scada-detail-flowbar">
      <div class="scada-section-hdr" style="margin:0">Sensors</div>
      <div class="scada-flow-totals" data-flow-group="${escHtml(g.key)}">${detailFlowBtnsHtml(g)}</div>
    </div>
    ${sensorSection}
    ${stepsSectionHtml(g)}
    <div class="scada-section-hdr">Pumps</div>
    <div class="scada-pump-grid">${pumpCards}</div>
    <div class="scada-section-hdr" id="scada-chart-hdr">Tap a tile or pump to view its trend</div>
    <div class="scada-chart-range hidden" id="scada-detail-range">
      <div class="seg-group">${scadaRangeBtnsHtml(_scadaDetailRange)}</div>
      ${scadaCustomRangeHtml(_scadaDetailCustomStart, _scadaDetailCustomEnd, 'scada-detail', _scadaDetailRange !== 'custom')}
    </div>
    <div class="scada-chart-wrap hidden" id="scada-detail-chart-wrap">
      <canvas id="scada-chart-canvas" class="scada-chart-canvas"></canvas>
    </div>
  </div>`;

  el('scada-detail-range').querySelectorAll('.seg-btn').forEach(b =>
    b.addEventListener('click', () => {
      el('scada-detail-range').querySelectorAll('.seg-btn').forEach(x => x.classList.remove('active'));
      b.classList.add('active');
      _scadaDetailRange = b.dataset.range;
      el('scada-detail-custom').classList.toggle('hidden', _scadaDetailRange !== 'custom');
      if (_scadaDetailRange === 'custom') return;
      if (_scadaDetailFlowGroup) drawScadaFlowChart(el('scada-chart-canvas'), g, detailRangeArg(), _scadaDetailFlowSite);
      else if (_scadaDetailTag) drawScadaChart(el('scada-chart-canvas'), [_scadaDetailTag], detailRangeArg());
    }));

  el('scada-detail-apply').addEventListener('click', () => {
    _scadaDetailCustomStart = el('scada-detail-from').value;
    _scadaDetailCustomEnd   = el('scada-detail-to').value;
    localStorage.setItem('scadaDetailCustomStart', _scadaDetailCustomStart);
    localStorage.setItem('scadaDetailCustomEnd',   _scadaDetailCustomEnd);
    if (_scadaDetailFlowGroup) drawScadaFlowChart(el('scada-chart-canvas'), g, detailRangeArg(), _scadaDetailFlowSite);
    else if (_scadaDetailTag) drawScadaChart(el('scada-chart-canvas'), [_scadaDetailTag], detailRangeArg());
  });

  el('scada-body').querySelectorAll('[data-selectable]').forEach(tile =>
    tile.addEventListener('click', () => selectScadaDetailTag(tile)));

  wireStepsSection(g);

  el('scada-body').querySelectorAll('[data-flow-site]').forEach(btn => {
    btn.addEventListener('click', () => {
      el('scada-body').querySelectorAll('.selected').forEach(x => x.classList.remove('selected'));
      btn.classList.add('selected');
      _scadaDetailTag = null;
      _scadaDetailFlowSite = btn.dataset.flowSite || null;   // '' ⇒ whole group
      _scadaDetailFlowGroup = g.key;
      const site = _scadaDetailFlowSite ? sites.find(s => s.id === _scadaDetailFlowSite) : null;
      el('scada-chart-hdr').textContent =
        `${site ? shortSiteName(site) : g.name} — Flow (cfs)`;
      el('scada-detail-range').classList.remove('hidden');
      el('scada-detail-chart-wrap').classList.remove('hidden');
      drawScadaFlowChart(el('scada-chart-canvas'), g, detailRangeArg(), _scadaDetailFlowSite);
    });
  });
}

// Steps section on the plant page: one tile per step with its flow (Skid.Flw2–6),
// the active step (Skid.Seq) highlighted, and how long each step was active over
// the section's range. Tapping a tile charts when that step was active.
function stepsSectionHtml(g) {
  const site = g.a;
  if (!scadaHasSteps(site)) return '';
  const now = scadaStepNow(site);
  const tiles = SCADA_STEPS.map(n => {
    const path = scadaStepFlowPath(site, n);
    return `<div class="scada-sensor-tile scada-step-tile${now === n ? ' active' : ''}" data-step="${n}"
        data-step-site="${escHtml(site.influxSite)}" data-scada-tag="${escHtml(scadaStepTag(site, n))}" data-selectable>
      <div class="scada-sensor-label">Step ${n}</div>
      <div class="scada-sensor-value" data-step-flow="${escHtml(path)}">${fmtStepFlow(scadaVal(path))}</div>
      <div class="scada-sensor-unit">cfs</div>
      <div class="scada-step-time" data-step-time="${n}">…</div>
    </div>`;
  }).join('');
  return `<div class="scada-steps-head">
      <div class="scada-section-hdr" style="margin:0">Steps</div>
      <span class="scada-steps-sub" id="scada-steps-sub"></span>
    </div>
    <div class="seg-group scada-steps-range" id="scada-steps-range">${scadaRangeBtnsHtml(_stepsRange)}</div>
    ${scadaCustomRangeHtml(_stepsCustomStart, _stepsCustomEnd, 'scada-steps', _stepsRange !== 'custom')}
    <div class="scada-step-grid">${tiles}</div>
    <div class="scada-steps-note" id="scada-steps-note"></div>`;
}

function wireStepsSection(g) {
  if (!el('scada-steps-range')) return;
  el('scada-steps-range').querySelectorAll('.seg-btn').forEach(b =>
    b.addEventListener('click', () => {
      el('scada-steps-range').querySelectorAll('.seg-btn').forEach(x => x.classList.toggle('active', x === b));
      _stepsRange = b.dataset.range;
      el('scada-steps-custom').classList.toggle('hidden', _stepsRange !== 'custom');
      if (_stepsRange !== 'custom') loadStepTimes(g);
      else el('scada-steps-sub').textContent = 'Pick a custom range, then Apply';
    }));
  el('scada-steps-apply').addEventListener('click', () => {
    _stepsCustomStart = el('scada-steps-from').value;
    _stepsCustomEnd   = el('scada-steps-to').value;
    loadStepTimes(g);
  });
  loadStepTimes(g);
}

async function loadStepTimes(g) {
  const gen = ++_stepsLoadGen;
  const custom = _stepsRange === 'custom';
  const timeEls = el('scada-body').querySelectorAll('[data-step-time]');
  const sub = el('scada-steps-sub'), note = el('scada-steps-note');
  if (custom && (!_stepsCustomStart || !_stepsCustomEnd)) {
    timeEls.forEach(e => { e.textContent = '—'; });
    if (sub) sub.textContent = 'Pick a custom range';
    return;
  }
  timeEls.forEach(e => { e.textContent = '…'; });
  if (sub) sub.textContent = `Time active · ${custom ? 'custom range' : 'last ' + _stepsRange}`;
  const qs = scadaRangeQS(custom ? { start: _stepsCustomStart, end: _stepsCustomEnd } : _stepsRange);
  try {
    const r = await api('GET', `/api/scada/steps?site=${encodeURIComponent(g.a.influxSite)}&${qs}`);
    if (gen !== _stepsLoadGen || !el('scada-steps-note')) return;
    const secs = r.seconds || {};
    timeEls.forEach(e => { e.textContent = fmtStepTime(secs[e.dataset.stepTime]); });
    note.textContent = secs['0'] ? `No step active: ${fmtStepTime(secs['0'])}` : '';
  } catch {
    if (gen !== _stepsLoadGen) return;
    timeEls.forEach(e => { e.textContent = '—'; });
    if (note) note.textContent = 'Failed to load.';
  }
}

function detailRangeArg() {
  return _scadaDetailRange === 'custom'
    ? { start: _scadaDetailCustomStart, end: _scadaDetailCustomEnd }
    : _scadaDetailRange;
}

function selectScadaDetailTag(tile) {
  const path = tile.dataset.scadaTag;
  if (!path) return;
  _scadaDetailTag = path;
  _scadaDetailFlowGroup = null;
  _scadaDetailFlowSite = null;

  el('scada-body').querySelectorAll('[data-selectable]').forEach(t => t.classList.remove('selected'));
  el('scada-body').querySelectorAll('[data-flow-site]').forEach(b => b.classList.remove('selected'));
  tile.classList.add('selected');

  // Update section header to show what's charted
  const isSensor = tile.classList.contains('scada-sensor-tile');
  const label = path.startsWith('~step~')
    ? `${tile.querySelector('.scada-sensor-label')?.textContent || 'Step'} — when active (shaded)`
    : isSensor
    ? (tile.querySelector('.scada-sensor-label')?.textContent || 'Sensor')
    : ('Pump ' + (tile.querySelector('.scada-pump-label')?.textContent?.replace('Pump ', '') || '?') + ' RPM');
  const hdr = el('scada-chart-hdr');
  if (hdr) hdr.textContent = label;

  el('scada-detail-range').classList.remove('hidden');
  el('scada-detail-chart-wrap').classList.remove('hidden');
  drawScadaChart(el('scada-chart-canvas'), [path], detailRangeArg());
}

// In-place live-value patch for plant detail (chart untouched).
function patchScadaPlantDetail() {
  const body = el('scada-body');
  body.querySelectorAll('[data-scada-sensor]').forEach(elm => {
    const sensor = elm.dataset.scadaSensor;
    const v = scadaVal(elm.dataset.scadaTag);
    elm.textContent = fmtSensor(sensor, v);
    const color = tempColorStyle(sensor, v);
    elm.style.color = color || '';
  });
  body.querySelectorAll('[data-scada-int]').forEach(elm => {
    const v = scadaVal(elm.dataset.scadaTag);
    elm.textContent = v == null ? '—' : Math.round(v);
  });
  body.querySelectorAll('[data-scada-run]').forEach(elm => {
    const run = isOn(scadaVal(elm.dataset.scadaRun));
    elm.classList.toggle('running', run);
    elm.classList.toggle('stopped', !run);
    elm.textContent = run ? 'RUNNING' : 'STOPPED';
  });
  body.querySelectorAll('[data-scada-fail]').forEach(elm =>
    elm.classList.toggle('hidden', !isOn(scadaVal(elm.dataset.scadaFail))));
  body.querySelectorAll('[data-scada-computed]').forEach(elm => {
    const vals = elm.dataset.scadaComputed.split(',').map(p => scadaVal(p));
    elm.textContent = vals.every(v => v != null) ? vals.reduce((a, b) => a + b, 0).toFixed(2) : '—';
  });
  body.querySelectorAll('[data-run-path]').forEach(card => {
    const run = isOn(scadaVal(card.dataset.runPath));
    card.classList.toggle('run', run);
    card.classList.toggle('stop', !run);
  });
  body.querySelectorAll('[data-scada-siphon]').forEach(elm => {
    const closed = isOn(scadaVal(elm.dataset.scadaSiphon));
    const strong = elm.querySelector('strong');
    if (strong) strong.textContent = closed ? 'Closed' : 'Open';
  });
  // Per-pump rated CFS flips between the forward and reverse charts with mode.
  body.querySelectorAll('[data-scada-cfs]').forEach(elm => {
    const [influx, p] = elm.dataset.scadaCfs.split('|');
    const site = scadaSiteByInflux(influx);
    if (site) elm.innerHTML = pumpRatedCfs(site, p).html;
  });
  body.querySelectorAll('[data-step-flow]').forEach(elm => {
    elm.textContent = fmtStepFlow(scadaVal(elm.dataset.stepFlow));
  });
  body.querySelectorAll('[data-step]').forEach(tile => {
    const site = scadaSiteByInflux(tile.dataset.stepSite);
    tile.classList.toggle('active', !!site && scadaStepNow(site) === Number(tile.dataset.step));
  });
  const flowEl = body.querySelector('[data-flow-group]');
  if (flowEl) {
    const g = scadaPlantGroups().find(x => x.key === flowEl.dataset.flowGroup);
    if (g) {
      // Update the numbers in place — re-rendering would drop the click
      // handlers and the highlight on whichever total is being charted.
      const flows = groupFlows(g);
      flowEl.querySelectorAll('[data-flow-site]').forEach(btn => {
        const f = flows.find(x => (x.siteId || '') === btn.dataset.flowSite);
        const strong = btn.querySelector('strong');
        if (f && strong) strong.textContent = f.value;
      });
    }
  }
}

// ── Trends (plant pills + multi-select chips) ─────────────────────────────────
const SCADA_PRESET_RANGES = ['1h','8h','12h','24h','7d','30d'];
const SCADA_POWER_RANGES  = ['15m','1h','6h','24h','7d'];

function scadaRangeBtnsHtml(currentRange, presets = SCADA_PRESET_RANGES) {
  return [...presets, 'custom'].map(r =>
    `<button class="seg-btn${currentRange===r?' active':''}" data-range="${r}">${r === 'custom' ? 'Custom' : r}</button>`
  ).join('');
}

function scadaCustomRangeHtml(startVal, endVal, idPrefix, hidden) {
  return `<div class="scada-custom-range${hidden?' hidden':''}" id="${idPrefix}-custom">
    <label class="scada-custom-label">From</label>
    <input type="datetime-local" class="ctrl-input ctrl-input-sm" id="${idPrefix}-from" value="${startVal}">
    <label class="scada-custom-label">To</label>
    <input type="datetime-local" class="ctrl-input ctrl-input-sm" id="${idPrefix}-to" value="${endVal}">
    <button class="btn btn-secondary btn-sm" id="${idPrefix}-apply">Apply</button>
  </div>`;
}

function renderScadaTrends() {
  _scadaView = 'trends';
  const groups = scadaPlantGroups();
  if (!_scadaTrendPlant || !groups.some(g => g.key === _scadaTrendPlant))
    _scadaTrendPlant = groups[0]?.key || '';

  // Trends now charts pump on/off state, not RPM — migrate any saved RPM selections.
  if ([..._scadaTrendTags].some(t => t.endsWith('.MTR.Spd.SCL.PV'))) {
    _scadaTrendTags = new Set([..._scadaTrendTags].map(t => t.replace(/\.MTR\.Spd\.SCL\.PV$/, '.MTR.Cntrl.Run')));
    localStorage.setItem('scadaTrendTags', JSON.stringify([..._scadaTrendTags]));
  }

  el('scada-body').innerHTML = scadaTabsHtml('trends') + `
    <div class="scada-plant-pills" id="scada-trend-pills">
      ${groups.map(g => `<button class="scada-plant-pill${g.key===_scadaTrendPlant?' active':''}" data-plant="${g.key}">PP ${g.num}</button>`).join('')}
    </div>
    <div class="scada-trend-groups" id="scada-trend-chips"></div>
    <div class="scada-chart-controls">
      <div class="seg-group" id="scada-trend-range">${scadaRangeBtnsHtml(_scadaTrendRange)}</div>
    </div>
    ${scadaCustomRangeHtml(_scadaTrendCustomStart, _scadaTrendCustomEnd, 'scada-trend', _scadaTrendRange !== 'custom')}
    <div class="scada-chart-wrap"><canvas id="scada-trend-canvas" class="scada-chart-canvas"></canvas></div>
    <p class="placeholder-msg" id="scada-trend-empty">Pick readings above to overlay on the chart.</p>
    <button class="btn btn-secondary" id="scada-trend-clear" style="margin-top:10px;width:100%">Clear All Selections</button>`;

  wireScadaTabs();

  el('scada-trend-range').querySelectorAll('.seg-btn').forEach(b =>
    b.addEventListener('click', () => {
      el('scada-trend-range').querySelectorAll('.seg-btn').forEach(x => x.classList.remove('active'));
      b.classList.add('active');
      _scadaTrendRange = b.dataset.range;
      localStorage.setItem('scadaTrendRange', _scadaTrendRange);
      el('scada-trend-custom').classList.toggle('hidden', _scadaTrendRange !== 'custom');
      if (_scadaTrendRange !== 'custom') refreshScadaTrendChart();
    }));

  el('scada-trend-apply').addEventListener('click', () => {
    _scadaTrendCustomStart = el('scada-trend-from').value;
    _scadaTrendCustomEnd   = el('scada-trend-to').value;
    localStorage.setItem('scadaTrendCustomStart', _scadaTrendCustomStart);
    localStorage.setItem('scadaTrendCustomEnd',   _scadaTrendCustomEnd);
    refreshScadaTrendChart();
  });

  el('scada-trend-clear').addEventListener('click', () => {
    _scadaTrendTags.clear();
    localStorage.setItem('scadaTrendTags', '[]');
    buildScadaTrendChips();   // clears the highlights and the group counts
    if (_scadaChart) { _scadaChart.destroy(); _scadaChart = null; }
    const empty = el('scada-trend-empty');
    if (empty) empty.classList.remove('hidden');
    const wrap = el('scada-trend-canvas')?.closest('.scada-chart-wrap');
    if (wrap) wrap.classList.add('hidden');
  });

  el('scada-trend-pills').querySelectorAll('[data-plant]').forEach(pill =>
    pill.addEventListener('click', () => {
      el('scada-trend-pills').querySelectorAll('.scada-plant-pill').forEach(p => p.classList.remove('active'));
      pill.classList.add('active');
      _scadaTrendPlant = pill.dataset.plant;
      localStorage.setItem('scadaTrendPlant', _scadaTrendPlant);
      buildScadaTrendChips();
    }));

  buildScadaTrendChips();
  refreshScadaTrendChart();
}

// Chips for the selected plant (A + B), in collapsible groups so the screen
// isn't a wall of buttons: Sensors (incl. computed sums), Steps (A plants: when
// each flow step was active) and Pumps (run state). Open/closed is remembered.
let _scadaTrendOpen = (() => {
  try { const v = JSON.parse(localStorage.getItem('scadaTrendOpen')); return new Set(Array.isArray(v) ? v : ['sensors']); }
  catch { return new Set(['sensors']); }
})();

function buildScadaTrendChips() {
  const wrap = el('scada-trend-chips');
  if (!wrap) return;
  const g = scadaPlantGroups().find(x => x.key === _scadaTrendPlant);
  if (!g) { wrap.innerHTML = ''; return; }

  const sites = g.b ? [g.a, g.b] : [g.a];
  const sensorTags = sites.flatMap(site =>
    (site.sensors || _scadaConfig.defaultSensors || []).map(s => scadaSensorPath(site, s)));
  // Synthetic computed-sum chips (e.g. DWR Total)
  const computedTags = sites.flatMap(site =>
    (site.computedSensors || []).map(c => {
      const cpaths = c.sum.map(s => scadaSensorPath(site, s));
      return `~sum~${c.label}~${c.unit||''}~${cpaths.join(',')}`;
    }));
  const stepTags = sites.filter(scadaHasSteps).flatMap(site => SCADA_STEPS.map(n => scadaStepTag(site, n)));
  const pumpTags = sites.flatMap(site => site.pumps.map(p => scadaPumpPath(site, p, 'MTR.Cntrl.Run')));

  const groups = [
    { key: 'sensors', label: 'Sensors', tags: [...sensorTags, ...computedTags] },
    { key: 'steps',   label: 'Steps',   tags: stepTags },
    { key: 'pumps',   label: 'Pumps',   tags: pumpTags },
  ].filter(x => x.tags.length);

  const countText = tags => {
    const n = tags.filter(t => _scadaTrendTags.has(t)).length;
    return n ? `${n} selected` : '';
  };
  wrap.innerHTML = groups.map(grp => `
    <details class="scada-trend-group" data-group="${grp.key}"${_scadaTrendOpen.has(grp.key) ? ' open' : ''}>
      <summary><span>${grp.label}</span><span class="scada-trend-count">${countText(grp.tags)}</span></summary>
      <div class="scada-trend-chips">${grp.tags.map(tag =>
        `<button class="scada-trend-chip${_scadaTrendTags.has(tag)?' selected':''}" data-trend-tag="${escHtml(tag)}">
          ${escHtml(scadaTagLabel(tag))}</button>`).join('')}</div>
    </details>`).join('');

  wrap.querySelectorAll('details').forEach(d => d.addEventListener('toggle', () => {
    if (d.open) _scadaTrendOpen.add(d.dataset.group); else _scadaTrendOpen.delete(d.dataset.group);
    localStorage.setItem('scadaTrendOpen', JSON.stringify([..._scadaTrendOpen]));
  }));

  wrap.querySelectorAll('[data-trend-tag]').forEach(chip =>
    chip.addEventListener('click', () => {
      const path = chip.dataset.trendTag;
      if (_scadaTrendTags.has(path)) {
        _scadaTrendTags.delete(path);
      } else if (_scadaTrendTags.size < 8) {
        _scadaTrendTags.add(path);
      } else {
        showToast('Up to 8 readings at once', 'error'); return;
      }
      localStorage.setItem('scadaTrendTags', JSON.stringify([..._scadaTrendTags]));
      chip.classList.toggle('selected', _scadaTrendTags.has(path));
      const det = chip.closest('details');
      const grp = groups.find(x => x.key === det.dataset.group);
      det.querySelector('.scada-trend-count').textContent = countText(grp.tags);
      refreshScadaTrendChart();
    }));
}

function refreshScadaTrendChart() {
  const tags = [..._scadaTrendTags];
  const empty  = el('scada-trend-empty');
  const canvas = el('scada-trend-canvas');
  const wrap   = canvas?.closest('.scada-chart-wrap');
  if (empty) empty.classList.toggle('hidden', tags.length > 0);
  if (wrap)  wrap.classList.toggle('hidden', tags.length === 0);
  if (tags.length) {
    const range = _scadaTrendRange === 'custom'
      ? { start: _scadaTrendCustomStart, end: _scadaTrendCustomEnd }
      : _scadaTrendRange;
    drawScadaChart(canvas, tags, range);
  } else {
    if (_scadaChart) { _scadaChart.destroy(); _scadaChart = null; }
    if (canvas) renderScadaSelStats(canvas, null);   // wrap is hidden → hides the panel
  }
}

// ── Runtime (pump run-hours from InfluxDB integral) ───────────────────────────
function renderScadaRuntime() {
  _scadaView = 'runtime';
  const groups = scadaPlantGroups();
  if (!_scadaRuntimePlant || !groups.some(g => g.key === _scadaRuntimePlant))
    _scadaRuntimePlant = groups[0]?.key || '';

  el('scada-body').innerHTML = scadaTabsHtml('runtime') + `
    <div class="scada-plant-pills" id="scada-runtime-pills">
      ${groups.map(g => `<button class="scada-plant-pill${g.key===_scadaRuntimePlant?' active':''}" data-plant="${g.key}">PP ${g.num}</button>`).join('')}
    </div>
    <div class="seg-group" id="scada-runtime-range" style="margin-bottom:8px">
      ${scadaRangeBtnsHtml(_scadaRuntimeRange)}
    </div>
    ${scadaCustomRangeHtml(_scadaRuntimeCustomStart, _scadaRuntimeCustomEnd, 'scada-runtime', _scadaRuntimeRange !== 'custom')}
    <div class="seg-group" id="scada-runtime-subtab" style="margin-bottom:8px">
      <button class="seg-btn${_scadaRuntimeSubTab==='runtime'?' active':''}" data-subtab="runtime">Pump Runtime</button>
      <button class="seg-btn${_scadaRuntimeSubTab==='reverse'?' active':''}" data-subtab="reverse">Reverse Flow</button>
    </div>
    <div id="scada-runtime-body"><div class="placeholder-msg">Loading…</div></div>`;

  wireScadaTabs();

  el('scada-runtime-range').querySelectorAll('.seg-btn').forEach(b =>
    b.addEventListener('click', () => {
      el('scada-runtime-range').querySelectorAll('.seg-btn').forEach(x => x.classList.remove('active'));
      b.classList.add('active');
      _scadaRuntimeRange = b.dataset.range;
      localStorage.setItem('scadaRuntimeRange', _scadaRuntimeRange);
      el('scada-runtime-custom').classList.toggle('hidden', _scadaRuntimeRange !== 'custom');
      if (_scadaRuntimeRange !== 'custom') (_scadaRuntimeSubTab === 'reverse' ? loadScadaReverseFlow : loadScadaRuntime)();
    }));

  el('scada-runtime-apply').addEventListener('click', () => {
    _scadaRuntimeCustomStart = el('scada-runtime-from').value;
    _scadaRuntimeCustomEnd   = el('scada-runtime-to').value;
    localStorage.setItem('scadaRuntimeCustomStart', _scadaRuntimeCustomStart);
    localStorage.setItem('scadaRuntimeCustomEnd',   _scadaRuntimeCustomEnd);
    (_scadaRuntimeSubTab === 'reverse' ? loadScadaReverseFlow : loadScadaRuntime)();
  });

  el('scada-runtime-pills').querySelectorAll('[data-plant]').forEach(pill =>
    pill.addEventListener('click', () => {
      el('scada-runtime-pills').querySelectorAll('.scada-plant-pill').forEach(p => p.classList.remove('active'));
      pill.classList.add('active');
      _scadaRuntimePlant = pill.dataset.plant;
      localStorage.setItem('scadaRuntimePlant', _scadaRuntimePlant);
      (_scadaRuntimeSubTab === 'reverse' ? loadScadaReverseFlow : loadScadaRuntime)();
    }));

  el('scada-runtime-subtab').querySelectorAll('.seg-btn').forEach(b =>
    b.addEventListener('click', () => {
      el('scada-runtime-subtab').querySelectorAll('.seg-btn').forEach(x => x.classList.remove('active'));
      b.classList.add('active');
      _scadaRuntimeSubTab = b.dataset.subtab;
      localStorage.setItem('scadaRuntimeSubTab', _scadaRuntimeSubTab);
      (_scadaRuntimeSubTab === 'reverse' ? loadScadaReverseFlow : loadScadaRuntime)();
    }));

  (_scadaRuntimeSubTab === 'reverse' ? loadScadaReverseFlow : loadScadaRuntime)();
}

async function loadScadaRuntime() {
  const rBody = el('scada-runtime-body');
  if (!rBody) return;
  if (_scadaRuntimeChart) { _scadaRuntimeChart.destroy(); _scadaRuntimeChart = null; }
  rBody.innerHTML = '<div class="placeholder-msg">Loading…</div>';

  const g = scadaPlantGroups().find(x => x.key === _scadaRuntimePlant);
  if (!g) { rBody.innerHTML = '<div class="placeholder-msg">No data.</div>'; return; }

  const sites = g.b ? [g.a, g.b] : [g.a];
  const runtimeRangeObj = _scadaRuntimeRange === 'custom'
    ? { start: _scadaRuntimeCustomStart, end: _scadaRuntimeCustomEnd }
    : null;
  const maxHrs = runtimeRangeObj ? rangeHours(runtimeRangeObj) : rangeHours(_scadaRuntimeRange);

  if (runtimeRangeObj && (!runtimeRangeObj.start || !runtimeRangeObj.end)) {
    rBody.innerHTML = '<div class="placeholder-msg">Set start and end dates above, then tap Apply.</div>';
    return;
  }

  try {
    const qs = runtimeRangeObj
      ? `start=${encodeURIComponent(localDtToISO(runtimeRangeObj.start))}&end=${encodeURIComponent(localDtToISO(runtimeRangeObj.end))}`
      : `range=${encodeURIComponent(_scadaRuntimeRange)}`;
    const results = await Promise.all(
      sites.map(s => api('GET', `/api/scada/runtime?site=${encodeURIComponent(s.influxSite)}&${qs}`))
    );

    const allPumps = sites.flatMap((site, si) =>
      site.pumps.map(p => ({ label: pumpLabel(site, p), hrs: results[si][p] ?? 0 }))
    );
    const cards = allPumps.map(({ label, hrs }) => {
      const pct = Math.min(100, (hrs / maxHrs) * 100).toFixed(1);
      return `<div class="scada-runtime-card">
          <div class="scada-runtime-head">
            <span class="scada-pump-label">Pump ${escHtml(label)}</span>
            <span class="scada-runtime-hrs">${hrs.toFixed(1)} h</span>
          </div>
          <div class="scada-runtime-bar-track"><div class="scada-runtime-bar" style="width:${pct}%"></div></div>
        </div>`;
    }).join('');

    rBody.innerHTML = `<div class="scada-runtime-grid">${cards}</div>
      <div style="height:160px;margin-top:12px;position:relative"><canvas id="scada-runtime-chart"></canvas></div>`;
    drawRuntimeBarChart(document.getElementById('scada-runtime-chart'), allPumps, '#22c55e').catch(() => {});
  } catch (err) {
    rBody.innerHTML = `<div class="placeholder-msg">Failed to load: ${escHtml(err.message)}</div>`;
  }
}

async function loadScadaReverseFlow() {
  const rBody = el('scada-runtime-body');
  if (!rBody) return;
  if (_scadaRuntimeChart) { _scadaRuntimeChart.destroy(); _scadaRuntimeChart = null; }
  rBody.innerHTML = '<div class="placeholder-msg">Loading…</div>';

  const g = scadaPlantGroups().find(x => x.key === _scadaRuntimePlant);
  if (!g) { rBody.innerHTML = '<div class="placeholder-msg">No data.</div>'; return; }

  // Reverse flow is an A-plant concept only — B plants never run in reverse.
  const sites = [g.a];
  const runtimeRangeObj = _scadaRuntimeRange === 'custom'
    ? { start: _scadaRuntimeCustomStart, end: _scadaRuntimeCustomEnd }
    : null;
  const maxHrs = runtimeRangeObj ? rangeHours(runtimeRangeObj) : rangeHours(_scadaRuntimeRange);

  if (runtimeRangeObj && (!runtimeRangeObj.start || !runtimeRangeObj.end)) {
    rBody.innerHTML = '<div class="placeholder-msg">Set start and end dates above, then tap Apply.</div>';
    return;
  }

  try {
    const qs = runtimeRangeObj
      ? `start=${encodeURIComponent(localDtToISO(runtimeRangeObj.start))}&end=${encodeURIComponent(localDtToISO(runtimeRangeObj.end))}`
      : `range=${encodeURIComponent(_scadaRuntimeRange)}`;
    const results = await Promise.all(
      sites.map(s => api('GET', `/api/scada/runtime-reverse?site=${encodeURIComponent(s.influxSite)}&${qs}`))
    );

    const allPumps = sites.flatMap((site, si) =>
      site.pumps.map(p => ({ label: pumpLabel(site, p), hrs: results[si][p] ?? 0 }))
    );
    const cards = allPumps.map(({ label, hrs }) => {
      const pct = Math.min(100, (hrs / maxHrs) * 100).toFixed(1);
      return `<div class="scada-runtime-card">
          <div class="scada-runtime-head">
            <span class="scada-pump-label">Pump ${escHtml(label)}</span>
            <span class="scada-runtime-hrs">${hrs.toFixed(1)} h</span>
          </div>
          <div class="scada-runtime-bar-track"><div class="scada-runtime-bar reverse" style="width:${pct}%"></div></div>
        </div>`;
    }).join('');

    rBody.innerHTML = `<div class="scada-runtime-grid">${cards}</div>
      <div style="height:160px;margin-top:12px;position:relative"><canvas id="scada-runtime-chart"></canvas></div>`;
    drawRuntimeBarChart(document.getElementById('scada-runtime-chart'), allPumps, '#b45309').catch(() => {});
  } catch (err) {
    rBody.innerHTML = `<div class="placeholder-msg">Failed to load: ${escHtml(err.message)}</div>`;
  }
}

function rangeHours(range) {
  if (typeof range === 'object' && range.start && range.end)
    return Math.max(1, (new Date(range.end) - new Date(range.start)) / 3600000);
  return { '1h': 1, '8h': 8, '12h': 12, '6h': 6, '24h': 24, '7d': 168, '30d': 720 }[range] || 24;
}

async function drawRuntimeBarChart(canvas, allPumps, barColor) {
  await loadScadaVendor();
  const c = scadaThemeColors();
  _scadaRuntimeChart = new window.Chart(canvas.getContext('2d'), {
    type: 'bar',
    data: {
      labels: allPumps.map(x => x.label),
      datasets: [{
        data: allPumps.map(x => x.hrs),
        backgroundColor: barColor + '99',
        borderColor: barColor,
        borderWidth: 1,
        borderRadius: 3,
      }],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: { display: false },
        tooltip: { callbacks: { label: ctx => `${ctx.parsed.y.toFixed(1)} h` } },
      },
      scales: {
        x: { ticks: { color: c.dim, font: { size: 11 } }, grid: { color: c.grid } },
        y: {
          beginAtZero: true,
          title: { display: true, text: 'Hours', color: c.dim, font: { size: 11 } },
          ticks: { color: c.dim, font: { size: 11 } },
          grid: { color: c.grid },
        },
      },
    },
  });
}

/* ── Power monitoring tab ─────────────────────────────────────────────────────
 * Reads the `power_meters` bucket via /api/scada/power/*. One pill per metered
 * plant plus an "All Sites" comparison view. Live current values refresh every
 * 60s; charts redraw on each refresh. All field names / thresholds come from
 * _scadaConfig.power so the meter schema can change without touching this file.
 * ──────────────────────────────────────────────────────────────────────────── */
let _scadaPowerSite        = localStorage.getItem('scadaPowerSite') || 'all';
let _scadaPowerRange       = localStorage.getItem('scadaPowerRange') || '24h';
let _scadaPowerCustomStart = localStorage.getItem('scadaPowerCustomStart') || '';
let _scadaPowerCustomEnd   = localStorage.getItem('scadaPowerCustomEnd') || '';
let _scadaPowerCurrent     = {};       // { meterId: { field: { v, t } } }
let _scadaPowerCharts      = [];       // active Chart.js instances on this tab
let _scadaPowerTimer       = null;
const POWER_REFRESH_MS = 60000;

function stopScadaPower() {
  clearInterval(_scadaPowerTimer); _scadaPowerTimer = null;
  destroyPowerCharts();
}
function destroyPowerCharts() {
  _scadaPowerCharts.forEach(c => { try { c.destroy(); } catch { /* */ } });
  _scadaPowerCharts = [];
}

function powerCfg()       { return _scadaConfig.power; }
function powerSites()     { return powerCfg().sites || []; }
function powerThresholds(){ return powerCfg().thresholds || {}; }
function powerFieldMeta(f){ return powerCfg().fieldMeta?.[f] || { label: f, unit: '' }; }

// Latest value / freshest timestamp for a meter's field.
function pv(meterId, field) { const o = _scadaPowerCurrent[meterId]?.[field]; return o ? o.v : null; }
function powerAgeSec(meterId) {
  const m = _scadaPowerCurrent[meterId];
  if (!m) return null;
  let max = null;
  for (const k in m) if (m[k].t && (max == null || m[k].t > max)) max = m[k].t;
  return max == null ? null : Math.max(0, Math.round((Date.now() - max) / 1000));
}
function fmtAge(sec) {
  if (sec == null) return '—';
  if (sec < 90) return sec + 's';
  if (sec < 5400) return Math.round(sec / 60) + 'm';
  return Math.round(sec / 3600) + 'h';
}
function fmtNum(v, dp = 1) { return v == null || isNaN(v) ? '—' : Number(v).toFixed(dp); }

// (max-min)/|avg| as a percentage; null if fewer than two readings.
function imbalancePct(vals) {
  const xs = vals.filter(v => v != null && !isNaN(v));
  if (xs.length < 2) return null;
  const avg = xs.reduce((a, b) => a + b, 0) / xs.length;
  if (!avg) return null;
  return (Math.max(...xs) - Math.min(...xs)) / Math.abs(avg) * 100;
}

// Worst-case status + human-readable issue list for one meter.
// Levels: 'na' (no data) < 'ok' < 'warn' < 'alarm'.
function evalPowerSite(meterId) {
  const th = powerThresholds(), f = k => pv(meterId, k);
  const age = powerAgeSec(meterId);
  if (age == null) return { level: 'na', issues: ['No data'], age: null };

  let level = 'ok';
  const order = { na: 0, ok: 1, warn: 2, alarm: 3 };
  const bump = l => { if (order[l] > order[level]) level = l; };
  const issues = [];

  if (age > (th.staleAlarmSec ?? 300))      { bump('alarm'); issues.push('Stale ' + fmtAge(age)); }
  else if (age > (th.staleWarnSec ?? 120))  { bump('warn');  issues.push('Stale ' + fmtAge(age)); }

  const pf = f('pf');
  if (pf != null && pf < (th.pfMin ?? 0.85)) { bump('warn'); issues.push('PF ' + pf.toFixed(2)); }

  const fr = f('freq_hz');
  if (fr != null && (fr < (th.freqMin ?? 59.95) || fr > (th.freqMax ?? 60.05))) {
    bump('alarm'); issues.push(fr.toFixed(2) + ' Hz');
  }

  // Use averages for voltage deviation — per-phase L-N can vary significantly
  // on medium-voltage systems and would produce false alarms if checked raw.
  const dev = th.voltageDeviationPct ?? 5;
  const nomLN = powerCfg().nominalVoltageLN, nomLL = powerCfg().nominalVoltageLL;
  const vnavg = f('vnavg_v'), viavg = f('viavg_v');
  if (nomLN && vnavg != null && Math.abs(vnavg - nomLN) / nomLN * 100 > dev)
    { bump('alarm'); issues.push('Avg L-N ' + vnavg.toFixed(0) + 'V'); }
  if (nomLL && viavg != null && Math.abs(viavg - nomLL) / nomLL * 100 > dev)
    { bump('alarm'); issues.push('Avg L-L ' + viavg.toFixed(0) + 'V'); }

  const vimb = imbalancePct([f('v1'), f('v2'), f('v3')]);
  if (vimb != null && vimb > (th.voltageImbalancePct ?? 2)) { bump('warn'); issues.push('V imbal ' + vimb.toFixed(1) + '%'); }
  const iimb = imbalancePct([f('i1'), f('i2'), f('i3')]);
  if (iimb != null && iimb > (th.currentImbalancePct ?? 10)) { bump('warn'); issues.push('I imbal ' + iimb.toFixed(1) + '%'); }

  for (const ph of ['p1','p2','p3']) {
    const v = f(ph);
    if (v != null && v < 0) { bump('alarm'); issues.push(ph.toUpperCase() + ' backfeed'); }
  }
  return { level, issues, age, vimb, iimb };
}

const POWER_LEVEL_DOT = { ok: 'scada-dot-ok', warn: 'scada-dot-idle', alarm: 'scada-dot-alarm', na: 'scada-dot-na' };

// ── Shell ──────────────────────────────────────────────────────────────────
function renderScadaPower() {
  _scadaView = 'power';
  destroyPowerCharts();
  const sites = powerSites();
  if (_scadaPowerSite !== 'all' && !sites.some(s => s.id === _scadaPowerSite)) _scadaPowerSite = 'all';

  const pills = `<button class="scada-plant-pill${_scadaPowerSite==='all'?' active':''}" data-power-site="all">All Sites</button>` +
    sites.map(s => `<button class="scada-plant-pill${s.id===_scadaPowerSite?' active':''}" data-power-site="${s.id}">${escHtml(s.name)}</button>`).join('');

  el('scada-body').innerHTML = scadaTabsHtml('power') + `
    <div class="scada-plant-pills" id="scada-power-pills">${pills}</div>
    <div class="seg-group" id="scada-power-range" style="margin-bottom:8px">
      ${scadaRangeBtnsHtml(_scadaPowerRange, SCADA_POWER_RANGES)}
    </div>
    ${scadaCustomRangeHtml(_scadaPowerCustomStart, _scadaPowerCustomEnd, 'scada-power', _scadaPowerRange !== 'custom')}
    <div id="scada-power-body"><div class="placeholder-msg">Loading…</div></div>`;

  wireScadaTabs();

  el('scada-power-pills').querySelectorAll('[data-power-site]').forEach(pill =>
    pill.addEventListener('click', () => {
      el('scada-power-pills').querySelectorAll('.scada-plant-pill').forEach(p => p.classList.remove('active'));
      pill.classList.add('active');
      _scadaPowerSite = pill.dataset.powerSite;
      localStorage.setItem('scadaPowerSite', _scadaPowerSite);
      loadScadaPower();
    }));

  el('scada-power-range').querySelectorAll('.seg-btn').forEach(b =>
    b.addEventListener('click', () => {
      el('scada-power-range').querySelectorAll('.seg-btn').forEach(x => x.classList.remove('active'));
      b.classList.add('active');
      _scadaPowerRange = b.dataset.range;
      localStorage.setItem('scadaPowerRange', _scadaPowerRange);
      el('scada-power-custom').classList.toggle('hidden', _scadaPowerRange !== 'custom');
      if (_scadaPowerRange !== 'custom') loadScadaPower();
    }));

  el('scada-power-apply').addEventListener('click', () => {
    _scadaPowerCustomStart = el('scada-power-from').value;
    _scadaPowerCustomEnd   = el('scada-power-to').value;
    localStorage.setItem('scadaPowerCustomStart', _scadaPowerCustomStart);
    localStorage.setItem('scadaPowerCustomEnd',   _scadaPowerCustomEnd);
    loadScadaPower();
  });

  loadScadaPower();
  clearInterval(_scadaPowerTimer);
  _scadaPowerTimer = setInterval(loadScadaPower, POWER_REFRESH_MS);
}

// Resolve the active range to either a preset string or { start, end }, or null
// if a custom range is selected but not yet fully filled in.
function powerActiveRange() {
  if (_scadaPowerRange !== 'custom') return _scadaPowerRange;
  if (!_scadaPowerCustomStart || !_scadaPowerCustomEnd) return null;
  return { start: _scadaPowerCustomStart, end: _scadaPowerCustomEnd };
}

async function loadScadaPower() {
  if (_scadaView !== 'power') return;
  const body = el('scada-power-body');
  if (!body) return;
  try {
    _scadaPowerCurrent = await api('GET', '/api/scada/power/current');
  } catch (err) {
    destroyPowerCharts();
    body.innerHTML = `<div class="placeholder-msg">Power source unavailable.<br>
      <span style="font-size:.85rem">${escHtml(err.message || '')}</span></div>`;
    return;
  }
  if (_scadaView !== 'power') return;
  if (_scadaPowerSite === 'all') renderPowerAll();
  else renderPowerSite(powerSites().find(s => s.id === _scadaPowerSite));
}

// ── All Sites: comparison + per-site status ──────────────────────────────────
function renderPowerAll() {
  destroyPowerCharts();
  const sites = powerSites();
  const evals = sites.map(s => ({ site: s, ev: evalPowerSite(s.meterId) }));
  const worst = evals.reduce((acc, e) => {
    const order = { na: 0, ok: 1, warn: 2, alarm: 3 };
    return order[e.ev.level] > order[acc] ? e.ev.level : acc;
  }, 'ok');

  const grid = evals.map(({ site, ev }) => {
    const kw = pv(site.meterId, powerGroup('active')?.total || 'Psum_kW');
    const badges = ev.issues.slice(0, 3).map(i => `<span class="power-badge">${escHtml(i)}</span>`).join('');
    return `<button class="power-site-card power-lvl-${ev.level}" data-power-site="${site.id}">
      <div class="power-site-top">
        <span class="scada-dot ${POWER_LEVEL_DOT[ev.level]}"></span>
        <span class="power-site-name">${escHtml(site.name)}</span>
        <span class="power-site-kw">${fmtNum(kw, 0)}<small> kW</small></span>
      </div>
      <div class="power-site-badges">${badges || '<span class="power-badge ok">Normal</span>'}</div>
    </button>`;
  }).join('');

  el('scada-power-body').innerHTML = `
    ${powerSystemBanner(worst, evals.filter(e => e.ev.level === 'alarm' || e.ev.level === 'warn').length)}
    <div class="scada-section-hdr">Total Active Power by Site (kW)</div>
    <div class="scada-chart-wrap"><canvas id="power-compare-canvas" class="scada-chart-canvas"></canvas></div>
    <div class="scada-section-hdr">Site Status</div>
    <div class="power-site-grid">${grid}</div>`;

  el('scada-power-body').querySelectorAll('[data-power-site]').forEach(c =>
    c.addEventListener('click', () => {
      _scadaPowerSite = c.dataset.powerSite;
      localStorage.setItem('scadaPowerSite', _scadaPowerSite);
      renderScadaPower();
    }));

  drawPowerCompareChart();
}

function powerSystemBanner(level, count) {
  const label = level === 'alarm' ? 'ALARM' : level === 'warn' ? 'WARNING' : level === 'na' ? 'NO DATA' : 'ALL NORMAL';
  const sub = level === 'ok' ? 'No active alerts' :
    level === 'na' ? 'Awaiting meter data' : `${count} site${count === 1 ? '' : 's'} need attention`;
  return `<div class="power-banner power-lvl-${level}">
    <span class="scada-dot ${POWER_LEVEL_DOT[level]}"></span>
    <span class="power-banner-label">${label}</span>
    <span class="power-banner-sub">${escHtml(sub)}</span>
  </div>`;
}

async function drawPowerCompareChart() {
  const canvas = el('power-compare-canvas');
  if (!canvas) return;
  await loadScadaVendor();
  if (!el('power-compare-canvas')) return;
  const sites = powerSites();
  const totalField = powerGroup('active')?.total || 'psum_kw';
  const c = scadaThemeColors();
  const data = sites.map(s => pv(s.meterId, totalField) ?? 0);
  const colors = sites.map(s => evalPowerSite(s.meterId).level === 'alarm' ? '#e53935'
    : evalPowerSite(s.meterId).level === 'warn' ? '#d9a300' : SCADA_COLORS[0]);
  const chart = new window.Chart(canvas.getContext('2d'), {
    type: 'bar',
    data: { labels: sites.map(s => s.name), datasets: [{ label: 'kW', data, backgroundColor: colors, borderRadius: 4 }] },
    options: {
      responsive: true, maintainAspectRatio: false, animation: false,
      plugins: { legend: { display: false },
        tooltip: { backgroundColor: c.surface, titleColor: c.text, bodyColor: c.text, borderColor: c.grid, borderWidth: 1 } },
      scales: { x: { ticks: { color: c.dim }, grid: { display: false } },
                y: { beginAtZero: true, ticks: { color: c.dim }, grid: { color: c.grid } } },
    },
  });
  _scadaPowerCharts.push(chart);
}

// ── Single site: diagnostics + stats + charts ────────────────────────────────
function powerGroup(key) { return (powerCfg().groups || []).find(g => g.key === key); }

async function renderPowerSite(site) {
  destroyPowerCharts();
  if (!site) { el('scada-power-body').innerHTML = '<div class="placeholder-msg">No data.</div>'; return; }
  const m = site.meterId;
  const ev = evalPowerSite(m);

  // Diagnostic cards
  const th = powerThresholds();
  const pf = pv(m, 'pf'), fr = pv(m, 'freq_hz');
  const vOut = ev.issues.some(i => /^Avg L/.test(i));
  const neg  = ['p1','p2','p3'].some(k => { const v = pv(m, k); return v != null && v < 0; });
  const diag = [
    powerDiagCard('Phase V Imbalance', ev.vimb == null ? '—' : ev.vimb.toFixed(1) + '%',
      ev.vimb != null && ev.vimb > (th.voltageImbalancePct ?? 2) ? 'warn' : 'ok'),
    powerDiagCard('Current Imbalance', ev.iimb == null ? '—' : ev.iimb.toFixed(1) + '%',
      ev.iimb != null && ev.iimb > (th.currentImbalancePct ?? 10) ? 'warn' : 'ok'),
    powerDiagCard('Power Factor', pf == null ? '—' : pf.toFixed(2),
      pf != null && pf < (th.pfMin ?? 0.85) ? 'warn' : 'ok'),
    powerDiagCard('Frequency', fr == null ? '—' : fr.toFixed(2) + ' Hz',
      fr != null && (fr < (th.freqMin ?? 59.95) || fr > (th.freqMax ?? 60.05)) ? 'alarm' : 'ok'),
    powerDiagCard('Voltage Range', vOut ? 'Out' : 'OK', vOut ? 'alarm' : 'ok'),
    powerDiagCard('Power Flow', neg ? 'Backfeed' : 'Forward', neg ? 'alarm' : 'ok'),
    powerDiagCard('Data', fmtAge(ev.age), ev.level === 'na' ? 'na'
      : ev.age > (th.staleAlarmSec ?? 300) ? 'alarm' : ev.age > (th.staleWarnSec ?? 120) ? 'warn' : 'ok'),
  ].join('');

  // Key stat tiles
  const stats = [
    powerStatTile('Total Active', fmtNum(pv(m, 'psum_kw'), 0), 'kW'),
    powerStatTile('Total Reactive', fmtNum(pv(m, 'qsum_kvar'), 0), 'kVAR'),
    powerStatTile('Total Apparent', fmtNum(pv(m, 'ssum_kva'), 0), 'kVA'),
    powerStatTile('Import Energy', fmtNum(pv(m, 'ep_imp_kwh'), 0), 'kWh', 'power-energy-delta'),
  ].join('');

  const lineGroups = (powerCfg().groups || []).filter(g => g.chart !== 'bar');
  const barGroups  = (powerCfg().groups || []).filter(g => g.chart === 'bar');
  const chartCards = [...lineGroups, ...barGroups].map(g =>
    `<div class="scada-section-hdr">${escHtml(g.label)}${g.unit ? ` (${escHtml(g.unit)})` : ''}</div>
     <div class="scada-chart-wrap"><canvas id="power-chart-${g.key}" class="scada-chart-canvas"></canvas></div>`
  ).join('');

  el('scada-power-body').innerHTML = `
    <div class="power-site-head">
      <span class="scada-dot ${POWER_LEVEL_DOT[ev.level]}"></span>
      <span class="power-site-headname">${escHtml(site.name)}</span>
      <span class="power-updated">Updated ${fmtAge(ev.age)} ago</span>
    </div>
    <div class="power-diag-grid">${diag}</div>
    <div class="scada-section-hdr">Live Readings</div>
    <div class="power-stat-grid">${stats}</div>
    ${chartCards}`;

  const range = powerActiveRange();
  if (range == null) {
    [...lineGroups, ...barGroups].forEach(g => {
      const cv = el('power-chart-' + g.key);
      if (cv) cv.closest('.scada-chart-wrap').innerHTML = '<div class="placeholder-msg">Set a custom range above, then tap Apply.</div>';
    });
    return;
  }
  lineGroups.forEach(g => drawPowerLineChart(el('power-chart-' + g.key), g, m, range));
  barGroups.forEach(g => drawPowerBarChart(el('power-chart-' + g.key), g, m));
  loadPowerEnergyDelta(m, range);
}

function powerDiagCard(label, value, level) {
  return `<div class="power-diag-card power-lvl-${level}">
    <div class="power-diag-label">${escHtml(label)}</div>
    <div class="power-diag-value">${escHtml(value)}</div>
  </div>`;
}
function powerStatTile(label, value, unit, id) {
  return `<div class="scada-sensor-tile">
    <div class="scada-sensor-label">${escHtml(label)}</div>
    <div class="scada-sensor-value"${id ? ` id="${id}"` : ''}>${escHtml(value)}</div>
    <div class="scada-sensor-unit">${escHtml(unit)}</div>
  </div>`;
}

// Import-energy delta over the selected range (last − first sample of EP_IMP_kWh).
async function loadPowerEnergyDelta(meterId, range) {
  try {
    const qs = scadaRangeQS(range);
    const r = await api('GET', `/api/scada/power/history?meter=${encodeURIComponent(meterId)}&fields=ep_imp_kwh&${qs}`);
    const pts = r.series?.EP_IMP_kWh || [];
    const elx = el('power-energy-delta');
    if (!elx || pts.length < 2) return;
    const delta = pts[pts.length - 1][1] - pts[0][1];
    elx.insertAdjacentHTML('afterend',
      `<div class="power-energy-sub">+${fmtNum(delta, 0)} kWh this range</div>`);
  } catch { /* non-critical */ }
}

async function drawPowerLineChart(canvas, group, meterId, range) {
  if (!canvas) return;
  try {
    await loadScadaVendor();
    if (!canvas.isConnected) return;
    const qs = scadaRangeQS(range);
    const r = await api('GET',
      `/api/scada/power/history?meter=${encodeURIComponent(meterId)}&fields=${encodeURIComponent(group.members.join(','))}&${qs}`);
    if (!canvas.isConnected) return;
    const series = r.series || {};
    const c = scadaThemeColors();
    const single = group.members.length === 1;
    const datasets = group.members.map((f, i) => {
      const color = SCADA_COLORS[i % SCADA_COLORS.length];
      const isTotal = f === group.total;
      return {
        label: powerFieldMeta(f).label,
        data: (series[f] || []).map(([t, v]) => ({ x: t, y: v })),
        borderColor: color,
        backgroundColor: single ? scadaGradientFill(color) : color + '22',
        borderWidth: isTotal ? 2.4 : 1.6, pointRadius: 0, tension: 0.25, fill: single,
      };
    });
    const yScale = { ticks: { color: c.dim }, grid: { color: c.grid } };
    if (group.yMin != null) yScale.min = group.yMin;
    if (group.yMax != null) yScale.max = group.yMax;
    const chart = new window.Chart(canvas.getContext('2d'), {
      type: 'line', data: { datasets },
      options: {
        responsive: true, maintainAspectRatio: false, animation: false,
        interaction: { mode: 'nearest', axis: 'x', intersect: false },
        plugins: {
          legend: { display: !single, labels: { color: c.text, boxWidth: 12, usePointStyle: true } },
          tooltip: { backgroundColor: c.surface, titleColor: c.text, bodyColor: c.text, borderColor: c.grid, borderWidth: 1 },
        },
        scales: {
          x: { type: 'time', time: { tooltipFormat: 'MMM d, h:mm a' },
               ticks: { color: c.dim, maxTicksLimit: 7, autoSkip: true }, grid: { color: c.grid } },
          y: yScale,
        },
      },
    });
    _scadaPowerCharts.push(chart);
  } catch (err) {
    if (canvas.isConnected) canvas.closest('.scada-chart-wrap').innerHTML =
      `<div class="placeholder-msg">Failed to load.</div>`;
  }
}

// Demand is shown as a snapshot bar chart of current register values.
async function drawPowerBarChart(canvas, group, meterId) {
  if (!canvas) return;
  await loadScadaVendor();
  if (!canvas.isConnected) return;
  const c = scadaThemeColors();
  const labels = group.members.map(f => powerFieldMeta(f).label || f);
  const data = group.members.map(f => pv(meterId, f) ?? 0);
  const colors = group.members.map((_, i) => SCADA_COLORS[i % SCADA_COLORS.length]);
  const chart = new window.Chart(canvas.getContext('2d'), {
    type: 'bar',
    data: { labels, datasets: [{ data, backgroundColor: colors, borderRadius: 4 }] },
    options: {
      responsive: true, maintainAspectRatio: false, animation: false,
      plugins: { legend: { display: false },
        tooltip: { backgroundColor: c.surface, titleColor: c.text, bodyColor: c.text, borderColor: c.grid, borderWidth: 1,
          callbacks: { label: ctx => `${ctx.parsed.y} ${powerFieldMeta(group.members[ctx.dataIndex]).unit || ''}` } } },
      scales: { x: { ticks: { color: c.dim }, grid: { display: false } },
                y: { beginAtZero: true, ticks: { color: c.dim }, grid: { color: c.grid } } },
    },
  });
  _scadaPowerCharts.push(chart);
}

// ── Alarms tab ────────────────────────────────────────────────────────────────
// Set points per plant (A / B side FB, TR, AB levels, building temps and A-side
// air PSI) next to the live value, the alarms that are open or not yet
// acknowledged, and the recent log. The server does the alarming and Pushover
// (see "SCADA Alarms" in server.js); this tab only edits set points (anyone)
// and acknowledges (anyone; who is saved). 0 or blank = that alarm is off.
let _scadaAlarmData  = null;
let _scadaAlarmTimer = null;
let _scadaAlarmPlantsDrawn = false;
const SCADA_ALARM_POLL_MS = 10000;

function startScadaAlarmPoll() {
  stopScadaAlarmPoll();
  loadScadaAlarms();
  _scadaAlarmTimer = setInterval(loadScadaAlarms, SCADA_ALARM_POLL_MS);
}
function stopScadaAlarmPoll() { clearInterval(_scadaAlarmTimer); _scadaAlarmTimer = null; }

async function loadScadaAlarms() {
  try {
    _scadaAlarmData = await api('GET', '/api/scada/alarms');
  } catch {
    if (_scadaView === 'alarms' && !_scadaAlarmData) {
      const b = el('scada-al-body');
      if (b) b.innerHTML = '<div class="placeholder-msg">Failed to load.</div>';
    }
    return;
  }
  updateScadaAlarmBadge();
  if (_scadaView !== 'alarms') return;
  if (!_scadaAlarmPlantsDrawn) drawScadaAlarmPlants();
  patchScadaAlarmLists();
  patchScadaAlarms();
}

const scadaAlarmUnacked = () => (_scadaAlarmData?.active || []).filter(a => !a.acknowledged_at).length;
function updateScadaAlarmBadge() {
  const n = scadaAlarmUnacked();
  document.querySelectorAll('[data-scada-tab="alarms"]').forEach(b => {
    let badge = b.querySelector('.scada-tab-badge');
    if (!n) { badge?.remove(); return; }
    if (!badge) { badge = document.createElement('span'); badge.className = 'scada-tab-badge'; b.appendChild(badge); }
    badge.textContent = n > 99 ? '99+' : String(n);
  });
}

function renderScadaAlarms() {
  _scadaView = 'alarms';
  _scadaAlarmPlantsDrawn = false;
  el('scada-body').innerHTML = scadaTabsHtml('alarms') + `
    <div id="scada-al-body">
      <div id="scada-al-status"></div>
      <div class="scada-section-hdr scada-al-hdr">Active alarms
        <button type="button" class="btn btn-save btn-sm hidden" id="scada-al-ackall">Acknowledge All</button></div>
      <div id="scada-al-active"><div class="placeholder-msg">Loading…</div></div>
      <div class="scada-section-hdr">Set points</div>
      <p class="scada-al-note">An alarm is sent when a reading stays at or above its high set point (or at or below
        its low one) for 1 minute. 0 or blank turns that alarm off. Motor control fail and skid fail alarm as soon as they turn on.
        <span id="scada-al-commnote"></span></p>
      <div id="scada-al-door" class="scada-al-door"></div>
      <div id="scada-al-plants"><div class="placeholder-msg">Loading…</div></div>
      <div class="scada-section-hdr">Today's alarms</div>
      <div id="scada-al-recent"><div class="placeholder-msg">Loading…</div></div>
      <div class="scada-section-hdr">Alarm history by plant</div>
      <div class="scada-tabs scada-al-ptabs" id="scada-al-ptabs"></div>
      <div id="scada-al-hist"></div>
    </div>`;
  _scadaAlarmHist = null;
  wireScadaTabs();
  updateScadaAlarmBadge();
  el('scada-al-ackall').addEventListener('click', () => scadaAckAlarm('all'));
  el('scada-al-ptabs').addEventListener('click', e => {
    const b = e.target.closest('[data-al-ptab]');
    if (b) openScadaAlarmHistory(Number(b.dataset.alPtab));
  });
  el('scada-al-body').addEventListener('click', e => {
    const b = e.target.closest('[data-al-ack]');
    if (b) scadaAckAlarm(b.dataset.alAck, b);
  });
  if (_scadaAlarmData) { drawScadaAlarmPlants(); patchScadaAlarmLists(); patchScadaAlarms(); }
  loadScadaAlarms();
}

const scadaAlarmFmtNum = (v, unit) => (v == null || !isFinite(v) ? '—' : unit === '°F' ? String(Math.round(v)) : Number(v).toFixed(2));
const scadaAlarmSpVal = v => (Number(v) ? String(Number(v)) : '');
function scadaAlarmTime(ts) {
  if (!ts) return '';
  const d = new Date(ts), today = new Date().toDateString() === d.toDateString();
  return d.toLocaleString('en-US', today ? { hour: 'numeric', minute: '2-digit' } : { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

// One collapsible section per plant; drawn once per visit so typing isn't
// overwritten by the 10 s refresh (only the live values and lists update).
function drawScadaAlarmPlants() {
  const box = el('scada-al-plants');
  if (!box || !_scadaAlarmData) return;
  _scadaAlarmPlantsDrawn = true;
  drawScadaDoorCard();
  const open = new Set([...box.querySelectorAll('.list-section:not(.collapsed)')].map(s => s.dataset.plant));
  box.innerHTML = '';
  for (const plant of _scadaAlarmData.plants) {
    const rows = plant.sides.flatMap(s => s.points.map(p => `
      <tr data-al-site="${escHtml(s.site_id)}" data-al-point="${escHtml(p.point)}">
        <td class="scada-al-pt">${s.side} ${escHtml(p.label.replace(' Level', ''))} <span class="scada-al-unit">${escHtml(p.unit)}</span></td>
        <td class="scada-al-live" data-al-live>—</td>
        <td><input type="number" step="any" inputmode="decimal" class="ctrl-input ctrl-input-sm scada-al-in" data-al-hi
              value="${scadaAlarmSpVal(p.high_sp)}" placeholder="off" aria-label="${s.side} ${escHtml(p.label)} high set point"></td>
        <td>${p.low ? `<input type="number" step="any" inputmode="decimal" class="ctrl-input ctrl-input-sm scada-al-in" data-al-lo
              value="${scadaAlarmSpVal(p.low_sp)}" placeholder="off" aria-label="${s.side} ${escHtml(p.label)} low set point">`
              : '<span class="scada-al-na">—</span>'}</td>
      </tr>`).concat(`
      <tr data-al-door="${escHtml(s.site_id)}">
        <td class="scada-al-pt">${s.side} Door</td>
        <td class="scada-al-live" data-al-door-live>—</td>
        <td colspan="2" class="scada-al-na scada-al-door-note">Armed hours above</td>
      </tr>`)).join('');
    const last = plant.sides.flatMap(s => s.points).filter(p => p.updated_at)
      .sort((a, b) => new Date(b.updated_at) - new Date(a.updated_at))[0];
    const section = document.createElement('div');
    section.className = 'list-section' + (open.has(String(plant.num)) ? '' : ' collapsed');
    section.dataset.plant = String(plant.num);
    section.innerHTML = `
      <div class="list-section-header"><span>${escHtml(plant.name)} <span class="scada-al-sec-count" data-al-count></span></span><span class="section-chevron">&#9660;</span></div>
      <div class="list-section-items">
        <div class="scada-al-tablewrap"><table class="scada-al-table">
          <thead><tr><th>Point</th><th>Live</th><th>High</th><th>Low</th></tr></thead>
          <tbody>${rows}</tbody></table></div>
        <div class="scada-al-foot">
          <span class="scada-al-updated">${last ? `Last changed by ${escHtml(last.updated_by || '?')} · ${escHtml(scadaAlarmTime(last.updated_at))}` : ''}</span>
          <div class="error-msg hidden" data-al-err></div>
          <button type="button" class="btn btn-save" data-al-save>Save ${escHtml(plant.name)}</button>
        </div>
      </div>`;
    section.querySelector('.list-section-header').addEventListener('click', () => section.classList.toggle('collapsed'));
    section.querySelector('[data-al-save]').addEventListener('click', e => saveScadaAlarmPlant(section, e.currentTarget));
    box.appendChild(section);
  }
  if (!_scadaAlarmData.plants.length) box.innerHTML = '<div class="placeholder-msg">No pumping plants found.</div>';
}

// Live values from the SSE stream (same feed as the Overview); red when past an
// enabled set point.
function patchScadaAlarms() {
  if (_scadaView !== 'alarms' || !_scadaAlarmData) return;
  for (const plant of _scadaAlarmData.plants) for (const s of plant.sides) {
    const site = _scadaConfig.sites.find(x => x.id === s.site_id);
    for (const p of s.points) {
      const tr = el('scada-al-plants')?.querySelector(`tr[data-al-site="${s.site_id}"][data-al-point="${p.point}"]`);
      const cell = tr?.querySelector('[data-al-live]');
      if (!cell || !site) continue;
      const v = scadaVal(scadaSensorPath(site, p.point));
      cell.textContent = scadaAlarmFmtNum(v, p.unit);
      const hi = Number(p.high_sp) || 0, lo = p.low ? Number(p.low_sp) || 0 : 0;
      cell.classList.toggle('scada-al-over', v != null && ((hi && v >= hi) || (lo && v <= lo)));
    }
  }
}

// Door intrusion armed hours — one range for every plant, every day.
// Validation: both times or neither (checked on the server too).
const scadaTime12 = hm => { if (!hm) return ''; const [h, m] = hm.split(':').map(Number); return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`; };
function drawScadaDoorCard() {
  const box = el('scada-al-door');
  if (!box || !_scadaAlarmData) return;
  const d = _scadaAlarmData.door || {};
  box.innerHTML = `
    <div class="scada-al-door-head">Door intrusion — armed hours</div>
    <p class="scada-al-note">During these hours (every day, all plants) a door opening, or a door still open when they start,
      alarms right away and keeps paging until acknowledged. Leave both blank to turn door alarms off; the same start and end = armed all day.</p>
    <div class="scada-al-door-row">
      <label>From <input type="time" class="ctrl-input ctrl-input-sm" id="scada-al-door-start" value="${escHtml(d.start || '')}"></label>
      <label>to <input type="time" class="ctrl-input ctrl-input-sm" id="scada-al-door-end" value="${escHtml(d.end || '')}"></label>
    </div>
    <div class="scada-al-door-status" id="scada-al-door-status"></div>
    <div class="error-msg hidden" id="scada-al-door-err"></div>
    <button type="button" class="btn btn-save" id="scada-al-door-save">Save Armed Hours</button>`;
  el('scada-al-door-save').addEventListener('click', e => saveScadaDoorSchedule(e.currentTarget));
  patchScadaDoorStatus();
}
function patchScadaDoorStatus() {
  const st = el('scada-al-door-status'), d = _scadaAlarmData?.door;
  if (!st || !d) return;
  const range = d.start && d.end ? (d.start === d.end ? 'all day' : `${scadaTime12(d.start)} – ${scadaTime12(d.end)}`) : '';
  st.innerHTML = [
    !range ? '<strong>Door alarms are off.</strong>'
      : d.armed ? `<strong class="scada-al-txt-active">Armed now</strong> (${escHtml(range)})` : `Not armed now — arms at ${escHtml(scadaTime12(d.start))}`,
    d.updated_by ? `Last changed by ${escHtml(d.updated_by)} · ${escHtml(scadaAlarmTime(d.updated_at))}` : '',
  ].filter(Boolean).join(' · ');
}
async function saveScadaDoorSchedule(btn) {
  const errEl = el('scada-al-door-err');
  errEl.classList.add('hidden');
  const start = el('scada-al-door-start').value, end = el('scada-al-door-end').value;
  if (!!start !== !!end) { errEl.textContent = 'Enter both a start and an end time, or leave both blank to turn door alarms off.'; errEl.classList.remove('hidden'); return; }
  const done = beginSave(btn);
  try {
    const r = await api('PUT', '/api/scada/alarms/door-schedule', { start, end });
    _scadaAlarmData.door = r;
    patchScadaDoorStatus();
    showToast(start ? 'Armed hours saved' : 'Door alarms turned off', 'success');
  } catch (err) {
    errEl.textContent = err.message; errEl.classList.remove('hidden');
  } finally { done(); }
}

function scadaAlarmItemHtml(a, withAck) {
  const active = !a.cleared_at;
  const sent = [...new Set((a.notifications || []).flatMap(n => n.sent || []))];
  const err = (a.notifications || []).map(n => n.error).filter(Boolean).pop();
  const meta = [
    scadaAlarmTime(a.triggered_at),
    active ? '<strong class="scada-al-txt-active">Active</strong>' : `Cleared ${escHtml(scadaAlarmTime(a.cleared_at))}`,
    a.acknowledged_at ? `Acknowledged by ${escHtml(a.acknowledged_by || '?')} · ${escHtml(scadaAlarmTime(a.acknowledged_at))}` : '',
    !a.notify ? 'Notifications were off' : sent.length ? `Sent to ${escHtml(sent.join(', '))}` : '',
    err ? `<span class="scada-al-txt-err">Pushover: ${escHtml(err)}</span>` : '',
  ].filter(Boolean).join(' · ');
  const dot = active ? 'scada-dot-alarm' : a.acknowledged_at ? 'scada-dot-ok' : 'scada-dot-idle';
  return `<div class="scada-al-item${active ? ' active' : ''}">
    <span class="scada-dot ${dot}"></span>
    <div class="scada-al-main">
      <div class="scada-al-title">${escHtml(a.plant || '')} · ${escHtml(a.label || a.alarm_type)}</div>
      ${a.message ? `<div class="scada-al-msg">${escHtml(a.message)}</div>` : ''}
      <div class="scada-al-meta">${meta}</div>
    </div>
    ${withAck && !a.acknowledged_at ? `<button type="button" class="btn btn-save btn-sm" data-al-ack="${a.history_id}">Acknowledge</button>` : ''}
  </div>`;
}

function patchScadaAlarmLists() {
  const d = _scadaAlarmData;
  if (!d || !el('scada-al-active')) return;
  const notes = [];
  if (!d.influx) notes.push('The SCADA data source isn’t connected, so nothing is being checked.');
  if (!d.enabled) notes.push('Alarm notifications are off, so alarms show here but no Pushover messages are sent (Settings → SCADA Alarms).');
  else if (!d.ready) notes.push('Alarm notifications are on, but the Pushover token or call order isn’t set up (Settings → SCADA Alarms).');
  el('scada-al-status').innerHTML = notes.map(n => `<div class="scada-al-banner">${escHtml(n)}</div>`).join('');
  el('scada-al-commnote').textContent = d.comm_enabled
    ? `A plant that sends no data for ${d.comm_min} minutes sends a Lost Communication alarm.`
    : 'Lost communication alarms are off.';
  el('scada-al-active').innerHTML = d.active.length
    ? d.active.map(a => scadaAlarmItemHtml(a, true)).join('') : '<div class="placeholder-msg">No active alarms found.</div>';
  el('scada-al-ackall').classList.toggle('hidden', scadaAlarmUnacked() < 2);
  el('scada-al-recent').innerHTML = d.recent.length
    ? d.recent.map(a => scadaAlarmItemHtml(a, false)).join('') : '<div class="placeholder-msg">No alarms found today.</div>';
  drawScadaAlarmPlantTabs();
  // Keep an open plant's history current while only its first page is shown
  if (_scadaAlarmHist && !_scadaAlarmHist.loading && _scadaAlarmHist.pages === 1) loadScadaAlarmHistory(false, true);
  patchScadaDoorStatus();
  for (const plant of d.plants) for (const s of plant.sides) {
    const cell = el('scada-al-plants').querySelector(`tr[data-al-door="${s.site_id}"] [data-al-door-live]`);
    if (!cell) continue;
    cell.textContent = s.door == null ? '—' : s.door ? 'Open' : 'Closed';
    cell.classList.toggle('scada-al-over', s.door === true);
  }
  // Per-plant count of open alarms in the section header
  for (const sec of el('scada-al-plants').querySelectorAll('.list-section')) {
    const plant = d.plants.find(p => String(p.num) === sec.dataset.plant);
    const ids = new Set((plant?.sides || []).map(s => s.site_id));
    const n = d.active.filter(a => ids.has(a.site_id) && !a.cleared_at).length;
    const c = sec.querySelector('[data-al-count]');
    if (c) c.textContent = n ? `· ${n} active` : '';
  }
}

// Validation: numbers only; where both are set, low must be below high
// (checked on the server too). 0 / blank = off.
async function saveScadaAlarmPlant(section, btn) {
  const errEl = section.querySelector('[data-al-err]');
  errEl.classList.add('hidden');
  const setpoints = [];
  for (const tr of section.querySelectorAll('tr[data-al-site]')) {   // door rows have no set points
    const hiIn = tr.querySelector('[data-al-hi]'), loIn = tr.querySelector('[data-al-lo]');
    const hi = hiIn.value.trim() === '' ? 0 : Number(hiIn.value), lo = !loIn || loIn.value.trim() === '' ? 0 : Number(loIn.value);
    const name = tr.querySelector('.scada-al-pt').textContent.trim();
    if (!isFinite(hi) || !isFinite(lo)) { errEl.textContent = `${name}: enter a number`; errEl.classList.remove('hidden'); return; }
    if (hi && lo && lo >= hi) { errEl.textContent = `${name}: the low set point must be below the high one`; errEl.classList.remove('hidden'); return; }
    setpoints.push({ site_id: tr.dataset.alSite, point: tr.dataset.alPoint, high_sp: hi, low_sp: lo });
  }
  const done = beginSave(btn);
  try {
    await api('PUT', '/api/scada/alarms/setpoints', { setpoints });
    showToast('Set points saved', 'success');
    await loadScadaAlarms();
    _scadaAlarmPlantsDrawn = false;
    drawScadaAlarmPlants(); patchScadaAlarmLists(); patchScadaAlarms();
  } catch (err) {
    errEl.textContent = err.message; errEl.classList.remove('hidden');
  } finally { done(); }
}

// ── Alarm history by plant: tabs 1–7; tapping one lists every alarm from that
// plant (newest first, 50 at a time); tapping it again hides the list.
let _scadaAlarmHist = null;   // { plant, alarms, more, pages, loading }
function drawScadaAlarmPlantTabs() {
  const box = el('scada-al-ptabs');
  if (!box || !_scadaAlarmData) return;
  const cur = _scadaAlarmHist?.plant;
  const html = _scadaAlarmData.plants.map(p =>
    `<button type="button" class="scada-tab${p.num === cur ? ' active' : ''}" data-al-ptab="${p.num}" aria-pressed="${p.num === cur}">PP ${p.num}</button>`).join('');
  if (box.innerHTML !== html) box.innerHTML = html;
}
function openScadaAlarmHistory(num) {
  if (_scadaAlarmHist?.plant === num) { _scadaAlarmHist = null; el('scada-al-hist').innerHTML = ''; drawScadaAlarmPlantTabs(); return; }
  _scadaAlarmHist = { plant: num, alarms: [], more: false, pages: 0, loading: false };
  drawScadaAlarmPlantTabs();
  el('scada-al-hist').innerHTML = '<div class="placeholder-msg">Loading…</div>';
  loadScadaAlarmHistory(false);
}
// more: fetch the next page; refresh: quietly reload the first page
async function loadScadaAlarmHistory(more, refresh = false) {
  const h = _scadaAlarmHist;
  if (!h || h.loading) return;
  h.loading = true;
  const btn = el('scada-al-hist-more');
  if (btn && more) btn.disabled = true;
  try {
    const before = more && h.alarms.length ? `&before=${h.alarms[h.alarms.length - 1].history_id}` : '';
    const r = await api('GET', `/api/scada/alarms/history?plant=${h.plant}${before}`);
    if (_scadaAlarmHist !== h) return;                 // switched plant meanwhile
    h.alarms = more ? h.alarms.concat(r.alarms) : r.alarms;
    h.more = r.more; h.pages = more ? h.pages + 1 : 1;
    drawScadaAlarmHistory();
  } catch {
    if (_scadaAlarmHist === h && !refresh) el('scada-al-hist').innerHTML = '<div class="placeholder-msg">Failed to load.</div>';
  } finally { h.loading = false; }
}
function drawScadaAlarmHistory() {
  const h = _scadaAlarmHist, box = el('scada-al-hist');
  if (!h || !box) return;
  const name = _scadaAlarmData?.plants.find(p => p.num === h.plant)?.name || `Pumping Plant ${h.plant}`;
  box.innerHTML = !h.alarms.length
    ? `<div class="placeholder-msg">No alarms found for ${escHtml(name)}.</div>`
    : h.alarms.map(a => scadaAlarmItemHtml(a, false)).join('')
      + (h.more ? '<button type="button" class="btn scada-al-more" id="scada-al-hist-more">Load more</button>' : '');
  el('scada-al-hist-more')?.addEventListener('click', () => loadScadaAlarmHistory(true));
}

async function scadaAckAlarm(id, btn) {
  const done = beginSave(btn || el('scada-al-ackall'), 'Acknowledging…');
  try {
    const r = await api('POST', `/api/scada/alarms/${id}/ack`);
    if (r.already) showToast(`Already acknowledged by ${r.acknowledged_by || 'someone'}`, 'info');
    await loadScadaAlarms();
  } catch (err) {
    showToast(err.message || 'Failed to acknowledge', 'error');
  } finally { done(); }
}
