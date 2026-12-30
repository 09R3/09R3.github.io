require('dotenv').config();
// Prefer IPv4 when a host name has both: a server whose IPv6 route doesn't
// actually work otherwise stalls on outbound HTTPS (e.g. Pushover) until timeout.
require('dns').setDefaultResultOrder('ipv4first');
const express      = require('express');
const { Pool }     = require('pg');
const bcrypt       = require('bcryptjs');
const crypto       = require('crypto');
const cookieParser = require('cookie-parser');
const path         = require('path');
const fs           = require('fs');
const multer       = require('multer');
const XLSX         = require('xlsx');
const msal         = require('@azure/msal-node');
const { InfluxDB } = require('@influxdata/influxdb-client');

// ── Microsoft Entra ID (Azure AD) ────────────────────────────────────────────
const msalEnabled = !!(
  process.env.AZURE_CLIENT_ID &&
  process.env.AZURE_TENANT_ID &&
  process.env.AZURE_CLIENT_SECRET
);
let msalCca = null;
if (msalEnabled) {
  msalCca = new msal.ConfidentialClientApplication({
    auth: {
      clientId:     process.env.AZURE_CLIENT_ID,
      authority:    `https://login.microsoftonline.com/${process.env.AZURE_TENANT_ID}`,
      clientSecret: process.env.AZURE_CLIENT_SECRET,
    }
  });
}

// All roles with supervisor-level access (declared here so routes below can reference it)
const SUPERVISOR_ROLES = ['supervisor', 'admin', 'water-planner'];

// Default SCADA Dashboard access if the `scada_roles` app_setting is unset.
// The live allow-list is admin-managed via Settings (see getScadaRoles).
const SCADA_ROLES = ['admin'];

const app = express();
app.use(express.json());
app.use(cookieParser());
app.set('trust proxy', 1);
app.use(express.static(path.join(__dirname, 'public')));

// ── SCADA Dashboard (InfluxDB) ─────────────────────────────────────────────────
// Reads live PLC data from InfluxDB (written by the Python pollers). The browser
// never sees Influx tag paths — only the config tree below (with the tag-path
// builders kept server-side). Influx connection comes from .env; if it's missing,
// the /api/scada/* routes return 503 and the UI shows "source unavailable".
const SCADA_CONFIG = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'scada-config.json'), 'utf8')); }
  catch (e) { console.warn('SCADA config not loaded:', e.message); return null; }
})();
const INFLUX_BUCKET = process.env.INFLUX_BUCKET || 'plc-data';

let _influxQuery = null;
function getInfluxQuery() {
  if (_influxQuery) return _influxQuery;
  const url = process.env.INFLUX_URL, token = process.env.INFLUX_TOKEN;
  if (!url || !token) return null;
  _influxQuery = new InfluxDB({ url, token }).getQueryApi(process.env.INFLUX_ORG || 'scada-org');
  return _influxQuery;
}

// Step n's flow tag is SCADA_STEP_FLOW_TAGS[n-1] (Skid.Flw2 is step 1).
const SCADA_STEP_FLOW_TAGS = ['Flw2', 'Flw3', 'Flw4', 'Flw5', 'Flw6'];

// Every display tag-path the UI needs: sensors (X.SCL.PV) + per-pump bits.
function scadaAllTagPaths(config) {
  const sensors = config.defaultSensors || [];
  const tags = [];
  for (const site of config.sites) {
    const siteSensors = site.sensors || sensors;
    for (const sensor of siteSensors) tags.push(`${site.influxSite}.${sensor}.SCL.PV`);
    for (const pump of site.pumps) {
      tags.push(
        `${site.influxSite}.${pump}.MTR.Cntrl.Run`,
        `${site.influxSite}.${pump}.MTR.Cntrl.Fail`,
        `${site.influxSite}.${pump}.MTR.Spd.SCL.PV`,
        `${site.influxSite}.${pump}.SBVlv.Cntrl.Enable`,
        `${site.influxSite}.${pump}.SBVlv.Cntrl.O_Cmd`,  // siphon breaker: true = closed
      );
    }
    // Skid-level status (A plants): downstream-override disable + forward/reverse
    // mode, the active flow step (Seq, 0 = none) and each step's flow (Flw2–Flw6
    // are steps 1–5).
    if (/A$/.test(site.influxSite)) {
      tags.push(`${site.influxSite}.Skid.DSDis`, `${site.influxSite}.Skid.FRmode`,
                `${site.influxSite}.Skid.Seq`,
                ...SCADA_STEP_FLOW_TAGS.map(f => `${site.influxSite}.Skid.${f}`));
    }
  }
  return tags;
}

// Allow-list of every tag the history endpoint may query. Because tag paths are
// interpolated into Flux, we only accept known paths (prevents Flux injection).
// Also covers the analog .SCL.Raw sensors used by the scaling-test tool.
let _scadaAllowedTags = null;
function scadaAllowedTagSet() {
  if (_scadaAllowedTags) return _scadaAllowedTags;
  const set = new Set(SCADA_CONFIG ? scadaAllTagPaths(SCADA_CONFIG) : []);
  if (SCADA_CONFIG) {
    for (const site of SCADA_CONFIG.sites)
      for (const sensor of SCADA_RAW_SENSORS)
        set.add(`${site.influxSite}.${sensor}.SCL.Raw`);
  }
  _scadaAllowedTags = set;
  return set;
}

// Latest value per tag. Chunks of 20 avoid Flux's "program nested too deep" error.
async function scadaGetCurrent(tagPaths) {
  const qApi = getInfluxQuery();
  if (!qApi) throw new Error('InfluxDB not configured');
  const CHUNK = 20;
  const result = {};
  for (let i = 0; i < tagPaths.length; i += CHUNK) {
    const chunk = tagPaths.slice(i, i + CHUNK);
    const filter = chunk.map(t => `r.tag == "${t}"`).join(' or ');
    const flux = `
      from(bucket: "${INFLUX_BUCKET}")
        |> range(start: -5m)
        |> filter(fn: (r) => r._measurement == "plc_tags" and r._field == "value")
        |> filter(fn: (r) => ${filter})
        |> last()`;
    for await (const { values, tableMeta } of qApi.iterateRows(flux)) {
      const row = tableMeta.toObject(values);
      result[row.tag] = { v: row._value, t: new Date(row._time).getTime() };
    }
  }
  return result;
}

// Preset range → Flux relative-start string, shared by the history/runtime helpers.
const SCADA_RANGE_START = { '1h':'-1h','8h':'-8h','12h':'-12h','6h':'-6h','24h':'-24h','7d':'-7d','30d':'-30d' };

// Aggregated history for one tag. mean for analog, max for status bits.
// Pick aggregation window automatically from span (targets ~200–300 points).
function calcAggEvery(startMs, endMs) {
  const hrs = (endMs - startMs) / 3600000;
  if (hrs <= 2)       return '30s';
  if (hrs <= 12)      return '2m';
  if (hrs <= 48)      return '5m';
  if (hrs <= 7 * 24)  return '30m';
  if (hrs <= 30 * 24) return '2h';
  return '6h';
}

// rangeOpts: preset string ('1h'…'30d') OR { start: ISO, end: ISO } for custom.
async function scadaGetHistory(tagPath, rangeOpts) {
  const qApi = getInfluxQuery();
  if (!qApi) throw new Error('InfluxDB not configured');
  const isStatus = /\.(Run|Fail|Enable)$/.test(tagPath);
  // Status bits: max (any "on" in the window shows). Skid.Seq is a step number,
  // so averaging would invent steps in between — take the window's last value.
  const aggFn = isStatus ? 'max' : /\.Skid\.Seq$/.test(tagPath) ? 'last' : 'mean';
  let rangeClause, every;
  if (typeof rangeOpts === 'object') {
    const s = new Date(rangeOpts.start); const e = new Date(rangeOpts.end);
    if (isNaN(s) || isNaN(e)) throw new Error('invalid custom range');
    rangeClause = `range(start: ${s.toISOString()}, stop: ${e.toISOString()})`;
    every = calcAggEvery(s.getTime(), e.getTime());
  } else {
    const everyMap = { '1h':'30s','8h':'2m','12h':'2m','6h':'2m','24h':'5m','7d':'30m','30d':'2h' };
    rangeClause = `range(start: ${SCADA_RANGE_START[rangeOpts] || '-1h'})`;
    every = everyMap[rangeOpts] || '30s';
  }
  const flux = `
    from(bucket: "${INFLUX_BUCKET}")
      |> ${rangeClause}
      |> filter(fn: (r) => r._measurement == "plc_tags" and r.tag == "${tagPath}" and r._field == "value")
      |> aggregateWindow(every: ${every}, fn: ${aggFn}, createEmpty: false)`;
  const points = [];
  for await (const { values, tableMeta } of qApi.iterateRows(flux)) {
    const row = tableMeta.toObject(values);
    points.push([new Date(row._time).getTime(), row._value]);
  }
  return points;
}

async function scadaGetRuntime(tagPaths, rangeOpts) {
  const qApi = getInfluxQuery();
  if (!qApi) throw new Error('InfluxDB not configured');
  let rangeClause;
  if (typeof rangeOpts === 'object') {
    const s = new Date(rangeOpts.start); const e = new Date(rangeOpts.end);
    if (isNaN(s) || isNaN(e)) throw new Error('invalid custom range');
    rangeClause = `range(start: ${s.toISOString()}, stop: ${e.toISOString()})`;
  } else {
    rangeClause = `range(start: ${SCADA_RANGE_START[rangeOpts] || '-24h'})`;
  }
  const result = {};
  const CHUNK = 10;
  for (let i = 0; i < tagPaths.length; i += CHUNK) {
    const chunk = tagPaths.slice(i, i + CHUNK);
    const filter = chunk.map(t => `r.tag == "${t}"`).join(' or ');
    const flux = `
      from(bucket: "${INFLUX_BUCKET}")
        |> ${rangeClause}
        |> filter(fn: (r) => r._measurement == "plc_tags" and r._field == "value")
        |> filter(fn: (r) => ${filter})
        |> integral(unit: 1s)`;
    for await (const { values, tableMeta } of qApi.iterateRows(flux)) {
      const row = tableMeta.toObject(values);
      if (row.tag) result[row.tag] = (row._value || 0) / 3600;
    }
  }
  return result;
}

// Reverse-flow hours per pump for an A-plant. A pump accrues reverse time only
// while the plant is in reverse mode (Skid.FRmode true) AND that pump's siphon
// breaker is closed (SBVlv.Cntrl.O_Cmd true). Both are step (boolean) signals,
// so we sample them onto a uniform grid (last value, carried forward for gaps)
// and count the windows where both are true. count * gridSeconds → reverse time.
// This is correct across forward↔reverse transitions, unlike subtracting two
// independent integrals.
function reverseGridSeconds(spanHours) {
  if (spanHours <= 24)      return 30;
  if (spanHours <= 48)      return 60;
  if (spanHours <= 7 * 24)  return 120;
  if (spanHours <= 30 * 24) return 600;
  return 1800;
}

async function scadaGetReverseHours(influxSite, rangeOpts, pumps) {
  const qApi = getInfluxQuery();
  if (!qApi) throw new Error('InfluxDB not configured');

  let rangeClause, spanHours;
  if (typeof rangeOpts === 'object') {
    const s = new Date(rangeOpts.start); const e = new Date(rangeOpts.end);
    if (isNaN(s) || isNaN(e)) throw new Error('invalid custom range');
    rangeClause = `range(start: ${s.toISOString()}, stop: ${e.toISOString()})`;
    spanHours = (e.getTime() - s.getTime()) / 3600000;
  } else {
    const hrsMap   = { '1h':1,'8h':8,'12h':12,'6h':6,'24h':24,'7d':168,'30d':720 };
    rangeClause = `range(start: ${SCADA_RANGE_START[rangeOpts] || '-24h'})`;
    spanHours   = hrsMap[rangeOpts] || 24;
  }
  const grid = reverseGridSeconds(spanHours);

  const frTag      = `${influxSite}.Skid.FRmode`;
  const siphonTags = pumps.map(p => `${influxSite}.${p}.SBVlv.Cntrl.O_Cmd`);
  const allTags    = [frTag, ...siphonTags];
  const filter     = allTags.map(t => `r.tag == "${t}"`).join(' or ');

  const flux = `
    from(bucket: "${INFLUX_BUCKET}")
      |> ${rangeClause}
      |> filter(fn: (r) => r._measurement == "plc_tags" and r._field == "value")
      |> filter(fn: (r) => ${filter})
      |> aggregateWindow(every: ${grid}s, fn: last, createEmpty: true)`;

  // Bucket every (tag, window) into a time-keyed map so we can AND across tags.
  const byTime = new Map(); // timeMs → { tag: value }
  for await (const { values, tableMeta } of qApi.iterateRows(flux)) {
    const row = tableMeta.toObject(values);
    if (!row.tag) continue;
    const t = new Date(row._time).getTime();
    let slot = byTime.get(t);
    if (!slot) { slot = {}; byTime.set(t, slot); }
    slot[row.tag] = row._value;
  }

  const times = [...byTime.keys()].sort((a, b) => a - b);
  const counts = {}; pumps.forEach(p => { counts[p] = 0; });
  const last = {}; // tag → last seen non-null value (LOCF for step signals)
  for (const t of times) {
    const slot = byTime.get(t);
    for (const tag of allTags) {
      if (slot[tag] != null) last[tag] = slot[tag];
    }
    if (!(last[frTag] > 0.5)) continue; // plant not in reverse this window
    pumps.forEach((p, i) => { if (last[siphonTags[i]] > 0.5) counts[p]++; });
  }

  const result = {};
  pumps.forEach(p => { result[p] = (counts[p] * grid) / 3600; });
  return result;
}

// Time an A-plant spent in each flow step (Skid.Seq: 0 = no step, 1–5) over a
// range. Seq is a step signal, so it's sampled onto a grid (last value per
// window, carried forward through gaps) and each window's length is credited to
// the step in force. The value going into the range comes from the last reading
// before it, so a step that started earlier still counts from the range start.
// Returns { seconds: { "0": s, "1": s, … }, start, end }.
async function scadaGetStepSeconds(influxSite, rangeOpts) {
  const qApi = getInfluxQuery();
  if (!qApi) throw new Error('InfluxDB not configured');
  let s, e;
  if (typeof rangeOpts === 'object') {
    s = new Date(rangeOpts.start); e = new Date(rangeOpts.end);
    if (isNaN(s) || isNaN(e)) throw new Error('invalid custom range');
  } else {
    const hrsMap = { '1h':1,'8h':8,'12h':12,'6h':6,'24h':24,'7d':168,'30d':720 };
    e = new Date();
    s = new Date(e.getTime() - (hrsMap[rangeOpts] || 24) * 3600000);
  }
  if (e.getTime() > Date.now()) e = new Date();   // don't count time that hasn't happened
  if (e <= s) return { seconds: {}, start: s.toISOString(), end: e.toISOString() };
  const grid = reverseGridSeconds((e - s) / 3600000);
  const tag  = `${influxSite}.Skid.Seq`;
  const base = `from(bucket: "${INFLUX_BUCKET}")`;
  const filt = `filter(fn: (r) => r._measurement == "plc_tags" and r.tag == "${tag}" and r._field == "value")`;

  let cur = null;
  const before = `${base} |> range(start: ${new Date(s.getTime() - 30 * 86400000).toISOString()}, stop: ${s.toISOString()}) |> ${filt} |> last()`;
  for await (const { values, tableMeta } of qApi.iterateRows(before)) cur = tableMeta.toObject(values)._value;

  const flux = `${base} |> range(start: ${s.toISOString()}, stop: ${e.toISOString()}) |> ${filt}
    |> aggregateWindow(every: ${grid}s, fn: last, createEmpty: true)`;
  const rows = [];
  for await (const { values, tableMeta } of qApi.iterateRows(flux)) {
    const row = tableMeta.toObject(values);
    rows.push([new Date(row._time).getTime(), row._value]);   // _time = window end
  }
  rows.sort((a, b) => a[0] - b[0]);
  const seconds = {};
  let prev = s.getTime();
  for (const [t, v] of rows) {
    const end = Math.min(t, e.getTime());
    const len = (end - prev) / 1000;
    // Each window is credited to its last reading (to within one grid step)
    if (v != null) cur = v;
    if (cur != null && len > 0) {
      const k = String(Math.round(Number(cur)));
      seconds[k] = (seconds[k] || 0) + len;
    }
    prev = Math.max(prev, end);
  }
  return { seconds, start: s.toISOString(), end: e.toISOString() };
}

// ── Power monitoring (power_meters bucket) ─────────────────────────────────────
// Power data lives in its own bucket/measurement, tagged by meter_id (one per
// pumping plant). Same InfluxDB connection as the SCADA pollers. All field names,
// units, and thresholds are config-driven (scada-config.json → power) so the
// meter schema can change without touching code.
const POWER_CFG     = SCADA_CONFIG?.power || null;
const POWER_BUCKET  = POWER_CFG?.bucket || process.env.POWER_BUCKET || 'power_meters';
const POWER_MEAS    = POWER_CFG?.measurement || 'power_reading';

// Power data is in its own bucket, possibly behind its own token/org/instance.
// POWER_INFLUX_* override the SCADA connection when set; otherwise we reuse the
// SCADA connection (same instance, just a different bucket). This covers all
// cases: same token across buckets, a bucket-scoped power token, or a separate
// InfluxDB entirely.
let _powerInfluxQuery = null;
function getPowerInfluxQuery() {
  if (_powerInfluxQuery) return _powerInfluxQuery;
  const url   = process.env.POWER_INFLUX_URL   || process.env.INFLUX_URL;
  const token = process.env.POWER_INFLUX_TOKEN || process.env.INFLUX_TOKEN;
  if (!url || !token) return null;
  const org   = process.env.POWER_INFLUX_ORG   || process.env.INFLUX_ORG || 'scada-org';
  _powerInfluxQuery = new InfluxDB({ url, token }).getQueryApi(org);
  return _powerInfluxQuery;
}

function powerMeterIds() { return (POWER_CFG?.sites || []).map(s => s.meterId); }
// Every field referenced by any group + fieldMeta — the full allow-list.
function powerKnownFields() {
  const set = new Set();
  for (const g of (POWER_CFG?.groups || [])) (g.members || []).forEach(m => set.add(m));
  for (const k of Object.keys(POWER_CFG?.fieldMeta || {})) set.add(k);
  return set;
}

// Latest value of every field for the given meters. last() returns one point per
// (meter_id, field) series, so no per-field filter is needed (avoids Flux depth limit).
async function powerGetCurrent(meterIds) {
  const qApi = getPowerInfluxQuery();
  if (!qApi) throw new Error('InfluxDB not configured');
  const result = {};
  if (!meterIds.length) return result;
  const meterFilter = meterIds.map(m => `r.meter_id == "${m}"`).join(' or ');
  const flux = `
    from(bucket: "${POWER_BUCKET}")
      |> range(start: -15m)
      |> filter(fn: (r) => r._measurement == "${POWER_MEAS}")
      |> filter(fn: (r) => ${meterFilter})
      |> last()`;
  for await (const { values, tableMeta } of qApi.iterateRows(flux)) {
    const row = tableMeta.toObject(values);
    (result[row.meter_id] ||= {})[row._field] = { v: row._value, t: new Date(row._time).getTime() };
  }
  return result;
}

// Aggregated history for one meter, grouped by field → { field: [[t,v]] }.
async function powerGetHistory(meterId, fields, rangeOpts) {
  const qApi = getPowerInfluxQuery();
  if (!qApi) throw new Error('InfluxDB not configured');
  let rangeClause, every;
  if (typeof rangeOpts === 'object') {
    const s = new Date(rangeOpts.start), e = new Date(rangeOpts.end);
    if (isNaN(s) || isNaN(e)) throw new Error('invalid custom range');
    rangeClause = `range(start: ${s.toISOString()}, stop: ${e.toISOString()})`;
    every = calcAggEvery(s.getTime(), e.getTime());
  } else {
    const startMap = { '15m':'-15m','1h':'-1h','6h':'-6h','24h':'-24h','7d':'-7d','30d':'-30d' };
    const everyMap = { '15m':'10s','1h':'30s','6h':'2m','24h':'5m','7d':'30m','30d':'2h' };
    rangeClause = `range(start: ${startMap[rangeOpts] || '-24h'})`;
    every = everyMap[rangeOpts] || '5m';
  }
  const fieldFilter = fields.map(f => `r._field == "${f}"`).join(' or ');
  const flux = `
    from(bucket: "${POWER_BUCKET}")
      |> ${rangeClause}
      |> filter(fn: (r) => r._measurement == "${POWER_MEAS}" and r.meter_id == "${meterId}")
      |> filter(fn: (r) => ${fieldFilter})
      |> aggregateWindow(every: ${every}, fn: mean, createEmpty: false)`;
  const series = {};
  for await (const { values, tableMeta } of qApi.iterateRows(flux)) {
    const row = tableMeta.toObject(values);
    (series[row._field] ||= []).push([new Date(row._time).getTime(), row._value]);
  }
  return series;
}


const UPLOADS_ROOT = process.env.UPLOADS_PATH || '/app/uploads';
fs.mkdirSync(UPLOADS_ROOT, { recursive: true });

// /uploads static route registered after sessions Map is declared (see below)

const UPLOAD_CATEGORIES = ['pumps','motors','wells','vehicles','electrical',
                           'structures','siphon-breakers','air-compressors',
                           'canal','misc','general'];

const multerStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    const cat = UPLOAD_CATEGORIES.includes(req.query.category)
      ? req.query.category : 'general';
    const now  = new Date();
    const dir  = path.join(UPLOADS_ROOT, cat,
                           String(now.getFullYear()),
                           String(now.getMonth() + 1).padStart(2, '0'));
    fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    const ext  = path.extname(file.originalname).toLowerCase();
    const base = path.basename(file.originalname, ext)
                     .replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 60);
    // Unique suffix prevents same-name uploads overwriting each other (S-7)
    cb(null, `${base}-${Date.now().toString(36)}${ext}`);
  },
});
// Extensions must match the mimetype whitelist — mimetype alone is
// client-controlled, and an .html file declared as image/png would be
// served back as a real page by express.static (S-6)
const UPLOAD_OK_EXT = new Set(['.jpg', '.jpeg', '.png', '.heic', '.heif', '.webp', '.pdf']);
const upload = multer({
  storage: multerStorage,
  limits: { fileSize: 50 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const extOk  = UPLOAD_OK_EXT.has(path.extname(file.originalname).toLowerCase());
    const mimeOk = /^image\/(jpeg|jpg|png|heic|heif|webp)$|^application\/pdf$/.test(file.mimetype);
    cb(null, extOk && mimeOk);
  },
});

app.post('/api/tools/upload', requireAuth, requireRole(...SUPERVISOR_ROLES),
  upload.array('files', 20), (req, res) => {
    if (!req.files?.length) return res.status(400).json({ error: 'No valid files' });
    const cat = UPLOAD_CATEGORIES.includes(req.query.category)
      ? req.query.category : 'general';
    res.json(req.files.map(f => ({
      name:     f.originalname,
      filename: f.filename,
      url:      '/uploads/' + path.relative(UPLOADS_ROOT, f.path).replace(/\\/g, '/'),
      size:     f.size,
      mime:     f.mimetype,
      category: cat,
    })));
  }
);

app.get('/api/tools/files', requireAuth, requireRole(...SUPERVISOR_ROLES), (req, res) => {
  const cat     = req.query.category;
  const scanDir = cat && UPLOAD_CATEGORIES.includes(cat)
    ? path.join(UPLOADS_ROOT, cat) : UPLOADS_ROOT;

  if (!fs.existsSync(scanDir)) return res.json([]);
  const results = [];
  (function scan(dir) {
    fs.readdirSync(dir, { withFileTypes: true }).forEach(e => {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { scan(full); return; }
      const rel   = path.relative(UPLOADS_ROOT, full).replace(/\\/g, '/');
      const parts = rel.split('/');
      results.push({
        url:      '/uploads/' + rel,
        relPath:  rel,
        name:     e.name,
        category: parts[0] || 'general',
        year:     parts[1] || '',
        month:    parts[2] || '',
        size:     fs.statSync(full).size,
        mtime:    fs.statSync(full).mtime,
      });
    });
  })(scanDir);
  results.sort((a, b) => new Date(b.mtime) - new Date(a.mtime));
  res.json(results);
});

app.delete('/api/tools/file', requireAuth, requireRole(...SUPERVISOR_ROLES), (req, res) => {
  const { relPath, filePath } = req.body;
  const target = relPath || filePath;
  if (!target) return res.status(400).json({ error: 'relPath required' });
  const abs = path.resolve(UPLOADS_ROOT, target.replace(/^\/uploads\//, ''));
  if (!abs.startsWith(path.resolve(UPLOADS_ROOT)))
    return res.status(403).json({ error: 'Invalid path' });
  try { fs.unlinkSync(abs); res.json({ ok: true }); }
  catch (err) { handleErr(res, err); }
});

// ── Database ──────────────────────────────────────────────────────────────────
const pool = new Pool({
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT) || 5432,
  database: process.env.DB_NAME,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  connectionTimeoutMillis: 5000,
  max: 10,
});
// An idle connection dropping (Postgres restarted, network blip) emits 'error'
// on the pool; without a listener that crashes the whole server — including the
// SCADA alarm monitor. The pool discards that client and reconnects on demand.
pool.on('error', err => console.error('PostgreSQL idle connection error:', err.message));

// Reading timestamps are stored as DATE + TIME WITHOUT TIME ZONE (Pacific local
// time). Set session timezone on every connection so PostgreSQL interprets those
// naive timestamps as Pacific when computing intervals against NOW().
pool.on('connect', client => {
  client.query("SET timezone = 'America/Los_Angeles'");
});

// ── Auto-migration ────────────────────────────────────────────────────────────
pool.query(`
  CREATE TABLE IF NOT EXISTS bug_reports (
    report_id    SERIAL PRIMARY KEY,
    submitted_by VARCHAR(100) NOT NULL,
    submitted_at TIMESTAMP DEFAULT NOW(),
    screen_area  VARCHAR(100),
    severity     VARCHAR(20) DEFAULT 'minor',
    is_repeatable BOOLEAN DEFAULT FALSE,
    description  TEXT NOT NULL,
    app_version  VARCHAR(20),
    resolved     BOOLEAN DEFAULT FALSE,
    resolved_by  VARCHAR(100),
    resolved_at  TIMESTAMP
  )
`).catch(err => console.error('Migration error:', err.message));

// Sounder Number, recorded alongside the operator on well-run / KF readings.
pool.query(`ALTER TABLE readings_kf_monthly  ADD COLUMN IF NOT EXISTS sounder_number TEXT`)
  .then(() => pool.query(`ALTER TABLE readings_piezometers ADD COLUMN IF NOT EXISTS sounder_number TEXT`))
  .then(() => pool.query(`ALTER TABLE readings_run_dwr     ADD COLUMN IF NOT EXISTS sounder_number TEXT`))
  .catch(err => console.error('Migration error (sounder_number):', err.message));

// Canal Readings was ordered by structure_id, i.e. whatever order rows happened
// to be inserted in, and structure_id can't be renumbered — readings_canal and
// pond_connections both reference it. This gives the screen an order of its own.
// Retiring a structure is already handled by canal_structures.in_service.
pool.query(`ALTER TABLE canal_structures ADD COLUMN IF NOT EXISTS sort_order INT DEFAULT 0`)
  .catch(err => console.error('Migration error (canal sort_order):', err.message));

// A supervisor's correction to a canal totalizer reading, in AF. NULL means the
// observed reading stands. The Monthly canal report uses it in place of the
// observed value when working out each day's change, so a mis-keyed or reset
// totalizer can be fixed without rewriting what the operator recorded.
pool.query(`ALTER TABLE readings_canal ADD COLUMN IF NOT EXISTS adjusted_af NUMERIC`)
  .catch(err => console.error('Migration error (canal adjusted_af):', err.message));
// Who last edited a canal reading and when (set by the server, never the
// request), and adjusted_note: every edit's previous values and reason, appended.
pool.query(`ALTER TABLE readings_canal
  ADD COLUMN IF NOT EXISTS adjusted_by   TEXT,
  ADD COLUMN IF NOT EXISTS adjusted_date DATE,
  ADD COLUMN IF NOT EXISTS adjusted_time TIME,
  ADD COLUMN IF NOT EXISTS adjusted_note TEXT`)
  .catch(err => console.error('Migration error (canal adjusted_by/date/time/note):', err.message));

// Wells PM (Procedure A-45 Well Site Electrical Maintenance): one record per
// well, so pm_records gets the well and the closing meter. building also holds
// the well's common name so the generic PM history lists still read it.
pool.query(`ALTER TABLE pm_records
  ADD COLUMN IF NOT EXISTS well_id       INTEGER REFERENCES wells(well_id),
  ADD COLUMN IF NOT EXISTS closing_meter NUMERIC`)
  .catch(err => console.error('Migration error (pm_records well_id/closing_meter):', err.message));

// Dirt Work map: what was drawn (GeoJSON Point or Polygon; gps_lat/gps_lon keep
// the point / outline centre for older screens), severity, when and by whom it
// was seen, who marked it repaired, and client_id so an entry saved offline and
// sent twice is only stored once.
pool.query(`ALTER TABLE dirt_work_issues
  ADD COLUMN IF NOT EXISTS client_id     UUID,
  ADD COLUMN IF NOT EXISTS severity      TEXT,
  ADD COLUMN IF NOT EXISTS reported_time TIME,
  ADD COLUMN IF NOT EXISTS reported_by   TEXT,
  ADD COLUMN IF NOT EXISTS geometry      JSONB,
  ADD COLUMN IF NOT EXISTS resolved_by   TEXT`)
  .then(() => pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS dirt_work_issues_client_id_key ON dirt_work_issues (client_id)`))
  .catch(err => console.error('Migration error (dirt_work_issues map columns):', err.message));

pool.query(`ALTER TABLE maintenance_vehicles ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'open'`)
  .catch(err => console.error('Migration error (mv_status):', err.message));

pool.query(`
  CREATE TABLE IF NOT EXISTS readings_piezometers (
    piezometer_reading_id SERIAL PRIMARY KEY,
    piezometer_id         INTEGER REFERENCES piezometers(piezometer_id),
    reading_date          DATE,
    reading_time          TIME,
    dtw_reading           NUMERIC,
    operator              TEXT,
    plopper_sounder       TEXT CHECK (plopper_sounder IN ('plopper','sounder')),
    wet_dry_moist         TEXT CHECK (wet_dry_moist IN ('wet','dry','moist')),
    notes                 TEXT
  )
`).catch(err => console.error('Migration error (readings_piezometers):', err.message));

pool.query(`
  CREATE TABLE IF NOT EXISTS maintenance_attachments (
    attachment_id  SERIAL PRIMARY KEY,
    table_name     TEXT NOT NULL,
    record_id      INTEGER NOT NULL,
    rel_path       TEXT NOT NULL,
    original_name  TEXT NOT NULL,
    file_type      TEXT DEFAULT 'photo',
    mime_type      TEXT,
    uploaded_by    TEXT,
    uploaded_at    TIMESTAMPTZ DEFAULT NOW()
  )
`).catch(err => console.error('Migration error (maint_attachments):', err.message));

pool.query(`
  CREATE TABLE IF NOT EXISTS canal_issues (
    issue_id       SERIAL PRIMARY KEY,
    pool           TEXT,
    status         TEXT NOT NULL DEFAULT 'open',
    description    TEXT,
    reported_date  DATE,
    entered_by     TEXT,
    action_taken   TEXT,
    resolution_notes TEXT,
    po_number      TEXT,
    cost           NUMERIC(10,2),
    notes          TEXT,
    gps_lat        DOUBLE PRECISION,
    gps_lon        DOUBLE PRECISION,
    created_at     TIMESTAMPTZ DEFAULT NOW(),
    updated_at     TIMESTAMPTZ DEFAULT NOW()
  )
`).catch(err => console.error('Migration error (canal_issues):', err.message));

// Charge codes: simple reference codes (code + description).
pool.query(`
  CREATE TABLE IF NOT EXISTS charge_codes (
    code_id      SERIAL PRIMARY KEY,
    code         VARCHAR(50) NOT NULL UNIQUE,
    description  TEXT,
    status       TEXT NOT NULL DEFAULT 'active',
    created_by   TEXT,
    created_at   TIMESTAMPTZ DEFAULT NOW(),
    updated_at   TIMESTAMPTZ DEFAULT NOW()
  )
`).catch(err => console.error('Migration error (charge_codes):', err.message));

// Charge-code split tools: a named breakdown that splits hours across several
// codes by percentage. components = [{ code, percent }] and percents total 100.
pool.query(`
  CREATE TABLE IF NOT EXISTS charge_code_splits (
    split_id     SERIAL PRIMARY KEY,
    name         TEXT NOT NULL,
    components   JSONB NOT NULL DEFAULT '[]',
    status       TEXT NOT NULL DEFAULT 'active',
    created_by   TEXT,
    created_at   TIMESTAMPTZ DEFAULT NOW(),
    updated_at   TIMESTAMPTZ DEFAULT NOW()
  )
`).then(() => applyChargeGuideOnce()
    .catch(err => console.error('Charge guide update failed:', err.message)))
  .catch(err => console.error('Migration error (charge_code_splits):', err.message));

// Field Staff Time Charging Guide, updated Oct 21 2026: the Sounder Calibration &
// Repair split, in the guide's order. Applied ONCE to the existing "sounder"
// breakdown (or added if there isn't one); the app_settings key records that it
// ran, so edits made afterwards in Settings are never overwritten. Water Level
// Monitoring and Purge Pump from the same guide are built into the Breakdown tab
// (CHARGE_GUIDE in app.js) because they don't fit a single percentage split.
const CHARGE_GUIDE_KEY = 'charge_guide_2026_10_21';
const CHARGE_GUIDE_SOUNDER = [
  { code: '831H-87020', percent: 46 },
  { code: '870D-87020', percent: 18 },
  { code: '771H-87020', percent: 17 },
  { code: '890H-87020', percent: 8 },
  { code: '711H-87020', percent: 7 },
  { code: '610H-61006', percent: 2 },
  { code: '610H-61007', percent: 2 },
];
async function applyChargeGuideOnce() {
  const { rows: done } = await pool.query('SELECT 1 FROM app_settings WHERE key = $1', [CHARGE_GUIDE_KEY]);
  if (done.length) return;
  const { rows } = await pool.query(`SELECT split_id, name FROM charge_code_splits WHERE name ~* 'sounder'`);
  const json = JSON.stringify(CHARGE_GUIDE_SOUNDER);
  let result;
  if (rows.length === 1) {
    await pool.query(
      'UPDATE charge_code_splits SET components = $1::jsonb, updated_at = NOW() WHERE split_id = $2',
      [json, rows[0].split_id]);
    result = `updated "${rows[0].name}"`;
  } else if (!rows.length) {
    await pool.query(
      `INSERT INTO charge_code_splits (name, components, created_by) VALUES ('Sounder Calibration & Repair', $1::jsonb, 'system')`,
      [json]);
    result = 'added "Sounder Calibration & Repair"';
  } else {
    // More than one candidate: don't guess which to overwrite.
    result = `skipped: ${rows.length} breakdowns match "sounder" (${rows.map(r => r.name).join(', ')})`;
  }
  await pool.query(
    `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, NOW())
     ON CONFLICT (key) DO NOTHING`, [CHARGE_GUIDE_KEY, result]);
  console.log(`Charge guide (Oct 21 2026): Sounder breakdown ${result}`);
}

pool.query(`
  CREATE TABLE IF NOT EXISTS pest_tasks (
    task_id      SERIAL PRIMARY KEY,
    description  TEXT NOT NULL,
    created_by   TEXT,
    created_at   TIMESTAMPTZ DEFAULT NOW(),
    done         BOOLEAN DEFAULT FALSE,
    done_by      TEXT,
    done_at      TIMESTAMPTZ
  )
`).catch(err => console.error('Migration error (pest_tasks):', err.message));

// Spray map (Pesticides → Map): one row per sprayed area drawn on the map.
// The id is a UUID made on the device so an area drawn offline keeps its id
// when it syncs. Rows are soft-deleted so other devices learn about deletes.
// map_color / needs_watering_in on pesticides are optional overrides for the
// map colour and the "Watered in" checkbox (NULL = the page's built-in rules).
pool.query(`CREATE EXTENSION IF NOT EXISTS postgis`)
  .catch(() => { /* already there on the live DB; may lack rights to create */ })
  .then(() => pool.query(`
    CREATE TABLE IF NOT EXISTS spray_applications (
      id             uuid PRIMARY KEY,
      geom           geometry(MultiPolygon, 4326) NOT NULL,
      applied_at     timestamptz NOT NULL,
      pesticide_id   integer REFERENCES pesticides (pesticide_id),
      product        text NOT NULL,
      epa_reg_number text,
      rate           numeric(10,3),
      rate_unit      text,
      applicator     text,
      target         text,
      rei_hours      numeric(6,1),
      notes          text,
      watered_in     boolean NOT NULL DEFAULT false,
      method         text CHECK (method IN ('outline', 'trace', 'strip', 'import')),
      swath_ft       numeric(6,1),
      created_by     text,
      created_at     timestamptz NOT NULL DEFAULT now(),
      updated_at     timestamptz NOT NULL DEFAULT now(),
      deleted_at     timestamptz
    )`))
  .then(() => pool.query(`CREATE INDEX IF NOT EXISTS spray_applications_geom_idx    ON spray_applications USING gist (geom)`))
  .then(() => pool.query(`CREATE INDEX IF NOT EXISTS spray_applications_applied_idx ON spray_applications (applied_at DESC)`))
  .then(() => pool.query(`CREATE INDEX IF NOT EXISTS spray_applications_updated_idx ON spray_applications (updated_at)`))
  .then(() => pool.query(`ALTER TABLE pesticides ADD COLUMN IF NOT EXISTS map_color text`))
  .then(() => pool.query(`ALTER TABLE pesticides ADD COLUMN IF NOT EXISTS needs_watering_in boolean`))
  // Reporting view (Excel/ODBC): acres from the real geometry
  .then(() => pool.query(`
    CREATE OR REPLACE VIEW spray_applications_v AS
    SELECT id, applied_at, pesticide_id, product, epa_reg_number, rate, rate_unit, applicator, target, rei_hours,
           applied_at + coalesce(rei_hours, 0) * interval '1 hour' AS reentry_allowed_at,
           round((ST_Area(geom::geography) / 4046.8564224)::numeric, 2) AS acres,
           watered_in, method, swath_ft, notes, created_by, created_at, updated_at, geom
    FROM spray_applications
    WHERE deleted_at IS NULL`))
  .catch(err => console.error('Migration error (spray_applications):', err.message));

pool.query(`
  CREATE TABLE IF NOT EXISTS pond_locations (
    location_id SERIAL PRIMARY KEY,
    name        TEXT NOT NULL,
    sort_order  INT DEFAULT 0
  )
`).catch(err => console.error('Migration error (pond_locations):', err.message));

pool.query(`
  CREATE TABLE IF NOT EXISTS ponds (
    pond_id     SERIAL PRIMARY KEY,
    location_id INT REFERENCES pond_locations(location_id),
    name        TEXT NOT NULL,
    sort_order  INT DEFAULT 0,
    gauge_lat   NUMERIC,
    gauge_lon   NUMERIC,
    notes       TEXT
  )
`).catch(err => console.error('Migration error (ponds):', err.message));

pool.query(`
  CREATE TABLE IF NOT EXISTS river_outlets (
    outlet_id   SERIAL PRIMARY KEY,
    name        TEXT NOT NULL,
    sort_order  INT DEFAULT 0,
    active      BOOLEAN DEFAULT TRUE,
    location_id INT REFERENCES pond_locations(location_id),
    gauge_lat   NUMERIC,
    gauge_lon   NUMERIC,
    notes       TEXT
  )
`).catch(err => console.error('Migration error (river_outlets):', err.message));

// Staff-gauge maximum (shown beside the Staff Gauge label on the Ponds screen)
// and an active flag so a pond can be retired from the reading list without
// deleting it or its history. river_outlets already carries `active`.
pool.query(`ALTER TABLE ponds         ADD COLUMN IF NOT EXISTS max_gauge NUMERIC`)
  .then(() => pool.query(`ALTER TABLE ponds         ADD COLUMN IF NOT EXISTS active BOOLEAN DEFAULT TRUE`))
  .then(() => pool.query(`ALTER TABLE river_outlets ADD COLUMN IF NOT EXISTS max_gauge NUMERIC`))
  .catch(err => console.error('Migration error (pond max_gauge/active):', err.message));

pool.query(`
  CREATE TABLE IF NOT EXISTS pond_connections (
    connection_id      SERIAL PRIMARY KEY,
    destination_pond_id INT REFERENCES ponds(pond_id),
    name               TEXT,
    source_type        TEXT CHECK (source_type IN ('canal', 'river', 'pond')),
    source_canal_id    INT REFERENCES canal_structures(structure_id),
    source_river_id    INT REFERENCES river_outlets(outlet_id),
    source_pond_id     INT REFERENCES ponds(pond_id),
    gate_lat           NUMERIC,
    gate_lon           NUMERIC,
    sort_order         INT DEFAULT 0,
    active             BOOLEAN DEFAULT TRUE,
    notes              TEXT
  )
`).catch(err => console.error('Migration error (pond_connections):', err.message));

pool.query(`
  CREATE TABLE IF NOT EXISTS pond_gates (
    gate_id       SERIAL PRIMARY KEY,
    connection_id INT REFERENCES pond_connections(connection_id),
    label         TEXT NOT NULL,
    gate_type     TEXT NOT NULL DEFAULT 'gate',
    width_in      NUMERIC,
    sort_order    INT DEFAULT 0,
    active        BOOLEAN DEFAULT TRUE,
    notes         TEXT
  )
`).catch(err => console.error('Migration error (pond_gates):', err.message));

pool.query(`
  CREATE TABLE IF NOT EXISTS readings_staff_gauge (
    reading_id   SERIAL PRIMARY KEY,
    pond_id      INT REFERENCES ponds(pond_id),
    outlet_id    INT REFERENCES river_outlets(outlet_id),
    reading_date DATE NOT NULL,
    reading_time TIME,
    level_ft     NUMERIC NOT NULL,
    entered_by   TEXT,
    notes        TEXT,
    created_at   TIMESTAMP DEFAULT NOW()
  )
`).catch(err => console.error('Migration error (readings_staff_gauge):', err.message));

pool.query(`
  CREATE TABLE IF NOT EXISTS readings_pond_gates (
    reading_id   SERIAL PRIMARY KEY,
    gate_id      INT REFERENCES pond_gates(gate_id),
    reading_date DATE NOT NULL,
    reading_time TIME,
    head_ft      NUMERIC,
    opening_in   NUMERIC,
    overpour_in  NUMERIC,
    flow_cfs     NUMERIC,
    entered_by   TEXT,
    notes        TEXT,
    created_at   TIMESTAMP DEFAULT NOW()
  )
`).catch(err => console.error('Migration error (readings_pond_gates):', err.message));

// Rename overpour column if it was created with the old name
pool.query(`
  DO $$ BEGIN
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_name='readings_pond_gates' AND column_name='overpour_ft'
    ) THEN
      ALTER TABLE readings_pond_gates RENAME COLUMN overpour_ft TO overpour_in;
    END IF;
  END $$
`).catch(err => console.error('Migration error (overpour rename):', err.message));

pool.query(`
  CREATE TABLE IF NOT EXISTS safety_meetings (
    meeting_id   SERIAL PRIMARY KEY,
    meeting_date DATE NOT NULL,
    meeting_time TIME,
    presented_by TEXT,
    topic        TEXT NOT NULL,
    link         TEXT,
    notes        TEXT,
    created_by   INTEGER REFERENCES users(user_id),
    created_at   TIMESTAMPTZ DEFAULT NOW()
  )
`).then(() => pool.query(`
  CREATE TABLE IF NOT EXISTS safety_meeting_attendees (
    attendee_id    SERIAL PRIMARY KEY,
    meeting_id     INTEGER REFERENCES safety_meetings(meeting_id) ON DELETE CASCADE,
    full_name      TEXT NOT NULL,
    signature_data TEXT,
    signed_date    DATE,
    created_at     TIMESTAMPTZ DEFAULT NOW()
  )
`)).then(() => pool.query(
  `ALTER TABLE safety_meetings ADD COLUMN IF NOT EXISTS duration_min INTEGER`
)).catch(err => console.error('Migration error (safety tables):', err.message));

// Job Hazard Analysis (JHA): a record holds the whole form in `data` (JSONB) so
// the many form sections stay flexible; signatures mirror safety-meeting attendees.
pool.query(`
  CREATE TABLE IF NOT EXISTS jha (
    jha_id            SERIAL PRIMARY KEY,
    title             TEXT NOT NULL,
    work_location     TEXT,
    jha_date          DATE,
    template_key      TEXT,
    data              JSONB NOT NULL DEFAULT '{}',
    completed_by      TEXT,
    completed_by_date DATE,
    status            TEXT NOT NULL DEFAULT 'active',
    created_by        INTEGER REFERENCES users(user_id),
    created_at        TIMESTAMPTZ DEFAULT NOW(),
    updated_at        TIMESTAMPTZ DEFAULT NOW()
  )
`).then(() => pool.query(`
  CREATE TABLE IF NOT EXISTS jha_signatures (
    sig_id         SERIAL PRIMARY KEY,
    jha_id         INTEGER REFERENCES jha(jha_id) ON DELETE CASCADE,
    full_name      TEXT NOT NULL,
    signature_data TEXT,
    signed_date    DATE,
    created_at     TIMESTAMPTZ DEFAULT NOW()
  )
`)).catch(err => console.error('Migration error (jha tables):', err.message));

// ── Purge program (Kern Fan Water Quality Sampling) ───────────────────────────
// Wells on the purge program are flagged in the wells table. well_run is single
// valued text, so a well can't be both a DWR run and a purge well — hence a
// separate flag rather than reusing it.
pool.query(`ALTER TABLE wells ADD COLUMN IF NOT EXISTS purge BOOLEAN DEFAULT FALSE`)
  .catch(err => console.error('Migration error (wells.purge):', err.message));

// One row per well per purge event — the Pumping Notes sheet. state_well_number
// and well_name are copied in alongside well_id so the record still reads
// correctly if a well is later renamed.
pool.query(`
  CREATE TABLE IF NOT EXISTS purge_readings (
    purge_id            SERIAL PRIMARY KEY,
    well_id             INTEGER REFERENCES wells(well_id),
    state_well_number   TEXT,
    well_name           TEXT,
    well_depth          NUMERIC(10,2),
    reading_date        DATE,
    casing_diameter     TEXT,
    rp_to_water         NUMERIC(10,2),
    gallons_to_pump     NUMERIC(12,2),
    total_gallons_pumped NUMERIC(12,2),
    start_time          TIME,
    start_meter         NUMERIC(14,2),
    rp_to_water_5min    NUMERIC(10,2),
    pumping_rate        NUMERIC(10,2),
    end_meter           NUMERIC(14,2),
    end_time            TIME,
    total_pump_min      INTEGER,
    ending_rp_to_water  NUMERIC(10,2),
    notes               TEXT,
    entered_by          TEXT,
    created_at          TIMESTAMPTZ DEFAULT NOW(),
    updated_at          TIMESTAMPTZ DEFAULT NOW()
  )
`).then(() => pool.query(`
  CREATE TABLE IF NOT EXISTS cal_log_ec (
    cal_id        SERIAL PRIMARY KEY,
    cal_date      DATE NOT NULL,
    cal_time      TIME,
    cal_std_lot   TEXT,
    cal_pass      BOOLEAN,
    check_std_lot TEXT,
    check_value   NUMERIC(10,2),
    tech          TEXT,
    notes         TEXT,
    entered_by    TEXT,
    created_at    TIMESTAMPTZ DEFAULT NOW()
  )
`)).then(() => pool.query(`
  CREATE TABLE IF NOT EXISTS cal_log_ph (
    cal_id          SERIAL PRIMARY KEY,
    cal_date        DATE NOT NULL,
    cal_time        TIME,
    buffer_401_lot  TEXT,
    buffer_700_lot  TEXT,
    buffer_1001_lot TEXT,
    errors          TEXT,
    cv_lot          TEXT,
    cv_value        NUMERIC(6,2),
    tech            TEXT,
    notes           TEXT,
    entered_by      TEXT,
    created_at      TIMESTAMPTZ DEFAULT NOW()
  )
`)).catch(err => console.error('Migration error (purge tables):', err.message));

// ── Water Orders ─────────────────────────────────────────────────────────────
// One row per calendar date, with a line per inflow/outflow item. Mirrors page 1
// of the CVC Water Order sheet. The Wells (Total Recovery) inflow line is NOT
// stored — it is computed live from the Running Wells setting.
pool.query(`
  CREATE TABLE IF NOT EXISTS water_orders (
    order_id   SERIAL PRIMARY KEY,
    order_date DATE NOT NULL UNIQUE,
    entered_by TEXT,
    created_at TIMESTAMP DEFAULT NOW(),
    updated_at TIMESTAMP DEFAULT NOW()
  )
`).then(() => pool.query(`
  CREATE TABLE IF NOT EXISTS water_order_lines (
    line_id        SERIAL PRIMARY KEY,
    order_id       INT REFERENCES water_orders(order_id) ON DELETE CASCADE,
    section        TEXT NOT NULL,
    line_key       TEXT NOT NULL,
    cfs            NUMERIC,
    time_of_change TEXT,
    comments       TEXT,
    UNIQUE (order_id, section, line_key)
  )
`)).then(() => pool.query(
  // Snapshot of the computed Wells (Total Recovery) figure at save time. The
  // live value is what the current view shows; this is what makes a historical
  // Total Inflow add up, since the wells line is otherwise never stored.
  `ALTER TABLE water_orders ADD COLUMN IF NOT EXISTS wells_cfs NUMERIC`
)).then(() => pool.query(
  // Line history is queried by (section, line_key) across dates; the UNIQUE
  // constraint leads with order_id so it can't serve that.
  `CREATE INDEX IF NOT EXISTS idx_wol_section_key ON water_order_lines (section, line_key)`
)).catch(err => console.error('Migration error (water_orders):', err.message));

// ─────────────────────────────────────────────────────────────────────────────
const SESSION_TTL = 8 * 60 * 60 * 1000; // 8 hours
const sessions = new Map();

// Serve uploads behind session auth now that sessions Map exists
app.use('/uploads', (req, res, next) => {
  const session = sessions.get(req.cookies?.fo_session);
  if (!session || Date.now() > session.expires) return res.status(401).send('Unauthorized');
  // Browser must never reinterpret an upload as a different content type (S-6)
  res.set('X-Content-Type-Options', 'nosniff');
  next();
}, express.static(UPLOADS_ROOT));

function createSession(user) {
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, { user, expires: Date.now() + SESSION_TTL });
  return token;
}

function getSession(token) {
  if (!token) return null;
  const s = sessions.get(token);
  if (!s) return null;
  if (Date.now() > s.expires) { sessions.delete(token); return null; }
  return s.user;
}

function requireAuth(req, res, next) {
  const user = getSession(req.cookies?.fo_session);
  if (!user) return res.status(401).json({ error: 'Not authenticated' });
  req.user = user;
  next();
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (!roles.includes(req.user.role)) {
      return res.status(403).json({ error: 'Insufficient permissions' });
    }
    next();
  };
}

function isSuperiorTo(requestingRole, targetRole) {
  const rank = {
    admin: 3, supervisor: 2, 'water-planner': 2,
    operator: 1, 'systems-operator': 1, 'heavy-equipment-operator': 1, 'pump-tech': 1, 'elec-tech': 1,
  };
  return (rank[requestingRole] || 0) > (rank[targetRole] || 0);
}

// "Today" on this canal is a Pacific day, not a UTC one and not the container
// clock's. toISOString() rolls over at 4pm/5pm local, which made the dashboard
// widget default to tomorrow's order while the app's own todayISO() still said
// today. The pool already runs in America/Los_Angeles; this keeps the API's
// default date in the same zone.
const PACIFIC_DATE_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit',
});
function todayString() {
  return PACIFIC_DATE_FMT.format(new Date());
}

// The dashboard's water order day starts when the work day does, not at
// midnight: tomorrow's order is often entered the evening before, and the card
// should keep showing the order crews are working to until they start the next
// one. Before 07:00 Pacific this is still yesterday. Worked from Pacific wall-
// clock parts rather than "now minus 7 hours", which drifts an hour on the two
// DST changeover days. Mirrored by WO_DAY_START_HOUR / woWidgetDay() in app.js.
const WATER_ORDER_DAY_START_HOUR = 7;
const PACIFIC_HOUR_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', hourCycle: 'h23',
});
function waterOrderDayString(now = new Date()) {
  const p = Object.fromEntries(PACIFIC_HOUR_FMT.formatToParts(now).map(x => [x.type, x.value]));
  const back = Number(p.hour) < WATER_ORDER_DAY_START_HOUR ? 1 : 0;
  const dt = new Date(Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day) - back));
  return dt.toISOString().slice(0, 10);
}

function dateString(d) {
  return new Date(d).toISOString().split('T')[0];
}

// Log full error server-side; never leak DB/schema details to the client (S-3)
function handleErr(res, err) {
  console.error(err);
  res.status(500).json({ error: 'Server error. Check Docker logs for more information.' });
}

// ── Login rate limiting (S-2) ─────────────────────────────────────────────────
// 5 failed attempts per username+IP per 15 min. Cleared by a successful login
// or by an admin changing that user's password (instant unlock).
const LOGIN_MAX_FAILURES = 5;
const LOGIN_WINDOW_MS    = 15 * 60 * 1000;
const loginFailures = new Map(); // 'username|ip' → { count, windowStart }

function loginBlocked(username, ip) {
  const key = `${username.toLowerCase()}|${ip}`;
  const e = loginFailures.get(key);
  if (!e) return false;
  if (Date.now() - e.windowStart > LOGIN_WINDOW_MS) { loginFailures.delete(key); return false; }
  return e.count >= LOGIN_MAX_FAILURES;
}

function recordLoginFailure(username, ip) {
  const key = `${username.toLowerCase()}|${ip}`;
  const e = loginFailures.get(key);
  if (!e || Date.now() - e.windowStart > LOGIN_WINDOW_MS) {
    loginFailures.set(key, { count: 1, windowStart: Date.now() });
  } else {
    e.count++;
  }
}

function clearLoginFailures(username) {
  const prefix = `${username.toLowerCase()}|`;
  for (const k of [...loginFailures.keys()]) if (k.startsWith(prefix)) loginFailures.delete(k);
}

// ── Auth Routes ───────────────────────────────────────────────────────────────
app.post('/auth/login', async (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: 'Username and password required' });

  if (loginBlocked(username, req.ip)) {
    return res.status(429).json({ error: 'Too many failed attempts. Try again in 15 minutes, or have an admin reset your password.' });
  }

  try {
    const { rows } = await pool.query(
      'SELECT * FROM users WHERE LOWER(username) = LOWER($1) AND is_active = true',
      [username]
    );
    const user = rows[0];
    if (!user) {
      recordLoginFailure(username, req.ip);
      return res.status(401).json({ error: 'Invalid username or password' });
    }

    // Support both bcrypt hashes and legacy plaintext passwords
    let valid = false;
    if (user.password && user.password.startsWith('$2')) {
      valid = await bcrypt.compare(password, user.password);
    } else {
      valid = user.password === password;
      if (valid) {
        // Rehash plaintext on successful login
        const hashed = await bcrypt.hash(password, 10);
        await pool.query('UPDATE users SET password = $1 WHERE user_id = $2', [hashed, user.user_id]);
      }
    }

    if (!valid) {
      recordLoginFailure(username, req.ip);
      return res.status(401).json({ error: 'Invalid username or password' });
    }

    clearLoginFailures(username);

    const sessionUser = {
      user_id: user.user_id,
      username: user.username,
      full_name: user.full_name || user.username,
      role: user.role || 'operator',
      initials: user.initials || user.username.slice(0, 2).toUpperCase(),
    };
    const token = createSession(sessionUser);
    res.cookie('fo_session', token, { httpOnly: true, secure: req.secure, sameSite: 'lax', maxAge: SESSION_TTL });
    res.json({ user: sessionUser });
  } catch (err) {
    console.error('Login error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/auth/logout', (req, res) => {
  const token = req.cookies?.fo_session;
  if (token) sessions.delete(token);
  res.clearCookie('fo_session');
  res.json({ ok: true });
});

app.get('/auth/me', requireAuth, (req, res) => res.json({ user: req.user }));

// ── Microsoft Entra ID OAuth routes ──────────────────────────────────────────
app.get('/auth/microsoft/status', (req, res) => res.json({ enabled: msalEnabled }));

app.get('/auth/microsoft', (req, res) => {
  if (!msalCca) return res.status(404).send('Microsoft login not configured');
  msalCca.getAuthCodeUrl({
    scopes: ['openid', 'profile', 'email'],
    redirectUri: process.env.AZURE_REDIRECT_URI,
  })
    .then(url => res.redirect(url))
    .catch(() => res.redirect('/?ms_error=auth_failed'));
});

app.get('/auth/microsoft/callback', async (req, res) => {
  if (!msalCca) return res.status(404).send('Microsoft login not configured');
  try {
    const result = await msalCca.acquireTokenByCode({
      code: req.query.code,
      scopes: ['openid', 'profile', 'email'],
      redirectUri: process.env.AZURE_REDIRECT_URI,
    });
    const email = result.account?.username;
    if (!email) return res.redirect('/?ms_error=no_email');

    const { rows } = await pool.query(
      `SELECT user_id, username, full_name, role, initials
       FROM users WHERE LOWER(email) = LOWER($1) AND is_active = true LIMIT 1`,
      [email]
    );
    if (!rows.length) return res.redirect('/?ms_error=no_account');

    const token = createSession(rows[0]);
    res.cookie('fo_session', token, { httpOnly: true, secure: req.secure, sameSite: 'lax', maxAge: SESSION_TTL });
    res.redirect('/');
  } catch (err) {
    console.error('MS auth error:', err.message);
    res.redirect('/?ms_error=auth_failed');
  }
});

// ── Public: DB status + test (no auth — needed before login) ─────────────────
app.get('/api/db-status', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({
      connected: true,
      host: process.env.DB_HOST,
      port: process.env.DB_PORT,
      database: process.env.DB_NAME,
    });
  } catch (err) {
    res.json({ connected: false, error: err.message });
  }
});

app.post('/api/db-test', requireAuth, requireRole('admin'), async (req, res) => {
  const { host, port, database, user, password } = req.body || {};
  if (!host || !database || !user) {
    return res.status(400).json({ error: 'host, database, and user are required' });
  }
  const testPool = new Pool({
    host, port: parseInt(port) || 5432, database, user, password,
    connectionTimeoutMillis: 5000, max: 1,
  });
  try {
    await testPool.query('SELECT 1');
    res.json({ connected: true });
  } catch (err) {
    res.json({ connected: false, error: err.message });
  } finally {
    testPool.end().catch(() => {});
  }
});

// ── Public: username list for login dropdown ──────────────────────────────────
app.get('/api/users/list', async (req, res) => {
  try {
    const { rows } = await pool.query(
      'SELECT username, full_name FROM users WHERE is_active = true ORDER BY full_name, username'
    );
    res.json(rows);
  } catch (err) {
    // Return empty list if DB not connected — login form falls back gracefully
    res.json([]);
  }
});

// Distinct active roles — used to populate the "assign to a role" dropdown
app.get('/api/roles/list', requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT DISTINCT role FROM users
       WHERE is_active = true AND role IS NOT NULL AND role <> ''
       ORDER BY role`
    );
    res.json(rows.map(r => r.role));
  } catch (err) {
    res.json([]);
  }
});

// ── Sites ─────────────────────────────────────────────────────────────────────
app.get('/api/sites', requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(
      'SELECT site_id, site_name, site_type FROM sites ORDER BY site_name'
    );
    res.json(rows);
  } catch (err) {
    handleErr(res, err);
  }
});

// ── Buildings ─────────────────────────────────────────────────────────────────
app.get('/api/buildings', requireAuth, async (req, res) => {
  const { site_id } = req.query;
  if (!site_id) return res.status(400).json({ error: 'site_id required' });
  try {
    const { rows } = await pool.query(
      'SELECT building_id, building_letter, building_name FROM buildings WHERE site_id = $1 ORDER BY building_letter',
      [site_id]
    );
    res.json(rows);
  } catch (err) {
    handleErr(res, err);
  }
});

// ── Pumping Plant Equipment (with last reading) ───────────────────────────────
app.get('/api/pump-positions', requireAuth, async (req, res) => {
  const { building_id } = req.query;
  if (!building_id) return res.status(400).json({ error: 'building_id required' });
  try {
    const { rows } = await pool.query(`
      SELECT
        pp.position_id, pp.pump_letter, pp.status,
        pu.status AS pump_unit_status,
        r.reading_id    AS last_reading_id,
        r.hour_reading  AS last_reading,
        r.reading_date  AS last_reading_date,
        r.entered_by    AS last_entered_by,
        (SELECT notes FROM readings_pump_hours
         WHERE position_id = pp.position_id AND notes IS NOT NULL AND notes != ''
         ORDER BY reading_date DESC, reading_time DESC LIMIT 1) AS last_notes
      FROM pump_positions pp
      LEFT JOIN pump_units pu ON pu.pump_unit_id = pp.current_pump_unit_id
      LEFT JOIN LATERAL (
        SELECT reading_id, hour_reading, reading_date, entered_by
        FROM readings_pump_hours
        WHERE position_id = pp.position_id
        ORDER BY reading_date DESC, reading_time DESC
        LIMIT 1
      ) r ON true
      WHERE pp.building_id = $1
      ORDER BY pp.pump_letter
    `, [building_id]);
    res.json(rows);
  } catch (err) {
    handleErr(res, err);
  }
});

// All pump positions grouped for siphon breaker PM
app.get('/api/pump-positions/all', requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT
        pp.position_id,
        pp.pump_letter,
        b.building_id,
        b.building_letter,
        s.site_id,
        s.site_name,
        REGEXP_REPLACE(s.site_name, '[^0-9]', '', 'g') AS site_number
      FROM pump_positions pp
      JOIN buildings b ON pp.building_id = b.building_id
      JOIN sites     s ON b.site_id      = s.site_id
      WHERE LOWER(pp.status) != 'inactive' OR pp.status IS NULL
      ORDER BY s.site_name, b.building_letter, pp.pump_letter
    `);
    res.json(rows);
  } catch (err) {
    handleErr(res, err);
  }
});

app.get('/api/air-compressors', requireAuth, async (req, res) => {
  const { building_id } = req.query;
  if (!building_id) return res.status(400).json({ error: 'building_id required' });
  try {
    const { rows } = await pool.query(`
      SELECT
        ac.compressor_id, ac.manufacturer, ac.model_number, ac.status,
        r.reading_id    AS last_reading_id,
        r.hour_reading  AS last_reading,
        r.reading_date  AS last_reading_date,
        (SELECT notes FROM readings_compressor_hours
         WHERE compressor_id = ac.compressor_id AND notes IS NOT NULL AND notes != ''
         ORDER BY reading_date DESC, reading_time DESC LIMIT 1) AS last_notes
      FROM air_compressors ac
      LEFT JOIN LATERAL (
        SELECT reading_id, hour_reading, reading_date
        FROM readings_compressor_hours
        WHERE compressor_id = ac.compressor_id
        ORDER BY reading_date DESC, reading_time DESC
        LIMIT 1
      ) r ON true
      WHERE ac.building_id = $1
      ORDER BY ac.compressor_id
    `, [building_id]);
    res.json(rows);
  } catch (err) {
    handleErr(res, err);
  }
});

app.get('/api/pge-meters', requireAuth, async (req, res) => {
  const { building_id } = req.query;
  if (!building_id) return res.status(400).json({ error: 'building_id required' });
  try {
    const { rows } = await pool.query(`
      SELECT
        pm.pge_meter_id, pm.meter_name, pm.meter_number,
        r.reading_id   AS last_reading_id,
        r.kwh_reading  AS last_reading,
        r.reading_date AS last_reading_date,
        (SELECT notes FROM readings_pge_meters
         WHERE pge_meter_id = pm.pge_meter_id AND notes IS NOT NULL AND notes != ''
         ORDER BY reading_date DESC, reading_time DESC LIMIT 1) AS last_notes
      FROM pge_meters pm
      LEFT JOIN LATERAL (
        SELECT reading_id, kwh_reading, reading_date
        FROM readings_pge_meters
        WHERE pge_meter_id = pm.pge_meter_id
        ORDER BY reading_date DESC, reading_time DESC
        LIMIT 1
      ) r ON true
      WHERE pm.building_id = $1
      ORDER BY pm.pge_meter_id
    `, [building_id]);
    res.json(rows);
  } catch (err) {
    handleErr(res, err);
  }
});

app.get('/api/power-monitors', requireAuth, async (req, res) => {
  const { building_id } = req.query;
  if (!building_id) return res.status(400).json({ error: 'building_id required' });
  try {
    const { rows } = await pool.query(`
      SELECT
        pm.monitor_id, pm.monitor_number, pm.manufacturer,
        r.reading_id   AS last_reading_id,
        r.kwh_reading  AS last_reading,
        r.reading_date AS last_reading_date,
        (SELECT notes FROM readings_power_monitors
         WHERE monitor_id = pm.monitor_id AND notes IS NOT NULL AND notes != ''
         ORDER BY reading_date DESC, reading_time DESC LIMIT 1) AS last_notes
      FROM power_monitors pm
      LEFT JOIN LATERAL (
        SELECT reading_id, kwh_reading, reading_date
        FROM readings_power_monitors
        WHERE monitor_id = pm.monitor_id
        ORDER BY reading_date DESC, reading_time DESC
        LIMIT 1
      ) r ON true
      WHERE pm.building_id = $1
      ORDER BY pm.monitor_id
    `, [building_id]);
    res.json(rows);
  } catch (err) {
    handleErr(res, err);
  }
});

// ── Pumping Plant — All site data in one query (replaces N+1 per-building calls)
app.get('/api/pp-site-data', requireAuth, async (req, res) => {
  const { site_id } = req.query;
  if (!site_id) return res.status(400).json({ error: 'site_id required' });
  try {
    const { rows } = await pool.query(`
      SELECT
        b.building_id, b.building_letter, b.building_name,
        (
          SELECT COALESCE(json_agg(p ORDER BY p.pump_letter), '[]'::json)
          FROM (
            SELECT
              pp.position_id, pp.pump_letter, pp.status,
              r.reading_id   AS last_reading_id,
              r.hour_reading AS last_reading,
              r.reading_date AS last_reading_date,
              r.entered_by   AS last_entered_by,
              (SELECT notes FROM readings_pump_hours
               WHERE position_id = pp.position_id AND notes IS NOT NULL AND notes != ''
               ORDER BY reading_date DESC, reading_time DESC LIMIT 1) AS last_notes
            FROM pump_positions pp
            LEFT JOIN LATERAL (
              SELECT reading_id, hour_reading, reading_date, entered_by
              FROM readings_pump_hours
              WHERE position_id = pp.position_id
              ORDER BY reading_date DESC, reading_time DESC
              LIMIT 1
            ) r ON true
            WHERE pp.building_id = b.building_id
          ) p
        ) AS pumps,
        (
          SELECT COALESCE(json_agg(c ORDER BY c.compressor_id), '[]'::json)
          FROM (
            SELECT
              ac.compressor_id, ac.manufacturer, ac.model_number, ac.status,
              r.reading_id   AS last_reading_id,
              r.hour_reading AS last_reading,
              r.reading_date AS last_reading_date,
              (SELECT notes FROM readings_compressor_hours
               WHERE compressor_id = ac.compressor_id AND notes IS NOT NULL AND notes != ''
               ORDER BY reading_date DESC, reading_time DESC LIMIT 1) AS last_notes
            FROM air_compressors ac
            LEFT JOIN LATERAL (
              SELECT reading_id, hour_reading, reading_date
              FROM readings_compressor_hours
              WHERE compressor_id = ac.compressor_id
              ORDER BY reading_date DESC, reading_time DESC
              LIMIT 1
            ) r ON true
            WHERE ac.building_id = b.building_id
          ) c
        ) AS compressors,
        (
          SELECT COALESCE(json_agg(m ORDER BY m.pge_meter_id), '[]'::json)
          FROM (
            SELECT
              pm.pge_meter_id, pm.meter_name, pm.meter_number,
              r.reading_id   AS last_reading_id,
              r.kwh_reading  AS last_reading,
              r.reading_date AS last_reading_date,
              (SELECT notes FROM readings_pge_meters
               WHERE pge_meter_id = pm.pge_meter_id AND notes IS NOT NULL AND notes != ''
               ORDER BY reading_date DESC, reading_time DESC LIMIT 1) AS last_notes
            FROM pge_meters pm
            LEFT JOIN LATERAL (
              SELECT reading_id, kwh_reading, reading_date
              FROM readings_pge_meters
              WHERE pge_meter_id = pm.pge_meter_id
              ORDER BY reading_date DESC, reading_time DESC
              LIMIT 1
            ) r ON true
            WHERE pm.building_id = b.building_id
          ) m
        ) AS pge_meters,
        (
          SELECT COALESCE(json_agg(mo ORDER BY mo.monitor_id), '[]'::json)
          FROM (
            SELECT
              pw.monitor_id, pw.monitor_number, pw.manufacturer,
              r.reading_id   AS last_reading_id,
              r.kwh_reading  AS last_reading,
              r.reading_date AS last_reading_date,
              (SELECT notes FROM readings_power_monitors
               WHERE monitor_id = pw.monitor_id AND notes IS NOT NULL AND notes != ''
               ORDER BY reading_date DESC, reading_time DESC LIMIT 1) AS last_notes
            FROM power_monitors pw
            LEFT JOIN LATERAL (
              SELECT reading_id, kwh_reading, reading_date
              FROM readings_power_monitors
              WHERE monitor_id = pw.monitor_id
              ORDER BY reading_date DESC, reading_time DESC
              LIMIT 1
            ) r ON true
            WHERE pw.building_id = b.building_id
          ) mo
        ) AS power_monitors
      FROM buildings b
      WHERE b.site_id = $1
      ORDER BY b.building_letter
    `, [site_id]);

    res.json(rows.map(({ pge_meters, power_monitors, ...b }) => ({
      ...b,
      pgeMeters: pge_meters,
      powerMonitors: power_monitors,
    })));
  } catch (err) {
    handleErr(res, err);
  }
});

// ── Pumping Plant — Batch Save ────────────────────────────────────────────────
// Checked before a Pumping Plant save (the screen asks "Save Anyway / Edit
// Readings" if anything comes back). Same checks as the Pumping Plant report:
//  - went backwards from the reading before (or above the reading after, when
//    entered for an earlier time)
//  - an hour meter gained more hours than have passed since the last reading
//  - a kWh meter far above anything it has used recently: more than
//    PP_CHECK_KWH_FACTOR × its highest use per day over its last ~40 readings
//    (needs 4+ reading periods). Against the highest, not the typical, so a
//    plant starting up after sitting idle isn't flagged — a slipped digit is.
// Read-only. Table/column names come from PP_METERS, never the request.
const PP_CHECK_KWH_FACTOR = 3;
app.post('/api/readings/pumping-plant/check', requireAuth, async (req, res) => {
  const { reading_date, reading_time } = req.body || {};
  const list = Array.isArray(req.body?.readings) ? req.body.readings.slice(0, 200) : [];
  if (!isValidIsoDate(String(reading_date || '')) || !/^\d{2}:\d{2}/.test(String(reading_time || '')))
    return res.status(400).json({ error: 'Date and time are required' });
  const ts = `${reading_date}T${String(reading_time).slice(0, 5)}:00`;
  const t = ppMs(ts);
  const when = ms => { const x = ppIso(ms); return `${+x.slice(5, 7)}/${+x.slice(8, 10)} ${x.slice(11, 16)}`; };
  const fmt = (v, unit) => Number(v).toLocaleString('en-US', { maximumFractionDigits: unit === 'kWh' ? 0 : 1 });
  const issues = [];
  try {
    for (const r of list) {
      const m = PP_METERS[r?.type];
      const v = Number(r?.value);
      if (!m || r.id == null || !Number.isFinite(v)) continue;
      const { rows } = await pool.query(`
        (SELECT to_char(reading_date + COALESCE(reading_time, TIME '00:00'), 'YYYY-MM-DD"T"HH24:MI:SS') AS ts, ${m.col} AS v
           FROM ${m.table} WHERE ${m.fk}::text = $1::text AND ${m.col} IS NOT NULL
             AND (reading_date + COALESCE(reading_time, TIME '00:00')) < $2::timestamp
           ORDER BY reading_date DESC, reading_time DESC NULLS LAST LIMIT 40)
        UNION ALL
        (SELECT to_char(reading_date + COALESCE(reading_time, TIME '00:00'), 'YYYY-MM-DD"T"HH24:MI:SS'), ${m.col}
           FROM ${m.table} WHERE ${m.fk}::text = $1::text AND ${m.col} IS NOT NULL
             AND (reading_date + COALESCE(reading_time, TIME '00:00')) > $2::timestamp
           ORDER BY reading_date, reading_time NULLS LAST LIMIT 1)`, [String(r.id), ts.replace('T', ' ')]);
      const pts = rows.map(x => ({ t: ppMs(x.ts), v: Number(x.v) })).sort((a, b) => a.t - b.t);
      const before = pts.filter(p => p.t < t), after = pts.find(p => p.t > t);
      const prev = before[before.length - 1];
      const out = [];
      if (prev && v < prev.v - 1e-6) {
        out.push(`Went backwards: ${fmt(v, m.unit)} is lower than the last reading, ${fmt(prev.v, m.unit)} ${m.unit} on ${when(prev.t)}.`);
      } else if (after && v > after.v + 1e-6) {
        out.push(`Higher than the next reading after it, ${fmt(after.v, m.unit)} ${m.unit} on ${when(after.t)}.`);
      } else if (prev && t - prev.t >= PP_RATE_MIN_GAP_MS) {
        const gained = v - prev.v, hours = (t - prev.t) / 3600000, rate = gained / (hours / 24);
        if (m.unit === 'hrs' && gained > hours + 0.5) {
          out.push(`Up ${fmt(gained, 'hrs')} hrs, but only ${fmt(hours, 'hrs')} hours have passed since the last reading (${fmt(prev.v, 'hrs')} on ${when(prev.t)}).`);
        } else if (m.unit === 'kWh') {
          // Highest use per day over the meter's own recent periods
          const kept = [];
          for (const p of before) {
            if (kept.length && p.t - kept[kept.length - 1].t < PP_RATE_MIN_GAP_MS) { kept[kept.length - 1] = p; continue; }
            kept.push(p);
          }
          const rates = [];
          for (let i = 1; i < kept.length; i++) {
            const d = (kept[i].t - kept[i - 1].t) / 86400000, x = (kept[i].v - kept[i - 1].v) / d;
            if (x > 0) rates.push(x);
          }
          const most = rates.length >= 4 ? Math.max(...rates) : null;
          if (most && rate > PP_CHECK_KWH_FACTOR * most && gained > 100) {
            out.push(`Up ${fmt(gained, 'kWh')} kWh since the last reading (${fmt(prev.v, 'kWh')}) — about ${fmt(rate, 'kWh')} kWh/day, more than ${PP_CHECK_KWH_FACTOR}× the most it has used in a day recently (${fmt(most, 'kWh')} kWh/day).`);
          }
        }
      }
      out.forEach(text => issues.push({ type: r.type, id: String(r.id), text }));
    }
    res.json({ issues });
  } catch (err) { handleErr(res, err); }
});

app.post('/api/readings/pumping-plant', requireAuth, async (req, res) => {
  const {
    reading_date, reading_time,
    pump_readings = [], compressor_readings = [],
    pge_readings = [], monitor_readings = [],
  } = req.body;

  if (!reading_date || !reading_time) {
    return res.status(400).json({ error: 'reading_date and reading_time are required' });
  }

  const entered_by = req.user.username;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const saved = { pump: [], compressor: [], pge: [], monitor: [] };

    for (const r of pump_readings) {
      if (r.hour_reading === '' || r.hour_reading == null) continue;
      const { rows } = await client.query(
        `INSERT INTO readings_pump_hours (position_id, reading_date, reading_time, hour_reading, entered_by, notes)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING reading_id`,
        [r.position_id, reading_date, reading_time, r.hour_reading, entered_by, r.notes || null]
      );
      saved.pump.push({ position_id: r.position_id, reading_id: rows[0].reading_id });
    }

    for (const r of compressor_readings) {
      if (r.hour_reading === '' || r.hour_reading == null) continue;
      const { rows } = await client.query(
        `INSERT INTO readings_compressor_hours (compressor_id, reading_date, reading_time, hour_reading, entered_by, notes)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING reading_id`,
        [r.compressor_id, reading_date, reading_time, r.hour_reading, entered_by, r.notes || null]
      );
      saved.compressor.push({ compressor_id: r.compressor_id, reading_id: rows[0].reading_id });
    }

    for (const r of pge_readings) {
      if (r.kwh_reading === '' || r.kwh_reading == null) continue;
      const { rows } = await client.query(
        `INSERT INTO readings_pge_meters (pge_meter_id, reading_date, reading_time, kwh_reading, entered_by, notes)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING reading_id`,
        [r.pge_meter_id, reading_date, reading_time, r.kwh_reading, entered_by, r.notes || null]
      );
      saved.pge.push({ pge_meter_id: r.pge_meter_id, reading_id: rows[0].reading_id });
    }

    for (const r of monitor_readings) {
      if (r.kwh_reading === '' || r.kwh_reading == null) continue;
      const { rows } = await client.query(
        `INSERT INTO readings_power_monitors (monitor_id, reading_date, reading_time, kwh_reading, entered_by, notes)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING reading_id`,
        [r.monitor_id, reading_date, reading_time, r.kwh_reading, entered_by, r.notes || null]
      );
      saved.monitor.push({ monitor_id: r.monitor_id, reading_id: rows[0].reading_id });
    }

    await client.query('COMMIT');
    res.json({ ok: true, saved });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Save pumping plant error:', err);
    handleErr(res, err);
  } finally {
    client.release();
  }
});

// ── Delete helpers (permissions enforced) ─────────────────────────────────────
async function deleteReading(req, res, table, idCol) {
  const { id } = req.params;
  try {
    const { rows } = await pool.query(`SELECT * FROM ${table} WHERE ${idCol} = $1`, [id]);
    const row = rows[0];
    if (!row) return res.status(404).json({ error: 'Reading not found' });

    const role = req.user.role;
    const username = req.user.username;
    const readingDT = new Date(`${dateString(row.reading_date)}T${(row.reading_time || '00:00').slice(0,5)}`);
    const within24h = (Date.now() - readingDT.getTime()) <= 24 * 60 * 60 * 1000;

    if (role === 'admin') {
      // admins: unrestricted
    } else if (role === 'supervisor') {
      if (!within24h) return res.status(403).json({ error: 'Supervisors can only delete readings within 24 hours' });
    } else {
      // operator (and any other role): own entry within 24h
      if (row.entered_by !== username || !within24h) {
        return res.status(403).json({ error: 'You can only delete your own readings within 24 hours' });
      }
    }

    await pool.query(`DELETE FROM ${table} WHERE ${idCol} = $1`, [id]);
    res.json({ ok: true });
  } catch (err) {
    handleErr(res, err);
  }
}

app.delete('/api/readings/pump-hours/:id', requireAuth, (req, res) =>
  deleteReading(req, res, 'readings_pump_hours', 'reading_id'));

app.delete('/api/readings/compressor-hours/:id', requireAuth, (req, res) =>
  deleteReading(req, res, 'readings_compressor_hours', 'reading_id'));

app.delete('/api/readings/pge-meters/:id', requireAuth, (req, res) =>
  deleteReading(req, res, 'readings_pge_meters', 'reading_id'));

app.delete('/api/readings/power-monitors/:id', requireAuth, (req, res) =>
  deleteReading(req, res, 'readings_power_monitors', 'reading_id'));

app.delete('/api/readings/well/:id', requireAuth, (req, res) =>
  deleteReading(req, res, 'readings_well', 'reading_id'));

app.delete('/api/readings/canal/:id', requireAuth, (req, res) =>
  deleteReading(req, res, 'readings_canal', 'reading_id'));

app.delete('/api/readings/vehicle-monthly/:id', requireAuth, (req, res) =>
  deleteReading(req, res, 'readings_vehicle_monthly', 'reading_id'));

// ── Supervisor/Admin: Update readings ─────────────────────────────────────────
app.put('/api/readings/pump-hours/:id', requireAuth, requireRole(...SUPERVISOR_ROLES), async (req, res) => {
  const { hour_reading, notes } = req.body;
  try {
    await pool.query(
      'UPDATE readings_pump_hours SET hour_reading = $1, notes = $2 WHERE reading_id = $3',
      [hour_reading, notes, req.params.id]
    );
    res.json({ ok: true });
  } catch (err) {
    handleErr(res, err);
  }
});

// ── Well Sets ─────────────────────────────────────────────────────────────────
app.get('/api/well-sets', requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(
      'SELECT set_id, set_name, description FROM well_sets ORDER BY set_name'
    );
    res.json(rows);
  } catch (err) {
    handleErr(res, err);
  }
});

// KF wells — includes GPS, last reading, days since reading
app.get('/api/wells/kf', requireAuth, async (req, res) => {
  const { start_date, end_date } = req.query;
  try {
    const { rows } = await pool.query(`
      SELECT
        w.well_id, w.common_name, w.state_well_number, w.area, w.kf_set_id, ws.set_name,
        w.gps_latitude, w.gps_longitude, w.is_important, w.access,
        -- Most recent reading ever (for pre-fill and hint display)
        prev.kf_reading_id   AS last_reading_id,
        prev.reading_date    AS last_reading_date,
        prev.dtw_reading     AS last_dtw,
        prev.plopper_sounder AS last_method,
        prev.wet_dry_moist   AS last_wet_dry_moist,
        (SELECT notes FROM readings_kf_monthly
         WHERE well_id = w.well_id AND notes IS NOT NULL AND notes != ''
         ORDER BY reading_date DESC, reading_time DESC LIMIT 1) AS last_notes,
        (CURRENT_DATE - prev.reading_date)::int AS days_since_reading,
        -- Reading within widget date range (for done/not-read status only)
        rng.reading_date     AS range_reading_date
      FROM wells w
      LEFT JOIN well_sets ws ON w.kf_set_id = ws.set_id
      LEFT JOIN LATERAL (
        SELECT kf_reading_id, reading_date, dtw_reading, plopper_sounder, wet_dry_moist
        FROM readings_kf_monthly
        WHERE well_id = w.well_id
        ORDER BY reading_date DESC, reading_time DESC
        LIMIT 1
      ) prev ON true
      LEFT JOIN LATERAL (
        SELECT reading_date
        FROM readings_kf_monthly
        WHERE well_id = w.well_id
          AND ($1::date IS NULL OR reading_date BETWEEN $1::date AND $2::date)
        ORDER BY reading_date DESC, reading_time DESC
        LIMIT 1
      ) rng ON true
      WHERE w.kf_set_id IS NOT NULL
        AND (LOWER(w.status) != 'inactive' OR w.status IS NULL)
      ORDER BY ws.set_name, w.state_well_number, w.common_name
    `, [start_date || null, end_date || null]);
    res.json(rows);
  } catch (err) {
    handleErr(res, err);
  }
});

// Operational wells — for daily well readings screen, grouped by area with status
app.get('/api/wells/operational', requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT
        w.well_id, w.common_name, w.area, w.discharge_pool, w.well_type, w.status,
        w.gps_latitude, w.gps_longitude,
        r.reading_id        AS last_reading_id,
        r.reading_date      AS last_reading_date,
        r.reading_time      AS last_reading_time,
        r.hour_reading      AS last_hour_reading,
        r.flow_cfs          AS last_flow_cfs,
        r.totalizer         AS last_totalizer,
        r.dripper_oil       AS last_dripper_oil,
        r.pge_kwh           AS last_pge_kwh,
        r.on_off            AS last_on_off,
        r.motor_oil         AS last_motor_oil,
        (SELECT notes FROM readings_well
         WHERE well_id = w.well_id AND notes IS NOT NULL AND notes != ''
         ORDER BY reading_date DESC, reading_time DESC LIMIT 1) AS last_notes,
        EXTRACT(EPOCH FROM (NOW() - (r.reading_date + COALESCE(r.reading_time, '00:00'::time))))::int / 3600
                            AS hours_since_reading
      FROM wells w
      LEFT JOIN LATERAL (
        SELECT reading_id, reading_date, reading_time, hour_reading, flow_cfs, totalizer, dripper_oil, pge_kwh, on_off, motor_oil
        FROM readings_well
        WHERE well_id = w.well_id
        ORDER BY reading_date DESC, reading_time DESC
        LIMIT 1
      ) r ON true
      WHERE LOWER(w.well_type) LIKE '%operational%'
        AND (LOWER(w.status) NOT IN ('inactive','removed') OR w.status IS NULL)
      ORDER BY w.discharge_pool NULLS LAST, w.common_name
    `);
    res.json(rows);
  } catch (err) {
    handleErr(res, err);
  }
});

// ── KF Monthly Readings ───────────────────────────────────────────────────────
app.post('/api/readings/kf-monthly', requireAuth, async (req, res) => {
  const {
    well_id, reading_date, reading_time,
    dtw_reading, well_on_off, plopper_sounder, wet_dry_moist, operator, sounder_number, notes, access,
  } = req.body;
  if (!well_id) {
    return res.status(400).json({ error: 'well_id is required' });
  }
  try {
    const { rows } = await pool.query(
      `INSERT INTO readings_kf_monthly
         (well_id, common_name, reading_date, reading_time, dtw_reading, well_on_off, plopper_sounder, wet_dry_moist, operator, sounder_number, notes)
       SELECT $1, common_name, $2, $3, $4, $5, $6, $7, $8, $9, $10
       FROM wells WHERE well_id = $1
       RETURNING kf_reading_id`,
      [well_id, reading_date, reading_time, dtw_reading ?? null,
       well_on_off ?? null, plopper_sounder || null, wet_dry_moist || null, operator || null,
       sounder_number || null, notes || null]
    );
    if (access === 'Tube' || access === 'Plug') {
      await pool.query(`UPDATE wells SET access = $1 WHERE well_id = $2`, [access, well_id]);
    }
    res.json({ ok: true, kf_reading_id: rows[0].kf_reading_id });
  } catch (err) {
    handleErr(res, err);
  }
});

app.delete('/api/readings/kf-monthly/:id', requireAuth, (req, res) =>
  deleteReading(req, res, 'readings_kf_monthly', 'kf_reading_id'));

// ── Piezometers ───────────────────────────────────────────────────────────────
app.get('/api/piezometers', requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT
        p.piezometer_id, p.piezometer_name, p.pool, p.sort_order,
        p.max_depth, p.gps_latitude, p.gps_longitude, p.notes,
        prev.piezometer_reading_id AS last_reading_id,
        prev.reading_date          AS last_reading_date,
        prev.dtw_reading           AS last_dtw,
        prev.plopper_sounder       AS last_method,
        prev.wet_dry_moist         AS last_wet_dry_moist,
        (SELECT notes FROM readings_piezometers
         WHERE piezometer_id = p.piezometer_id AND notes IS NOT NULL AND notes != ''
         ORDER BY reading_date DESC, reading_time DESC LIMIT 1) AS last_reading_notes
      FROM piezometers p
      LEFT JOIN LATERAL (
        SELECT piezometer_reading_id, reading_date, dtw_reading, plopper_sounder, wet_dry_moist
        FROM readings_piezometers
        WHERE piezometer_id = p.piezometer_id
        ORDER BY reading_date DESC, reading_time DESC
        LIMIT 1
      ) prev ON true
      WHERE LOWER(p.status) = 'active'
      ORDER BY p.pool, p.sort_order, p.piezometer_name
    `);
    res.json(rows);
  } catch (err) {
    handleErr(res, err);
  }
});

app.post('/api/readings/piezometer', requireAuth, async (req, res) => {
  const {
    piezometer_id, reading_date, reading_time,
    dtw_reading, operator, plopper_sounder, wet_dry_moist, sounder_number, notes,
  } = req.body;
  if (!piezometer_id || !reading_date) {
    return res.status(400).json({ error: 'piezometer_id and reading_date are required' });
  }
  try {
    const { rows } = await pool.query(
      `INSERT INTO readings_piezometers
         (piezometer_id, reading_date, reading_time, dtw_reading, operator, plopper_sounder, wet_dry_moist, sounder_number, notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       RETURNING piezometer_reading_id`,
      [piezometer_id, reading_date, reading_time || null, dtw_reading ?? null,
       operator || null, plopper_sounder || null, wet_dry_moist || null,
       sounder_number || null, notes || null]
    );
    res.json({ ok: true, piezometer_reading_id: rows[0].piezometer_reading_id });
  } catch (err) {
    handleErr(res, err);
  }
});

// ── Purge program: wells, readings, calibration logs ──────────────────────────
// Which wells are on the purge program. Stored as a flag on the well itself
// (see wells.purge) rather than an app_settings list, so reports can join on it.
// All selectable wells for the purge picker. Deliberately not /wells/operational
// — purge wells are monitoring wells, which that endpoint filters out.
app.get('/api/purge/well-options', requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT well_id, common_name, state_well_number, area, well_type, total_depth_ft
       FROM wells
       WHERE LOWER(COALESCE(status,'')) NOT IN ('inactive','removed')
       ORDER BY state_well_number NULLS LAST, common_name`);
    res.json(rows);
  } catch (err) { handleErr(res, err); }
});

app.get('/api/settings/purge-wells', requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT well_id FROM wells WHERE purge = TRUE');
    res.json({ well_ids: rows.map(r => r.well_id) });
  } catch (err) { handleErr(res, err); }
});

app.put('/api/settings/purge-wells', requireAuth, requireRole(...SUPERVISOR_ROLES), async (req, res) => {
  const ids = Array.isArray(req.body.well_ids)
    ? req.body.well_ids.map(n => parseInt(n, 10)).filter(Number.isFinite) : [];
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('UPDATE wells SET purge = FALSE WHERE purge = TRUE');
    if (ids.length) await client.query('UPDATE wells SET purge = TRUE WHERE well_id = ANY($1::int[])', [ids]);
    await client.query('COMMIT');
    res.json({ ok: true, count: ids.length });
  } catch (err) {
    await client.query('ROLLBACK');
    handleErr(res, err);
  } finally { client.release(); }
});

// ── Staff gauge maximums (Settings → Staff Gauges, supervisor-level) ─────────
// Ponds and river outlets both carry max_gauge; the Ponds reading screen shows
// it beside the Staff Gauge label. Listed here so it can be maintained from the
// app instead of by hand in SQL. Inactive ponds are included and flagged — a
// retired pond still needs to be configurable.
app.get('/api/settings/staff-gauges', requireAuth, requireRole(...SUPERVISOR_ROLES), async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT 'pond'::text AS entity_type, p.pond_id AS entity_id, p.name,
             p.max_gauge, (p.active IS NOT FALSE) AS active,
             pl.name AS location_name, pl.sort_order AS location_sort, p.sort_order AS entity_sort
      FROM ponds p
      LEFT JOIN pond_locations pl ON pl.location_id = p.location_id
      UNION ALL
      SELECT 'outlet'::text, ro.outlet_id, ro.name,
             ro.max_gauge, (ro.active IS NOT FALSE),
             pl.name, pl.sort_order, ro.sort_order
      FROM river_outlets ro
      LEFT JOIN pond_locations pl ON pl.location_id = ro.location_id
      ORDER BY location_sort NULLS LAST, location_name NULLS LAST, entity_sort, name
    `);
    res.json(rows);
  } catch (err) { handleErr(res, err); }
});

// Table/column names never come from the request — entity_type only selects a
// row from this server-side map (see CLAUDE.md, Schema Changes). Null-prototype
// so an entity_type of "constructor" / "toString" / "__proto__" misses instead
// of resolving up the prototype chain to a truthy non-target.
const STAFF_GAUGE_TARGETS = Object.assign(Object.create(null), {
  pond:   { table: 'ponds',         idCol: 'pond_id'   },
  outlet: { table: 'river_outlets', idCol: 'outlet_id' },
});

app.put('/api/settings/staff-gauges', requireAuth, requireRole(...SUPERVISOR_ROLES), async (req, res) => {
  const input = Array.isArray(req.body.gauges) ? req.body.gauges : [];
  if (input.length > 1000) return res.status(400).json({ error: 'Too many rows' });

  const updates = [];
  for (const g of input) {
    const target = typeof g?.entity_type === 'string' ? STAFF_GAUGE_TARGETS[g.entity_type] : null;
    const id = parseInt(g?.entity_id, 10);
    if (!target || !Number.isFinite(id)) {
      return res.status(400).json({ error: 'Invalid entity' });
    }
    // Blank/null clears the maximum; anything else must be a real number >= 0.
    let max = null;
    if (g.max_gauge !== null && g.max_gauge !== undefined && String(g.max_gauge).trim() !== '') {
      max = Number(g.max_gauge);
      if (!Number.isFinite(max) || max < 0) {
        return res.status(400).json({ error: `Invalid max for ${g.entity_type} ${id}` });
      }
    }
    updates.push({ target, id, max });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const u of updates) {
      await client.query(
        `UPDATE ${u.target.table} SET max_gauge = $1 WHERE ${u.target.idCol} = $2`,
        [u.max, u.id]
      );
    }
    await client.query('COMMIT');
    res.json({ ok: true, count: updates.length });
  } catch (err) {
    await client.query('ROLLBACK');
    handleErr(res, err);
  } finally { client.release(); }
});

app.get('/api/purge/wells', requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT well_id, common_name, state_well_number, total_depth_ft,
              gps_latitude, gps_longitude
       FROM wells
       WHERE purge = TRUE AND (LOWER(status) != 'inactive' OR status IS NULL)
       ORDER BY state_well_number NULLS LAST, common_name`);
    res.json(rows);
  } catch (err) { handleErr(res, err); }
});

const PURGE_NUM = ['well_depth', 'rp_to_water', 'gallons_to_pump', 'total_gallons_pumped',
  'start_meter', 'rp_to_water_5min', 'pumping_rate', 'end_meter', 'total_pump_min',
  'ending_rp_to_water'];

function purgeBody(b) {
  const num = v => (v === '' || v == null ? null : Number(v));
  const out = {
    well_id: Number.isFinite(parseInt(b.well_id, 10)) ? parseInt(b.well_id, 10) : null,
    state_well_number: b.state_well_number ?? null,
    well_name: b.well_name ?? null,
    reading_date: b.reading_date || null,
    casing_diameter: b.casing_diameter ?? null,
    start_time: b.start_time || null,
    end_time: b.end_time || null,
    notes: b.notes ?? null,
  };
  PURGE_NUM.forEach(k => { out[k] = num(b[k]); });
  return out;
}

app.get('/api/purge/readings', requireAuth, async (req, res) => {
  const { start_date, end_date } = req.query;
  try {
    const { rows } = await pool.query(
      `SELECT * FROM purge_readings
       WHERE ($1::date IS NULL OR reading_date >= $1::date)
         AND ($2::date IS NULL OR reading_date <= $2::date)
       ORDER BY reading_date DESC NULLS LAST, purge_id DESC
       LIMIT 500`, [start_date || null, end_date || null]);
    res.json(rows);
  } catch (err) { handleErr(res, err); }
});

app.post('/api/purge/readings', requireAuth, async (req, res) => {
  const b = purgeBody(req.body);
  if (!b.state_well_number && !b.well_id) {
    return res.status(400).json({ error: 'a well is required' });
  }
  try {
    const { rows } = await pool.query(
      `INSERT INTO purge_readings
        (well_id, state_well_number, well_name, well_depth, reading_date, casing_diameter,
         rp_to_water, gallons_to_pump, total_gallons_pumped, start_time, start_meter,
         rp_to_water_5min, pumping_rate, end_meter, end_time, total_pump_min,
         ending_rp_to_water, notes, entered_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
       RETURNING purge_id`,
      [b.well_id, b.state_well_number, b.well_name, b.well_depth, b.reading_date,
       b.casing_diameter, b.rp_to_water, b.gallons_to_pump, b.total_gallons_pumped,
       b.start_time, b.start_meter, b.rp_to_water_5min, b.pumping_rate, b.end_meter,
       b.end_time, b.total_pump_min, b.ending_rp_to_water, b.notes, req.user.username]);
    res.json({ ok: true, purge_id: rows[0].purge_id });
  } catch (err) { handleErr(res, err); }
});

// Edit is limited to whoever entered it, plus supervisors.
app.patch('/api/purge/readings/:id', requireAuth, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const b = purgeBody(req.body);
  try {
    const { rows } = await pool.query('SELECT entered_by FROM purge_readings WHERE purge_id = $1', [id]);
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    const mine = rows[0].entered_by && rows[0].entered_by === req.user.username;
    if (!mine && !SUPERVISOR_ROLES.includes(req.user.role)) {
      return res.status(403).json({ error: 'Only the creator or a supervisor can edit this record' });
    }
    await pool.query(
      `UPDATE purge_readings SET
         well_id=$1, state_well_number=$2, well_name=$3, well_depth=$4, reading_date=$5,
         casing_diameter=$6, rp_to_water=$7, gallons_to_pump=$8, total_gallons_pumped=$9,
         start_time=$10, start_meter=$11, rp_to_water_5min=$12, pumping_rate=$13,
         end_meter=$14, end_time=$15, total_pump_min=$16, ending_rp_to_water=$17,
         notes=$18, updated_at=NOW()
       WHERE purge_id=$19`,
      [b.well_id, b.state_well_number, b.well_name, b.well_depth, b.reading_date,
       b.casing_diameter, b.rp_to_water, b.gallons_to_pump, b.total_gallons_pumped,
       b.start_time, b.start_meter, b.rp_to_water_5min, b.pumping_rate, b.end_meter,
       b.end_time, b.total_pump_min, b.ending_rp_to_water, b.notes, id]);
    res.json({ ok: true });
  } catch (err) { handleErr(res, err); }
});

app.delete('/api/purge/readings/:id', requireAuth, requireRole(...SUPERVISOR_ROLES), async (req, res) => {
  try {
    await pool.query('DELETE FROM purge_readings WHERE purge_id = $1', [parseInt(req.params.id, 10)]);
    res.json({ ok: true });
  } catch (err) { handleErr(res, err); }
});

// Calibration logs. kind is validated against this map, never interpolated raw.
const CAL_LOGS = {
  ec: { table: 'cal_log_ec',
        cols: ['cal_date','cal_time','cal_std_lot','cal_pass','check_std_lot','check_value','tech','notes'],
        nums: ['check_value'], bools: ['cal_pass'] },
  ph: { table: 'cal_log_ph',
        cols: ['cal_date','cal_time','buffer_401_lot','buffer_700_lot','buffer_1001_lot','errors','cv_lot','cv_value','tech','notes'],
        nums: ['cv_value'], bools: [] },
};

app.get('/api/cal-log/:kind', requireAuth, async (req, res) => {
  const cfg = CAL_LOGS[req.params.kind];
  if (!cfg) return res.status(400).json({ error: 'unknown log' });
  try {
    const { rows } = await pool.query(
      `SELECT * FROM ${cfg.table} ORDER BY cal_date DESC, cal_time DESC NULLS LAST, cal_id DESC LIMIT 500`);
    res.json(rows);
  } catch (err) { handleErr(res, err); }
});

app.post('/api/cal-log/:kind', requireAuth, async (req, res) => {
  const cfg = CAL_LOGS[req.params.kind];
  if (!cfg) return res.status(400).json({ error: 'unknown log' });
  const b = req.body || {};
  if (!b.cal_date) return res.status(400).json({ error: 'cal_date required' });
  const vals = cfg.cols.map(c => {
    const v = b[c];
    if (cfg.nums.includes(c)) return (v === '' || v == null) ? null : Number(v);
    if (cfg.bools.includes(c)) return v === undefined ? null : !!v;
    if (c === 'cal_time') return v || null;
    return v ?? null;
  });
  const ph = cfg.cols.map((_, i) => `$${i + 1}`).join(',');
  try {
    const { rows } = await pool.query(
      `INSERT INTO ${cfg.table} (${cfg.cols.join(',')}, entered_by)
       VALUES (${ph}, $${cfg.cols.length + 1}) RETURNING cal_id`,
      [...vals, req.user.username]);
    res.json({ ok: true, cal_id: rows[0].cal_id });
  } catch (err) { handleErr(res, err); }
});

app.delete('/api/cal-log/:kind/:id', requireAuth, requireRole(...SUPERVISOR_ROLES), async (req, res) => {
  const cfg = CAL_LOGS[req.params.kind];
  if (!cfg) return res.status(400).json({ error: 'unknown log' });
  try {
    await pool.query(`DELETE FROM ${cfg.table} WHERE cal_id = $1`, [parseInt(req.params.id, 10)]);
    res.json({ ok: true });
  } catch (err) { handleErr(res, err); }
});

// ── DWR Well Run ──────────────────────────────────────────────────────────────
// Generic wells-by-run lookup (DWR, Shallow, IWV) — used by GPS Location Selector
app.get('/api/wells/by-run', requireAuth, async (req, res) => {
  const { run } = req.query;
  if (!run) return res.status(400).json({ error: 'run required' });
  try {
    const { rows } = await pool.query(
      `SELECT well_id, common_name, state_well_number, gps_latitude, gps_longitude
       FROM wells
       WHERE LOWER(well_run) = LOWER($1)
         AND (LOWER(status) != 'inactive' OR status IS NULL)
       ORDER BY state_well_number, common_name`, [run]);
    res.json(rows);
  } catch (err) {
    handleErr(res, err);
  }
});

// Middleware: allow supervisor/admin always, or any authed user if gps_selector_public is on
async function requireGPSSelectorAccess(req, res, next) {
  if (SUPERVISOR_ROLES.includes(req.user.role)) return next();
  try {
    const { rows } = await pool.query(`SELECT value FROM app_settings WHERE key = 'gps_selector_public'`);
    if (rows[0]?.value === 'true') return next();
  } catch { /* fall through */ }
  return res.status(403).json({ error: 'Insufficient permissions' });
}

// Update GPS coordinates for a well
app.patch('/api/wells/:id/gps', requireAuth, requireGPSSelectorAccess, async (req, res) => {
  const { gps_latitude, gps_longitude } = req.body;
  if (gps_latitude == null || gps_longitude == null) return res.status(400).json({ error: 'gps_latitude and gps_longitude required' });
  try {
    await pool.query(
      `UPDATE wells SET gps_latitude=$1, gps_longitude=$2 WHERE well_id=$3`,
      [gps_latitude, gps_longitude, req.params.id]);
    res.json({ ok: true });
  } catch (err) {
    handleErr(res, err);
  }
});

// Update GPS coordinates for a piezometer
app.patch('/api/piezometers/:id/gps', requireAuth, requireGPSSelectorAccess, async (req, res) => {
  const { gps_latitude, gps_longitude } = req.body;
  if (gps_latitude == null || gps_longitude == null) return res.status(400).json({ error: 'gps_latitude and gps_longitude required' });
  try {
    await pool.query(
      `UPDATE piezometers SET gps_latitude=$1, gps_longitude=$2 WHERE piezometer_id=$3`,
      [gps_latitude, gps_longitude, req.params.id]);
    res.json({ ok: true });
  } catch (err) {
    handleErr(res, err);
  }
});

app.get('/api/wells/dwr', requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT
        w.well_id, w.common_name, w.state_well_number, w.area,
        w.gps_latitude, w.gps_longitude, w.access,
        prev.reading_id      AS last_reading_id,
        prev.reading_date    AS last_reading_date,
        prev.depth_to_water  AS last_dtw,
        prev.method          AS last_method,
        (SELECT notes FROM readings_run_dwr
         WHERE well_id = w.well_id AND notes IS NOT NULL AND notes != ''
         ORDER BY reading_date DESC, reading_time DESC LIMIT 1) AS last_notes,
        prev.no_measurement  AS last_no_measurement,
        (CURRENT_DATE - prev.reading_date)::int AS days_since_reading
      FROM wells w
      LEFT JOIN LATERAL (
        SELECT reading_id, reading_date, depth_to_water, method, no_measurement
        FROM readings_run_dwr
        WHERE well_id = w.well_id
        ORDER BY reading_date DESC, reading_time DESC
        LIMIT 1
      ) prev ON true
      WHERE w.well_run = 'DWR'
        AND (LOWER(w.status) != 'inactive' OR w.status IS NULL)
      ORDER BY w.state_well_number, w.common_name
    `);
    res.json(rows);
  } catch (err) {
    handleErr(res, err);
  }
});

app.post('/api/readings/run-dwr', requireAuth, async (req, res) => {
  const {
    well_id, reading_date, reading_time,
    depth_to_water, method, operator, sounder_number,
    no_measurement, questionable_measurement, notes, access,
  } = req.body;
  if (!well_id || !reading_date) {
    return res.status(400).json({ error: 'well_id and reading_date are required' });
  }
  try {
    const { rows } = await pool.query(
      `INSERT INTO readings_run_dwr
         (well_id, reading_date, reading_time, depth_to_water, method, operator, sounder_number,
          no_measurement, questionable_measurement, notes, entered_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       RETURNING reading_id`,
      [
        well_id, reading_date, reading_time || null,
        depth_to_water != null ? depth_to_water : null,
        method || null, operator || null, sounder_number || null,
        no_measurement?.length ? no_measurement : null,
        questionable_measurement?.length ? questionable_measurement : null,
        notes || null, req.user.username,
      ]
    );
    if (access === 'Tube' || access === 'Plug') {
      await pool.query(`UPDATE wells SET access = $1 WHERE well_id = $2`, [access, well_id]);
    }
    res.json({ reading_id: rows[0].reading_id });
  } catch (err) {
    handleErr(res, err);
  }
});

app.delete('/api/readings/run-dwr/:id', requireAuth, (req, res) =>
  deleteReading(req, res, 'readings_run_dwr', 'reading_id'));

/* ── Global Search ─────────────────────────────────────────────────────────── */
app.get('/api/search', requireAuth, async (req, res) => {
  const q = (req.query.q || '').trim();
  if (q.length < 2) return res.json([]);
  const like = `%${q}%`;
  try {
    const { rows } = await pool.query(`
      SELECT 'well'         AS type, well_id::text       AS id,
             common_name                                  AS name,
             COALESCE(state_well_number,'')               AS detail,
             COALESCE(area,'')                            AS context,
             COALESCE(well_run,'') || '|' ||
               CASE WHEN kf_set_id IS NOT NULL THEN 'kf' ELSE '' END AS meta
      FROM wells
      WHERE (common_name ILIKE $1 OR state_well_number ILIKE $1
             OR area ILIKE $1 OR well_run ILIKE $1 OR notes ILIKE $1)
        AND (LOWER(status) != 'inactive' OR status IS NULL)

      UNION ALL
      SELECT 'vehicle',     vehicle_id::text,
             TRIM(CONCAT_WS(' ', vehicle_number, make, model)),
             COALESCE(assigned_user,''),
             COALESCE(vehicle_type,''),
             COALESCE(reading_type,'odometer')
      FROM vehicles
      WHERE (vehicle_number ILIKE $1 OR make ILIKE $1 OR model ILIKE $1
             OR assigned_user ILIKE $1 OR vin ILIKE $1 OR license_plate ILIKE $1)
        AND (LOWER(status) != 'inactive' OR status IS NULL)

      UNION ALL
      SELECT 'piezometer',  piezometer_id::text,
             piezometer_name,
             COALESCE(pool,''), '', ''
      FROM piezometers
      WHERE (piezometer_name ILIKE $1 OR pool ILIKE $1 OR notes ILIKE $1)
        AND (LOWER(status) != 'inactive' OR status IS NULL)

      UNION ALL
      SELECT 'canal',       structure_id::text,
             structure_name,
             COALESCE(structure_type,''),
             COALESCE(owner,''), ''
      FROM canal_structures
      WHERE (structure_name ILIKE $1 OR structure_type ILIKE $1
             OR owner ILIKE $1 OR notes ILIKE $1)

      UNION ALL
      SELECT 'building',    b.building_id::text,
             b.building_name,
             COALESCE(b.building_letter,''),
             COALESCE(s.site_name,''), ''
      FROM buildings b
      LEFT JOIN sites s ON s.site_id = b.site_id
      WHERE (b.building_name ILIKE $1 OR b.building_letter ILIKE $1
             OR s.site_name ILIKE $1)

      UNION ALL
      SELECT 'site',        site_id::text,
             site_name,
             COALESCE(site_type,''), '', ''
      FROM sites
      WHERE (site_name ILIKE $1 OR site_type ILIKE $1 OR notes ILIKE $1)

      UNION ALL
      SELECT 'motor',       motor_id::text,
             TRIM(CONCAT_WS(' ', manufacturer, model_number)),
             COALESCE(serial_number,''),
             COALESCE(current_location,''), ''
      FROM motors
      WHERE (manufacturer ILIKE $1 OR model_number ILIKE $1
             OR serial_number ILIKE $1 OR current_location ILIKE $1)
        AND (LOWER(status) != 'inactive' OR status IS NULL)

      UNION ALL
      SELECT 'pond',        pond_id::text,
             p.name, '', COALESCE(pl.name,''), ''
      FROM ponds p
      LEFT JOIN pond_locations pl ON pl.location_id = p.location_id
      WHERE p.name ILIKE $1

      ORDER BY type, name
    `, [like]);
    res.json(rows);
  } catch (err) {
    handleErr(res, err);
  }
});


app.get('/api/wells', requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT well_id, common_name, area, status,
        (SELECT hour_reading FROM readings_well WHERE well_id = w.well_id ORDER BY reading_date DESC, reading_time DESC LIMIT 1) AS last_hours,
        (SELECT totalizer FROM readings_well WHERE well_id = w.well_id ORDER BY reading_date DESC, reading_time DESC LIMIT 1) AS last_totalizer
       FROM wells w
       WHERE status != 'inactive' OR status IS NULL
       ORDER BY common_name`
    );
    res.json(rows);
  } catch (err) {
    handleErr(res, err);
  }
});

app.post('/api/readings/well', requireAuth, async (req, res) => {
  const {
    well_id, reading_date, reading_time, on_off, hour_reading,
    flow_cfs, totalizer, motor_oil, dripper_oil, pge_kwh, notes,
  } = req.body;
  try {
    const { rows } = await pool.query(
      `INSERT INTO readings_well
         (well_id, common_name, reading_date, reading_time, on_off, hour_reading, flow_cfs, totalizer, motor_oil, dripper_oil, pge_kwh, entered_by, notes)
       SELECT $1, common_name, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12
       FROM wells WHERE well_id = $1
       RETURNING reading_id`,
      [well_id, reading_date, reading_time, on_off ?? null, hour_reading ?? null,
       flow_cfs ?? null, totalizer ?? null, motor_oil ?? null, dripper_oil ?? null,
       pge_kwh ?? null, req.user.username, notes || null]
    );
    res.json({ ok: true, reading_id: rows[0].reading_id });
  } catch (err) {
    handleErr(res, err);
  }
});

// ── Canal ─────────────────────────────────────────────────────────────────────
app.get('/api/canal-structures', requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT
        cs.structure_id, cs.structure_name, cs.structure_type, cs.flow_direction,
        r.instantaneous_flow_cfs AS last_flow,
        r.totalizer_reading_af   AS last_totalizer,
        r.gate_setting           AS last_gate,
        r.head_reading_ft        AS last_head,
        r.derived_flow_cfs       AS last_derived,
        r.reading_date           AS last_reading_date,
        r.reading_time           AS last_reading_time,
        (SELECT notes FROM readings_canal
         WHERE structure_id = cs.structure_id AND notes IS NOT NULL AND notes != ''
         ORDER BY reading_date DESC, reading_time DESC LIMIT 1) AS last_notes
      FROM canal_structures cs
      LEFT JOIN LATERAL (
        SELECT instantaneous_flow_cfs, totalizer_reading_af, gate_setting,
               head_reading_ft, derived_flow_cfs, reading_date, reading_time
        FROM readings_canal
        WHERE structure_id = cs.structure_id
        ORDER BY reading_date DESC, reading_time DESC
        LIMIT 1
      ) r ON true
      WHERE cs.in_service = true
      -- structure_id as the tiebreak keeps rows left at the default 0 in the
      -- order they are in today, rather than scrambling them.
      ORDER BY cs.sort_order, cs.structure_id
    `);
    res.json(rows);
  } catch (err) {
    handleErr(res, err);
  }
});

app.post('/api/readings/canal', requireAuth, async (req, res) => {
  const {
    structure_id, reading_date, reading_time,
    instantaneous_flow_cfs, totalizer_reading_af, gate_setting,
    head_reading_ft, derived_flow_cfs, notes,
  } = req.body;
  try {
    const { rows } = await pool.query(
      `INSERT INTO readings_canal
         (structure_id, reading_date, reading_time, instantaneous_flow_cfs,
          totalizer_reading_af, gate_setting, head_reading_ft, derived_flow_cfs, entered_by, notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING reading_id`,
      [structure_id, reading_date, reading_time, instantaneous_flow_cfs ?? null,
       totalizer_reading_af ?? null, gate_setting || null, head_reading_ft ?? null,
       derived_flow_cfs ?? null, req.user.username, notes || null]
    );
    res.json({ ok: true, reading_id: rows[0].reading_id });
  } catch (err) {
    handleErr(res, err);
  }
});

// ── Ponds ─────────────────────────────────────────────────────────────────────
app.get('/api/ponds', requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(`
      -- Pond rows: canal inflows + pond-to-pond outflows only (no river connections)
      SELECT
        'pond'::text       AS row_type,
        pl.location_id,
        pl.name            AS location_name,
        pl.sort_order      AS location_sort,
        p.pond_id,
        NULL::int          AS outlet_id,
        p.name             AS pond_name,
        p.sort_order       AS pond_sort,
        p.max_gauge        AS max_gauge,
        sg.reading_id      AS last_gauge_id,
        sg.level_ft        AS last_gauge_level,
        sg.reading_date    AS last_gauge_date,
        (SELECT notes FROM readings_staff_gauge
         WHERE pond_id = p.pond_id AND notes IS NOT NULL AND notes != ''
         ORDER BY reading_date DESC, reading_time DESC LIMIT 1) AS last_gauge_notes,
        pc.connection_id,
        pc.name            AS connection_name,
        pc.sort_order      AS connection_sort,
        pc.source_type,
        pc.source_canal_id,
        cs.structure_name  AS canal_structure_name,
        cr.reading_id      AS last_canal_reading_id,
        cr.instantaneous_flow_cfs AS last_canal_flow,
        cr.totalizer_reading_af   AS last_canal_totalizer,
        cr.reading_date    AS last_canal_date,
        (SELECT notes FROM readings_canal
         WHERE structure_id = pc.source_canal_id AND notes IS NOT NULL AND notes != ''
         ORDER BY reading_date DESC, reading_time DESC LIMIT 1) AS last_canal_notes,
        pg.gate_id,
        pg.label           AS gate_label,
        pg.gate_type,
        pg.width_in,
        pg.notes           AS gate_notes,
        pg.sort_order      AS gate_sort,
        gr.reading_id      AS last_gate_reading_id,
        gr.head_ft         AS last_head,
        gr.opening_in      AS last_opening,
        gr.overpour_in     AS last_overpour,
        gr.flow_cfs        AS last_flow,
        gr.reading_date    AS last_gate_date,
        (SELECT notes FROM readings_pond_gates
         WHERE gate_id = pg.gate_id AND notes IS NOT NULL AND notes != ''
         ORDER BY reading_date DESC, reading_time DESC LIMIT 1) AS last_gate_notes
      FROM pond_locations pl
      JOIN ponds p ON p.location_id = pl.location_id
      LEFT JOIN LATERAL (
        SELECT reading_id, level_ft, reading_date
        FROM readings_staff_gauge
        WHERE pond_id = p.pond_id
        ORDER BY reading_date DESC, reading_time DESC
        LIMIT 1
      ) sg ON true
      LEFT JOIN pond_connections pc ON (
        (pc.source_type = 'canal' AND pc.destination_pond_id = p.pond_id)
        OR (pc.source_type = 'pond' AND pc.source_pond_id = p.pond_id)
      ) AND pc.active = true
      LEFT JOIN canal_structures cs ON cs.structure_id = pc.source_canal_id
      LEFT JOIN LATERAL (
        SELECT reading_id, instantaneous_flow_cfs, totalizer_reading_af, reading_date
        FROM readings_canal
        WHERE structure_id = pc.source_canal_id
        ORDER BY reading_date DESC, reading_time DESC
        LIMIT 1
      ) cr ON pc.source_canal_id IS NOT NULL
      LEFT JOIN pond_gates pg ON pg.connection_id = pc.connection_id AND pg.active = true
      LEFT JOIN LATERAL (
        SELECT reading_id, head_ft, opening_in, overpour_in, flow_cfs, reading_date
        FROM readings_pond_gates
        WHERE gate_id = pg.gate_id
        ORDER BY reading_date DESC, reading_time DESC
        LIMIT 1
      ) gr ON pg.gate_id IS NOT NULL
      -- IS NOT FALSE, not = true: a pond with a NULL active must stay visible.
      -- Losing a pond off the reading screen is worse than showing a retired one.
      WHERE p.active IS NOT FALSE

      UNION ALL

      -- River outlet rows: connections where this outlet is the river source
      SELECT
        'outlet'::text     AS row_type,
        pl.location_id,
        pl.name            AS location_name,
        pl.sort_order      AS location_sort,
        NULL::int          AS pond_id,
        ro.outlet_id,
        ro.name            AS pond_name,
        ro.sort_order      AS pond_sort,
        ro.max_gauge       AS max_gauge,
        sg.reading_id      AS last_gauge_id,
        sg.level_ft        AS last_gauge_level,
        sg.reading_date    AS last_gauge_date,
        (SELECT notes FROM readings_staff_gauge
         WHERE outlet_id = ro.outlet_id AND notes IS NOT NULL AND notes != ''
         ORDER BY reading_date DESC, reading_time DESC LIMIT 1) AS last_gauge_notes,
        pc.connection_id,
        pc.name            AS connection_name,
        pc.sort_order      AS connection_sort,
        pc.source_type,
        NULL::int          AS source_canal_id,
        NULL::text         AS canal_structure_name,
        NULL::int          AS last_canal_reading_id,
        NULL::numeric      AS last_canal_flow,
        NULL::numeric      AS last_canal_totalizer,
        NULL::date         AS last_canal_date,
        NULL::text         AS last_canal_notes,
        pg.gate_id,
        pg.label           AS gate_label,
        pg.gate_type,
        pg.width_in,
        pg.notes           AS gate_notes,
        pg.sort_order      AS gate_sort,
        gr.reading_id      AS last_gate_reading_id,
        gr.head_ft         AS last_head,
        gr.opening_in      AS last_opening,
        gr.overpour_in     AS last_overpour,
        gr.flow_cfs        AS last_flow,
        gr.reading_date    AS last_gate_date,
        (SELECT notes FROM readings_pond_gates
         WHERE gate_id = pg.gate_id AND notes IS NOT NULL AND notes != ''
         ORDER BY reading_date DESC, reading_time DESC LIMIT 1) AS last_gate_notes
      FROM river_outlets ro
      JOIN pond_locations pl ON pl.location_id = ro.location_id
      LEFT JOIN LATERAL (
        SELECT reading_id, level_ft, reading_date
        FROM readings_staff_gauge
        WHERE outlet_id = ro.outlet_id
        ORDER BY reading_date DESC, reading_time DESC
        LIMIT 1
      ) sg ON true
      LEFT JOIN pond_connections pc ON pc.source_river_id = ro.outlet_id AND pc.active = true
      LEFT JOIN pond_gates pg ON pg.connection_id = pc.connection_id AND pg.active = true
      LEFT JOIN LATERAL (
        SELECT reading_id, head_ft, opening_in, overpour_in, flow_cfs, reading_date
        FROM readings_pond_gates
        WHERE gate_id = pg.gate_id
        ORDER BY reading_date DESC, reading_time DESC
        LIMIT 1
      ) gr ON pg.gate_id IS NOT NULL
      WHERE ro.active = true

      ORDER BY location_sort, pond_sort, connection_sort, gate_sort
    `);
    res.json(rows);
  } catch (err) {
    handleErr(res, err);
  }
});

app.post('/api/readings/staff-gauge', requireAuth, async (req, res) => {
  const { pond_id, outlet_id, reading_date, reading_time, level_ft, notes } = req.body;
  try {
    const { rows } = await pool.query(
      `INSERT INTO readings_staff_gauge
         (pond_id, outlet_id, reading_date, reading_time, level_ft, entered_by, notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING reading_id`,
      [pond_id || null, outlet_id || null, reading_date, reading_time || null, level_ft,
       req.user.username, notes || null]
    );
    res.json({ ok: true, reading_id: rows[0].reading_id });
  } catch (err) {
    handleErr(res, err);
  }
});

app.post('/api/readings/pond-gate', requireAuth, async (req, res) => {
  const { gate_id, reading_date, reading_time, head_ft, opening_in, overpour_in, flow_cfs, notes } = req.body;
  try {
    const { rows } = await pool.query(
      `INSERT INTO readings_pond_gates
         (gate_id, reading_date, reading_time, head_ft, opening_in, overpour_in, flow_cfs, entered_by, notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING reading_id`,
      [gate_id, reading_date, reading_time || null, head_ft ?? null,
       opening_in ?? null, overpour_in ?? null, flow_cfs ?? null,
       req.user.username, notes || null]
    );
    res.json({ ok: true, reading_id: rows[0].reading_id });
  } catch (err) {
    handleErr(res, err);
  }
});

// One save per pond / river outlet card: every gate on the card plus any canal
// inflow row, in one transaction. The client fills a gate left blank with a
// closed (0) reading before sending; the staff gauge still saves on its own.
app.post('/api/readings/ponds', requireAuth, async (req, res) => {
  const { reading_date, reading_time } = req.body;
  const gates = Array.isArray(req.body.gates) ? req.body.gates : [];
  const canal = Array.isArray(req.body.canal) ? req.body.canal : [];
  if (!reading_date || !reading_time) {
    return res.status(400).json({ error: 'reading_date and reading_time are required' });
  }
  if (!gates.length && !canal.length) return res.status(400).json({ error: 'No readings to save' });
  const num = v => (v === '' || v == null || isNaN(Number(v)) ? null : Number(v));
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const saved = { gates: [], canal: [] };
    for (const g of gates) {
      const { rows } = await client.query(
        `INSERT INTO readings_pond_gates
           (gate_id, reading_date, reading_time, head_ft, opening_in, overpour_in, flow_cfs, entered_by, notes)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING reading_id`,
        [g.gate_id, reading_date, reading_time, num(g.head_ft), num(g.opening_in), num(g.overpour_in),
         num(g.flow_cfs), req.user.username, g.notes || null]);
      saved.gates.push({ gate_id: g.gate_id, reading_id: rows[0].reading_id });
    }
    for (const c of canal) {
      const { rows } = await client.query(
        `INSERT INTO readings_canal
           (structure_id, reading_date, reading_time, instantaneous_flow_cfs, totalizer_reading_af, entered_by, notes)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING reading_id`,
        [c.structure_id, reading_date, reading_time, num(c.instantaneous_flow_cfs),
         num(c.totalizer_reading_af), req.user.username, c.notes || null]);
      saved.canal.push({ structure_id: c.structure_id, reading_id: rows[0].reading_id });
    }
    await client.query('COMMIT');
    res.json({ ok: true, saved });
  } catch (err) {
    await client.query('ROLLBACK');
    handleErr(res, err);
  } finally {
    client.release();
  }
});

// Total outflow on the last day before today with outflow readings, per pond
// (gates on pond → pond connections leaving it) and per river outlet (gates on
// its connections). Canal inflows, and any gates on them, are not outflow.
// Each gate counts its last reading that day; a gate not read that day counts 0.
app.get('/api/ponds/prev-outflow', requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(`
      WITH g AS (
        SELECT 'pond'::text AS kind, pc.source_pond_id AS ent_id, pg.gate_id
        FROM pond_connections pc JOIN pond_gates pg ON pg.connection_id = pc.connection_id AND pg.active = true
        WHERE pc.active = true AND pc.source_type = 'pond' AND pc.source_pond_id IS NOT NULL
        UNION ALL
        SELECT 'outlet', pc.source_river_id, pg.gate_id
        FROM pond_connections pc JOIN pond_gates pg ON pg.connection_id = pc.connection_id AND pg.active = true
        WHERE pc.active = true AND pc.source_river_id IS NOT NULL
      ), d AS (
        SELECT g.kind, g.ent_id, MAX(r.reading_date) AS day
        FROM g JOIN readings_pond_gates r ON r.gate_id = g.gate_id
        WHERE r.reading_date < CURRENT_DATE
        GROUP BY g.kind, g.ent_id
      ), last AS (
        SELECT DISTINCT ON (g.gate_id) g.kind, g.ent_id, r.flow_cfs
        FROM g JOIN d ON d.kind = g.kind AND d.ent_id = g.ent_id
        JOIN readings_pond_gates r ON r.gate_id = g.gate_id AND r.reading_date = d.day
        ORDER BY g.gate_id, r.reading_time DESC NULLS LAST, r.reading_id DESC
      )
      SELECT d.kind, d.ent_id, to_char(d.day, 'YYYY-MM-DD') AS day,
             COALESCE(SUM(last.flow_cfs), 0)::float AS total_cfs
      FROM d LEFT JOIN last ON last.kind = d.kind AND last.ent_id = d.ent_id
      GROUP BY d.kind, d.ent_id, d.day`);
    res.json(rows);
  } catch (err) {
    handleErr(res, err);
  }
});

app.delete('/api/readings/staff-gauge/:id', requireAuth, (req, res) =>
  deleteReading(req, res, 'readings_staff_gauge', 'reading_id'));

app.delete('/api/readings/pond-gate/:id', requireAuth, (req, res) =>
  deleteReading(req, res, 'readings_pond_gates', 'reading_id'));

app.get('/api/ponds/list', requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT pond_id, name FROM ponds ORDER BY name');
    res.json(rows);
  } catch (err) { handleErr(res, err); }
});

app.get('/api/outlets/list', requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT outlet_id, name FROM river_outlets WHERE active = true ORDER BY name');
    res.json(rows);
  } catch (err) { handleErr(res, err); }
});

app.get('/api/ponds/:id/polygon', requireAuth, async (req, res) => {
  const { id } = req.params;
  try {
    const [polyRes, gateRes] = await Promise.all([
      pool.query(`
        SELECT
          p.name AS pond_name,
          p.gauge_lat, p.gauge_lon,
          ST_AsGeoJSON(
            ST_MakePolygon(ST_MakeLine(array_agg(pp.geom ORDER BY pp.point_order)))
          ) AS polygon_geojson,
          ST_AsGeoJSON(
            ST_Centroid(ST_MakePolygon(ST_MakeLine(array_agg(pp.geom ORDER BY pp.point_order))))
          ) AS centroid_geojson
        FROM ponds p
        JOIN pond_points pp ON pp.pond_id = p.pond_id
        WHERE p.pond_id = $1
        GROUP BY p.pond_id, p.name, p.gauge_lat, p.gauge_lon
        HAVING COUNT(*) >= 3
      `, [id]),
      pool.query(`
        SELECT name, gate_lat, gate_lon
        FROM pond_connections
        WHERE (destination_pond_id = $1 OR source_pond_id = $1)
          AND gate_lat IS NOT NULL AND gate_lon IS NOT NULL AND active = true
      `, [id]),
    ]);
    if (!polyRes.rows.length) return res.json({ has_polygon: false });
    const row = polyRes.rows[0];
    res.json({
      has_polygon:  true,
      pond_name:    row.pond_name,
      polygon:      JSON.parse(row.polygon_geojson),
      centroid:     JSON.parse(row.centroid_geojson),
      gauge_marker: row.gauge_lat ? { lat: row.gauge_lat, lon: row.gauge_lon, label: 'Staff Gauge' } : null,
      gate_markers: gateRes.rows.map(r => ({ lat: r.gate_lat, lon: r.gate_lon, label: r.name })),
    });
  } catch (err) {
    handleErr(res, err);
  }
});

app.get('/api/outlets/:id/polygon', requireAuth, async (req, res) => {
  const { id } = req.params;
  try {
    const [polyRes, gateRes] = await Promise.all([
      pool.query(`
        SELECT
          ro.name AS pond_name,
          ro.gauge_lat, ro.gauge_lon,
          ST_AsGeoJSON(
            ST_MakePolygon(ST_MakeLine(array_agg(pp.geom ORDER BY pp.point_order)))
          ) AS polygon_geojson,
          ST_AsGeoJSON(
            ST_Centroid(ST_MakePolygon(ST_MakeLine(array_agg(pp.geom ORDER BY pp.point_order))))
          ) AS centroid_geojson
        FROM river_outlets ro
        JOIN pond_points pp ON pp.outlet_id = ro.outlet_id
        WHERE ro.outlet_id = $1
        GROUP BY ro.outlet_id, ro.name, ro.gauge_lat, ro.gauge_lon
        HAVING COUNT(*) >= 3
      `, [id]),
      pool.query(`
        SELECT name, gate_lat, gate_lon
        FROM pond_connections
        WHERE source_river_id = $1
          AND gate_lat IS NOT NULL AND gate_lon IS NOT NULL AND active = true
      `, [id]),
    ]);
    if (!polyRes.rows.length) return res.json({ has_polygon: false });
    const row = polyRes.rows[0];
    res.json({
      has_polygon:  true,
      pond_name:    row.pond_name,
      polygon:      JSON.parse(row.polygon_geojson),
      centroid:     JSON.parse(row.centroid_geojson),
      gauge_marker: row.gauge_lat ? { lat: row.gauge_lat, lon: row.gauge_lon, label: 'Staff Gauge' } : null,
      gate_markers: gateRes.rows.map(r => ({ lat: r.gate_lat, lon: r.gate_lon, label: r.name })),
    });
  } catch (err) {
    handleErr(res, err);
  }
});

app.get('/api/ponds/polygons', requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT
        p.pond_id                                                     AS entity_id,
        p.name                                                        AS pond_name,
        pl.location_id,
        pl.name                                                       AS location_name,
        ST_AsGeoJSON(
          ST_MakePolygon(ST_MakeLine(array_agg(pp.geom ORDER BY pp.point_order)))
        )                                                             AS polygon_geojson,
        ST_AsGeoJSON(
          ST_Centroid(ST_MakePolygon(ST_MakeLine(array_agg(pp.geom ORDER BY pp.point_order))))
        )                                                             AS centroid_geojson,
        pl.sort_order AS location_sort,
        p.sort_order  AS entity_sort
      FROM ponds p
      JOIN pond_locations pl ON pl.location_id = p.location_id
      JOIN pond_points pp    ON pp.pond_id = p.pond_id
      GROUP BY p.pond_id, p.name, pl.location_id, pl.name, pl.sort_order, p.sort_order
      HAVING COUNT(*) >= 3

      UNION ALL

      SELECT
        ro.outlet_id                                                  AS entity_id,
        ro.name                                                       AS pond_name,
        pl.location_id,
        pl.name                                                       AS location_name,
        ST_AsGeoJSON(
          ST_MakePolygon(ST_MakeLine(array_agg(pp.geom ORDER BY pp.point_order)))
        )                                                             AS polygon_geojson,
        ST_AsGeoJSON(
          ST_Centroid(ST_MakePolygon(ST_MakeLine(array_agg(pp.geom ORDER BY pp.point_order))))
        )                                                             AS centroid_geojson,
        pl.sort_order AS location_sort,
        ro.sort_order AS entity_sort
      FROM river_outlets ro
      JOIN pond_locations pl ON pl.location_id = ro.location_id
      JOIN pond_points pp    ON pp.outlet_id = ro.outlet_id
      WHERE ro.active = true
      GROUP BY ro.outlet_id, ro.name, pl.location_id, pl.name, pl.sort_order, ro.sort_order
      HAVING COUNT(*) >= 3

      ORDER BY location_sort, entity_sort
    `);
    res.json(rows.map(r => ({
      pond_name:     r.pond_name,
      location_id:   r.location_id,
      location_name: r.location_name,
      polygon:       JSON.parse(r.polygon_geojson),
      centroid:      JSON.parse(r.centroid_geojson),
    })));
  } catch (err) {
    handleErr(res, err);
  }
});

// ── Reading History ────────────────────────────────────────────────────────────
app.get('/api/history', requireAuth, async (req, res) => {
  const { type, id } = req.query;
  if (!type || !id) return res.status(400).json({ error: 'type and id required' });
  try {
    let rows;
    // Client pages through history by growing this limit (10 at a time).
    const LIMIT = Math.min(Math.max(parseInt(req.query.limit, 10) || 10, 1), 1000);
    if (type === 'pump') {
      ({ rows } = await pool.query(
        `SELECT reading_id AS id, reading_date, reading_time, hour_reading AS value, entered_by, notes
         FROM readings_pump_hours WHERE position_id = $1
         ORDER BY reading_date DESC, reading_time DESC LIMIT $2`, [id, LIMIT]));
    } else if (type === 'compressor') {
      ({ rows } = await pool.query(
        `SELECT reading_id AS id, reading_date, reading_time, hour_reading AS value, entered_by, notes
         FROM readings_compressor_hours WHERE compressor_id = $1
         ORDER BY reading_date DESC, reading_time DESC LIMIT $2`, [id, LIMIT]));
    } else if (type === 'pge') {
      ({ rows } = await pool.query(
        `SELECT reading_id AS id, reading_date, reading_time, kwh_reading AS value, entered_by, notes
         FROM readings_pge_meters WHERE pge_meter_id = $1
         ORDER BY reading_date DESC, reading_time DESC LIMIT $2`, [id, LIMIT]));
    } else if (type === 'monitor') {
      ({ rows } = await pool.query(
        `SELECT reading_id AS id, reading_date, reading_time, kwh_reading AS value, entered_by, notes
         FROM readings_power_monitors WHERE monitor_id = $1
         ORDER BY reading_date DESC, reading_time DESC LIMIT $2`, [id, LIMIT]));
    } else if (type === 'well') {
      ({ rows } = await pool.query(
        `SELECT reading_id AS id, reading_date, reading_time, hour_reading, flow_cfs, totalizer, entered_by, notes
         FROM readings_well WHERE well_id = $1
         ORDER BY reading_date DESC, reading_time DESC LIMIT $2`, [id, LIMIT]));
    } else if (type === 'kf') {
      ({ rows } = await pool.query(
        `SELECT kf_reading_id AS id, reading_date, reading_time, dtw_reading AS value, plopper_sounder AS method, operator AS entered_by,
                sounder_number,
                CASE WHEN well_on_off = true THEN 'On' ELSE 'Off' END AS on_off, notes
         FROM readings_kf_monthly WHERE well_id = $1
         ORDER BY reading_date DESC, reading_time DESC LIMIT $2`, [id, LIMIT]));
    } else if (type === 'canal') {
      ({ rows } = await pool.query(
        `SELECT r.reading_id AS id, r.reading_date, r.reading_time, r.instantaneous_flow_cfs AS flow,
                COALESCE(r.adjusted_af, r.totalizer_reading_af) AS totalizer, r.totalizer_reading_af, r.adjusted_af,
                r.gate_setting, r.entered_by, r.notes,
                COALESCE(u.full_name, r.adjusted_by) AS adjusted_by_name, r.adjusted_by,
                to_char(r.adjusted_date, 'YYYY-MM-DD') AS adjusted_date, to_char(r.adjusted_time, 'HH24:MI') AS adjusted_time,
                r.adjusted_note
         FROM readings_canal r LEFT JOIN users u ON u.username = r.adjusted_by
         WHERE r.structure_id = $1
         ORDER BY r.reading_date DESC, r.reading_time DESC LIMIT $2`, [id, LIMIT]));
    } else if (type === 'vehicle') {
      ({ rows } = await pool.query(
        `SELECT reading_id AS id, reading_date, reading_time, odometer_miles, engine_hours, entered_by, notes
         FROM readings_vehicle_monthly WHERE vehicle_id = $1
         ORDER BY reading_date DESC, reading_time DESC LIMIT $2`, [id, LIMIT]));
    } else if (type === 'dwr') {
      ({ rows } = await pool.query(
        `SELECT reading_id AS id, reading_date, reading_time,
                depth_to_water AS value, method, operator AS entered_by, sounder_number,
                no_measurement, questionable_measurement, notes
         FROM readings_run_dwr WHERE well_id = $1
         ORDER BY reading_date DESC, reading_time DESC LIMIT $2`, [id, LIMIT]));
    } else if (type === 'piezometer') {
      ({ rows } = await pool.query(
        `SELECT piezometer_reading_id AS id, reading_date, reading_time,
                dtw_reading AS value, plopper_sounder AS method, wet_dry_moist,
                operator AS entered_by, sounder_number, notes
         FROM readings_piezometers WHERE piezometer_id = $1
         ORDER BY reading_date DESC, reading_time DESC LIMIT $2`, [id, LIMIT]));
    } else if (type === 'staff-gauge') {
      const isOutlet = String(id).startsWith('outlet-');
      const numId = isOutlet ? parseInt(id.replace('outlet-', '')) : parseInt(id);
      const col   = isOutlet ? 'outlet_id' : 'pond_id';
      ({ rows } = await pool.query(
        `SELECT reading_id AS id, reading_date, reading_time,
                level_ft AS value, entered_by, notes
         FROM readings_staff_gauge WHERE ${col} = $1
         ORDER BY reading_date DESC, reading_time DESC LIMIT $2`, [numId, LIMIT]));
    } else if (type === 'pond-gate') {
      ({ rows } = await pool.query(
        `SELECT reading_id AS id, reading_date, reading_time,
                head_ft, opening_in, overpour_in, flow_cfs, entered_by, notes
         FROM readings_pond_gates WHERE gate_id = $1
         ORDER BY reading_date DESC, reading_time DESC LIMIT $2`, [id, LIMIT]));
    } else {
      return res.status(400).json({ error: 'unknown type' });
    }
    res.json(rows);
  } catch (err) {
    handleErr(res, err);
  }
});

// ── Notes history ─────────────────────────────────────────────────────────────
// Every past note for one reading item, newest first. Table/column names come
// from this server-side map only — never from the request.
const NOTES_SOURCES = {
  pump:        { table: 'readings_pump_hours',       fk: 'position_id',   who: 'entered_by' },
  compressor:  { table: 'readings_compressor_hours', fk: 'compressor_id', who: 'entered_by' },
  pge:         { table: 'readings_pge_meters',       fk: 'pge_meter_id',  who: 'entered_by' },
  monitor:     { table: 'readings_power_monitors',   fk: 'monitor_id',    who: 'entered_by' },
  well:        { table: 'readings_well',             fk: 'well_id',       who: 'entered_by' },
  kf:          { table: 'readings_kf_monthly',       fk: 'well_id',       who: 'operator'   },
  canal:       { table: 'readings_canal',            fk: 'structure_id',  who: 'entered_by' },
  vehicle:     { table: 'readings_vehicle_monthly',  fk: 'vehicle_id',    who: 'entered_by' },
  dwr:         { table: 'readings_run_dwr',          fk: 'well_id',       who: 'operator'   },
  piezometer:  { table: 'readings_piezometers',      fk: 'piezometer_id', who: 'operator'   },
  'pond-gate': { table: 'readings_pond_gates',       fk: 'gate_id',       who: 'entered_by' },
};

app.get('/api/notes', requireAuth, async (req, res) => {
  const { type, id } = req.query;
  if (!type || !id) return res.status(400).json({ error: 'type and id required' });
  const LIMIT = 500;
  try {
    let src, key = id;
    if (type === 'staff-gauge') {
      // Ponds and outlets share the table under different foreign keys.
      const isOutlet = String(id).startsWith('outlet-');
      key = parseInt(String(id).replace('outlet-', ''), 10);
      src = { table: 'readings_staff_gauge', fk: isOutlet ? 'outlet_id' : 'pond_id', who: 'entered_by' };
    } else {
      src = NOTES_SOURCES[type];
    }
    if (!src) return res.status(400).json({ error: 'unknown type' });

    const { rows } = await pool.query(
      `SELECT reading_date, reading_time, notes, ${src.who} AS entered_by
       FROM ${src.table}
       WHERE ${src.fk} = $1 AND notes IS NOT NULL AND btrim(notes) <> ''
       ORDER BY reading_date DESC, reading_time DESC NULLS LAST
       LIMIT $2`, [key, LIMIT]);
    res.json(rows);
  } catch (err) { handleErr(res, err); }
});

// ── History All (no limit) — currently wells only ─────────────────────────────
app.get('/api/history-all', requireAuth, async (req, res) => {
  const { type, id } = req.query;
  if (type !== 'well') return res.status(400).json({ error: 'Only type=well supported' });
  try {
    const { rows } = await pool.query(
      `SELECT reading_id AS id, reading_date, reading_time, hour_reading, flow_cfs, totalizer, entered_by, notes
       FROM readings_well WHERE well_id = $1
       ORDER BY reading_date DESC, reading_time DESC`,
      [id]
    );
    res.json(rows);
  } catch (err) {
    handleErr(res, err);
  }
});

// ── Delete History Reading ─────────────────────────────────────────────────────
app.delete('/api/history/:type/:id', requireAuth, async (req, res) => {
  const { type, id } = req.params;
  const TABLE_MAP = {
    pump:       { table: 'readings_pump_hours',       pk: 'reading_id' },
    compressor: { table: 'readings_compressor_hours', pk: 'reading_id' },
    pge:        { table: 'readings_pge_meters',       pk: 'reading_id' },
    monitor:    { table: 'readings_power_monitors',   pk: 'reading_id' },
    well:       { table: 'readings_well',             pk: 'reading_id' },
    kf:         { table: 'readings_kf_monthly',       pk: 'kf_reading_id' },
    canal:      { table: 'readings_canal',            pk: 'reading_id' },
    vehicle:    { table: 'readings_vehicle_monthly',  pk: 'reading_id' },
    dwr:          { table: 'readings_run_dwr',          pk: 'reading_id' },
    piezometer:   { table: 'readings_piezometers',      pk: 'piezometer_reading_id' },
    'staff-gauge':{ table: 'readings_staff_gauge',      pk: 'reading_id' },
    'pond-gate':  { table: 'readings_pond_gates',       pk: 'reading_id' },
  };
  const map = TABLE_MAP[type];
  if (!map) return res.status(400).json({ error: 'unknown type' });

  const role = req.user.role;
  const username = req.user.username;

  try {
    if (role === 'admin') {
      // Admins: unrestricted
      const { rows } = await pool.query(
        `DELETE FROM ${map.table} WHERE ${map.pk} = $1 RETURNING ${map.pk}`,
        [id]
      );
      if (!rows.length) return res.status(404).json({ error: 'Reading not found' });
    } else if (role === 'supervisor') {
      // Supervisors: any reading within 24 hours
      const { rows } = await pool.query(
        `DELETE FROM ${map.table}
         WHERE ${map.pk} = $1
           AND (reading_date + COALESCE(reading_time, '00:00'::time)) >= NOW() - INTERVAL '24 hours'
         RETURNING ${map.pk}`,
        [id]
      );
      if (!rows.length) return res.status(403).json({ error: 'Supervisors can only delete readings within 24 hours' });
    } else {
      // Operators: own entry only, within 24 hours
      const { rows } = await pool.query(
        `DELETE FROM ${map.table}
         WHERE ${map.pk} = $1
           AND entered_by = $2
           AND (reading_date + COALESCE(reading_time, '00:00'::time)) >= NOW() - INTERVAL '24 hours'
         RETURNING ${map.pk}`,
        [id, username]
      );
      if (!rows.length) return res.status(403).json({ error: 'You can only delete your own readings within 24 hours' });
    }
    res.json({ ok: true });
  } catch (err) {
    handleErr(res, err);
  }
});

// ── Vehicles ──────────────────────────────────────────────────────────────────
app.get('/api/vehicles', requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT
        v.vehicle_id, v.vehicle_number, v.vehicle_type, v.year, v.make, v.model,
        v.vin, v.license_plate, v.fuel_type, v.assigned_user, v.reading_type, v.status,
        v.notes           AS vehicle_notes,
        r.odometer_miles  AS last_odometer,
        r.engine_hours    AS last_engine_hours,
        r.reading_date    AS last_reading_date,
        (SELECT notes FROM readings_vehicle_monthly
         WHERE vehicle_id = v.vehicle_id AND notes IS NOT NULL AND notes != ''
         ORDER BY reading_date DESC, reading_time DESC LIMIT 1) AS last_notes,
        m.next_service_miles,
        m.next_service_hours
      FROM vehicles v
      LEFT JOIN LATERAL (
        SELECT odometer_miles, engine_hours, reading_date
        FROM readings_vehicle_monthly
        WHERE vehicle_id = v.vehicle_id
        ORDER BY reading_date DESC, reading_time DESC
        LIMIT 1
      ) r ON true
      LEFT JOIN LATERAL (
        SELECT next_service_miles, next_service_hours
        FROM maintenance_vehicles
        WHERE vehicle_id = v.vehicle_id
          AND (next_service_miles IS NOT NULL OR next_service_hours IS NOT NULL)
        ORDER BY work_date DESC
        LIMIT 1
      ) m ON true
      WHERE LOWER(v.status) != 'inactive' OR v.status IS NULL
      ORDER BY
        CASE LOWER(v.vehicle_type)
          WHEN 'truck'           THEN 1
          WHEN 'heavy_equipment' THEN 2
          WHEN 'trailer'         THEN 99
          ELSE 3
        END,
        v.vehicle_number
    `);
    res.json(rows);
  } catch (err) {
    handleErr(res, err);
  }
});

// ── Equipment by type (for maintenance form) ──────────────────────────────────
app.get('/api/equipment/:type', requireAuth, async (req, res) => {
  const { type } = req.params;
  try {
    let rows;
    if (type === 'pump') {
      ({ rows } = await pool.query(`
        SELECT pp.position_id::text AS id,
          REPLACE(s.site_name, 'Site', 'Plant') || ' — ' ||
          COALESCE(b.building_name, b.building_letter) || ' — Pump ' || pp.pump_letter AS name
        FROM pump_positions pp
        JOIN buildings b ON pp.building_id = b.building_id
        JOIN sites s ON pp.site_id = s.site_id
        WHERE LOWER(pp.status) != 'inactive' OR pp.status IS NULL
        ORDER BY s.site_name, b.building_letter, pp.pump_letter
      `));
    } else if (type === 'motor') {
      ({ rows } = await pool.query(`
        SELECT motor_id::text AS id,
          COALESCE(manufacturer,'') || ' ' || COALESCE(model_number,'') ||
          CASE WHEN current_location IS NOT NULL AND current_location != '' THEN ' (' || current_location || ')' ELSE '' END AS name
        FROM motors
        WHERE LOWER(status) != 'inactive' OR status IS NULL
        ORDER BY manufacturer, model_number
      `));
    } else if (type === 'compressor') {
      ({ rows } = await pool.query(`
        SELECT ac.compressor_id::text AS id,
          COALESCE(b.building_name, b.building_letter) || ' Air Compressor' ||
          CASE WHEN ac.manufacturer IS NOT NULL THEN ' (' || ac.manufacturer || ')' ELSE '' END AS name
        FROM air_compressors ac
        JOIN buildings b ON ac.building_id = b.building_id
        JOIN sites s ON b.site_id = s.site_id
        WHERE LOWER(ac.status) != 'inactive' OR ac.status IS NULL
        ORDER BY b.building_letter
      `));
    } else if (type === 'siphon_breaker') {
      ({ rows } = await pool.query(`
        SELECT pump_unit_id::text AS id,
          'SB-' || current_location || ' (' || manufacturer || ' ' || model_number || ')' AS name
        FROM siphon_breakers
        WHERE LOWER(status) != 'inactive' OR status IS NULL
        ORDER BY current_location
      `));
    } else {
      rows = [];
    }
    res.json(rows);
  } catch (err) {
    handleErr(res, err);
  }
});

// ── Siphon Breaker Units (for swap form) ──────────────────────────────────────
app.get('/api/siphon-breakers/units', requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT pump_unit_id AS id, manufacturer, model_number, current_location, status,
        'SB-' || current_location || ' (' || manufacturer || ' ' || model_number || ')' AS name
      FROM siphon_breakers
      WHERE LOWER(status) != 'inactive'
      ORDER BY status, current_location
    `);
    const active = rows.filter(r => r.status?.toLowerCase() === 'active');
    const spares = rows.filter(r => r.status?.toLowerCase() === 'spare');
    res.json({ active, spares });
  } catch (err) {
    handleErr(res, err);
  }
});

app.post('/api/siphon-breakers/swap', requireAuth, async (req, res) => {
  const { remove_id, install_id, swap_date, performed_by, notes } = req.body;
  if (!remove_id || !install_id || !swap_date) {
    return res.status(400).json({ error: 'remove_id, install_id, and swap_date are required' });
  }
  if (remove_id === install_id) {
    return res.status(400).json({ error: 'Cannot swap a unit with itself' });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Get the removed unit's current location
    const { rows: [removed] } = await client.query(
      'SELECT current_location FROM siphon_breakers WHERE pump_unit_id = $1', [remove_id]
    );
    if (!removed) throw new Error('Removed unit not found');
    const location = removed.current_location;
    // Move removed unit to spare
    await client.query(
      `UPDATE siphon_breakers SET status = 'Spare', current_location = NULL WHERE pump_unit_id = $1`,
      [remove_id]
    );
    // Install spare at the freed location
    await client.query(
      `UPDATE siphon_breakers SET status = 'active', current_location = $1 WHERE pump_unit_id = $2`,
      [location, install_id]
    );
    // Log the swap
    await client.query(
      `INSERT INTO siphon_breaker_swaps
         (swap_date, location, unit_removed_id, unit_installed_id, performed_by, notes, entered_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [swap_date, location, remove_id, install_id, performed_by || null, notes || null, req.user.username]
    );
    await client.query('COMMIT');
    res.json({ ok: true, location });
  } catch (err) {
    await client.query('ROLLBACK');
    handleErr(res, err);
  } finally {
    client.release();
  }
});

// ── Well Issues ───────────────────────────────────────────────────────────────
app.get('/api/well-issues', requireAuth, async (req, res) => {
  const includeResolved = req.query.include_resolved === 'true';
  try {
    const { rows } = await pool.query(`
      SELECT wi.issue_id, wi.well_id, wi.well_name, wi.well_area,
             wi.status, wi.description, wi.reported_date, wi.resolved_date,
             wi.action_taken, wi.resolution_notes, wi.po_number, wi.cost,
             wi.entered_by, wi.assigned_to, wi.notes, wi.created_at,
             u.full_name AS entered_by_full_name,
             w.gps_latitude, w.gps_longitude,
             (SELECT COUNT(*) FROM maintenance_attachments
              WHERE table_name = 'well_issues' AND record_id = wi.issue_id) AS attachment_count
      FROM well_issues wi
      LEFT JOIN users u ON u.username = wi.entered_by
      LEFT JOIN wells w ON w.well_id = wi.well_id
      WHERE $1 OR wi.status != 'resolved'
      ORDER BY
        CASE wi.status WHEN 'open' THEN 1 WHEN 'in_progress' THEN 2 ELSE 3 END,
        wi.reported_date DESC
    `, [includeResolved]);
    res.json(rows);
  } catch (err) {
    handleErr(res, err);
  }
});

app.post('/api/well-issues', requireAuth, async (req, res) => {
  const { well_id, well_name, well_area, description,
          reported_date, assigned_to, notes } = req.body;
  if (!description) {
    return res.status(400).json({ error: 'description is required' });
  }
  try {
    const { rows } = await pool.query(`
      INSERT INTO well_issues
        (well_id, well_name, well_area, description,
         reported_date, assigned_to, notes, entered_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
      RETURNING issue_id
    `, [well_id || null, well_name || null, well_area || null, description,
        reported_date || null, assigned_to || null, notes || null, req.user.username]);
    res.json({ ok: true, issue_id: rows[0].issue_id });
  } catch (err) {
    handleErr(res, err);
  }
});

app.patch('/api/well-issues/:id', requireAuth, async (req, res) => {
  const { id } = req.params;
  const { status, action_taken, resolution_notes, po_number, cost, assigned_to, notes } = req.body;
  try {
    await pool.query(`
      UPDATE well_issues SET
        status           = COALESCE($1, status),
        action_taken     = COALESCE($2, action_taken),
        resolution_notes = COALESCE($3, resolution_notes),
        po_number        = COALESCE($4, po_number),
        cost             = COALESCE($5, cost),
        assigned_to      = COALESCE($6, assigned_to),
        notes            = COALESCE($7, notes),
        resolved_date    = CASE WHEN $1 = 'resolved' THEN CURRENT_DATE
                                WHEN $1 IN ('open','in_progress') THEN NULL
                                ELSE resolved_date END,
        updated_at       = NOW()
      WHERE issue_id = $8
    `, [status || null, action_taken ?? null, resolution_notes ?? null,
        po_number ?? null, cost ?? null, assigned_to ?? null, notes ?? null, id]);
    res.json({ ok: true });
  } catch (err) {
    handleErr(res, err);
  }
});

// ── Building Issues ───────────────────────────────────────────────────────────
app.get('/api/building-issues', requireAuth, async (req, res) => {
  const includeResolved = req.query.include_resolved === 'true';
  try {
    const { rows } = await pool.query(`
      SELECT bi.issue_id, bi.building_id, bi.site_id, bi.building_name, bi.site_name,
             bi.status, bi.description, bi.reported_date, bi.resolved_date,
             bi.action_taken, bi.resolution_notes, bi.po_number, bi.cost,
             bi.entered_by, bi.assigned_to, bi.notes, bi.created_at,
             u.full_name AS entered_by_full_name,
             (SELECT COUNT(*) FROM maintenance_attachments
              WHERE table_name = 'building_issues' AND record_id = bi.issue_id) AS attachment_count
      FROM building_issues bi
      LEFT JOIN users u ON u.username = bi.entered_by
      WHERE $1 OR bi.status != 'resolved'
      ORDER BY
        CASE bi.status WHEN 'open' THEN 1 WHEN 'in_progress' THEN 2 ELSE 3 END,
        bi.reported_date DESC
    `, [includeResolved]);
    res.json(rows);
  } catch (err) {
    handleErr(res, err);
  }
});

app.post('/api/building-issues', requireAuth, async (req, res) => {
  const { building_id, site_id, building_name, site_name,
          description, reported_date, assigned_to, notes } = req.body;
  if (!description) {
    return res.status(400).json({ error: 'description is required' });
  }
  try {
    const { rows } = await pool.query(`
      INSERT INTO building_issues
        (building_id, site_id, building_name, site_name,
         description, reported_date, assigned_to, notes, entered_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
      RETURNING issue_id
    `, [building_id || null, site_id || null, building_name || null, site_name || null,
        description, reported_date || null, assigned_to || null, notes || null, req.user.username]);
    res.json({ ok: true, issue_id: rows[0].issue_id });
  } catch (err) {
    handleErr(res, err);
  }
});

app.patch('/api/building-issues/:id', requireAuth, async (req, res) => {
  const { id } = req.params;
  const { status, action_taken, resolution_notes, po_number, cost, assigned_to, notes } = req.body;
  try {
    await pool.query(`
      UPDATE building_issues SET
        status           = COALESCE($1, status),
        action_taken     = COALESCE($2, action_taken),
        resolution_notes = COALESCE($3, resolution_notes),
        po_number        = COALESCE($4, po_number),
        cost             = COALESCE($5, cost),
        assigned_to      = COALESCE($6, assigned_to),
        notes            = COALESCE($7, notes),
        resolved_date    = CASE WHEN $1 = 'resolved' THEN CURRENT_DATE
                                WHEN $1 IN ('open','in_progress') THEN NULL
                                ELSE resolved_date END,
        updated_at       = NOW()
      WHERE issue_id = $8
    `, [status || null, action_taken ?? null, resolution_notes ?? null,
        po_number ?? null, cost ?? null, assigned_to ?? null, notes ?? null, id]);
    res.json({ ok: true });
  } catch (err) {
    handleErr(res, err);
  }
});

// ── Equipment Issues ──────────────────────────────────────────────────────────
app.get('/api/equipment-issues', requireAuth, async (req, res) => {
  const includeResolved = req.query.include_resolved === 'true';
  try {
    const { rows } = await pool.query(`
      SELECT ei.issue_id, ei.equipment_type, ei.equipment_id, ei.equipment_name,
             ei.status, ei.description, ei.reported_date, ei.resolved_date,
             ei.action_taken, ei.resolution_notes, ei.po_number, ei.cost,
             ei.entered_by, ei.assigned_to, ei.notes, ei.created_at,
             u.full_name AS entered_by_full_name,
             (SELECT COUNT(*) FROM maintenance_attachments
              WHERE table_name = 'equipment_issues' AND record_id = ei.issue_id) AS attachment_count
      FROM equipment_issues ei
      LEFT JOIN users u ON u.username = ei.entered_by
      WHERE $1 OR ei.status != 'resolved'
      ORDER BY
        CASE ei.status WHEN 'open' THEN 1 WHEN 'in_progress' THEN 2 ELSE 3 END,
        ei.reported_date DESC
    `, [includeResolved]);
    res.json(rows);
  } catch (err) {
    handleErr(res, err);
  }
});

app.post('/api/equipment-issues', requireAuth, async (req, res) => {
  const { equipment_type, equipment_id, equipment_name, description,
          reported_date, assigned_to, notes } = req.body;
  if (!equipment_type || !description) {
    return res.status(400).json({ error: 'equipment_type and description are required' });
  }
  try {
    const { rows } = await pool.query(`
      INSERT INTO equipment_issues
        (equipment_type, equipment_id, equipment_name, description,
         reported_date, assigned_to, notes, entered_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
      RETURNING issue_id
    `, [equipment_type, equipment_id || null, equipment_name || null, description,
        reported_date || null, assigned_to || null, notes || null, req.user.username]);
    res.json({ ok: true, issue_id: rows[0].issue_id });
  } catch (err) {
    handleErr(res, err);
  }
});

app.patch('/api/equipment-issues/:id', requireAuth, async (req, res) => {
  const { id } = req.params;
  const { status, action_taken, resolution_notes, po_number, cost, assigned_to, notes } = req.body;
  try {
    await pool.query(`
      UPDATE equipment_issues SET
        status           = COALESCE($1, status),
        action_taken     = COALESCE($2, action_taken),
        resolution_notes = COALESCE($3, resolution_notes),
        po_number        = COALESCE($4, po_number),
        cost             = COALESCE($5, cost),
        assigned_to      = COALESCE($6, assigned_to),
        notes            = COALESCE($7, notes),
        resolved_date    = CASE WHEN $1 = 'resolved' THEN CURRENT_DATE
                                WHEN $1 IN ('open','in_progress') THEN NULL
                                ELSE resolved_date END,
        updated_at       = NOW()
      WHERE issue_id = $8
    `, [status || null, action_taken ?? null, resolution_notes ?? null,
        po_number ?? null, cost ?? null, assigned_to ?? null, notes ?? null, id]);
    res.json({ ok: true });
  } catch (err) {
    handleErr(res, err);
  }
});

// ── My Assignments ────────────────────────────────────────────────────────────
app.get('/api/my-assignments', requireAuth, async (req, res) => {
  const full_name = req.user.full_name;
  // Items can be assigned to a person (full_name) or to a role. Role assignments
  // are stored as "role:<rolename>", so everyone with that role sees them.
  const roleTag = 'role:' + (req.user.role || '');
  try {
    const { rows } = await pool.query(`
      SELECT 'well' AS issue_type, issue_id, well_name AS entity_name,
             description, status, reported_date, created_at
      FROM well_issues
      WHERE (assigned_to ILIKE $1 OR lower(assigned_to) = lower($2)) AND status != 'resolved'
      UNION ALL
      SELECT 'building', issue_id, building_name,
             description, status, reported_date, created_at
      FROM building_issues
      WHERE (assigned_to ILIKE $1 OR lower(assigned_to) = lower($2)) AND status != 'resolved'
      UNION ALL
      SELECT 'equipment', issue_id, equipment_name,
             description, status, reported_date, created_at
      FROM equipment_issues
      WHERE (assigned_to ILIKE $1 OR lower(assigned_to) = lower($2)) AND status != 'resolved'
      UNION ALL
      SELECT 'dirt_work', issue_id, COALESCE('Pool ' || pool, work_type) AS entity_name,
             description, status, reported_date, created_at
      FROM dirt_work_issues
      WHERE (assigned_to ILIKE $1 OR lower(assigned_to) = lower($2)) AND status != 'resolved'
      ORDER BY created_at DESC
    `, [full_name, roleTag]);
    res.json(rows);
  } catch (err) {
    handleErr(res, err);
  }
});

// ── Canal Issues ──────────────────────────────────────────────────────────────
app.get('/api/canal-issues', requireAuth, async (req, res) => {
  const includeResolved = req.query.include_resolved === 'true';
  try {
    const { rows } = await pool.query(`
      SELECT ci.*,
             u.full_name AS entered_by_full_name,
             (SELECT COUNT(*) FROM maintenance_attachments
              WHERE table_name = 'canal_issues' AND record_id = ci.issue_id) AS attachment_count
      FROM canal_issues ci
      LEFT JOIN users u ON u.username = ci.entered_by
      WHERE $1 OR ci.status != 'resolved'
      ORDER BY
        CASE ci.status WHEN 'open' THEN 0 WHEN 'in_progress' THEN 1 ELSE 2 END,
        ci.reported_date DESC
    `, [includeResolved]);
    res.json(rows);
  } catch (err) {
    handleErr(res, err);
  }
});

app.post('/api/canal-issues', requireAuth, async (req, res) => {
  const { pool: poolNum, description, reported_date, gps_lat, gps_lon } = req.body;
  const entered_by = req.user.username;
  try {
    const { rows } = await pool.query(`
      INSERT INTO canal_issues (pool, description, reported_date, entered_by, gps_lat, gps_lon)
      VALUES ($1, $2, $3, $4, $5, $6)
      RETURNING *
    `, [poolNum || null, description || null, reported_date || null, entered_by,
        gps_lat != null ? parseFloat(gps_lat) : null,
        gps_lon != null ? parseFloat(gps_lon) : null]);
    res.json(rows[0]);
  } catch (err) {
    handleErr(res, err);
  }
});

app.patch('/api/canal-issues/:id', requireAuth, async (req, res) => {
  const { id } = req.params;
  const { status, action_taken, resolution_notes, po_number, cost, notes, gps_lat, gps_lon } = req.body;
  try {
    await pool.query(`
      UPDATE canal_issues SET
        status           = COALESCE($1, status),
        action_taken     = COALESCE($2, action_taken),
        resolution_notes = COALESCE($3, resolution_notes),
        po_number        = COALESCE($4, po_number),
        cost             = COALESCE($5, cost),
        notes            = COALESCE($6, notes),
        gps_lat          = CASE WHEN $8::boolean THEN $9::double precision ELSE gps_lat END,
        gps_lon          = CASE WHEN $8::boolean THEN $10::double precision ELSE gps_lon END,
        updated_at       = NOW()
      WHERE issue_id = $7
    `, [status || null, action_taken ?? null, resolution_notes ?? null,
        po_number ?? null, cost ?? null, notes ?? null, id,
        gps_lat != null && gps_lon != null,
        gps_lat != null ? parseFloat(gps_lat) : null,
        gps_lon != null ? parseFloat(gps_lon) : null]);
    res.json({ ok: true });
  } catch (err) {
    handleErr(res, err);
  }
});

// ── Dirt Work Issues ──────────────────────────────────────────────────────────
app.get('/api/dirt-work-issues', requireAuth, async (req, res) => {
  const includeResolved = req.query.include_resolved === 'true';
  try {
    const { rows } = await pool.query(`
      SELECT dw.*,
             u.full_name AS entered_by_full_name,
             (SELECT COUNT(*) FROM maintenance_attachments
              WHERE table_name = 'dirt_work_issues' AND record_id = dw.issue_id) AS attachment_count
      FROM dirt_work_issues dw
      LEFT JOIN users u ON u.username = dw.entered_by
      WHERE $1 OR dw.status != 'resolved'
      ORDER BY
        CASE dw.status WHEN 'open' THEN 0 WHEN 'in_progress' THEN 1 ELSE 2 END,
        dw.reported_date DESC NULLS LAST
    `, [includeResolved]);
    res.json(rows);
  } catch (err) { handleErr(res, err); }
});

app.post('/api/dirt-work-issues', requireAuth, async (req, res) => {
  const { pool: poolNum, work_type, description, location_notes,
          reported_date, assigned_to, notes, gps_lat, gps_lon } = req.body;
  const entered_by = req.user.username;
  try {
    const { rows } = await pool.query(`
      INSERT INTO dirt_work_issues
        (pool, work_type, description, location_notes, reported_date,
         assigned_to, notes, entered_by, gps_lat, gps_lon)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
      RETURNING issue_id
    `, [poolNum || null, work_type || null, description || null,
        location_notes || null, reported_date || null,
        assigned_to || null, notes || null, entered_by,
        gps_lat != null ? parseFloat(gps_lat) : null,
        gps_lon != null ? parseFloat(gps_lon) : null]);
    res.json(rows[0]);
  } catch (err) { handleErr(res, err); }
});

app.patch('/api/dirt-work-issues/:id', requireAuth, async (req, res) => {
  const { id } = req.params;
  const { status, action_taken, resolution_notes, po_number, cost,
          assigned_to, notes, gps_lat, gps_lon } = req.body;
  try {
    await pool.query(`
      UPDATE dirt_work_issues SET
        status           = COALESCE($1, status),
        action_taken     = COALESCE($2, action_taken),
        resolution_notes = COALESCE($3, resolution_notes),
        po_number        = COALESCE($4, po_number),
        cost             = COALESCE($5, cost),
        assigned_to      = COALESCE($6, assigned_to),
        notes            = COALESCE($7, notes),
        resolved_date    = CASE WHEN $1 = 'resolved' THEN NOW()
                                WHEN $1 IN ('open','in_progress') THEN NULL
                                ELSE resolved_date END,
        gps_lat          = CASE WHEN $9::boolean THEN $10::double precision ELSE gps_lat END,
        gps_lon          = CASE WHEN $9::boolean THEN $11::double precision ELSE gps_lon END,
        updated_at       = NOW()
      WHERE issue_id = $8
    `, [status || null, action_taken ?? null, resolution_notes ?? null,
        po_number ?? null, cost ?? null, assigned_to ?? null, notes ?? null, id,
        gps_lat != null && gps_lon != null,
        gps_lat != null ? parseFloat(gps_lat) : null,
        gps_lon != null ? parseFloat(gps_lon) : null]);
    res.json({ ok: true });
  } catch (err) { handleErr(res, err); }
});

// ── Dirt Work (map + list) ────────────────────────────────────────────────────
// Entries are drawn on the map as a point or an outline. Status is 'open' until
// someone marks it repaired ('resolved'; older 'in_progress' rows count as open).
// Anyone signed in can mark an entry repaired or change Assigned To. Editing the
// details or deleting needs the person who entered it or supervisor level.
const DIRT_TYPES      = ['Washout', 'Grading/Berm Work', 'Other'];
const DIRT_SEVERITIES = ['Low', 'Medium', 'High', 'Urgent'];
const DIRT_UUID_RE    = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// A Point, or a Polygon with one ring, in WGS84. Returns { geometry, lat, lon }
// (the point, or the outline's average corner) or null if it isn't usable.
function dirtGeometry(g) {
  const okPt = c => Array.isArray(c) && c.length >= 2 && Number.isFinite(c[0]) && Number.isFinite(c[1])
    && Math.abs(c[0]) <= 180 && Math.abs(c[1]) <= 90;
  if (!g || typeof g !== 'object') return null;
  if (g.type === 'Point' && okPt(g.coordinates)) {
    const [lon, lat] = g.coordinates;
    return { geometry: { type: 'Point', coordinates: [lon, lat] }, lat, lon };
  }
  if (g.type === 'Polygon' && Array.isArray(g.coordinates) && Array.isArray(g.coordinates[0])) {
    const ring = g.coordinates[0].map(c => [Number(c?.[0]), Number(c?.[1])]);
    if (!ring.length || ring.length > 1000 || !ring.every(okPt)) return null;
    const first = ring[0], last = ring[ring.length - 1];
    if (first[0] !== last[0] || first[1] !== last[1]) ring.push(first);
    if (ring.length < 4) return null;                    // at least three corners
    const corners = ring.slice(0, -1);
    const lon = corners.reduce((t, c) => t + c[0], 0) / corners.length;
    const lat = corners.reduce((t, c) => t + c[1], 0) / corners.length;
    return { geometry: { type: 'Polygon', coordinates: [ring] }, lat, lon };
  }
  return null;
}

const DIRT_SELECT = `
  SELECT dw.issue_id, dw.client_id, dw.pool, dw.work_type, dw.severity, dw.description, dw.location_notes,
         to_char(dw.reported_date::date, 'YYYY-MM-DD') AS reported_date,
         to_char(dw.reported_time, 'HH24:MI')          AS reported_time,
         dw.reported_by, dw.entered_by, eu.full_name AS entered_by_name,
         dw.assigned_to, dw.status,
         to_char(dw.resolved_date::date, 'YYYY-MM-DD') AS resolved_date,
         dw.resolved_by, ru.full_name AS resolved_by_name, dw.resolution_notes,
         dw.geometry, dw.gps_lat, dw.gps_lon,
         COALESCE((SELECT json_agg(json_build_object('id', a.attachment_id, 'path', a.rel_path,
                     'name', a.original_name, 'kind', a.file_type, 'mime', a.mime_type)
                     ORDER BY a.uploaded_at)
                   FROM maintenance_attachments a
                   WHERE a.table_name = 'dirt_work_issues' AND a.record_id = dw.issue_id), '[]'::json) AS photos
  FROM dirt_work_issues dw
  LEFT JOIN users eu ON eu.username = dw.entered_by
  LEFT JOIN users ru ON ru.username = dw.resolved_by`;

const dirtCanEdit = (user, row) => row.entered_by === user.username || SUPERVISOR_ROLES.includes(user.role);

app.get('/api/dirt-work', requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(`${DIRT_SELECT}
      ORDER BY NULLIF(regexp_replace(dw.pool::text, '\\D', '', 'g'), '')::int NULLS LAST,
               dw.reported_date DESC NULLS LAST, dw.reported_time DESC NULLS LAST, dw.issue_id DESC`);
    res.json(rows);
  } catch (err) { handleErr(res, err); }
});

// Create. Sent again with the same client_id (an offline save retried), the
// existing entry comes back instead of a duplicate.
// Required: client_id, pool (1–8) and a point or outline. Type defaults to
// Washout, severity to Medium, date/time to now, reported by to the user.
app.post('/api/dirt-work', requireAuth, async (req, res) => {
  const b = req.body || {};
  if (!DIRT_UUID_RE.test(b.client_id || '')) return res.status(400).json({ error: 'client_id required' });
  const poolNum = parseInt(b.pool, 10);
  if (!(poolNum >= 1 && poolNum <= 8)) return res.status(400).json({ error: 'Choose a pool (1–8)' });
  const geo = dirtGeometry(b.geometry);
  if (!geo) return res.status(400).json({ error: 'Mark the spot or outline the area on the map' });
  const workType = b.work_type == null || b.work_type === '' ? 'Washout' : b.work_type;
  if (!DIRT_TYPES.includes(workType)) return res.status(400).json({ error: 'Unknown work type' });
  const severity = b.severity == null || b.severity === '' ? 'Medium' : b.severity;
  if (!DIRT_SEVERITIES.includes(severity)) return res.status(400).json({ error: 'Unknown severity' });
  const date = /^\d{4}-\d{2}-\d{2}$/.test(b.reported_date || '') ? b.reported_date : null;
  const time = /^\d{2}:\d{2}(:\d{2})?$/.test(b.reported_time || '') ? b.reported_time : null;
  const description = typeof b.description === 'string' ? b.description.trim().slice(0, 4000) : '';
  const reportedBy  = String(b.reported_by || req.user.full_name || req.user.username).trim().slice(0, 100);
  try {
    const { rows: [prev] } = await pool.query(
      'SELECT issue_id, entered_by FROM dirt_work_issues WHERE client_id = $1', [b.client_id]);
    if (prev) {
      if (prev.entered_by !== req.user.username) return res.status(409).json({ error: 'Duplicate entry id' });
      return res.json({ issue_id: prev.issue_id, existing: true });
    }
    const { rows } = await pool.query(`
      INSERT INTO dirt_work_issues
        (client_id, pool, work_type, severity, description, reported_date, reported_time, reported_by,
         entered_by, status, geometry, gps_lat, gps_lon)
      VALUES ($1, $2, $3, $4, $5, COALESCE($6::date, CURRENT_DATE), COALESCE($7::time, LOCALTIME(0)), $8,
              $9, 'open', $10, $11, $12)
      ON CONFLICT (client_id) DO NOTHING
      RETURNING issue_id`,
      [b.client_id, String(poolNum), workType, severity, description || null, date, time, reportedBy,
       req.user.username, JSON.stringify(geo.geometry), geo.lat, geo.lon]);
    if (rows[0]) return res.json({ issue_id: rows[0].issue_id });
    const { rows: [again] } = await pool.query('SELECT issue_id FROM dirt_work_issues WHERE client_id = $1', [b.client_id]);
    res.json({ issue_id: again.issue_id, existing: true });
  } catch (err) { handleErr(res, err); }
});

async function dirtRow(id) {
  const { rows } = await pool.query(`${DIRT_SELECT} WHERE dw.issue_id = $1`, [id]);
  return rows[0] || null;
}

// Mark repaired. Anyone signed in; the note is optional. Already repaired:
// left as it is (a retried offline repair doesn't overwrite the first).
app.post('/api/dirt-work/:id/repair', requireAuth, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!(id > 0)) return res.status(400).json({ error: 'Invalid id' });
  const notes = typeof req.body?.notes === 'string' ? req.body.notes.trim().slice(0, 4000) : '';
  try {
    const { rowCount } = await pool.query(`
      UPDATE dirt_work_issues SET status = 'resolved', resolved_date = NOW(), resolved_by = $2,
             resolution_notes = $3, updated_at = NOW()
      WHERE issue_id = $1 AND status <> 'resolved'`, [id, req.user.username, notes || null]);
    const row = await dirtRow(id);
    if (!row) return res.status(404).json({ error: 'Not found' });
    res.json({ ...row, already: rowCount === 0 });
  } catch (err) { handleErr(res, err); }
});

// Undo a repair: whoever marked it or supervisor level.
app.post('/api/dirt-work/:id/reopen', requireAuth, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  try {
    const row = await dirtRow(id);
    if (!row) return res.status(404).json({ error: 'Not found' });
    if (row.resolved_by !== req.user.username && !SUPERVISOR_ROLES.includes(req.user.role)) {
      return res.status(403).json({ error: 'Only whoever marked it repaired or a supervisor can reopen it' });
    }
    await pool.query(`
      UPDATE dirt_work_issues SET status = 'open', resolved_date = NULL, resolved_by = NULL,
             resolution_notes = NULL, updated_at = NOW()
      WHERE issue_id = $1`, [id]);
    res.json(await dirtRow(id));
  } catch (err) { handleErr(res, err); }
});

// Edit. assigned_to: anyone. pool / type / severity / description: the person
// who entered it or supervisor level.
app.patch('/api/dirt-work/:id', requireAuth, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const b = req.body || {};
  try {
    const row = await dirtRow(id);
    if (!row) return res.status(404).json({ error: 'Not found' });
    const sets = [], vals = [];
    const set = (col, v) => { vals.push(v); sets.push(`${col} = $${vals.length}`); };
    if ('assigned_to' in b) set('assigned_to', b.assigned_to ? String(b.assigned_to).slice(0, 100) : null);
    const detail = ['pool', 'work_type', 'severity', 'description'].some(k => k in b);
    if (detail) {
      if (!dirtCanEdit(req.user, row)) return res.status(403).json({ error: 'Only whoever entered it or a supervisor can change it' });
      if ('pool' in b) {
        const p = parseInt(b.pool, 10);
        if (!(p >= 1 && p <= 8)) return res.status(400).json({ error: 'Choose a pool (1–8)' });
        set('pool', String(p));
      }
      if ('work_type' in b) {
        // An older entry may keep its original type; new values come from the list.
        if (!DIRT_TYPES.includes(b.work_type) && b.work_type !== row.work_type) return res.status(400).json({ error: 'Unknown work type' });
        set('work_type', b.work_type);
      }
      if ('severity' in b) {
        if (!DIRT_SEVERITIES.includes(b.severity)) return res.status(400).json({ error: 'Unknown severity' });
        set('severity', b.severity);
      }
      if ('description' in b) set('description', String(b.description || '').trim().slice(0, 4000) || null);
    }
    if (sets.length) {
      vals.push(id);
      await pool.query(`UPDATE dirt_work_issues SET ${sets.join(', ')}, updated_at = NOW() WHERE issue_id = $${vals.length}`, vals);
    }
    res.json(await dirtRow(id));
  } catch (err) { handleErr(res, err); }
});

// Delete an entry and its photos: whoever entered it or supervisor level.
app.delete('/api/dirt-work/:id', requireAuth, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  try {
    const row = await dirtRow(id);
    if (!row) return res.status(404).json({ error: 'Not found' });
    if (!dirtCanEdit(req.user, row)) return res.status(403).json({ error: 'Only whoever entered it or a supervisor can delete it' });
    const { rows: atts } = await pool.query(
      `DELETE FROM maintenance_attachments WHERE table_name = 'dirt_work_issues' AND record_id = $1 RETURNING rel_path`, [id]);
    await pool.query('DELETE FROM dirt_work_issues WHERE issue_id = $1', [id]);
    for (const a of atts) {
      try { fs.unlinkSync(path.join(UPLOADS_ROOT, a.rel_path)); } catch { /* already gone */ }
    }
    res.json({ ok: true });
  } catch (err) { handleErr(res, err); }
});

// ── Equipment Swap Units (unified, by category) ───────────────────────────────
app.get('/api/equipment-swap-units/:category', requireAuth, async (req, res) => {
  const { category } = req.params;

  const TABLE_MAP = {
    siphon_breaker: { table: 'siphon_breakers', id: 'pump_unit_id',  wellJoin: false },
    motor:          { table: 'motors',          id: 'motor_id',       wellJoin: false },
    pp_pump:        { table: 'pump_units',      id: 'pump_unit_id',   wellJoin: false },
    well_motor:     { table: 'well_motors',     id: 'well_motor_id',  wellJoin: true  },
    well_meter:     { table: 'well_meters',     id: 'well_meter_id',  wellJoin: true  },
  };

  const mapping = TABLE_MAP[category];
  if (!mapping) return res.status(400).json({ error: 'Unknown category' });

  try {
    let rows;
    if (mapping.wellJoin) {
      ({ rows } = await pool.query(`
        SELECT t.${mapping.id} AS id, t.manufacturer, t.model_number, t.well_id, t.status,
          COALESCE(t.manufacturer,'') || ' ' || COALESCE(t.model_number,'') ||
          CASE WHEN w.common_name IS NOT NULL THEN ' (' || w.common_name || ')' ELSE ' (spare)' END AS name,
          w.common_name AS current_location
        FROM ${mapping.table} t
        LEFT JOIN wells w ON t.well_id = w.well_id
        WHERE LOWER(t.status) != 'inactive'
        ORDER BY t.status, w.common_name, t.manufacturer, t.model_number
      `));
    } else {
      let nameExpr;
      if (category === 'siphon_breaker') {
        nameExpr = `'SB-' || COALESCE(current_location,'?') || ' (' || COALESCE(manufacturer,'') || ' ' || COALESCE(model_number,'') || ')'`;
      } else {
        nameExpr = `COALESCE(manufacturer,'') || ' ' || COALESCE(model_number,'') ||
          CASE WHEN current_location IS NOT NULL AND current_location != ''
               THEN ' (' || current_location || ')' ELSE ' (spare)' END`;
      }
      ({ rows } = await pool.query(`
        SELECT ${mapping.id} AS id, manufacturer, model_number, current_location, status,
          ${nameExpr} AS name
        FROM ${mapping.table}
        WHERE LOWER(status) != 'inactive'
        ORDER BY status, current_location, manufacturer, model_number
      `));
    }

    const active = rows.filter(r => r.status?.toLowerCase() === 'active');
    const spares = rows.filter(r => r.status?.toLowerCase() !== 'active');
    res.json({ active, spares });
  } catch (err) {
    handleErr(res, err);
  }
});

app.get('/api/equipment-swaps', requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT swap_id, category, swap_date, location,
             item_removed_id, item_installed_id,
             removed_description, installed_description,
             performed_by, notes, entered_by, created_at
      FROM equipment_swaps
      ORDER BY swap_date DESC, created_at DESC
      LIMIT 500
    `);
    res.json(rows);
  } catch (err) {
    handleErr(res, err);
  }
});

// ── Equipment Swap — unified (siphon_breaker / motor / pp_pump / well_motor / well_meter)
app.post('/api/equipment-swaps', requireAuth, async (req, res) => {
  const { category, remove_id, install_id, swap_date, performed_by, notes } = req.body;
  if (!category || !remove_id || !install_id || !swap_date) {
    return res.status(400).json({ error: 'category, remove_id, install_id, and swap_date are required' });
  }
  if (remove_id === install_id) {
    return res.status(400).json({ error: 'Cannot swap a unit with itself' });
  }

  const TABLE_MAP = {
    siphon_breaker: { table: 'siphon_breakers', id: 'pump_unit_id',  wellJoin: false },
    motor:          { table: 'motors',          id: 'motor_id',       wellJoin: false },
    pp_pump:        { table: 'pump_units',      id: 'pump_unit_id',   wellJoin: false },
    well_motor:     { table: 'well_motors',     id: 'well_motor_id',  wellJoin: true  },
    well_meter:     { table: 'well_meters',     id: 'well_meter_id',  wellJoin: true  },
  };

  const mapping = TABLE_MAP[category];
  if (!mapping) return res.status(400).json({ error: 'Unknown category' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    let location, removedDesc;
    if (mapping.wellJoin) {
      const { rows: [removed] } = await client.query(
        `SELECT t.well_id, w.common_name, t.manufacturer, t.model_number
         FROM ${mapping.table} t
         LEFT JOIN wells w ON t.well_id = w.well_id
         WHERE t.${mapping.id} = $1`,
        [remove_id]
      );
      if (!removed) throw new Error('Unit being removed not found');
      location    = removed.common_name || String(removed.well_id || '');
      removedDesc = `${removed.manufacturer || ''} ${removed.model_number || ''} from ${location}`.trim();

      await client.query(
        `UPDATE ${mapping.table} SET status = 'spare', well_id = NULL WHERE ${mapping.id} = $1`,
        [remove_id]
      );
      await client.query(
        `UPDATE ${mapping.table} SET status = 'active', well_id = $1 WHERE ${mapping.id} = $2`,
        [removed.well_id, install_id]
      );
    } else {
      const { rows: [removed] } = await client.query(
        `SELECT current_location, manufacturer, model_number FROM ${mapping.table} WHERE ${mapping.id} = $1`,
        [remove_id]
      );
      if (!removed) throw new Error('Unit being removed not found');
      location    = removed.current_location;
      removedDesc = `${removed.manufacturer || ''} ${removed.model_number || ''} from ${location}`.trim();

      await client.query(
        `UPDATE ${mapping.table} SET status = 'spare', current_location = NULL WHERE ${mapping.id} = $1`,
        [remove_id]
      );
      await client.query(
        `UPDATE ${mapping.table} SET status = 'active', current_location = $1 WHERE ${mapping.id} = $2`,
        [location, install_id]
      );
    }

    const { rows: [installed] } = await client.query(
      `SELECT manufacturer, model_number FROM ${mapping.table} WHERE ${mapping.id} = $1`,
      [install_id]
    );
    if (!installed) throw new Error('Unit being installed not found');
    const installedDesc = `${installed.manufacturer || ''} ${installed.model_number || ''}`.trim();

    await client.query(
      `INSERT INTO equipment_swaps
         (category, swap_date, location, item_removed_id, item_installed_id,
          removed_description, installed_description, performed_by, notes, entered_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [category, swap_date, location, remove_id, install_id,
       removedDesc, installedDesc, performed_by || null, notes || null, req.user.username]
    );

    await client.query('COMMIT');
    res.json({ ok: true, location });
  } catch (err) {
    await client.query('ROLLBACK');
    handleErr(res, err);
  } finally {
    client.release();
  }
});

// ── Maintenance badge counts ──────────────────────────────────────────────────
app.get('/api/maintenance/badge-counts', requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT
        (SELECT COUNT(*) FROM equipment_issues
         WHERE status IN ('open','in_progress')) AS equipment,
        (SELECT COUNT(*) FROM building_issues
         WHERE status IN ('open','in_progress')) AS buildings,
        (SELECT COUNT(*) FROM well_issues
         WHERE status IN ('open','in_progress')) AS wells,
        (SELECT COUNT(*) FROM maintenance_vehicles
         WHERE status IN ('open','in-progress')) AS vehicles,
        (SELECT COUNT(*) FROM canal_issues
         WHERE status IN ('open','in_progress')) AS canal,
        (SELECT COUNT(*) FROM dirt_work_issues
         WHERE status IN ('open','in_progress')) AS dirt_work
    `);
    const counts = rows[0];
    res.json({
      equipment: parseInt(counts.equipment) || 0,
      buildings: parseInt(counts.buildings) || 0,
      wells:     parseInt(counts.wells)     || 0,
      vehicles:  parseInt(counts.vehicles)  || 0,
      canal:     parseInt(counts.canal)     || 0,
      dirt_work: parseInt(counts.dirt_work) || 0,
    });
  } catch (err) {
    handleErr(res, err);
  }
});

app.get('/api/maintenance/vehicles-list', requireAuth, async (req, res) => {
  const includeResolved = req.query.include_resolved === 'true';
  try {
    const { rows } = await pool.query(`
      SELECT mv.maintenance_id, mv.vehicle_id, mv.work_date, mv.work_type, mv.description,
             mv.status, mv.notes, mv.performed_by, mv.entered_by, mv.is_contractor,
             mv.parts_used, mv.cost, mv.po_number,
             mv.odometer_at_service, mv.engine_hours_at_service,
             mv.next_service_date, mv.next_service_miles, mv.next_service_hours,
             v.vehicle_number, v.make, v.model,
             (SELECT COUNT(*) FROM maintenance_attachments
              WHERE table_name = 'maintenance_vehicles' AND record_id = mv.maintenance_id
             ) AS attachment_count
      FROM maintenance_vehicles mv
      JOIN vehicles v ON v.vehicle_id = mv.vehicle_id
      WHERE ($1 OR mv.status NOT IN ('resolved'))
      ORDER BY mv.work_date DESC, mv.maintenance_id DESC
      LIMIT 100
    `, [includeResolved]);
    res.json(rows);
  } catch (err) {
    handleErr(res, err);
  }
});

// Quick status/notes updates stay open to everyone (the record card's inline
// controls). A full edit — dates, readings, description, work type — is limited
// to whoever entered the record, plus supervisors.
const VEH_FULL_EDIT_FIELDS = ['work_date', 'work_type', 'description', 'parts_used',
  'is_contractor', 'odometer_at_service', 'engine_hours_at_service',
  'next_service_date', 'next_service_miles', 'next_service_hours'];

app.patch('/api/maintenance/vehicle/:id', requireAuth, async (req, res) => {
  const id = parseInt(req.params.id);
  const body = req.body || {};
  const isFullEdit = VEH_FULL_EDIT_FIELDS.some(f => body[f] !== undefined);
  const num = v => (v === '' || v == null ? null : Number(v));
  try {
    if (isFullEdit) {
      const { rows } = await pool.query(
        'SELECT entered_by FROM maintenance_vehicles WHERE maintenance_id = $1', [id]);
      if (!rows.length) return res.status(404).json({ error: 'Not found' });
      const mine = rows[0].entered_by && rows[0].entered_by === req.user.username;
      if (!mine && !SUPERVISOR_ROLES.includes(req.user.role)) {
        return res.status(403).json({ error: 'Only the creator or a supervisor can edit this record' });
      }
    }
    await pool.query(
      `UPDATE maintenance_vehicles SET
         status                  = COALESCE($1, status),
         notes                   = COALESCE($2, notes),
         performed_by            = COALESCE($3, performed_by),
         po_number               = COALESCE($4, po_number),
         cost                    = COALESCE($5, cost),
         work_date               = COALESCE($6::date, work_date),
         work_type               = COALESCE($7, work_type),
         description             = COALESCE($8, description),
         parts_used              = COALESCE($9, parts_used),
         is_contractor           = COALESCE($10, is_contractor),
         odometer_at_service     = COALESCE($11, odometer_at_service),
         engine_hours_at_service = COALESCE($12, engine_hours_at_service),
         next_service_date       = COALESCE($13::date, next_service_date),
         next_service_miles      = COALESCE($14, next_service_miles),
         next_service_hours      = COALESCE($15, next_service_hours)
       WHERE maintenance_id = $16`,
      [body.status ?? null, body.notes ?? null, body.performed_by ?? null,
       body.po_number ?? null, num(body.cost),
       body.work_date || null, body.work_type ?? null, body.description ?? null,
       body.parts_used ?? null,
       body.is_contractor === undefined ? null : !!body.is_contractor,
       num(body.odometer_at_service), num(body.engine_hours_at_service),
       body.next_service_date || null, num(body.next_service_miles), num(body.next_service_hours),
       id]
    );
    res.json({ ok: true });
  } catch (err) {
    handleErr(res, err);
  }
});

// ── Dashboard stats ───────────────────────────────────────────────────────────
app.get('/api/dashboard/stats', requireAuth, async (req, res) => {
  try {
    // Load KF widget date range from app_settings (fall back to current month)
    const settingsRes = await pool.query(
      `SELECT key, value FROM app_settings WHERE key IN ('kf_widget_start','kf_widget_end')`
    ).catch(() => ({ rows: [] }));
    const settingsMap = Object.fromEntries(settingsRes.rows.map(r => [r.key, r.value]));
    const now = new Date();
    const pad = n => String(n).padStart(2, '0');
    const defaultStart = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-01`;
    const lastDay = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
    const defaultEnd = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(lastDay)}`;
    const kfStart = settingsMap['kf_widget_start'] || defaultStart;
    const kfEnd   = settingsMap['kf_widget_end']   || defaultEnd;

    const [kf, wells] = await Promise.all([
      pool.query(`
        SELECT
          COUNT(*)                              AS total,
          COUNT(*) FILTER (WHERE is_done)       AS done,
          COUNT(*) FILTER (WHERE NOT is_done)   AS due
        FROM (
          SELECT w.well_id,
            EXISTS (
              SELECT 1 FROM readings_kf_monthly r
              WHERE r.well_id = w.well_id
                AND r.reading_date BETWEEN $1 AND $2
            ) AS is_done
          FROM wells w
          WHERE w.kf_set_id IS NOT NULL
            AND (LOWER(w.status) != 'inactive' OR w.status IS NULL)
        ) s
      `, [kfStart, kfEnd]),
      pool.query(`
        SELECT
          COUNT(*)                                                 AS total,
          COUNT(*) FILTER (WHERE last_date = CURRENT_DATE)        AS read_today,
          COUNT(*) FILTER (WHERE last_date IS NULL OR last_date < CURRENT_DATE) AS unread_today
        FROM (
          SELECT w.well_id,
            (SELECT reading_date FROM readings_well WHERE well_id = w.well_id
             ORDER BY reading_date DESC LIMIT 1) AS last_date
          FROM wells w
          WHERE LOWER(w.well_type) LIKE '%operational%'
            AND (LOWER(w.status) NOT IN ('inactive','removed') OR w.status IS NULL)
        ) s
      `),
    ]);
    res.json({
      kf_total:         parseInt(kf.rows[0].total),
      kf_done:          parseInt(kf.rows[0].done),
      kf_due:           parseInt(kf.rows[0].due),
      kf_widget_start:  kfStart,
      kf_widget_end:    kfEnd,
      wells_total:      parseInt(wells.rows[0].total),
      wells_read_today: parseInt(wells.rows[0].read_today),
      wells_due_today:  parseInt(wells.rows[0].unread_today),
    });
  } catch (err) {
    handleErr(res, err);
  }
});

// ── KF Widget Settings ────────────────────────────────────────────────────────
app.get('/api/settings/kf-widget', requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT key, value FROM app_settings WHERE key IN ('kf_widget_start','kf_widget_end')`
    );
    const m = Object.fromEntries(rows.map(r => [r.key, r.value]));
    res.json({ start_date: m['kf_widget_start'] || null, end_date: m['kf_widget_end'] || null });
  } catch (err) {
    handleErr(res, err);
  }
});

app.put('/api/settings/kf-widget', requireAuth, requireRole(...SUPERVISOR_ROLES), async (req, res) => {
  const { start_date, end_date } = req.body;
  if (!start_date || !end_date) return res.status(400).json({ error: 'start_date and end_date required' });
  try {
    await pool.query(
      `INSERT INTO app_settings (key, value, updated_at) VALUES
         ('kf_widget_start', $1, NOW()),
         ('kf_widget_end',   $2, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [start_date, end_date]
    );
    res.json({ ok: true });
  } catch (err) {
    handleErr(res, err);
  }
});

app.post('/api/readings/vehicle-monthly', requireAuth, async (req, res) => {
  const { vehicle_id, vehicle_number, reading_date, reading_time, odometer_miles, engine_hours, notes } = req.body;
  try {
    const { rows } = await pool.query(
      `INSERT INTO readings_vehicle_monthly
         (vehicle_id, vehicle_number, reading_date, reading_time, entered_by, odometer_miles, engine_hours, notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING reading_id`,
      [vehicle_id, vehicle_number || null, reading_date, reading_time,
       req.user.username, odometer_miles ?? null, engine_hours ?? null, notes || null]
    );
    res.json({ ok: true, reading_id: rows[0].reading_id });
  } catch (err) {
    handleErr(res, err);
  }
});

// ── Maintenance ───────────────────────────────────────────────────────────────
app.post('/api/maintenance/equipment', requireAuth, async (req, res) => {
  const {
    equipment_type, equipment_id, work_date, work_type, performed_by,
    is_contractor, location_at_time, description, parts_used, cost, po_number,
    hours_at_service, next_service_date, notes,
  } = req.body;
  try {
    const { rows } = await pool.query(
      `INSERT INTO maintenance_equipment
         (equipment_type, equipment_id, work_date, work_type, performed_by, is_contractor,
          entered_by, location_at_time, description, parts_used, cost, po_number,
          hours_at_service, next_service_date, notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING maintenance_id`,
      [equipment_type, equipment_id, work_date, work_type, performed_by,
       is_contractor ?? false, req.user.username, location_at_time || null,
       description || null, parts_used || null, cost ?? null, po_number || null,
       hours_at_service ?? null, next_service_date || null, notes || null]
    );
    res.json({ ok: true, maintenance_id: rows[0].maintenance_id });
  } catch (err) {
    handleErr(res, err);
  }
});

app.post('/api/maintenance/vehicle', requireAuth, async (req, res) => {
  const {
    vehicle_id, work_date, work_type, performed_by, is_contractor,
    description, odometer_at_service, engine_hours_at_service,
    parts_used, cost, po_number, next_service_date, next_service_miles, next_service_hours,
    notes, status,
  } = req.body;
  try {
    const { rows } = await pool.query(
      `INSERT INTO maintenance_vehicles
         (vehicle_id, work_date, work_type, performed_by, is_contractor, entered_by,
          description, odometer_at_service, engine_hours_at_service, parts_used, cost,
          po_number, next_service_date, next_service_miles, next_service_hours, notes, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING maintenance_id`,
      [vehicle_id, work_date, work_type, performed_by, is_contractor ?? false,
       req.user.username, description || null, odometer_at_service ?? null,
       engine_hours_at_service ?? null, parts_used || null, cost ?? null,
       po_number || null, next_service_date || null, next_service_miles ?? null,
       next_service_hours ?? null, notes || null, status || 'open']
    );
    res.json({ ok: true, maintenance_id: rows[0].maintenance_id });
  } catch (err) {
    handleErr(res, err);
  }
});

app.post('/api/maintenance/building', requireAuth, async (req, res) => {
  const {
    building_id, work_date, work_type, record_type, description,
    performed_by, is_contractor, severity, status, cost, po_number,
    resolution_notes, next_service_date, notes,
  } = req.body;
  try {
    const { rows } = await pool.query(
      `INSERT INTO maintenance_buildings
         (building_id, work_date, work_type, record_type, description, performed_by,
          is_contractor, entered_by, severity, status, cost, po_number,
          resolution_notes, next_service_date, notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING record_id`,
      [building_id, work_date, work_type, record_type || null, description || null,
       performed_by, is_contractor ?? false, req.user.username, severity || null,
       status || null, cost ?? null, po_number || null, resolution_notes || null,
       next_service_date || null, notes || null]
    );
    res.json({ ok: true, record_id: rows[0].record_id });
  } catch (err) {
    handleErr(res, err);
  }
});

// ── Maintenance History ────────────────────────────────────────────────────────
app.get('/api/maintenance/history', requireAuth, async (req, res) => {
  const { type, id, equip_type } = req.query;
  if (!type || !id) return res.status(400).json({ error: 'type and id required' });
  try {
    let rows;
    if (type === 'equipment') {
      ({ rows } = await pool.query(
        `SELECT work_date, work_type, description, performed_by, is_contractor,
                parts_used, cost, notes, entered_by
         FROM maintenance_equipment
         WHERE equipment_type = $1 AND equipment_id = $2
         ORDER BY work_date DESC LIMIT 15`,
        [equip_type, id]
      ));
    } else if (type === 'vehicle') {
      ({ rows } = await pool.query(
        `SELECT mv.maintenance_id, mv.work_date, mv.work_type, mv.description,
                mv.performed_by, mv.is_contractor, mv.parts_used, mv.cost,
                mv.odometer_at_service, mv.engine_hours_at_service,
                mv.next_service_miles, mv.next_service_hours, mv.notes,
                mv.entered_by, mv.status,
                (SELECT COUNT(*) FROM maintenance_attachments
                 WHERE table_name = 'maintenance_vehicles' AND record_id = mv.maintenance_id
                ) AS attachment_count
         FROM maintenance_vehicles mv
         WHERE mv.vehicle_id = $1
         ORDER BY mv.work_date DESC LIMIT 15`,
        [id]
      ));
    } else if (type === 'building') {
      ({ rows } = await pool.query(
        `SELECT work_date, work_type, record_type, description, performed_by,
                is_contractor, severity, status, cost, notes, entered_by
         FROM maintenance_buildings
         WHERE building_id = $1
         ORDER BY work_date DESC LIMIT 15`,
        [id]
      ));
    } else {
      return res.status(400).json({ error: 'Invalid type' });
    }
    res.json(rows);
  } catch (err) {
    handleErr(res, err);
  }
});

// ── Maintenance Attachments ───────────────────────────────────────────────────
app.post('/api/maintenance/attachment', requireAuth,
  upload.single('file'), async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No file received' });
    const { table_name, record_id, file_type } = req.query;
    const rel = path.relative(UPLOADS_ROOT, req.file.path).replace(/\\/g, '/');
    try {
      const { rows } = await pool.query(
        `INSERT INTO maintenance_attachments
           (table_name, record_id, rel_path, original_name, file_type, mime_type, uploaded_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING attachment_id`,
        [table_name || 'maintenance_vehicles', parseInt(record_id), rel,
         req.file.originalname, file_type || 'photo', req.file.mimetype, req.user.username]
      );
      res.json({ ok: true, attachment_id: rows[0].attachment_id, rel_path: rel });
    } catch (err) {
      try { fs.unlinkSync(req.file.path); } catch {}
      handleErr(res, err);
    }
  }
);

app.get('/api/maintenance/attachments', requireAuth, async (req, res) => {
  const { table_name, record_id } = req.query;
  if (!table_name || !record_id) return res.status(400).json({ error: 'table_name and record_id required' });
  try {
    const { rows } = await pool.query(
      `SELECT attachment_id, rel_path, original_name, file_type, mime_type, uploaded_by, uploaded_at
       FROM maintenance_attachments
       WHERE table_name = $1 AND record_id = $2
       ORDER BY uploaded_at`,
      [table_name, parseInt(record_id)]
    );
    res.json(rows);
  } catch (err) {
    handleErr(res, err);
  }
});

app.delete('/api/maintenance/attachment/:id', requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT rel_path, uploaded_by FROM maintenance_attachments WHERE attachment_id = $1`,
      [parseInt(req.params.id)]
    );
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    const { rel_path, uploaded_by } = rows[0];
    if (req.user.username !== uploaded_by && !SUPERVISOR_ROLES.includes(req.user.role)) {
      return res.status(403).json({ error: 'Cannot delete another user\'s attachment' });
    }
    await pool.query(`DELETE FROM maintenance_attachments WHERE attachment_id = $1`, [parseInt(req.params.id)]);
    const abs = path.join(UPLOADS_ROOT, rel_path);
    if (fs.existsSync(abs)) fs.unlinkSync(abs);
    res.json({ ok: true });
  } catch (err) {
    handleErr(res, err);
  }
});

// ── Reports ────────────────────────────────────────────────────────────────────
const downloadTokens = new Map();

// Issue a short-lived one-time download token (30s) — solves iOS PWA cookie issue
app.post('/api/reports/download-token', requireAuth, requireRole(...SUPERVISOR_ROLES), (req, res) => {
  const token = crypto.randomBytes(32).toString('hex');
  downloadTokens.set(token, { ...req.body, expires: Date.now() + 30000 });
  setTimeout(() => downloadTokens.delete(token), 30000);
  res.json({ token });
});

app.get('/api/reports/mileage', requireAuth, requireRole(...SUPERVISOR_ROLES), async (req, res) => {
  const { year, month } = req.query;
  if (!year || !month) return res.status(400).json({ error: 'year and month required' });
  try {
    const { rows } = await pool.query(
      `SELECT DISTINCT ON (v.vehicle_id)
         v.vehicle_id, v.vehicle_number, v.make, v.model, v.assigned_user,
         v.reading_type, r.odometer_miles, r.engine_hours, r.reading_date
       FROM vehicles v
       LEFT JOIN readings_vehicle_monthly r
         ON r.vehicle_id = v.vehicle_id
         AND EXTRACT(YEAR  FROM r.reading_date) = $1
         AND EXTRACT(MONTH FROM r.reading_date) = $2
       WHERE (LOWER(v.status) != 'inactive' OR v.status IS NULL)
       ORDER BY v.vehicle_id, r.reading_date DESC NULLS LAST, r.reading_time DESC NULLS LAST`,
      [parseInt(year), parseInt(month)]
    );
    res.json(rows);
  } catch (err) {
    handleErr(res, err);
  }
});

app.get('/api/reports/mileage/export', async (req, res) => {
  const { year, month, format, token } = req.query;
  if (!year || !month || !format) return res.status(400).json({ error: 'year, month and format required' });

  // Accept either session auth or a valid one-time token
  if (token) {
    const t = downloadTokens.get(token);
    if (!t || Date.now() > t.expires) return res.status(401).json({ error: 'Invalid or expired token' });
    downloadTokens.delete(token); // one-time use
  } else {
    // Fall back to session auth
    const sessionUser = getSession(req.cookies?.fo_session);
    if (!sessionUser) return res.status(401).json({ error: 'Unauthorized' });
    if (sessionUser.role !== 'admin' && sessionUser.role !== 'supervisor')
      return res.status(403).json({ error: 'Forbidden' });
  }
  try {
    const { rows } = await pool.query(
      `SELECT DISTINCT ON (v.vehicle_id)
         v.vehicle_id, v.vehicle_number, v.make, v.model, v.assigned_user,
         v.reading_type, r.odometer_miles, r.engine_hours, r.reading_date
       FROM vehicles v
       LEFT JOIN readings_vehicle_monthly r
         ON r.vehicle_id = v.vehicle_id
         AND EXTRACT(YEAR  FROM r.reading_date) = $1
         AND EXTRACT(MONTH FROM r.reading_date) = $2
       WHERE (LOWER(v.status) != 'inactive' OR v.status IS NULL)
       ORDER BY v.vehicle_id, r.reading_date DESC NULLS LAST, r.reading_time DESC NULLS LAST`,
      [parseInt(year), parseInt(month)]
    );

    const monthName = new Date(parseInt(year), parseInt(month) - 1, 1)
      .toLocaleString('en-US', { month: 'long' });
    const label = `${monthName} ${year}`;

    const assignedVal = u => (u && u.trim().toLowerCase() !== 'ops & maint') ? u : '';

    const trucks = rows.filter(r => !r.reading_type || r.reading_type === 'odometer');
    const heavy  = rows.filter(r => r.reading_type === 'hours' || r.reading_type === 'both');

    if (format === 'csv') {
      const lines = [`CVC Mileage — ${label}`, ''];
      lines.push('TRUCKS');
      lines.push('Unit #,Make,Model,Operator,Odometer');
      trucks.forEach(v => lines.push(
        [v.vehicle_number, v.make, v.model, assignedVal(v.assigned_user),
         v.odometer_miles ?? ''].join(',')
      ));
      lines.push('');
      lines.push('HEAVY EQUIPMENT');
      lines.push('Unit #,Make,Model,Operator,Odometer,Engine Hours');
      heavy.forEach(v => lines.push(
        [v.vehicle_number, v.make, v.model, assignedVal(v.assigned_user),
         v.odometer_miles ?? '', v.engine_hours ?? ''].join(',')
      ));
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', `attachment; filename="CVC_Mileage_${year}_${month}.csv"`);
      return res.send(lines.join('\r\n'));
    }

    if (format === 'xlsx') {
      const wb = XLSX.utils.book_new();

      const truckData = [
        [`CVC Mileage — ${label}`],
        ['TRUCKS'],
        ['Unit #', 'Make', 'Model', 'Operator', 'Odometer'],
        ...trucks.map(v => [v.vehicle_number, v.make || '', v.model || '',
          assignedVal(v.assigned_user), v.odometer_miles != null ? Number(v.odometer_miles) : '']),
        [],
        ['HEAVY EQUIPMENT'],
        ['Unit #', 'Make', 'Model', 'Operator', 'Odometer', 'Engine Hours'],
        ...heavy.map(v => [v.vehicle_number, v.make || '', v.model || '',
          assignedVal(v.assigned_user),
          v.odometer_miles != null ? Number(v.odometer_miles) : '',
          v.engine_hours   != null ? Number(v.engine_hours)   : '']),
      ];

      const ws = XLSX.utils.aoa_to_sheet(truckData);
      ws['!cols'] = [{ wch: 10 }, { wch: 14 }, { wch: 16 }, { wch: 18 }, { wch: 12 }, { wch: 12 }];
      XLSX.utils.book_append_sheet(wb, ws, 'Mileage');

      const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="CVC_Mileage_${year}_${month}.xlsx"`);
      return res.send(buf);
    }

    res.status(400).json({ error: 'Invalid format' });
  } catch (err) {
    handleErr(res, err);
  }
});

// ── KF Breakdown Report ───────────────────────────────────────────────────────
app.get('/api/reports/kf-operators', requireAuth, requireRole(...SUPERVISOR_ROLES), async (req, res) => {
  const { start_date, end_date } = req.query;
  if (!start_date || !end_date) return res.status(400).json({ error: 'start_date and end_date required' });
  try {
    const { rows } = await pool.query(
      `WITH total_wells AS (
         SELECT COUNT(*) AS cnt
         FROM wells
         WHERE kf_set_id IS NOT NULL
           AND (LOWER(status) != 'inactive' OR status IS NULL)
       ),
       distinct_read AS (
         SELECT COUNT(DISTINCT well_id) AS cnt
         FROM readings_kf_monthly
         WHERE reading_date BETWEEN $1 AND $2
       )
       SELECT
         COALESCE(r.operator, '(no operator)') AS operator,
         COUNT(DISTINCT r.well_id)             AS wells_read,
         (SELECT cnt FROM total_wells)         AS total_wells,
         (SELECT cnt FROM distinct_read)       AS distinct_read
       FROM readings_kf_monthly r
       WHERE r.reading_date BETWEEN $1 AND $2
       GROUP BY r.operator
       ORDER BY wells_read DESC`,
      [start_date, end_date]
    );
    const totalWells = rows[0]?.total_wells ? parseInt(rows[0].total_wells) : 0;
    const distinctRead = rows[0]?.distinct_read ? parseInt(rows[0].distinct_read) : 0;
    res.json({ rows, distinctRead, totalWells });
  } catch (err) {
    handleErr(res, err);
  }
});

// Vehicle last-service report
app.get('/api/reports/vehicle-service', requireAuth, requireRole(...SUPERVISOR_ROLES), async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT
        v.vehicle_id, v.vehicle_number, v.vehicle_type, v.make, v.model,
        v.assigned_user, v.reading_type,
        r.odometer_miles        AS current_odometer,
        r.engine_hours          AS current_engine_hours,
        r.reading_date          AS current_reading_date,
        m.work_date             AS last_service_date,
        m.work_type             AS last_service_type,
        m.odometer_at_service,
        m.engine_hours_at_service,
        m.next_service_miles,
        m.next_service_hours
      FROM vehicles v
      LEFT JOIN LATERAL (
        SELECT odometer_miles, engine_hours, reading_date
        FROM readings_vehicle_monthly
        WHERE vehicle_id = v.vehicle_id
        ORDER BY reading_date DESC, reading_time DESC
        LIMIT 1
      ) r ON true
      LEFT JOIN LATERAL (
        SELECT work_date, work_type, odometer_at_service,
               engine_hours_at_service, next_service_miles, next_service_hours
        FROM maintenance_vehicles
        WHERE vehicle_id = v.vehicle_id
        ORDER BY work_date DESC
        LIMIT 1
      ) m ON true
      WHERE LOWER(v.status) != 'inactive' OR v.status IS NULL
      ORDER BY
        CASE LOWER(v.vehicle_type)
          WHEN 'truck'           THEN 1
          WHEN 'heavy_equipment' THEN 2
          WHEN 'trailer'         THEN 99
          ELSE 3
        END,
        v.vehicle_number
    `);
    res.json(rows);
  } catch (err) {
    handleErr(res, err);
  }
});

// Piezometer readings report — latest reading per piezometer within date range
app.get('/api/reports/piezometers', requireAuth, requireRole(...SUPERVISOR_ROLES), async (req, res) => {
  const { start_date, end_date } = req.query;
  if (!start_date || !end_date) return res.status(400).json({ error: 'start_date and end_date required' });
  try {
    const { rows } = await pool.query(`
      SELECT
        p.piezometer_id, p.piezometer_name, p.pool, p.sort_order,
        p.gps_latitude, p.gps_longitude,
        r.reading_date, r.reading_time, r.dtw_reading,
        r.operator, r.plopper_sounder, r.wet_dry_moist, r.notes
      FROM piezometers p
      LEFT JOIN LATERAL (
        SELECT reading_date, reading_time, dtw_reading, operator,
               plopper_sounder, wet_dry_moist, notes
        FROM readings_piezometers
        WHERE piezometer_id = p.piezometer_id
          AND reading_date BETWEEN $1 AND $2
        ORDER BY reading_date DESC, reading_time DESC
        LIMIT 1
      ) r ON true
      WHERE LOWER(p.status) != 'inactive'
      ORDER BY p.pool NULLS LAST, p.sort_order, p.piezometer_name
    `, [start_date, end_date]);
    res.json(rows);
  } catch (err) { handleErr(res, err); }
});

// Canal readings report — all readings for a date range
app.get('/api/reports/canal', requireAuth, requireRole(...SUPERVISOR_ROLES), async (req, res) => {
  const { start_date, end_date } = req.query;
  if (!start_date || !end_date) return res.status(400).json({ error: 'start_date and end_date required' });
  // Blank / "all" leaves this null, which the query treats as no filter.
  const structureId = Number.isFinite(parseInt(req.query.structure_id, 10))
    ? parseInt(req.query.structure_id, 10) : null;
  try {
    const { rows } = await pool.query(`
      SELECT
        cs.structure_name, cs.structure_type,
        r.reading_date, r.reading_time,
        r.instantaneous_flow_cfs, r.totalizer_reading_af,
        r.gate_setting, r.head_reading_ft, r.derived_flow_cfs,
        r.entered_by, r.notes
      FROM readings_canal r
      JOIN canal_structures cs ON cs.structure_id = r.structure_id
      WHERE r.reading_date BETWEEN $1 AND $2
        AND ($3::int IS NULL OR r.structure_id = $3::int)
      ORDER BY r.reading_date, r.reading_time, cs.structure_name
    `, [start_date, end_date, structureId]);
    res.json(rows);
  } catch (err) { handleErr(res, err); }
});

// Last Service as a spreadsheet (trucks and heavy equipment on one sheet).
app.get('/api/reports/vehicle-service/export', async (req, res) => {
  const { token } = req.query;
  if (token) {
    const t = downloadTokens.get(token);
    if (!t || Date.now() > t.expires) return res.status(401).json({ error: 'Invalid or expired token' });
    downloadTokens.delete(token);
  } else {
    const sessionUser = getSession(req.cookies?.fo_session);
    if (!sessionUser) return res.status(401).json({ error: 'Unauthorized' });
    if (!SUPERVISOR_ROLES.includes(sessionUser.role)) return res.status(403).json({ error: 'Forbidden' });
  }
  try {
    const { rows } = await pool.query(`
      SELECT v.vehicle_number, v.assigned_user, v.reading_type,
             r.odometer_miles AS current_odometer, r.engine_hours AS current_engine_hours,
             r.reading_date   AS current_reading_date,
             m.work_date      AS last_service_date,
             m.odometer_at_service, m.engine_hours_at_service,
             m.next_service_miles, m.next_service_hours
      FROM vehicles v
      LEFT JOIN LATERAL (
        SELECT odometer_miles, engine_hours, reading_date FROM readings_vehicle_monthly
        WHERE vehicle_id = v.vehicle_id ORDER BY reading_date DESC, reading_time DESC LIMIT 1
      ) r ON true
      LEFT JOIN LATERAL (
        SELECT work_date, odometer_at_service, engine_hours_at_service,
               next_service_miles, next_service_hours
        FROM maintenance_vehicles WHERE vehicle_id = v.vehicle_id ORDER BY work_date DESC LIMIT 1
      ) m ON true
      WHERE LOWER(v.status) != 'inactive' OR v.status IS NULL
      ORDER BY v.vehicle_number
    `);
    const ac = v => (v.assigned_user && v.assigned_user.trim().toLowerCase() !== 'ops & maint') ? v.assigned_user : '';
    const num = v => (v != null ? Number(v) : '');
    const dt  = d => (d ? dateString(d) : '');
    const trucks = rows.filter(r => !r.reading_type || r.reading_type === 'odometer' || r.reading_type === 'both');
    const heavy  = rows.filter(r => r.reading_type === 'hours');

    const data = [['Last Service'], [], ['Trucks'],
      ['Unit #', 'Operator', 'Current Odo', 'Current Reading Date', 'Service Odo',
       'Last Service Date', 'Difference', 'Next Service Miles'],
      ...trucks.map(v => [
        v.vehicle_number || '', ac(v), num(v.current_odometer), dt(v.current_reading_date),
        num(v.odometer_at_service), dt(v.last_service_date),
        (v.current_odometer != null && v.odometer_at_service != null)
          ? Number(v.current_odometer) - Number(v.odometer_at_service) : '',
        num(v.next_service_miles),
      ]),
      [], ['Heavy Equipment'],
      ['Unit #', 'Operator', 'Current Hrs', 'Current Reading Date', 'Service Hrs',
       'Last Service Date', 'Difference', 'Next Service Hours'],
      ...heavy.map(v => [
        v.vehicle_number || '', ac(v), num(v.current_engine_hours), dt(v.current_reading_date),
        num(v.engine_hours_at_service), dt(v.last_service_date),
        (v.current_engine_hours != null && v.engine_hours_at_service != null)
          ? Number(v.current_engine_hours) - Number(v.engine_hours_at_service) : '',
        num(v.next_service_hours),
      ]),
    ];
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.aoa_to_sheet(data);
    ws['!cols'] = [{ wch: 12 }, { wch: 20 }, { wch: 13 }, { wch: 19 },
                   { wch: 13 }, { wch: 17 }, { wch: 12 }, { wch: 18 }];
    XLSX.utils.book_append_sheet(wb, ws, 'Last Service');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="LastService.xlsx"');
    return res.send(buf);
  } catch (err) { handleErr(res, err); }
});

// Canal readings as a spreadsheet. Accepts a one-time download token so the
// export can be fetched without relying on the session cookie.
app.get('/api/reports/canal/export', async (req, res) => {
  const { start_date, end_date, token, notes } = req.query;
  if (token) {
    const t = downloadTokens.get(token);
    if (!t || Date.now() > t.expires) return res.status(401).json({ error: 'Invalid or expired token' });
    downloadTokens.delete(token);
  } else {
    const sessionUser = getSession(req.cookies?.fo_session);
    if (!sessionUser) return res.status(401).json({ error: 'Unauthorized' });
    if (!SUPERVISOR_ROLES.includes(sessionUser.role)) return res.status(403).json({ error: 'Forbidden' });
  }
  if (!start_date || !end_date) return res.status(400).json({ error: 'start_date and end_date required' });
  const withNotes = notes === 'true';
  const structureId = Number.isFinite(parseInt(req.query.structure_id, 10))
    ? parseInt(req.query.structure_id, 10) : null;
  try {
    const { rows } = await pool.query(`
      SELECT cs.structure_name, r.reading_date, r.reading_time,
             r.instantaneous_flow_cfs, r.totalizer_reading_af,
             r.gate_setting, r.head_reading_ft, r.entered_by, r.notes
      FROM readings_canal r
      JOIN canal_structures cs ON cs.structure_id = r.structure_id
      WHERE r.reading_date BETWEEN $1 AND $2
        AND ($3::int IS NULL OR r.structure_id = $3::int)
      ORDER BY r.reading_date, r.reading_time, cs.structure_name
    `, [start_date, end_date, structureId]);

    const wb = XLSX.utils.book_new();
    const header = ['Date', 'Structure', 'Time', 'Flow (cfs)', 'Totalizer (af)',
                    'Gate', 'Head (ft)', 'By', ...(withNotes ? ['Notes'] : [])];
    const num = v => (v != null ? Number(v) : '');
    const structName = structureId
      ? (rows[0]?.structure_name || `Structure ${structureId}`) : 'All structures';
    const data = [
      ['Canal Readings', structName, `${start_date} to ${end_date}`],
      [],
      header,
      ...rows.map(r => [
        r.reading_date ? dateString(r.reading_date) : '',
        r.structure_name || '',
        r.reading_time ? String(r.reading_time).slice(0, 5) : '',
        num(r.instantaneous_flow_cfs), num(r.totalizer_reading_af),
        num(r.gate_setting), num(r.head_reading_ft),
        r.entered_by || '',
        ...(withNotes ? [r.notes || ''] : []),
      ]),
    ];
    const ws = XLSX.utils.aoa_to_sheet(data);
    ws['!cols'] = [{ wch: 12 }, { wch: 26 }, { wch: 8 }, { wch: 11 }, { wch: 14 },
                   { wch: 9 }, { wch: 10 }, { wch: 12 }, ...(withNotes ? [{ wch: 40 }] : [])];
    XLSX.utils.book_append_sheet(wb, ws, 'Canal');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    // Mirrors the client's canalExportName(): canal_<turnout>_<date range>
    const fnPart = String(structureId ? structName : 'All-Turnouts')
      .trim().replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '') || 'Structure';
    const fnRange = start_date === end_date ? start_date : `${start_date}_to_${end_date}`;
    res.setHeader('Content-Disposition', `attachment; filename="Canal_${fnPart}_${fnRange}.xlsx"`);
    return res.send(buf);
  } catch (err) { handleErr(res, err); }
});

// ── Pumping Plant report ──────────────────────────────────────────────────────
// Usage over a range for every meter at one plant (site): pump hours, air
// compressor hours, PG&E kWh and power monitor kWh. The meters only count up,
// so "used" is worked out from the meter itself:
//
//  - M(t), the meter at time t, is a straight line between consecutive
//    readings. It is never extrapolated past the first or last reading.
//  - Used = M(end) - M(start), with start/end clipped to the readings that
//    exist. A month therefore runs midnight to midnight even though nobody
//    reads at midnight, and the totals of consecutive months add up.
//  - The per-day series is the average rate between each pair of readings
//    (hours run per day, kWh per day), so a weekend gap shows as three days
//    at the average rather than one 72-hour spike.
//
// 24 Hours and 1 Week end at the plant's latest reading, not the clock: the
// readings are daily, so "the last 24 hours" ending now would cover only part
// of a day and read as if the pumps ran less.
const PP_METERS = Object.assign(Object.create(null), {
  pump:       { table: 'readings_pump_hours',       fk: 'position_id',   col: 'hour_reading', unit: 'hrs' },
  compressor: { table: 'readings_compressor_hours', fk: 'compressor_id', col: 'hour_reading', unit: 'hrs' },
  pge:        { table: 'readings_pge_meters',       fk: 'pge_meter_id',  col: 'kwh_reading',  unit: 'kWh' },
  monitor:    { table: 'readings_power_monitors',   fk: 'monitor_id',    col: 'kwh_reading',  unit: 'kWh' },
});
const PP_RATE_MIN_GAP_MS = 2 * 3600 * 1000;   // readings closer than this are a correction, not a rate
// 24 Hours / 1 Week: a meter read within this long of the plant's latest
// reading gets a window ending at its own reading, so equipment read at 07:07
// and 07:35 on the same round both cover a full 24 hours.
const PP_ALIGN_MS = 3 * 3600 * 1000;

// Naive Pacific timestamps ("2026-10-13T07:00:00") are handled as if UTC so the
// arithmetic stays in wall-clock terms.
const ppMs  = ts => Date.parse(ts + 'Z');
const ppIso = ms => new Date(ms).toISOString().slice(0, 19);

// Equipment for one plant (siteId) or for one type across every plant (type).
// Every column is cast to text. UNION needs one type per column, so a numeric
// pge_meters.meter_number beside the text columns failed the whole report
// ("UNION types ... cannot be matched"); and ids can't be assumed numeric
// either — live building ids are text like "1B". Ids are handled as strings
// from here on and matched with ::text, whatever their column type.
const PP_TYPE_LABELS = Object.assign(Object.create(null), {
  compressor: { title: 'Air Compressors', what: 'Air Compressor Hours' },
  pge:        { title: 'PG&E',            what: 'PG&E kWh' },
  monitor:    { title: 'Power Monitors',  what: 'Power Monitor kWh' },
});

async function ppEquipment({ siteId = null, type = null }) {
  let site = null;
  if (siteId != null) {
    const { rows } = await pool.query('SELECT site_id, site_name FROM sites WHERE site_id::text = $1', [siteId]);
    if (!rows.length) return null;
    site = rows[0];
  }
  const { rows } = await pool.query(`
    SELECT * FROM (
      SELECT 'pump' AS type, pp.position_id::text AS id, b.building_id::text AS building_id,
             b.building_letter::text AS building_letter, b.building_name::text AS building_name,
             pp.pump_letter::text AS name, NULL::text AS extra,
             s.site_id::text AS site_id, s.site_name::text AS site_name
      FROM pump_positions pp JOIN buildings b ON b.building_id = pp.building_id
           JOIN sites s ON s.site_id = b.site_id
      WHERE COALESCE(pp.status::text, '') !~* 'spare'
      UNION ALL
      SELECT 'compressor', ac.compressor_id::text, b.building_id::text, b.building_letter::text, b.building_name::text,
             NULL::text, NULL::text, s.site_id::text, s.site_name::text
      FROM air_compressors ac JOIN buildings b ON b.building_id = ac.building_id
           JOIN sites s ON s.site_id = b.site_id
      UNION ALL
      SELECT 'pge', pm.pge_meter_id::text, b.building_id::text, b.building_letter::text, b.building_name::text,
             pm.meter_name::text, pm.meter_number::text, s.site_id::text, s.site_name::text
      FROM pge_meters pm JOIN buildings b ON b.building_id = pm.building_id
           JOIN sites s ON s.site_id = b.site_id
      UNION ALL
      SELECT 'monitor', pw.monitor_id::text, b.building_id::text, b.building_letter::text, b.building_name::text,
             pw.monitor_number::text, NULL::text, s.site_id::text, s.site_name::text
      FROM power_monitors pw JOIN buildings b ON b.building_id = pw.building_id
           JOIN sites s ON s.site_id = b.site_id
    ) e
    WHERE ($1::text IS NULL OR e.site_id = $1::text)
      AND ($2::text IS NULL OR e.type = $2::text)
      AND COALESCE(e.site_name, '') !~* 'service.?truck'   -- not a plant (hidden on the Pumping Plant screen too)
  `, [siteId, type]);
  const typeOrder = { pump: 0, compressor: 1, pge: 2, monitor: 3 };
  // Plants in name order with O&M last, as on the Pumping Plant screen.
  const plantKey = r => `${/o\s*&\s*m/i.test(r.site_name || '') ? 1 : 0}|${r.site_name || ''}`;
  rows.sort((a, b) => plantKey(a).localeCompare(plantKey(b), undefined, { numeric: true })
    || String(a.building_letter || '').localeCompare(String(b.building_letter || ''))
    || typeOrder[a.type] - typeOrder[b.type]
    || String(a.name || '').localeCompare(String(b.name || ''), undefined, { numeric: true })
    || String(a.id).localeCompare(String(b.id), undefined, { numeric: true }));
  // Several compressors in one building are numbered; one is just "Air Compressor".
  const compCount = {};
  rows.forEach(r => { if (r.type === 'compressor') compCount[r.building_id] = (compCount[r.building_id] || 0) + 1; });
  const compSeen = {};
  const equipment = rows.map(r => {
    const plant = String(r.site_name || 'Plant').replace('Site', 'Plant');
    const building = r.building_name || (r.building_letter ? `${r.building_letter} Plant` : 'Plant');
    let what;
    if (r.type === 'pump') what = `Pump ${r.name || r.id}`;
    else if (r.type === 'compressor') {
      compSeen[r.building_id] = (compSeen[r.building_id] || 0) + 1;
      what = compCount[r.building_id] > 1 ? `Air Compressor ${compSeen[r.building_id]}` : 'Air Compressor';
    } else if (r.type === 'pge') what = `PG&E ${r.name || r.extra || r.id}`.trim();
    else what = `Power Monitor ${r.name || r.id}`;
    // Across plants the plant leads the label; within one plant it's implied.
    return { key: `${r.type}:${r.id}`, type: r.type, id: r.id, plant, building,
             label: type ? `${plant} · ${building} · ${what}` : `${building} · ${what}`,
             unit: PP_METERS[r.type].unit };
  });
  return { site, equipment };
}

// Resolve the requested range to a [start, end) window of naive timestamps.
async function ppWindow(q, equipment) {
  const mode = String(q.range || '');
  const dayMs = 86400000;
  const { rows: [{ now }] } = await pool.query(`SELECT to_char(LOCALTIMESTAMP, 'YYYY-MM-DD"T"HH24:MI:SS') AS now`);
  if (mode === '24h' || mode === '7d') {
    // Anchor on the latest reading at this plant (falls back to now).
    let latest = null;
    for (const [type, m] of Object.entries(PP_METERS)) {
      const ids = equipment.filter(e => e.type === type).map(e => e.id);
      if (!ids.length) continue;
      const { rows } = await pool.query(
        `SELECT to_char(MAX(reading_date + COALESCE(reading_time, TIME '00:00')), 'YYYY-MM-DD"T"HH24:MI:SS') AS ts
         FROM ${m.table} WHERE ${m.fk}::text = ANY($1::text[]) AND ${m.col} IS NOT NULL`, [ids]);
      if (rows[0].ts && (!latest || rows[0].ts > latest)) latest = rows[0].ts;
    }
    const end = latest && latest < now ? latest : now;
    return { mode, start: ppIso(ppMs(end) - (mode === '24h' ? 1 : 7) * dayMs), end };
  }
  if (mode === 'month') {
    const m = /^(\d{4})-(\d{2})$/.exec(String(q.month || ''));
    if (!m || +m[2] < 1 || +m[2] > 12) return { error: 'month must be YYYY-MM' };
    const start = `${m[1]}-${m[2]}-01T00:00:00`;
    const next  = new Date(Date.UTC(+m[1], +m[2], 1)).toISOString().slice(0, 10) + 'T00:00:00';
    return { mode, month: `${m[1]}-${m[2]}`, start, end: next };
  }
  if (mode === 'custom') {
    const s = String(q.start || ''), e = String(q.end || '');
    if (!isValidIsoDate(s) || !isValidIsoDate(e)) return { error: 'start and end must be YYYY-MM-DD' };
    if (e < s) return { error: 'end must be on or after start' };
    if (ppMs(e + 'T00:00:00') - ppMs(s + 'T00:00:00') > 400 * dayMs) return { error: 'Range is limited to about a year' };
    return { mode, start: `${s}T00:00:00`, end: ppIso(ppMs(e + 'T00:00:00') + dayMs) };
  }
  return { error: 'range must be 24h, 7d, month or custom' };
}

function ppUsage(points, ws, we, unit) {
  // points: [{ t (ms), v }] sorted; one per timestamp (the last entered wins).
  const out = { total: null, start_value: null, end_value: null, start_at: null, end_at: null,
                start_est: false, end_est: false, avg_per_day: null, series: [], issues: [] };
  if (!points.length) return out;
  const M = t => {
    if (t < points[0].t || t > points[points.length - 1].t) return null;
    let i = 1;
    while (i < points.length && points[i].t < t) i++;
    if (i >= points.length) return points[points.length - 1].v;
    const a = points[i - 1], b = points[i];
    return b.t === a.t ? b.v : a.v + (b.v - a.v) * (t - a.t) / (b.t - a.t);
  };
  const a = Math.max(ws, points[0].t), b = Math.min(we, points[points.length - 1].t);
  if (b > a) {
    const at = t => points.some(p => p.t === t);
    out.start_value = M(a); out.end_value = M(b);
    out.total = out.end_value - out.start_value;
    out.start_at = ppIso(a); out.end_at = ppIso(b);
    out.start_est = !at(a); out.end_est = !at(b);
    out.avg_per_day = out.total / ((b - a) / 86400000);
  }
  // Rate series. Readings within two hours of the previous one are folded in
  // (a correction or a second save), otherwise a 10-minute gap reads as a
  // ridiculous rate.
  const kept = [];
  for (const p of points) {
    if (kept.length && p.t - kept[kept.length - 1].t < PP_RATE_MIN_GAP_MS) {
      if (kept.length > 1) kept[kept.length - 1] = p;
      continue;
    }
    kept.push(p);
  }
  const rates = [];
  for (let i = 1; i < kept.length; i++) {
    const p0 = kept[i - 1], p1 = kept[i];
    const s0 = Math.max(p0.t, ws), s1 = Math.min(p1.t, we);
    if (s1 <= s0) continue;
    const rate = (p1.v - p0.v) / ((p1.t - p0.t) / 86400000);
    out.series.push({ x: ppIso(s0), y: rate }, { x: ppIso(s1), y: rate });
    rates.push({ rate, from: p0.t, at: p1.t });
  }
  out.issues = ppIssues(points, rates, ws, we, unit);
  return out;
}

// Readings worth a second look — the point of the per-type views. Only checks
// that are wrong on their face, so the list stays short enough to act on:
//  - the meter went backwards (a mis-keyed or swapped reading, or a meter change)
//  - an hour meter ran more than 24 hours a day
//  - one reading period far above the meter's own typical use (a slipped digit
//    usually shows as a spike followed by a drop)
const PP_SPIKE_FACTOR = 4;
function ppIssues(points, rates, ws, we, unit) {
  const issues = [];
  const when = t => ppIso(t).slice(0, 16);
  const low = new Set();   // readings that dropped below the one before
  for (let i = 1; i < points.length; i++) {
    const p0 = points[i - 1], p1 = points[i];
    if (p1.v < p0.v - 1e-6) low.add(p1.t);
    if (p1.t <= ws || p1.t > we) continue;
    if (p1.v < p0.v - 1e-6) issues.push({ kind: 'backwards', at: when(p1.t), from: p0.v, to: p1.v });
  }
  // The climb back up after a low reading is the same mistake, not a second one.
  rates = rates.filter(r => !low.has(r.from));
  if (unit === 'hrs') {
    for (const r of rates) if (r.rate > 24.5) issues.push({ kind: 'over24', at: when(r.at), rate: r.rate });
  }
  const positive = rates.map(r => r.rate).filter(v => v > 0).sort((a, b) => a - b);
  if (positive.length >= 4) {
    const median = positive[Math.floor(positive.length / 2)];
    for (const r of rates) {
      if (median > 0 && r.rate > PP_SPIKE_FACTOR * median && !(unit === 'hrs' && r.rate > 24.5)) {
        issues.push({ kind: 'spike', at: when(r.at), rate: r.rate, typical: median });
      }
    }
  }
  return issues.sort((a, b) => a.at.localeCompare(b.at));
}

// One line per issue, used by the screen and every export.
function ppIssueText(i, unit) {
  const d = unit === 'kWh' ? 0 : 1;
  const n = v => Number(v).toLocaleString('en-US', { maximumFractionDigits: d, minimumFractionDigits: d });
  const day = d => `${['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][Number(d.slice(5, 7)) - 1]} ${Number(d.slice(8, 10))}`;
  const [date, time] = i.at.split('T');
  const at = `${day(date)} ${time}`;
  if (i.kind === 'backwards') return `Went backwards ${at} (${n(i.from)} → ${n(i.to)})`;
  if (i.kind === 'over24')    return `Over 24 h/day: ${n(i.rate)} h/day to ${at}`;
  if (i.kind === 'spike')     return `Unusually high: ${n(i.rate)} ${unit}/day to ${at} (typical ${n(i.typical)})`;
  if (i.kind === 'stale')     return i.last ? `No readings in this range (last ${day(i.last)}, ${i.last.slice(0, 4)})` : 'No readings';
  return '';
}

async function buildPumpingPlantReport(scope, q) {
  const base = await ppEquipment(scope);
  if (!base) return { notFound: true };
  const win = await ppWindow(q, base.equipment);
  if (win.error) return { error: win.error };
  const ws = ppMs(win.start), we = ppMs(win.end);
  const rolling = win.mode === '24h' || win.mode === '7d';
  const fetchStart = ppIso(rolling ? ws - (scope.type ? 12 * 3600 * 1000 : PP_ALIGN_MS) : ws);

  const pointsByKey = new Map();
  for (const [type, m] of Object.entries(PP_METERS)) {
    const ids = base.equipment.filter(e => e.type === type).map(e => e.id);
    if (!ids.length) continue;
    // Everything inside the window, plus the last reading before it and the
    // first after it so the meter can be interpolated right to the edges.
    const { rows } = await pool.query(`
      WITH r AS (
        SELECT ${m.fk}::text AS id, reading_id, (reading_date + COALESCE(reading_time, TIME '00:00')) AS ts,
               ${m.col}::float8 AS v
        FROM ${m.table} WHERE ${m.fk}::text = ANY($1::text[]) AND ${m.col} IS NOT NULL
      )
      SELECT id, to_char(ts, 'YYYY-MM-DD"T"HH24:MI:SS') AS ts, v FROM (
        (SELECT id, reading_id, ts, v FROM r WHERE ts > $2::timestamp AND ts < $3::timestamp)
        UNION ALL
        (SELECT DISTINCT ON (id) id, reading_id, ts, v FROM r WHERE ts <= $2::timestamp ORDER BY id, ts DESC, reading_id DESC)
        UNION ALL
        (SELECT DISTINCT ON (id) id, reading_id, ts, v FROM r WHERE ts >= $3::timestamp ORDER BY id, ts ASC, reading_id ASC)
      ) x
      ORDER BY id, ts, reading_id`, [ids, fetchStart.replace('T', ' '), win.end.replace('T', ' ')]);
    for (const r of rows) {
      const k = `${type}:${r.id}`;
      if (!pointsByKey.has(k)) pointsByKey.set(k, []);
      const arr = pointsByKey.get(k), t = ppMs(r.ts);
      if (arr.length && arr[arr.length - 1].t === t) arr[arr.length - 1].v = r.v;
      else arr.push({ t, v: r.v });
    }
  }

  const round = (v, d) => (v == null ? null : Number(v.toFixed(d)));
  const equipment = base.equipment.map(e => {
    const pts = pointsByKey.get(e.key) || [];
    let s = ws, t = we;
    const last = pts[pts.length - 1];
    // Plants are read at different times of day, so across plants a meter may
    // be read up to 12 hours before the latest reading anywhere.
    const align = scope.type ? 12 * 3600 * 1000 : PP_ALIGN_MS;
    if (rolling && last && last.t <= we && we - last.t <= align) { t = last.t; s = t - (we - ws); }
    const u = ppUsage(pts, s, t, e.unit);
    const d = e.unit === 'kWh' ? 0 : 1;
    const readings = pts.filter(p => p.t > s && p.t <= t).length;
    if (!readings) {
      const before = pts.filter(p => p.t <= s).pop();
      u.issues.unshift({ kind: 'stale', at: '', last: before ? ppIso(before.t).slice(0, 16).replace('T', ' ') : null });
    }
    return {
      ...e,
      readings,
      issues: u.issues.slice(0, 6).map(i => ({ ...i, text: ppIssueText(i, e.unit) })),
      more_issues: Math.max(0, u.issues.length - 6),
      total: round(u.total, d), avg_per_day: round(u.avg_per_day, d + 1),
      start_value: round(u.start_value, d), end_value: round(u.end_value, d),
      start_at: u.start_at, end_at: u.end_at, start_est: u.start_est, end_est: u.end_est,
      series: u.series.map(p => ({ x: p.x, y: round(p.y, 2) })),
    };
  });
  const pumpTotals = equipment.filter(e => e.type === 'pump' && e.total != null);
  const typeTotals = equipment.filter(e => e.total != null);
  const typeView = !!scope.type;
  return {
    view: typeView ? 'type' : 'plant',
    type: scope.type || null,
    site_id: base.site?.site_id ?? null,
    site_name: base.site?.site_name ?? null,
    title: typeView ? PP_TYPE_LABELS[scope.type].title : String(base.site.site_name).replace('Site', 'Plant'),
    range: win,
    pump_hours_total: pumpTotals.length ? round(pumpTotals.reduce((t, e) => t + e.total, 0), 1) : null,
    // Per-type views total that type instead (hours or kWh).
    type_total: typeView && typeTotals.length
      ? round(typeTotals.reduce((t, e) => t + e.total, 0), PP_METERS[scope.type].unit === 'kWh' ? 0 : 1) : null,
    unit: typeView ? PP_METERS[scope.type].unit : 'hrs',
    issue_count: equipment.reduce((n, e) => n + e.issues.filter(i => i.kind !== 'stale').length + e.more_issues, 0),
    equipment,
  };
}

// ?site_id=… for one plant, or ?type=compressor|pge|monitor for that equipment
// across every plant.
function ppScope(q) {
  if (q.type != null && q.type !== '') {
    const type = String(q.type);
    return PP_TYPE_LABELS[type] ? { type } : { error: 'type must be compressor, pge or monitor' };
  }
  // Matched as text (see ppEquipment), so only the shape is checked here.
  const siteId = String(q.site_id ?? '').trim();
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(siteId)) return { error: 'site_id required' };
  return { siteId };
}

app.get('/api/reports/pumping-plant', requireAuth, requireRole(...SUPERVISOR_ROLES), async (req, res) => {
  const scope = ppScope(req.query);
  if (scope.error) return res.status(400).json({ error: scope.error });
  try {
    const r = await buildPumpingPlantReport(scope, req.query);
    if (r.notFound) return res.status(404).json({ error: 'Plant not found' });
    if (r.error) return res.status(400).json({ error: r.error });
    res.json(r);
  } catch (err) { handleErr(res, err); }
});

app.get('/api/reports/pumping-plant/export', async (req, res) => {
  const { token } = req.query;
  if (token) {
    const t = downloadTokens.get(token);
    if (!t || Date.now() > t.expires) return res.status(401).json({ error: 'Invalid or expired token' });
    downloadTokens.delete(token);
  } else {
    const sessionUser = getSession(req.cookies?.fo_session);
    if (!sessionUser) return res.status(401).json({ error: 'Unauthorized' });
    if (!SUPERVISOR_ROLES.includes(sessionUser.role)) return res.status(403).json({ error: 'Forbidden' });
  }
  const scope = ppScope(req.query);
  if (scope.error) return res.status(400).json({ error: scope.error });
  try {
    const r = await buildPumpingPlantReport(scope, req.query);
    if (r.notFound) return res.status(404).json({ error: 'Plant not found' });
    if (r.error) return res.status(400).json({ error: r.error });
    const fmtTs = ts => (ts ? ts.slice(0, 16).replace('T', ' ') : '');
    const plant = r.title;
    const data = [
      [`Pumping Plant Report — ${plant}`],
      [`${fmtTs(r.range.start)} to ${fmtTs(r.range.end)}`],
      r.view === 'type' ? [`Total (${r.unit})`, r.type_total ?? ''] : ['Total pump hours', r.pump_hours_total ?? ''],
      [],
      ['Equipment', 'Unit', 'Start', 'Start at', 'End', 'End at', 'Used', 'Avg / day', 'Readings in range', 'Check'],
      ...r.equipment.map(e => [
        e.label, e.unit,
        e.start_value ?? '', fmtTs(e.start_at) + (e.start_est ? ' (est.)' : ''),
        e.end_value ?? '',   fmtTs(e.end_at)   + (e.end_est   ? ' (est.)' : ''),
        e.total ?? '', e.avg_per_day ?? '', e.readings,
        [...e.issues.map(i => i.text), e.more_issues ? `+${e.more_issues} more` : ''].filter(Boolean).join('; '),
      ]),
    ];
    const ws = XLSX.utils.aoa_to_sheet(data);
    ws['!cols'] = [{ wch: 40 }, { wch: 6 }, { wch: 12 }, { wch: 22 }, { wch: 12 }, { wch: 22 },
                   { wch: 11 }, { wch: 10 }, { wch: 10 }, { wch: 60 }];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Pumping Plant');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    const fn = `PumpingPlant_${plant.replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '')}_${r.range.start.slice(0, 10)}_to_${r.range.end.slice(0, 10)}`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${fn}.xlsx"`);
    return res.send(buf);
  } catch (err) { handleErr(res, err); }
});

// ── Daily Summary report ─────────────────────────────────────────────────────
// One page per day for supervisors: canal readings, staff gauges, well readings,
// water order vs what was read, and pumping plant hours — with anything out of
// the ordinary flagged. The server saves a copy at 3:30 PM (the "snapshot") and
// a final copy just after midnight; viewing the day shows the latest data with
// anything added, changed or removed since 3:30 marked.
//
// Totalizer check (canal turnouts and wells): acre-feet since the previous
// reading vs what the recorded CFS would give over that time (average of the
// two readings' CFS × hours / 12.1). Flagged when it went backwards, or when it
// is off by more than totalizer_tol_pct and by more than totalizer_min_af.
//
// The limits are set in Settings → Admin → Summary Settings (app_settings
// 'summary_settings'); these are the defaults. Each saved copy keeps the limits
// it was built with (data.settings), so a finished day doesn't change when the
// limits do — until it's refreshed.
const DS_DEFAULTS = Object.freeze({
  totalizer_tol_pct:  25,      // totalizer vs flow: % off …
  totalizer_min_af:   1,       // … and AF off, both needed to flag
  totalizer_max_days: 7,       // longer gaps: flow likely changed, no estimate
  gauge_jump_ft:      1,       // staff gauge change from previous reading
  order_tol_cfs:      5,       // water order vs read: flag beyond max(cfs, % of order)
  order_tol_pct:      10,
  snapshot_time:      '15:30', // when the day's copy is saved
});
const DS_SETTINGS_KEY = 'summary_settings';
// [min, max] for each number; snapshot_time is HH:MM
const DS_LIMITS = {
  totalizer_tol_pct: [1, 500], totalizer_min_af: [0, 1000], totalizer_max_days: [1, 60],
  gauge_jump_ft: [0.01, 100], order_tol_cfs: [0, 1000], order_tol_pct: [0, 500],
};
async function dsSettings() {
  const cfg = { ...DS_DEFAULTS };
  try {
    const { rows } = await pool.query('SELECT value FROM app_settings WHERE key = $1', [DS_SETTINGS_KEY]);
    const saved = rows.length ? JSON.parse(rows[0].value) : {};
    for (const [k, [lo, hi]] of Object.entries(DS_LIMITS)) {
      const v = Number(saved[k]);
      if (saved[k] != null && Number.isFinite(v) && v >= lo && v <= hi) cfg[k] = v;
    }
    if (/^([01]\d|2[0-3]):[0-5]\d$/.test(saved.snapshot_time || '')) cfg.snapshot_time = saved.snapshot_time;
  } catch { /* defaults */ }
  return cfg;
}
const DS_LINKS_KEY        = 'water_order_structure_links';

pool.query(`
  CREATE TABLE IF NOT EXISTS daily_summaries (
    day          DATE PRIMARY KEY,
    snapshot     JSONB,
    snapshot_at  TIMESTAMPTZ,
    final        JSONB,
    final_at     TIMESTAMPTZ
  )
`).then(() => pool.query(`ALTER TABLE daily_summaries ADD COLUMN IF NOT EXISTS refreshes JSONB DEFAULT '[]'::jsonb`))
  .catch(err => console.error('Migration error (daily_summaries):', err.message));

const dsNum = v => (v == null || v === '' || isNaN(Number(v)) ? null : Number(v));
const dsRound = (v, d = 2) => (v == null ? null : Math.round(v * 10 ** d) / 10 ** d);
const dsTs = (date, time) => `${date}T${String(time || '00:00:00').slice(0, 8)}`;
const dsHours = (a, b) => (Date.parse(b + 'Z') - Date.parse(a + 'Z')) / 3600000;
function dsMd(date) {
  const [, m, d] = String(date).split('-');
  return `${['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][Number(m) - 1]} ${Number(d)}`;
}

// AF since the previous reading vs the AF the flow implies. Returns the row's
// numbers plus any flags (text).
function dsTotalizerCheck(cur, prev, cfg) {
  const out = { af_since: null, expected_af: null, hours: null, prev_at: null, flags: [] };
  if (cur.totalizer == null || !prev || prev.totalizer == null) return out;
  out.prev_at = prev.ts;
  out.hours = dsHours(prev.ts, cur.ts);
  out.af_since = cur.totalizer - prev.totalizer;
  if (out.af_since < -1e-6) {
    out.flags.push(`Totalizer went backwards (${prev.totalizer.toFixed(2)} → ${cur.totalizer.toFixed(2)} AF)`);
    return out;
  }
  if (!(out.hours > 0) || out.hours > cfg.totalizer_max_days * 24) return out;
  const flows = [prev.cfs, cur.cfs].filter(v => v != null);
  if (!flows.length) return out;
  const cfs = flows.reduce((a, b) => a + b, 0) / flows.length;
  out.expected_af = cfs * out.hours / 12.1;
  const diff = out.af_since - out.expected_af;
  if (Math.abs(diff) > cfg.totalizer_min_af && Math.abs(diff) > out.expected_af * cfg.totalizer_tol_pct / 100) {
    out.flags.push(diff > 0
      ? `Totalizer higher than flow suggests: ${out.af_since.toFixed(2)} AF vs ~${out.expected_af.toFixed(2)} AF expected`
      : `Totalizer lower than flow suggests: ${out.af_since.toFixed(2)} AF vs ~${out.expected_af.toFixed(2)} AF expected`);
  }
  return out;
}

async function dsCanal(day, cfg) {
  const { rows } = await pool.query(`
    SELECT r.reading_id, r.structure_id, cs.structure_name,
           to_char(r.reading_date, 'YYYY-MM-DD') AS d, r.reading_time::text AS t,
           COALESCE(r.instantaneous_flow_cfs, r.derived_flow_cfs) AS cfs,
           COALESCE(r.adjusted_af, r.totalizer_reading_af) AS totalizer,
           (r.adjusted_af IS NOT NULL) AS corrected, r.entered_by, r.notes,
           p.d AS pd, p.t AS pt, p.cfs AS pcfs, p.totalizer AS ptotal
    FROM readings_canal r
    JOIN canal_structures cs ON cs.structure_id = r.structure_id
    LEFT JOIN LATERAL (
      SELECT to_char(q.reading_date, 'YYYY-MM-DD') AS d, q.reading_time::text AS t,
             COALESCE(q.instantaneous_flow_cfs, q.derived_flow_cfs) AS cfs,
             COALESCE(q.adjusted_af, q.totalizer_reading_af) AS totalizer
      FROM readings_canal q
      WHERE q.structure_id = r.structure_id
        AND COALESCE(q.adjusted_af, q.totalizer_reading_af) IS NOT NULL
        AND (q.reading_date + COALESCE(q.reading_time, TIME '00:00'), q.reading_id)
          < (r.reading_date + COALESCE(r.reading_time, TIME '00:00'), r.reading_id)
      ORDER BY q.reading_date DESC, q.reading_time DESC NULLS LAST, q.reading_id DESC
      LIMIT 1
    ) p ON true
    WHERE r.reading_date = $1
    ORDER BY cs.sort_order NULLS LAST, cs.structure_name, r.reading_time NULLS LAST, r.reading_id`, [day]);
  return rows.map(r => {
    const cur = { ts: dsTs(r.d, r.t), cfs: dsNum(r.cfs), totalizer: dsNum(r.totalizer) };
    const prev = r.ptotal != null ? { ts: dsTs(r.pd, r.pt), cfs: dsNum(r.pcfs), totalizer: dsNum(r.ptotal) } : null;
    const chk = dsTotalizerCheck(cur, prev, cfg);
    return {
      key: `canal:${r.reading_id}`, reading_id: r.reading_id, structure_id: r.structure_id,
      name: r.structure_name, time: r.t ? r.t.slice(0, 5) : '', cfs: cur.cfs, totalizer: cur.totalizer,
      corrected: r.corrected, af_since: dsRound(chk.af_since), expected_af: dsRound(chk.expected_af),
      prev_at: chk.prev_at, hours: dsRound(chk.hours, 1), entered_by: r.entered_by || '', notes: r.notes || '',
      flags: chk.flags,
    };
  });
}

async function dsWells(day, cfg) {
  const { rows } = await pool.query(`
    SELECT r.reading_id, r.well_id, w.common_name, w.area,
           to_char(r.reading_date, 'YYYY-MM-DD') AS d, r.reading_time::text AS t, r.on_off,
           r.flow_cfs AS cfs, r.totalizer, r.entered_by, r.notes,
           p.d AS pd, p.t AS pt, p.cfs AS pcfs, p.totalizer AS ptotal
    FROM readings_well r
    JOIN wells w ON w.well_id = r.well_id
    LEFT JOIN LATERAL (
      SELECT to_char(q.reading_date, 'YYYY-MM-DD') AS d, q.reading_time::text AS t,
             q.flow_cfs AS cfs, q.totalizer
      FROM readings_well q
      WHERE q.well_id = r.well_id AND q.totalizer IS NOT NULL
        AND (q.reading_date + COALESCE(q.reading_time, TIME '00:00'), q.reading_id)
          < (r.reading_date + COALESCE(r.reading_time, TIME '00:00'), r.reading_id)
      ORDER BY q.reading_date DESC, q.reading_time DESC NULLS LAST, q.reading_id DESC
      LIMIT 1
    ) p ON true
    WHERE r.reading_date = $1
    ORDER BY w.area NULLS LAST, w.common_name, r.reading_time NULLS LAST, r.reading_id`, [day]);
  return rows.map(r => {
    const cur = { ts: dsTs(r.d, r.t), cfs: dsNum(r.cfs), totalizer: dsNum(r.totalizer) };
    const prev = r.ptotal != null ? { ts: dsTs(r.pd, r.pt), cfs: dsNum(r.pcfs), totalizer: dsNum(r.ptotal) } : null;
    const chk = dsTotalizerCheck(cur, prev, cfg);
    return {
      key: `well:${r.reading_id}`, reading_id: r.reading_id, well_id: r.well_id,
      name: r.common_name, area: r.area || '', time: r.t ? r.t.slice(0, 5) : '', on_off: r.on_off || '',
      cfs: cur.cfs, totalizer: cur.totalizer, af_since: dsRound(chk.af_since), expected_af: dsRound(chk.expected_af),
      prev_at: chk.prev_at, hours: dsRound(chk.hours, 1), entered_by: r.entered_by || '', notes: r.notes || '',
      flags: chk.flags,
    };
  });
}

async function dsGauges(day, cfg) {
  const { rows } = await pool.query(`
    SELECT g.reading_id, g.pond_id, g.outlet_id,
           COALESCE(p.name, o.name) AS name, COALESCE(pl.name, ol.name) AS location,
           COALESCE(p.max_gauge, o.max_gauge) AS max_gauge,
           g.reading_time::text AS t, g.level_ft, g.entered_by, g.notes,
           to_char(prev.reading_date, 'YYYY-MM-DD') AS pd, prev.level_ft AS plevel
    FROM readings_staff_gauge g
    LEFT JOIN ponds p          ON p.pond_id = g.pond_id
    LEFT JOIN pond_locations pl ON pl.location_id = p.location_id
    LEFT JOIN river_outlets o  ON o.outlet_id = g.outlet_id
    LEFT JOIN pond_locations ol ON ol.location_id = o.location_id
    LEFT JOIN LATERAL (
      SELECT q.reading_date, q.level_ft FROM readings_staff_gauge q
      WHERE (q.pond_id = g.pond_id OR q.outlet_id = g.outlet_id)
        AND (q.reading_date + COALESCE(q.reading_time, TIME '00:00'), q.reading_id)
          < (g.reading_date + COALESCE(g.reading_time, TIME '00:00'), g.reading_id)
      ORDER BY q.reading_date DESC, q.reading_time DESC NULLS LAST, q.reading_id DESC
      LIMIT 1
    ) prev ON true
    WHERE g.reading_date = $1
    ORDER BY COALESCE(pl.sort_order, ol.sort_order) NULLS LAST, COALESCE(p.sort_order, o.sort_order) NULLS LAST,
             name, g.reading_time NULLS LAST`, [day]);
  return rows.map(r => {
    const level = dsNum(r.level_ft), prevLevel = dsNum(r.plevel), max = dsNum(r.max_gauge);
    const change = level != null && prevLevel != null ? level - prevLevel : null;
    const flags = [];
    if (level != null && max != null && level > max) flags.push(`Above max gauge (${level.toFixed(2)} > ${max.toFixed(2)} ft)`);
    if (change != null && Math.abs(change) > cfg.gauge_jump_ft)
      flags.push(`Changed ${change > 0 ? '+' : ''}${change.toFixed(2)} ft since ${dsMd(r.pd)}`);
    return {
      key: `gauge:${r.reading_id}`, reading_id: r.reading_id, name: r.name || '?', location: r.location || '',
      time: r.t ? r.t.slice(0, 5) : '', level, prev_level: prevLevel, prev_date: r.pd, change: dsRound(change),
      max_gauge: max, entered_by: r.entered_by || '', notes: r.notes || '', flags,
    };
  });
}

async function dsLinks() {
  const { rows } = await pool.query('SELECT value FROM app_settings WHERE key = $1', [DS_LINKS_KEY]);
  try {
    const v = rows.length ? JSON.parse(rows[0].value) : {};
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch { return {}; }
}

// Ordered CFS (that day's water order) vs the CFS read that day at the canal
// structures each order line is linked to (latest reading of the day per
// structure, summed). Lines are linked in the report (supervisors).
async function dsWaterOrder(day, canal, cfg) {
  const { rows: [order] } = await pool.query(
    `SELECT order_id FROM water_orders WHERE order_date = $1`, [day]);
  const links = await dsLinks();
  if (!order) return { has_order: false, lines: [] };
  const { rows } = await pool.query(
    `SELECT section, line_key, cfs, time_of_change, comments FROM water_order_lines WHERE order_id = $1`, [order.order_id]);
  const byKey = new Map(rows.map(r => [`${r.section}:${r.line_key}`, r]));
  const latest = new Map();   // structure_id → latest canal row that day
  for (const c of canal) latest.set(c.structure_id, c);   // canal rows are in time order
  const { rows: names } = await pool.query('SELECT structure_id, structure_name FROM canal_structures');
  const nameOf = new Map(names.map(n => [n.structure_id, n.structure_name]));
  const lines = [];
  for (const [section, defs] of Object.entries(WATER_ORDER_SECTIONS)) {
    for (const def of defs) {
      if (def.computed) continue;
      const lk = `${section}:${def.key}`;
      const r = byKey.get(lk);
      const ordered = r ? dsNum(r.cfs) : null;
      const ids = (links[lk] || []).map(Number);
      // Only lines on that day's order (a CFS entered — 0 counts: ordered off)
      if (ordered == null) continue;
      const reads = ids.map(id => ({ id, name: nameOf.get(id) || `#${id}`, row: latest.get(id) }));
      const readCfs = reads.filter(x => x.row && x.row.cfs != null);
      const actual = readCfs.length ? readCfs.reduce((s, x) => s + x.row.cfs, 0) : null;
      const flags = [];
      if (!ids.length) {
        // not linked — shown, not flagged
      } else if (!readCfs.length) {
        if ((ordered || 0) > 0) flags.push('Ordered but not read today');
      } else {
        const diff = actual - (ordered || 0);
        if (Math.abs(diff) > Math.max(cfg.order_tol_cfs, Math.abs(ordered || 0) * cfg.order_tol_pct / 100))
          flags.push(`Read ${actual.toFixed(1)} cfs vs ${(ordered || 0).toFixed(1)} ordered (${diff > 0 ? '+' : ''}${diff.toFixed(1)})`);
      }
      lines.push({
        key: `order:${lk}`, line: lk, section, label: def.label, ordered,
        time_of_change: r?.time_of_change || '', linked: ids.length > 0,
        structures: reads.map(x => ({ name: x.name, cfs: x.row?.cfs ?? null, time: x.row?.time || '' })),
        actual: dsRound(actual, 1), diff: actual != null ? dsRound(actual - (ordered || 0), 1) : null, flags,
      });
    }
  }
  return { has_order: true, lines };
}

// Pump hours run that day at each plant, plus the Pumping Plant report's meter
// checks (went backwards, over 24 h/day, unusually high) for that day.
async function dsPlants(day) {
  const { rows: sites } = await pool.query(`
    SELECT DISTINCT s.site_id::text AS site_id, s.site_name::text AS site_name
    FROM pump_positions pp JOIN sites s ON s.site_id::text = pp.site_id::text
    WHERE COALESCE(s.site_name, '') !~* 'service.?truck'`);
  const out = [];
  for (const s of sites) {
    try {
      const r = await buildPumpingPlantReport({ siteId: s.site_id }, { range: 'custom', start: day, end: day });
      if (!r || r.error || r.notFound) continue;
      const pumps = r.equipment.filter(e => e.type === 'pump');
      const issues = r.equipment.flatMap(e => e.issues.filter(i => i.kind !== 'stale').map(i => `${e.label}: ${i.text}`));
      out.push({
        key: `plant:${s.site_id}`, name: String(s.site_name).replace('Site', 'Plant'),
        pump_hours: dsRound(r.pump_hours_total, 1),
        pumps_run: pumps.filter(e => (e.total || 0) > 0.05).length, pumps: pumps.length,
        readings: r.equipment.reduce((n, e) => n + (e.readings || 0), 0),
        flags: issues,
      });
    } catch (err) {
      console.error('Daily summary plant', s.site_id, err.message);
    }
  }
  out.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  return out;
}

// opts.plants = false skips the pumping plant section (the monthly summary
// works those out once for the whole month).
async function buildDailySummary(day, opts = {}) {
  const cfg    = opts.cfg || await dsSettings();
  const canal  = await dsCanal(day, cfg);
  const gauges = await dsGauges(day, cfg);
  const wells  = await dsWells(day, cfg);
  const order  = await dsWaterOrder(day, canal, cfg);
  const plants = opts.plants === false ? [] : await dsPlants(day);
  const { rows: [{ now }] } = await pool.query(`SELECT to_char(LOCALTIMESTAMP, 'YYYY-MM-DD"T"HH24:MI:SS') AS now`);
  return { day, built_at: now, settings: cfg, canal, gauges, wells, order, plants };
}

// Pacific "now" (the pool runs in America/Los_Angeles)
async function dsNow() {
  const { rows: [r] } = await pool.query(
    `SELECT to_char(CURRENT_DATE, 'YYYY-MM-DD') AS today,
            to_char(CURRENT_DATE - 1, 'YYYY-MM-DD') AS yesterday,
            to_char(LOCALTIME, 'HH24:MI') AS hhmm`);
  return r;
}

// Every minute: at/after 3:30 PM save today's snapshot once; after midnight
// save yesterday's final copy once. ON CONFLICT / WHERE keep it to one write
// even if two servers share the database.
let _dsTicking = false;
async function dailySummaryTick() {
  if (_dsTicking) return;
  _dsTicking = true;
  try {
    const { today, yesterday, hhmm } = await dsNow();
    if (hhmm >= (await dsSettings()).snapshot_time) {
      const { rows } = await pool.query('SELECT 1 FROM daily_summaries WHERE day = $1 AND snapshot IS NOT NULL', [today]);
      if (!rows.length) {
        const data = await buildDailySummary(today);
        await pool.query(
          `INSERT INTO daily_summaries (day, snapshot, snapshot_at) VALUES ($1, $2, NOW())
           ON CONFLICT (day) DO UPDATE SET snapshot = EXCLUDED.snapshot, snapshot_at = NOW()
           WHERE daily_summaries.snapshot IS NULL`, [today, JSON.stringify(data)]);
        console.log(`Daily summary: saved 3:30 snapshot for ${today}`);
      }
    }
    const { rows: y } = await pool.query('SELECT final FROM daily_summaries WHERE day = $1', [yesterday]);
    if (!y.length || y[0].final == null) {
      const data = await buildDailySummary(yesterday);
      await pool.query(
        `INSERT INTO daily_summaries (day, final, final_at) VALUES ($1, $2, NOW())
         ON CONFLICT (day) DO UPDATE SET final = EXCLUDED.final, final_at = NOW()
         WHERE daily_summaries.final IS NULL`, [yesterday, JSON.stringify(data)]);
      console.log(`Daily summary: finalized ${yesterday}`);
    }
  } catch (err) {
    if (!/does not exist/.test(err.message)) console.error('Daily summary tick:', err.message);
  } finally {
    _dsTicking = false;
  }
}
setTimeout(dailySummaryTick, 15000);
setInterval(dailySummaryTick, 60000);

// What changed between two copies of the report, by row key: rows added,
// changed (any shown value differs) or removed.
const DS_SECTIONS = ['canal', 'gauges', 'wells', 'plants'];
function dsRows(data) {
  return [...DS_SECTIONS.flatMap(k => data[k] || []), ...((data.order && data.order.lines) || [])];
}
// Only a row's own entered values count as a change — not figures derived from
// other readings (AF since last, previous level…), which move when an earlier
// day is edited.
const DS_DERIVED = ['flags', 'af_since', 'expected_af', 'hours', 'prev_at', 'prev_level', 'prev_date', 'change'];
// Key order doesn't count: the saved copies come back from JSONB with their
// keys reordered.
function dsStable(v) {
  if (Array.isArray(v)) return `[${v.map(dsStable).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${dsStable(v[k])}`).join(',')}}`;
  return JSON.stringify(v ?? null);
}
// withDerived: also count figures worked out from other readings (used to tell
// whether a finished day's numbers still match the database).
function dsDiff(base, cur, withDerived = false) {
  const strip = r => dsStable(withDerived ? r : Object.fromEntries(Object.entries(r).filter(([k]) => !DS_DERIVED.includes(k))));
  const before = new Map(dsRows(base).map(r => [r.key, strip(r)]));
  const marks = {}, removed = [];
  for (const r of dsRows(cur)) {
    if (!before.has(r.key)) marks[r.key] = 'added';
    else if (before.get(r.key) !== strip(r)) marks[r.key] = 'changed';
  }
  const curKeys = new Set(dsRows(cur).map(r => r.key));
  for (const r of dsRows(base)) {
    if (!curKeys.has(r.key) && !r.key.startsWith('order:') && !r.key.startsWith('plant:'))
      removed.push(r.name ? `${r.name}${r.time ? ' ' + r.time : ''}` : r.key);
  }
  return { marks, removed };
}

// The report for one day, as shown: the final copy once the day is over (else
// the live data), with changes since the 3:30 snapshot marked.
async function dailySummaryView(day) {
  const { today, hhmm } = await dsNow();
  if (day > today) return { error: 'That day has not happened yet' };
  const { rows: [row] } = await pool.query(
    `SELECT snapshot, final, snapshot_at, final_at, refreshes FROM daily_summaries WHERE day = $1`, [day]);
  const cfg = await dsSettings();
  let data, state;
  if (row?.final) { data = row.final; state = 'final'; }
  else {
    data = await buildDailySummary(day, { cfg });
    state = day === today ? (hhmm < cfg.snapshot_time ? 'preview' : 'open') : 'live';
  }
  // Copies saved before lines were limited to the day's order still list every
  // linked line — show only lines with an ordered CFS
  if (data.order?.lines) data = { ...data, order: { ...data.order, lines: data.order.lines.filter(l => l.ordered != null) } };
  const diff = row?.snapshot ? dsDiff(row.snapshot, data) : { marks: {}, removed: [] };
  // After the day is final: how many rows no longer match the database
  // (readings edited, or anything they're worked out from). Refresh fixes it.
  let changed_since_final = 0;
  if (state === 'final') changed_since_final = await dsChangedSince(day, data, cfg);
  const flagCount = dsRows(data).reduce((n, r) => n + (r.flags ? r.flags.length : 0), 0);
  return {
    ...data, settings: data.settings || DS_DEFAULTS, state, flag_count: flagCount,
    snapshot_at: row?.snapshot_at || null, final_at: row?.final_at || null,
    marks: diff.marks, removed: diff.removed, changed_since_final,
    refreshes: Array.isArray(row?.refreshes) ? row.refreshes : [],
  };
}

// Rows of a saved copy that differ from a fresh build (built with the copy's
// own limits, so a settings change alone doesn't count).
async function dsChangedSince(day, saved, cfg) {
  const live = await buildDailySummary(day, { cfg: saved.settings ? { ...DS_DEFAULTS, ...saved.settings } : cfg });
  const strip = d => ({ ...d, order: { ...d.order, lines: (d.order?.lines || []).filter(l => l.ordered != null) } });
  const d = dsDiff(strip(saved), strip(live), true);
  return Object.keys(d.marks).length + d.removed.length;
}

// Supervisors: rebuild a finished day from the current database (after
// readings were corrected) and log it in the report — who, when, how many rows.
app.post('/api/reports/daily-summary/refresh', requireAuth, requireRole(...SUPERVISOR_ROLES), async (req, res) => {
  const day = dsDayParam(req.body || {});
  if (!day) return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
  try {
    const { rows: [row] } = await pool.query('SELECT final FROM daily_summaries WHERE day = $1', [day]);
    if (!row?.final) return res.status(400).json({ error: 'Only a finished day can be refreshed — this day already shows the current readings' });
    const cfg = await dsSettings();
    const changes = await dsChangedSince(day, row.final, cfg);
    const fresh = await buildDailySummary(day, { cfg });
    const { rows: [{ now }] } = await pool.query(`SELECT to_char(LOCALTIMESTAMP, 'YYYY-MM-DD"T"HH24:MI:SS') AS now`);
    const entry = { at: now, by: req.user.full_name || req.user.username, changes };
    await pool.query(
      `UPDATE daily_summaries SET final = $2, refreshes = COALESCE(refreshes, '[]'::jsonb) || $3::jsonb WHERE day = $1`,
      [day, JSON.stringify(fresh), JSON.stringify([entry])]);
    res.json({ ok: true, ...entry });
  } catch (err) { handleErr(res, err); }
});

// Summary Settings (Settings → Admin): the limits the Summary report flags at.
const DS_LABELS = {
  totalizer_tol_pct: 'Totalizer % off', totalizer_min_af: 'Totalizer AF off', totalizer_max_days: 'Totalizer days back',
  gauge_jump_ft: 'Staff gauge change', order_tol_cfs: 'Water order cfs off', order_tol_pct: 'Water order % off',
};
app.get('/api/settings/summary', requireAuth, requireRole(...SUPERVISOR_ROLES), async (req, res) => {
  try { res.json({ settings: await dsSettings(), defaults: DS_DEFAULTS, limits: DS_LIMITS }); }
  catch (err) { handleErr(res, err); }
});
app.put('/api/settings/summary', requireAuth, requireRole(...SUPERVISOR_ROLES), async (req, res) => {
  const b = req.body || {};
  const clean = {};
  for (const [k, [lo, hi]] of Object.entries(DS_LIMITS)) {
    const v = Number(b[k]);
    if (b[k] == null || b[k] === '' || !Number.isFinite(v) || v < lo || v > hi)
      return res.status(400).json({ error: `${DS_LABELS[k]} must be between ${lo} and ${hi}` });
    clean[k] = v;
  }
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(b.snapshot_time || '')))
    return res.status(400).json({ error: 'Save time must be HH:MM' });
  clean.snapshot_time = b.snapshot_time;
  try {
    await pool.query(
      `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [DS_SETTINGS_KEY, JSON.stringify(clean)]);
    res.json({ ok: true, settings: clean });
  } catch (err) { handleErr(res, err); }
});

function dsDayParam(q) {
  const day = String(q.date || '');
  return isValidIsoDate(day) ? day : null;
}

app.get('/api/reports/daily-summary', requireAuth, requireRole(...SUPERVISOR_ROLES), async (req, res) => {
  const day = dsDayParam(req.query);
  if (!day) return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
  try {
    const v = await dailySummaryView(day);
    if (v.error) return res.status(400).json({ error: v.error });
    res.json(v);
  } catch (err) { handleErr(res, err); }
});

// Order-line → canal structure links for "Water order vs actual"
app.get('/api/reports/daily-summary/links', requireAuth, requireRole(...SUPERVISOR_ROLES), async (req, res) => {
  try {
    const { rows: structures } = await pool.query(
      `SELECT structure_id, structure_name FROM canal_structures
       WHERE in_service IS NOT FALSE ORDER BY sort_order NULLS LAST, structure_name`);
    const lines = Object.entries(WATER_ORDER_SECTIONS).flatMap(([section, defs]) =>
      defs.filter(d => !d.computed).map(d => ({ line: `${section}:${d.key}`, section, label: d.label })));
    res.json({ lines, structures, links: await dsLinks() });
  } catch (err) { handleErr(res, err); }
});

app.put('/api/reports/daily-summary/links', requireAuth, requireRole(...SUPERVISOR_ROLES), async (req, res) => {
  const links = req.body?.links;
  if (!links || typeof links !== 'object' || Array.isArray(links)) return res.status(400).json({ error: 'links must be an object' });
  const clean = {};
  try {
    const { rows } = await pool.query('SELECT structure_id FROM canal_structures');
    const valid = new Set(rows.map(r => r.structure_id));
    for (const [line, ids] of Object.entries(links)) {
      const [section, key] = String(line).split(':');
      if (!WATER_ORDER_KEYS[section] || !WATER_ORDER_KEYS[section].has(key)) return res.status(400).json({ error: `Unknown order line ${line}` });
      if (!Array.isArray(ids)) return res.status(400).json({ error: 'Each line needs a list of structure ids' });
      const list = [...new Set(ids.map(Number))];
      if (!list.every(id => valid.has(id))) return res.status(400).json({ error: 'Unknown canal structure' });
      if (list.length) clean[`${section}:${key}`] = list;
    }
    await pool.query(
      `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [DS_LINKS_KEY, JSON.stringify(clean)]);
    res.json({ ok: true, links: clean });
  } catch (err) { handleErr(res, err); }
});

app.get('/api/reports/daily-summary/export', async (req, res) => {
  const { token } = req.query;
  if (token) {
    const t = downloadTokens.get(token);
    if (!t || Date.now() > t.expires) return res.status(401).json({ error: 'Invalid or expired token' });
    downloadTokens.delete(token);
  } else {
    const sessionUser = getSession(req.cookies?.fo_session);
    if (!sessionUser) return res.status(401).json({ error: 'Unauthorized' });
    if (!SUPERVISOR_ROLES.includes(sessionUser.role)) return res.status(403).json({ error: 'Forbidden' });
  }
  const day = dsDayParam(req.query);
  if (!day) return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
  try {
    const v = await dailySummaryView(day);
    if (v.error) return res.status(400).json({ error: v.error });
    // Summary → "Hide flags": leave out the Flagged list and every Check column
    const hideFlags = req.query.hide_flags === '1';
    const mark = r => ({ added: 'Added after 3:30', changed: 'Changed after 3:30' }[v.marks[r.key]] || '');
    const chk = r => (r.flags || []).join('; ');
    const n = x => (x == null ? '' : x);
    const wb = XLSX.utils.book_new();
    const add = (name, aoa, cols) => {
      const ci = hideFlags ? (aoa[0] || []).indexOf('Check') : -1;
      if (ci >= 0) {
        aoa = aoa.map(row => row.filter((_, i) => i !== ci));
        cols = cols.filter((_, i) => i !== ci);
      }
      const ws = XLSX.utils.aoa_to_sheet(aoa);
      ws['!cols'] = cols.map(w => ({ wch: w }));
      XLSX.utils.book_append_sheet(wb, ws, name);
    };
    const flags = dsRows(v).flatMap(r => (r.flags || []).map(f => [r.name || r.label, f]));
    add('Summary', [
      [`Daily Summary — ${day}`],
      [{ final: 'Final', open: 'Open (updates until midnight)', preview: 'Preview (report is saved at 3:30 PM)', live: 'Built from current data' }[v.state] || v.state],
      [`Canal readings: ${v.canal.length}`, `Staff gauges: ${v.gauges.length}`, `Well readings: ${v.wells.length}`],
      ...v.refreshes.map(r => [`Numbers changed — report refreshed ${r.at.replace('T', ' ').slice(0, 16)} by ${r.by} (${r.changes} row${r.changes === 1 ? '' : 's'} changed)`]),
      [],
      ...(hideFlags ? [] : [['Flagged', 'Check'], ...(flags.length ? flags : [['None', '']])]),
      ...(v.removed.length ? [[], ['Removed after 3:30', v.removed.join('; ')]] : []),
    ], [36, 90]);
    add('Canal', [['Structure', 'Time', 'CFS', 'Totalizer (AF)', 'AF since last', 'Expected AF', 'Hours since last', 'Entered by', 'Notes', 'Check', 'After 3:30'],
      ...v.canal.map(r => [r.name, r.time, n(r.cfs), n(r.totalizer) + (r.corrected ? ' (corrected)' : ''), n(r.af_since), n(r.expected_af), n(r.hours), r.entered_by, r.notes, chk(r), mark(r)])],
      [30, 7, 8, 16, 12, 12, 10, 12, 30, 60, 18]);
    add('Staff Gauges', [['Location', 'Pond / Outlet', 'Time', 'Level (ft)', 'Previous', 'Change', 'Max', 'Entered by', 'Notes', 'Check', 'After 3:30'],
      ...v.gauges.map(r => [r.location, r.name, r.time, n(r.level), n(r.prev_level), n(r.change), n(r.max_gauge), r.entered_by, r.notes, chk(r), mark(r)])],
      [18, 26, 7, 10, 10, 9, 8, 12, 30, 50, 18]);
    add('Wells', [['Well', 'Area', 'Time', 'On/Off', 'CFS', 'Totalizer (AF)', 'AF since last', 'Expected AF', 'Hours since last', 'Entered by', 'Check', 'After 3:30'],
      ...v.wells.map(r => [r.name, r.area, r.time, r.on_off, n(r.cfs), n(r.totalizer), n(r.af_since), n(r.expected_af), n(r.hours), r.entered_by, chk(r), mark(r)])],
      [20, 10, 7, 7, 8, 14, 12, 12, 10, 12, 60, 18]);
    add('Water Order', [['Line', 'Section', 'Ordered CFS', 'Read CFS', 'Difference', 'Linked structures', 'Check'],
      ...v.order.lines.map(r => [r.label, r.section, n(r.ordered), n(r.actual), n(r.diff),
        r.linked ? r.structures.map(s => `${s.name}${s.cfs != null ? ` ${s.cfs} cfs @ ${s.time}` : ' (not read)'}`).join('; ') : 'not linked', chk(r)])],
      [36, 9, 12, 10, 11, 50, 50]);
    add('Pumping Plants', [['Plant', 'Pump hours', 'Pumps run', 'Readings', 'Check'],
      ...v.plants.map(r => [r.name, n(r.pump_hours), `${r.pumps_run}/${r.pumps}`, r.readings, chk(r)])],
      [18, 11, 10, 10, 90]);
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="DailySummary_${day}.xlsx"`);
    res.send(buf);
  } catch (err) { handleErr(res, err); }
});

// ── Monthly Summary ──────────────────────────────────────────────────────────
// Summary report → Monthly tab: every flag of the month (from each day's
// finished copy where there is one, so refreshed days count as refreshed, else
// built from the readings), monthly totals — AF per canal turnout (Canal
// Monthly's midnight-to-midnight math), AF per well, pump hours per plant — and
// each staff gauge's low / high / last level and days above its max.
async function buildMonthlySummary(month) {
  const range = canalMonthRange(month);           // start = last day of previous month
  if (!range) return { error: 'month must be YYYY-MM' };
  const first = `${range.month}-01`;
  const { today } = await dsNow();
  if (first > today) return { error: 'That month has not started yet' };
  const last = range.end;                          // month end, or today if sooner
  const cfg = await dsSettings();
  const dayMs = 86400000;
  const days = [];
  for (let d = first; d <= last; d = ppIso(ppMs(d + 'T00:00:00') + dayMs).slice(0, 10)) days.push(d);

  // Flags, day by day
  const { rows: saved } = await pool.query(
    `SELECT to_char(day, 'YYYY-MM-DD') AS day, final FROM daily_summaries WHERE day BETWEEN $1 AND $2 AND final IS NOT NULL`,
    [first, last]);
  const finals = new Map(saved.map(r => [r.day, r.final]));
  const flags = [];
  for (const day of days) {
    const d = finals.get(day) || await buildDailySummary(day, { cfg, plants: false });
    const add = (sec, rows) => (rows || []).forEach(r => (r.flags || []).forEach(text =>
      flags.push({ day, sec, name: r.name || r.label, time: r.time || '', text })));
    add('canal', d.canal); add('gauges', d.gauges); add('wells', d.wells);
    add('order', (d.order?.lines || []).filter(l => l.ordered != null));
  }

  // Canal turnouts: AF for the month (only structures read in or around the month)
  const { rows: sids } = await pool.query(
    `SELECT DISTINCT structure_id FROM readings_canal WHERE reading_date BETWEEN $1 AND $2`, [first, range.monthEnd]);
  const canal = sids.length ? (await buildCanalMonthly(range, sids.map(r => r.structure_id))).map(s => {
    const days = s.rows.filter(r => !r.start && !r.next && r.af != null).length;
    // No midnight worked out yet (e.g. only read once so far): blank, not 0
    return { key: `canal:${s.structure_id}`, name: s.structure_name, af: days ? s.totals.af : null, days, pending: s.pending };
  }) : [];

  // Wells: totalizer change over the month, straight line between readings
  const ws = ppMs(`${first}T00:00:00`), we = Math.min(ppMs(`${range.monthEnd}T00:00:00`) + dayMs, ppMs(`${last}T00:00:00`) + dayMs);
  const { rows: wpts } = await pool.query(`
    WITH ids AS (SELECT DISTINCT well_id FROM readings_well WHERE reading_date BETWEEN $1 AND $2 AND totalizer IS NOT NULL)
    SELECT w.well_id, w.common_name, w.area,
           to_char(r.reading_date + COALESCE(r.reading_time, TIME '00:00'), 'YYYY-MM-DD"T"HH24:MI:SS') AS ts, r.totalizer
    FROM ids JOIN wells w ON w.well_id = ids.well_id
    JOIN readings_well r ON r.well_id = ids.well_id AND r.totalizer IS NOT NULL
    WHERE r.reading_date BETWEEN ($1::date - 62) AND ($2::date + 62)
    ORDER BY w.area NULLS LAST, w.common_name, ts`, [first, range.monthEnd]);
  const byWell = new Map();
  for (const r of wpts) {
    if (!byWell.has(r.well_id)) byWell.set(r.well_id, { name: r.common_name, area: r.area || '', pts: [] });
    const pts = byWell.get(r.well_id).pts, t = ppMs(r.ts), v = Number(r.totalizer);
    if (pts.length && pts[pts.length - 1].t === t) pts[pts.length - 1].v = v; else pts.push({ t, v });
  }
  const wells = [...byWell.entries()].map(([id, w]) => {
    const u = ppUsage(w.pts, ws, we, 'AF');
    return { key: `well:${id}`, name: w.name, area: w.area, af: dsRound(u.total),
             start_est: u.start_est, end_est: u.end_est,
             readings: w.pts.filter(p => p.t >= ws && p.t < we).length };
  });

  // Pumping plants: pump hours for the month, and their meter checks
  const plants = [];
  const { rows: sites } = await pool.query(`
    SELECT DISTINCT s.site_id::text AS site_id, s.site_name::text AS site_name
    FROM pump_positions pp JOIN sites s ON s.site_id::text = pp.site_id::text
    WHERE COALESCE(s.site_name, '') !~* 'service.?truck'`);
  for (const s of sites) {
    try {
      const r = await buildPumpingPlantReport({ siteId: s.site_id }, { range: 'month', month: range.month });
      if (!r || r.error || r.notFound) continue;
      const name = String(s.site_name).replace('Site', 'Plant');
      if (r.pump_hours_total == null && !r.equipment.some(e => e.readings)) continue;   // not read this month
      plants.push({ key: `plant:${s.site_id}`, name, pump_hours: dsRound(r.pump_hours_total, 1),
                    pumps: r.equipment.filter(e => e.type === 'pump').length });
      r.equipment.forEach(e => e.issues.filter(i => i.kind !== 'stale').forEach(i =>
        flags.push({ day: (i.at || '').slice(0, 10) || first, sec: 'plants', name: `${name} · ${e.label}`, time: '', text: i.text })));
    } catch (err) { console.error('Monthly summary plant', s.site_id, err.message); }
  }
  plants.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));

  // Staff gauges: low / high / last, days above max
  const { rows: g } = await pool.query(`
    SELECT COALESCE('pond:' || g.pond_id, 'outlet:' || g.outlet_id) AS key,
           COALESCE(p.name, o.name) AS name, COALESCE(pl.name, ol.name) AS location,
           COALESCE(p.max_gauge, o.max_gauge) AS max_gauge,
           MIN(g.level_ft) AS low, MAX(g.level_ft) AS high, COUNT(*) AS readings,
           COUNT(DISTINCT g.reading_date) FILTER (WHERE g.level_ft > COALESCE(p.max_gauge, o.max_gauge)) AS days_over,
           (ARRAY_AGG(g.level_ft ORDER BY g.reading_date DESC, g.reading_time DESC NULLS LAST, g.reading_id DESC))[1] AS last,
           to_char(MAX(g.reading_date), 'YYYY-MM-DD') AS last_date,
           MIN(COALESCE(pl.sort_order, ol.sort_order)) AS lsort, MIN(COALESCE(p.sort_order, o.sort_order)) AS psort
    FROM readings_staff_gauge g
    LEFT JOIN ponds p           ON p.pond_id = g.pond_id
    LEFT JOIN pond_locations pl ON pl.location_id = p.location_id
    LEFT JOIN river_outlets o   ON o.outlet_id = g.outlet_id
    LEFT JOIN pond_locations ol ON ol.location_id = o.location_id
    WHERE g.reading_date BETWEEN $1 AND $2
    GROUP BY 1, 2, 3, 4
    ORDER BY lsort NULLS LAST, psort NULLS LAST, name`, [first, last]);
  const gauges = g.map(r => ({
    key: `gauge:${r.key}`, name: r.name || '?', location: r.location || '', max_gauge: dsNum(r.max_gauge),
    low: dsNum(r.low), high: dsNum(r.high), last: dsNum(r.last), last_date: r.last_date,
    readings: Number(r.readings), days_over: Number(r.days_over),
  }));

  const SEC_ORDER = ['canal', 'gauges', 'wells', 'order', 'plants'];
  flags.sort((a, b) => a.day.localeCompare(b.day) || SEC_ORDER.indexOf(a.sec) - SEC_ORDER.indexOf(b.sec)
    || a.time.localeCompare(b.time));
  // Most-flagged names first, for spotting a meter that keeps acting up
  const counts = new Map();
  flags.forEach(f => {
    const k = `${f.sec}|${f.name}`;
    const c = counts.get(k) || { sec: f.sec, name: f.name, days: new Set() };
    c.days.add(f.day); counts.set(k, c);
  });
  const repeat = [...counts.values()].filter(c => c.days.size > 1)
    .map(c => ({ sec: c.sec, name: c.name, days: c.days.size })).sort((a, b) => b.days - a.days).slice(0, 10);

  return { month: range.month, first, last, through_today: last < range.monthEnd, settings: cfg,
           flags, repeat, canal, wells, plants, gauges };
}

function dsMonthParam(q) {
  const m = String(q.month || '');
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(m) ? m : null;
}

app.get('/api/reports/monthly-summary', requireAuth, requireRole(...SUPERVISOR_ROLES), async (req, res) => {
  const month = dsMonthParam(req.query);
  if (!month) return res.status(400).json({ error: 'month must be YYYY-MM' });
  try {
    const r = await buildMonthlySummary(month);
    if (r.error) return res.status(400).json({ error: r.error });
    res.json(r);
  } catch (err) { handleErr(res, err); }
});

app.get('/api/reports/monthly-summary/export', async (req, res) => {
  const { token } = req.query;
  if (token) {
    const t = downloadTokens.get(token);
    if (!t || Date.now() > t.expires) return res.status(401).json({ error: 'Invalid or expired token' });
    downloadTokens.delete(token);
  } else {
    const sessionUser = getSession(req.cookies?.fo_session);
    if (!sessionUser) return res.status(401).json({ error: 'Unauthorized' });
    if (!SUPERVISOR_ROLES.includes(sessionUser.role)) return res.status(403).json({ error: 'Forbidden' });
  }
  const month = dsMonthParam(req.query);
  if (!month) return res.status(400).json({ error: 'month must be YYYY-MM' });
  try {
    const m = await buildMonthlySummary(month);
    if (m.error) return res.status(400).json({ error: m.error });
    // Summary → "Hide flags": no Flags sheet; the title moves to the first sheet
    const hideFlags = req.query.hide_flags === '1';
    const title = `Monthly Summary — ${m.month}${m.through_today ? ` (through ${m.last})` : ''}`;
    const n = x => (x == null ? '' : x);
    const SEC = { canal: 'Canal', gauges: 'Staff Gauge', wells: 'Well', order: 'Water Order', plants: 'Pumping Plant' };
    const wb = XLSX.utils.book_new();
    const add = (name, aoa, cols) => {
      const ws = XLSX.utils.aoa_to_sheet(aoa);
      ws['!cols'] = cols.map(w => ({ wch: w }));
      XLSX.utils.book_append_sheet(wb, ws, name);
    };
    if (!hideFlags) add('Flags', [[title], [],
      ['Most flagged', 'Days'], ...(m.repeat.length ? m.repeat.map(r => [`${SEC[r.sec]} · ${r.name}`, r.days]) : [['None', '']]), [],
      ['Date', 'Section', 'Name', 'Time', 'Check'],
      ...m.flags.map(f => [f.day, SEC[f.sec], f.name, f.time, f.text])], [14, 14, 36, 7, 80]);
    add('Canal AF', [...(hideFlags ? [[title], []] : []), ['Turnout / turn-in', 'AF (month)', 'Days with AF', 'Days pending'],
      ...m.canal.map(r => [r.name, n(r.af), r.days, r.pending])], [34, 12, 12, 12]);
    add('Wells AF', [['Well', 'Area', 'AF (month)', 'Readings', 'Estimated ends'],
      ...m.wells.map(r => [r.name, r.area, n(r.af), r.readings, [r.start_est && 'start', r.end_est && 'end'].filter(Boolean).join(', ')])], [20, 12, 12, 10, 14]);
    add('Pump Hours', [['Plant', 'Pump hours (month)', 'Pumps'], ...m.plants.map(r => [r.name, n(r.pump_hours), r.pumps])], [18, 18, 8]);
    add('Staff Gauges', [['Location', 'Pond / Outlet', 'Low', 'High', 'Last', 'Last read', 'Max', 'Days above max', 'Readings'],
      ...m.gauges.map(r => [r.location, r.name, n(r.low), n(r.high), n(r.last), r.last_date, n(r.max_gauge), r.days_over, r.readings])],
      [18, 26, 8, 8, 8, 12, 8, 14, 10]);
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="MonthlySummary_${m.month}.xlsx"`);
    res.send(buf);
  } catch (err) { handleErr(res, err); }
});

// ── Canal Readings — Monthly ────────────────────────────────────────────────
// One row per day for each selected turnout / turn-in, from the last day of the
// previous month (the starting point) to the end of the month, or to today for
// the current month. Laid out like the monthly CVC turnout sheets, and built to
// answer one question: how much water went through each turnout midnight to
// midnight.
//
//  - The totalizer is taken as a straight line between consecutive readings.
//    A day's Adjusted Midnight Reading is that line read at the midnight that
//    ENDS the day: 24 AF at 10 AM and 48 AF at 10 AM the next day gives
//    24 + 24 x 14/24 = 38 AF at midnight.
//  - AF / Day is that midnight minus the previous one, i.e. the water used on
//    that day. CFS / Day is the same volume in cfs-days (AF / 1.9835).
//  - A day with no reading repeats the previous reading in the Observed column.
//    Gaps happen when a turnout is off, so the readings either side match and
//    the line is flat: 0 AF that day. If the meter DID move across a day with
//    no reading, the water is spread along the line and the day is flagged
//    "estimated" so a supervisor can check it.
//  - Turning a turnout on or off between readings: if the earlier reading had
//    0 flow, the water is placed just before the later reading (the time the
//    later reading's flow takes to pass it), not spread back over the days it
//    was off; the reverse when the later reading has 0 flow.
//  - After the last reading the line is only carried on flat when the last
//    flow entered was 0; otherwise those midnights wait for the next reading.
//    A midnight still in the future is never filled in.
//  - A supervisor can correct a mis-keyed reading. The correction is stored in
//    readings_canal.adjusted_af, the operator's entry is kept, and the midnight
//    values either side are worked out from the corrected figure.
//  - Several readings on one day all shape the line; the row shows the last one
//    with a totalizer, the last flow entered and all of the day's notes.
//  - Totals leave out the starting row: its day belongs to the previous month.
const AF_PER_CFS_DAY = 86400 / 43560;   // 1 cfs flowing for a day = 1.9835 AF

function canalMonthRange(month) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(month ?? ''));
  if (!m || +m[2] < 1 || +m[2] > 12) return null;
  const y = +m[1], mo = +m[2];
  const iso = d => d.toISOString().slice(0, 10);
  const start    = iso(new Date(Date.UTC(y, mo - 1, 0)));   // last day of previous month
  const monthEnd = iso(new Date(Date.UTC(y, mo, 0)));
  const today = todayString();
  return { month: m[0], start, monthEnd, end: monthEnd < today ? monthEnd : today };
}

// "1,2,3" -> [1, 2, 3]; anything else is dropped. Capped so a request can't
// ask for an unbounded IN list.
function parseIdList(v) {
  const ids = [...new Set(String(v ?? '').split(',').map(x => parseInt(x, 10))
    .filter(n => Number.isInteger(n) && n > 0))];
  return ids.slice(0, 500);
}

async function buildCanalMonthly(range, ids) {
  const { rows: structs } = await pool.query(`
    SELECT structure_id, structure_name FROM canal_structures
    WHERE structure_id = ANY($1::int[])
    ORDER BY sort_order, structure_id
  `, [ids]);
  if (range.end < range.start) {
    return structs.map(s => ({ structure_id: s.structure_id, structure_name: s.structure_name,
                               rows: [], totals: { af: 0, cfs: 0 }, pending: 0,
                               span: { from: `${range.month}-01`, to: null, start_value: null, end_value: null, af: null } }));
  }

  const dayMs = 86400000;
  const nextDay = d => ppIso(ppMs(d + 'T00:00:00') + dayMs).slice(0, 10);
  const days = [];
  for (let d = range.start; d <= range.end; d = nextDay(d)) days.push(d);
  // A finished month also shows the 1st of the next month at the bottom, for
  // reference (the reading taken that day is what the month's last midnight is
  // worked out from). Like the starting row, it is not in the totals.
  const nextFirst = nextDay(range.monthEnd);
  if (range.end === range.monthEnd && nextFirst <= todayString()) days.push(nextFirst);
  // Midnights needed: the one opening the starting row through the one closing
  // the last row. Readings are fetched from the last one at or before the first
  // midnight to the first one at or after the last, so every midnight in between
  // has a reading on each side when one exists.
  const openTs  = `${range.start}T00:00:00`;
  const closeTs = `${nextDay(days[days.length - 1])}T00:00:00`;
  const { rows: [{ now }] } = await pool.query(`SELECT to_char(LOCALTIMESTAMP, 'YYYY-MM-DD"T"HH24:MI:SS') AS now`);
  const nowMs = ppMs(now);

  const { rows: readings } = await pool.query(`
    WITH r AS (
      SELECT reading_id, structure_id, reading_date, reading_time,
             (reading_date + COALESCE(reading_time, TIME '00:00')) AS ts,
             totalizer_reading_af, adjusted_af, instantaneous_flow_cfs, notes
      FROM readings_canal WHERE structure_id = ANY($1::int[])
    )
    SELECT DISTINCT ON (structure_id, ts, reading_id)
           reading_id, structure_id,
           to_char(reading_date, 'YYYY-MM-DD') AS d,
           to_char(reading_time, 'HH24MI')     AS t,
           to_char(ts, 'YYYY-MM-DD"T"HH24:MI:SS') AS ts,
           totalizer_reading_af, adjusted_af, instantaneous_flow_cfs, notes
    FROM (
      (SELECT * FROM r WHERE ts > $2::timestamp AND ts < $3::timestamp)
      UNION ALL
      (SELECT DISTINCT ON (structure_id) * FROM r
        WHERE ts <= $2::timestamp AND (totalizer_reading_af IS NOT NULL OR adjusted_af IS NOT NULL)
        ORDER BY structure_id, ts DESC, reading_id DESC)
      UNION ALL
      (SELECT DISTINCT ON (structure_id) * FROM r
        WHERE ts <= $2::timestamp AND instantaneous_flow_cfs IS NOT NULL
        ORDER BY structure_id, ts DESC, reading_id DESC)
      UNION ALL
      (SELECT DISTINCT ON (structure_id) * FROM r
        WHERE ts >= $3::timestamp AND (totalizer_reading_af IS NOT NULL OR adjusted_af IS NOT NULL)
        ORDER BY structure_id, ts ASC, reading_id ASC)
    ) x
    ORDER BY structure_id, ts, reading_id
  `, [ids, openTs.replace('T', ' '), closeTs.replace('T', ' ')]);

  const num = v => (v == null ? null : Number(v));
  const byStruct = new Map();
  for (const r of readings) {
    if (!byStruct.has(r.structure_id)) byStruct.set(r.structure_id, []);
    byStruct.get(r.structure_id).push({ ...r, ms: ppMs(r.ts),
      eff: r.adjusted_af != null ? num(r.adjusted_af) : num(r.totalizer_reading_af) });
  }

  return structs.map(s => {
    const all = byStruct.get(s.structure_id) || [];
    // The line: one point per timestamp (the last entered wins).
    const pts = [];
    for (const r of all) {
      if (r.eff == null) continue;
      if (pts.length && pts[pts.length - 1].t === r.ms) pts[pts.length - 1].v = r.eff;
      else pts.push({ t: r.ms, v: r.eff });
    }
    const flowAt = t => {
      let f = null;
      for (const r of all) { if (r.ms > t) break; if (r.instantaneous_flow_cfs != null) f = num(r.instantaneous_flow_cfs); }
      return f;
    };
    // Where the meter actually rose between two readings. Normally the whole
    // gap (a straight line). But a turnout that was OFF at the earlier reading
    // (flow 0) only started when someone turned it on, so the rise is put just
    // before the later reading, as long as the flow entered there takes to pass
    // that much water (or from the start of that day if no flow was entered).
    // Likewise a turnout OFF at the later reading stopped after the earlier one.
    // Without this, a turn-on after weeks off would be spread back over every
    // day it was off.
    const AF_PER_CFS_MS = AF_PER_CFS_DAY / dayMs;
    const riseWindow = (a, b) => {
      const dv = b.v - a.v;
      if (!(dv > 0) || b.t <= a.t) return [a.t, b.t];
      const fa = flowAt(a.t), fb = flowAt(b.t);
      const offA = fa === 0, offB = fb === 0;
      if (offA && !offB) {
        const start = fb > 0 ? b.t - dv / (fb * AF_PER_CFS_MS) : b.t - (b.t % dayMs);
        return [Math.min(Math.max(a.t, start), b.t), b.t];
      }
      if (offB && !offA && fa > 0) {
        return [a.t, Math.max(Math.min(b.t, a.t + dv / (fa * AF_PER_CFS_MS)), a.t)];
      }
      return [a.t, b.t];   // running at both (or unknown): straight line
    };
    const M = t => {
      if (t > nowMs || !pts.length || t < pts[0].t) return null;
      const last = pts[pts.length - 1];
      if (t > last.t) return flowAt(t) === 0 ? last.v : null;   // off: the meter holds
      let i = 1;
      while (i < pts.length && pts[i].t < t) i++;
      if (i >= pts.length) return last.v;
      const a = pts[i - 1], b = pts[i];
      if (b.t === a.t) return b.v;
      const [s0, e0] = riseWindow(a, b);
      if (t <= s0) return a.v;
      if (t >= e0) return b.v;
      return a.v + (b.v - a.v) * (t - s0) / (e0 - s0);
    };

    let obs = null, obsOrig = null, flow = null;
    for (const r of all) {   // carried values from before the starting row
      if (r.d >= range.start) break;
      if (r.eff != null) { obs = r.eff; obsOrig = num(r.totalizer_reading_af); }
      if (r.instantaneous_flow_cfs != null) flow = num(r.instantaneous_flow_cfs);
    }

    const rows = days.map((date, i) => {
      const dayReadings = all.filter(r => r.d === date);
      const withTotal = dayReadings.filter(r => r.eff != null);
      const dayReading = withTotal[withTotal.length - 1] || dayReadings[dayReadings.length - 1] || null;
      if (withTotal.length) { obs = dayReading.eff; obsOrig = num(dayReading.totalizer_reading_af); }
      const flows = dayReadings.filter(r => r.instantaneous_flow_cfs != null);
      if (flows.length) flow = num(flows[flows.length - 1].instantaneous_flow_cfs);

      const open  = ppMs(date + 'T00:00:00');
      const close = open + dayMs;
      const midnight = M(close), prior = M(open);
      const af = midnight != null && prior != null ? midnight - prior : null;
      return {
        date, start: i === 0, next: date > range.monthEnd,
        carried: !dayReadings.length,
        reading_id: dayReading ? dayReading.reading_id : null,
        time: dayReading ? dayReading.t : null,
        observed: obs,
        corrected: !!(withTotal.length && dayReading.adjusted_af != null),
        observed_original: withTotal.length && dayReading.adjusted_af != null ? obsOrig : null,
        midnight,
        af, cfs: af == null ? null : af / AF_PER_CFS_DAY,
        // The meter moved on a day nobody read it — against the "gaps only when
        // off" rule, so worth a look.
        estimated: !withTotal.length && af != null && Math.abs(af) >= 0.005,
        // This midnight comes after the last reading (or hasn't happened) and
        // can't be worked out yet. Days before the first reading are just blank.
        pending: midnight == null && pts.length > 0 && close > pts[pts.length - 1].t,
        flow,
        notes: [...new Set(dayReadings.map(r => (r.notes || '').trim()).filter(Boolean))].join('; '),
      };
    });
    const inMonth = rows.filter(r => !r.start && !r.next);
    const counted = inMonth.filter(r => r.af != null);
    const totals = {
      af:  Number(counted.reduce((t, r) => t + r.af, 0).toFixed(2)),
      cfs: Number(counted.reduce((t, r) => t + r.cfs, 0).toFixed(2)),
    };
    for (const r of rows) {
      if (r.midnight != null) r.midnight = Number(r.midnight.toFixed(2));
      if (r.af  != null) r.af  = Number(r.af.toFixed(2));
      if (r.cfs != null) r.cfs = Number(r.cfs.toFixed(2));
    }
    // The meter at 0000 on the 1st (the starting row's midnight) and at 2400 on
    // the month's last day (or the last day so far), and the change between.
    const lastRow = inMonth[inMonth.length - 1];
    const span = {
      from: `${range.month}-01`, to: lastRow ? lastRow.date : null,
      start_value: rows[0]?.midnight ?? null, end_value: lastRow?.midnight ?? null,
    };
    span.af = span.start_value != null && span.end_value != null
      ? Number((span.end_value - span.start_value).toFixed(2)) : null;
    return { structure_id: s.structure_id, structure_name: s.structure_name, rows, totals, span,
             pending: inMonth.filter(r => r.af == null && r.pending).length };
  });
}

// Turnouts / turn-ins to offer for a month: everything in service, plus any
// retired structure that still has readings in that month, so a past month's
// report can still be run for it. read_in_month = has a reading between the 1st
// and the last day of the month (the selector's "If Read" button).
app.get('/api/reports/canal/monthly/structures', requireAuth, requireRole(...SUPERVISOR_ROLES), async (req, res) => {
  const range = canalMonthRange(req.query.month);
  if (!range) return res.status(400).json({ error: 'month must be YYYY-MM' });
  try {
    const { rows } = await pool.query(`
      SELECT cs.structure_id, cs.structure_name, cs.in_service,
             EXISTS (SELECT 1 FROM readings_canal r
                     WHERE r.structure_id = cs.structure_id
                       AND r.reading_date BETWEEN $3 AND $2) AS read_in_month
      FROM canal_structures cs
      WHERE cs.in_service = true
         OR EXISTS (SELECT 1 FROM readings_canal r
                    WHERE r.structure_id = cs.structure_id
                      AND r.reading_date BETWEEN $1 AND $2)
      ORDER BY cs.sort_order, cs.structure_id
    `, [range.start, range.monthEnd, `${range.month}-01`]);
    res.json(rows);
  } catch (err) { handleErr(res, err); }
});

app.get('/api/reports/canal/monthly', requireAuth, requireRole(...SUPERVISOR_ROLES), async (req, res) => {
  const range = canalMonthRange(req.query.month);
  if (!range) return res.status(400).json({ error: 'month must be YYYY-MM' });
  const ids = parseIdList(req.query.ids);
  if (!ids.length) return res.status(400).json({ error: 'Select at least one turnout / turn-in' });
  try {
    res.json({ ...range, structures: await buildCanalMonthly(range, ids) });
  } catch (err) { handleErr(res, err); }
});

// ── Editing a canal reading (History → ✎) ────────────────────────────────────
// Water planners, supervisors and admins can edit any reading at any time; other
// roles only their own, within 24 hours of the reading's date/time (the same
// window as deleting). The operator's totalizer_reading_af is never changed — a
// new totalizer goes in adjusted_af, which every report already uses in its
// place. Each edit stamps adjusted_by/date/time (server clock and session, not
// the request) and appends the previous values plus the reason to adjusted_note.
const CANAL_EDIT_SELECT = `
  SELECT r.reading_id, r.structure_id, cs.structure_name, cs.structure_type,
         to_char(r.reading_date, 'YYYY-MM-DD') AS reading_date, to_char(r.reading_time, 'HH24:MI') AS reading_time,
         r.entered_by, COALESCE(eu.full_name, r.entered_by) AS entered_by_name,
         r.instantaneous_flow_cfs, r.totalizer_reading_af, r.adjusted_af, r.gate_setting,
         r.head_reading_ft, r.derived_flow_cfs, r.notes,
         r.adjusted_by, to_char(r.adjusted_date, 'YYYY-MM-DD') AS adjusted_date,
         to_char(r.adjusted_time, 'HH24:MI') AS adjusted_time, r.adjusted_note,
         (r.reading_date + COALESCE(r.reading_time, TIME '00:00')) >= LOCALTIMESTAMP - INTERVAL '24 hours' AS recent
  FROM readings_canal r
  JOIN canal_structures cs ON cs.structure_id = r.structure_id
  LEFT JOIN users eu ON eu.username = r.entered_by
  WHERE r.reading_id = $1`;

function canCanalEdit(user, row) {
  if (SUPERVISOR_ROLES.includes(user.role)) return true;
  return row.entered_by === user.username && row.recent === true;
}

// "Previous: 11/19/2026 08:00 by Sam Supervisor · Flow 20 cfs · Totalizer 1,000 AF …"
function canalPrevText(r) {
  const n = v => (v == null || v === '' ? null : Number(v).toLocaleString('en-US', { maximumFractionDigits: 4 }));
  const [y, m, d] = r.reading_date.split('-');
  const parts = [`Previous: ${m}/${d}/${y}${r.reading_time ? ' ' + r.reading_time : ''} by ${r.entered_by_name || r.entered_by || '?'}`];
  if (r.instantaneous_flow_cfs != null) parts.push(`Flow ${n(r.instantaneous_flow_cfs)} cfs`);
  if (r.adjusted_af != null) parts.push(`Totalizer ${n(r.adjusted_af)} AF (adjusted; entered ${n(r.totalizer_reading_af) ?? 'blank'})`);
  else if (r.totalizer_reading_af != null) parts.push(`Totalizer ${n(r.totalizer_reading_af)} AF`);
  if (r.gate_setting != null && r.gate_setting !== '') parts.push(`Gate ${r.gate_setting}`);
  if (r.head_reading_ft != null) parts.push(`Head ${n(r.head_reading_ft)} ft`);
  if (r.derived_flow_cfs != null) parts.push(`Derived flow ${n(r.derived_flow_cfs)} cfs`);
  if (r.notes && r.notes.trim()) parts.push(`Notes "${r.notes.trim()}"`);
  return parts.join(' · ') + '\nReason: ';
}

app.get('/api/canal-readings/:id', requireAuth, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid reading' });
  try {
    const { rows: [r] } = await pool.query(CANAL_EDIT_SELECT, [id]);
    if (!r) return res.status(404).json({ error: 'Reading not found' });
    if (!canCanalEdit(req.user, r)) return res.status(403).json({ error: 'You can only edit your own readings within 24 hours' });
    const { rows: [now] } = await pool.query(
      `SELECT to_char(CURRENT_DATE, 'YYYY-MM-DD') AS date, to_char(LOCALTIME, 'HH24:MI') AS time`);
    res.json({ ...r, prefill: canalPrevText(r),
               adjuster: { by: req.user.username, name: req.user.full_name || req.user.username, ...now } });
  } catch (err) { handleErr(res, err); }
});

app.put('/api/canal-readings/:id', requireAuth, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid reading' });
  const b = req.body || {};
  const num = (v, label) => {
    if (v == null || String(v).trim() === '') return null;
    const x = Number(v);
    if (!Number.isFinite(x)) throw new Error(`${label} must be a number`);
    return x;
  };
  let vals;
  try {
    vals = {
      flow: num(b.instantaneous_flow_cfs, 'Flow'), tot: num(b.totalizer, 'Totalizer'),
      head: num(b.head_reading_ft, 'Head'), derived: num(b.derived_flow_cfs, 'Derived flow'),
    };
  } catch (e) { return res.status(400).json({ error: e.message }); }
  if (!isValidIsoDate(String(b.reading_date || ''))) return res.status(400).json({ error: 'Date is required' });
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(b.reading_time || ''))) return res.status(400).json({ error: 'Time is required' });
  const gate  = b.gate_setting == null || String(b.gate_setting).trim() === '' ? null : String(b.gate_setting).trim().slice(0, 50);
  const notes = b.notes == null || String(b.notes).trim() === '' ? null : String(b.notes).trim();
  const note  = String(b.adjusted_note || '').trim();
  try {
    const { rows: [r] } = await pool.query(CANAL_EDIT_SELECT, [id]);
    if (!r) return res.status(404).json({ error: 'Reading not found' });
    if (!canCanalEdit(req.user, r)) return res.status(403).json({ error: 'You can only edit your own readings within 24 hours' });
    // The reason is required: the note can't be left as just the prefilled
    // previous values.
    const pre = canalPrevText(r).trim();
    const extra = (note.startsWith(pre) ? note.slice(pre.length) : note).replace(/^\s*reason:\s*/i, '').trim();
    if (!note || !extra) return res.status(400).json({ error: 'Add a brief reason for the change' });
    // A totalizer equal to what the operator entered needs no correction
    const eq = (a, c) => (a == null && c == null) || (a != null && c != null && Number(a) === Number(c));
    const adjusted = eq(vals.tot, r.totalizer_reading_af) ? null : vals.tot;
    const same = r.reading_date === b.reading_date && r.reading_time === b.reading_time
      && eq(vals.flow, r.instantaneous_flow_cfs) && eq(adjusted, r.adjusted_af)
      && (gate ?? '') === (r.gate_setting ?? '') && eq(vals.head, r.head_reading_ft)
      && eq(vals.derived, r.derived_flow_cfs) && (notes ?? '') === (r.notes ?? '').trim();
    if (same) return res.status(400).json({ error: 'Nothing was changed' });
    const { rows: [now] } = await pool.query(`SELECT to_char(LOCALTIMESTAMP, 'YYYY-MM-DD HH24:MI') AS stamp`);
    const entry = `[${now.stamp} ${req.user.full_name || req.user.username}] ${note}`;
    await pool.query(
      `UPDATE readings_canal SET
         reading_date = $2, reading_time = $3, instantaneous_flow_cfs = $4, adjusted_af = $5,
         gate_setting = $6, head_reading_ft = $7, derived_flow_cfs = $8, notes = $9,
         adjusted_by = $10, adjusted_date = CURRENT_DATE, adjusted_time = LOCALTIME(0),
         adjusted_note = CASE WHEN COALESCE(adjusted_note, '') = '' THEN $11 ELSE adjusted_note || E'\n\n' || $11 END
       WHERE reading_id = $1`,
      [id, b.reading_date, b.reading_time, vals.flow, adjusted, gate, vals.head, vals.derived, notes,
       req.user.username, entry]);
    res.json({ ok: true, reading_id: id });
  } catch (err) { handleErr(res, err); }
});

// Set or clear a supervisor's correction to a reading (readings_canal.adjusted_af).
// The operator's totalizer_reading_af is never changed; the Monthly report uses
// the correction in its place. Always targets an existing reading. Tracked like
// a History edit: a reason is required, and who/when/what is stamped.
app.put('/api/canal-readings/:id/adjusted', requireAuth, requireRole(...SUPERVISOR_ROLES), async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid reading' });
  const raw = req.body?.adjusted_af;
  let value = null;
  if (raw !== null && raw !== undefined && String(raw).trim() !== '') {
    value = Number(raw);
    if (!Number.isFinite(value)) return res.status(400).json({ error: 'Adjusted reading must be a number' });
  }
  const reason = String(req.body?.note || '').trim();
  if (!reason) return res.status(400).json({ error: 'Add a brief reason for the change' });
  try {
    const { rows: [r] } = await pool.query(CANAL_EDIT_SELECT, [id]);
    if (!r) return res.status(404).json({ error: 'Reading not found' });
    const n = v => (v == null ? 'blank' : Number(v).toLocaleString('en-US', { maximumFractionDigits: 4 }));
    const { rows: [now] } = await pool.query(`SELECT to_char(LOCALTIMESTAMP, 'YYYY-MM-DD HH24:MI') AS stamp`);
    const entry = `[${now.stamp} ${req.user.full_name || req.user.username}] ${canalPrevText(r).replace(/\nReason: $/, '')}`
      + `\nTotalizer ${value == null ? `correction removed (back to entered ${n(r.totalizer_reading_af)} AF)` : `corrected to ${n(value)} AF`} on Canal Monthly.`
      + `\nReason: ${reason}`;
    await pool.query(
      `UPDATE readings_canal SET adjusted_af = $1,
         adjusted_by = $3, adjusted_date = CURRENT_DATE, adjusted_time = LOCALTIME(0),
         adjusted_note = CASE WHEN COALESCE(adjusted_note, '') = '' THEN $4 ELSE adjusted_note || E'\n\n' || $4 END
       WHERE reading_id = $2`, [value, id, req.user.username, entry]);
    res.json({ reading_id: id, adjusted_af: value });
  } catch (err) { handleErr(res, err); }
});

// The Note column in exports: the operator's notes plus what the report itself
// needs to say about the row. Mirrored by canalMonthlyRowNote() in app.js.
function canalMonthlyRowNote(r) {
  return [
    r.start ? 'Starting point (not in totals)' : '',
    r.next ? 'Next month (not in totals)' : '',
    r.corrected ? `Reading corrected from ${r.observed_original ?? 'blank'}` : '',
    r.estimated ? 'Estimated: meter moved with no reading' : '',
    !r.start && r.pending ? 'Waiting for the next reading' : '',
    r.notes,
  ].filter(Boolean).join(' - ');
}

// "0000 11/1 – 2400 11/30" for the meter-to-meter line under the totals.
// Mirrored by canalMonthlySpanLabel() in app.js.
function canalMonthlySpanLabel(span) {
  const md = d => (d ? `${+d.slice(5, 7)}/${+d.slice(8, 10)}` : '?');
  return `0000 ${md(span.from)} – 2400 ${md(span.to)}`;
}

// Excel: one sheet per turnout / turn-in, laid out like the monthly sheets.
app.get('/api/reports/canal/monthly/export', async (req, res) => {
  const { token } = req.query;
  if (token) {
    const t = downloadTokens.get(token);
    if (!t || Date.now() > t.expires) return res.status(401).json({ error: 'Invalid or expired token' });
    downloadTokens.delete(token);
  } else {
    const sessionUser = getSession(req.cookies?.fo_session);
    if (!sessionUser) return res.status(401).json({ error: 'Unauthorized' });
    if (!SUPERVISOR_ROLES.includes(sessionUser.role)) return res.status(403).json({ error: 'Forbidden' });
  }
  const range = canalMonthRange(req.query.month);
  if (!range) return res.status(400).json({ error: 'month must be YYYY-MM' });
  const ids = parseIdList(req.query.ids);
  if (!ids.length) return res.status(400).json({ error: 'Select at least one turnout / turn-in' });
  try {
    const structures = await buildCanalMonthly(range, ids);
    const wb = XLSX.utils.book_new();
    const used = new Set();
    const sheetName = name => {
      // Excel: 31 chars max, none of []:*?/\ and unique within the workbook.
      const base = String(name || 'Sheet').replace(/[[\]:*?/\\]/g, '-').trim().slice(0, 31) || 'Sheet';
      let n = base, i = 2;
      while (used.has(n.toLowerCase())) { const sfx = ` (${i++})`; n = base.slice(0, 31 - sfx.length) + sfx; }
      used.add(n.toLowerCase());
      return n;
    };
    for (const s of structures) {
      const data = [
        [s.structure_name],
        ['Date', 'Time Value', 'Observed Reading', 'Adjusted Midnight Reading', 'CFS / Day', 'AF / Day', 'Flow Rate', 'Note'],
        ...s.rows.map(r => [
          r.date, r.time || '', r.observed ?? '', r.midnight ?? '',
          r.cfs ?? '', r.af ?? '', r.flow ?? '', canalMonthlyRowNote(r),
        ]),
        ['', '', '', 'Total', s.totals.cfs, s.totals.af, '', ''],
        [canalMonthlySpanLabel(s.span), '', s.span.start_value ?? '', s.span.end_value ?? '', '', s.span.af ?? '',
         '', 'Meter at 0000 on the 1st to 2400 on the last day'],
      ];
      const ws = XLSX.utils.aoa_to_sheet(data);
      ws['!merges'] = [{ s: { r: 0, c: 0 }, e: { r: 0, c: 7 } }];
      ws['!cols'] = [{ wch: 12 }, { wch: 11 }, { wch: 17 }, { wch: 25 },
                     { wch: 11 }, { wch: 11 }, { wch: 10 }, { wch: 48 }];
      // Two decimals for the computed columns, as on the sheets.
      for (let r = 2; r < data.length; r++) {
        // The last row (0000 – 2400 span) has its start meter in column 2.
        for (const c of r === data.length - 1 ? [2, 3, 5] : [3, 4, 5]) {
          const cell = ws[XLSX.utils.encode_cell({ r, c })];
          if (cell && cell.t === 'n') cell.z = '0.00';
        }
      }
      XLSX.utils.book_append_sheet(wb, ws, sheetName(s.structure_name));
    }
    if (!structures.length) XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['No turnouts found']]), 'Canal');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="Canal_Monthly_${range.month}.xlsx"`);
    return res.send(buf);
  } catch (err) { handleErr(res, err); }
});

app.get('/api/reports/ponds', requireAuth, async (req, res) => {
  const { date } = req.query;
  if (!date) return res.status(400).json({ error: 'date required' });
  try {
    const { rows: gauges } = await pool.query(`
      SELECT
        pl.name  AS location_name,
        pl.sort_order AS location_sort,
        p.pond_id, p.name AS pond_name, p.sort_order AS pond_sort,
        sg.level_ft, sg.reading_time, sg.entered_by, sg.notes AS gauge_notes
      FROM ponds p
      JOIN pond_locations pl ON pl.location_id = p.location_id
      LEFT JOIN readings_staff_gauge sg
        ON sg.pond_id = p.pond_id AND sg.reading_date = $1
      ORDER BY pl.sort_order, p.sort_order
    `, [date]);
    res.json({ gauges });
  } catch (err) { handleErr(res, err); }
});

// ── Pioneer Daily Readings ───────────────────────────────────────────────────
// A fixed list of head gates, each a total of one or more sources. Rows are
// defined here rather than in the database because the labels and their order
// are the report; only the ids are site data.
//
// EDIT THE IDS HERE if a row reads 0.00 or shows a "not found" warning. Pond
// gates are pond_gates.gate_id, canal structures are canal_structures.structure_id.
// To list what you actually have:
//   SELECT g.gate_id, g.label, c.name AS connection, p.name AS pond
//   FROM pond_gates g
//   JOIN pond_connections c ON c.connection_id = g.connection_id
//   LEFT JOIN ponds p ON p.pond_id = c.destination_pond_id
//   ORDER BY g.gate_id;
const PIONEER_ROWS = [
  { label: 'Berrenda Mesa',  gates: [43, 44, 45] },   // BM Main: North, Middle, South
  { label: 'Basin 1',        gates: [19] },           // Basin 1 to PC-2
  { label: 'PC2 to James',   gates: [26] },           // JW-5 Inlet gate
  { label: 'Basin 9',        gates: [8, 9, 10] },     // Basin 9 gates 1-3
  { label: 'Basin 10',       gates: [14, 15] },       // Basin 10 gates 1-2
  { label: 'Nord Turnout',   structures: [55, 56] },  // East + West
  { label: 'Section 4 Pump', structures: [25] },
  { label: 'Trestle',        gates: [5, 6, 7] },      // Trestle gates 1-3
  { label: 'N2 Siphon',      structures: [7] },
  { label: 'McAllister',     gates: [39, 40, 37] },   // BV so. A, BV so. B, BV McA
  { label: 'JW8',            gates: [41, 42] },       // JW-8 A, JW-8 B
];

app.get('/api/reports/ponds/pioneer', requireAuth, async (req, res) => {
  const date = req.query.date == null || req.query.date === '' ? todayString() : String(req.query.date);
  if (!isValidIsoDate(date)) return res.status(400).json({ error: 'Invalid date' });

  const gateIds = [...new Set(PIONEER_ROWS.flatMap(r => r.gates || []))];
  const structIds = [...new Set(PIONEER_ROWS.flatMap(r => r.structures || []))];

  try {
    // Latest reading per source for the day. A gate read twice counts once.
    const [gateRes, structRes, gateNames, structNames] = await Promise.all([
      gateIds.length ? pool.query(
        `SELECT DISTINCT ON (gate_id) gate_id, flow_cfs, reading_time, entered_by
         FROM readings_pond_gates
         WHERE reading_date = $1 AND gate_id = ANY($2::int[])
         ORDER BY gate_id, reading_time DESC NULLS LAST, reading_id DESC`,
        [date, gateIds]) : { rows: [] },
      structIds.length ? pool.query(
        `SELECT DISTINCT ON (structure_id) structure_id, instantaneous_flow_cfs AS flow_cfs,
                reading_time, entered_by
         FROM readings_canal
         WHERE reading_date = $1 AND structure_id = ANY($2::int[])
         ORDER BY structure_id, reading_time DESC NULLS LAST, reading_id DESC`,
        [date, structIds]) : { rows: [] },
      // Which ids actually exist, so a mistyped id is reported rather than silently zero.
      gateIds.length ? pool.query(
        `SELECT gate_id, label FROM pond_gates WHERE gate_id = ANY($1::int[])`, [gateIds]) : { rows: [] },
      structIds.length ? pool.query(
        `SELECT structure_id, structure_name FROM canal_structures WHERE structure_id = ANY($1::int[])`,
        [structIds]) : { rows: [] },
    ]);

    const gateRead   = new Map(gateRes.rows.map(r => [r.gate_id, r]));
    const structRead = new Map(structRes.rows.map(r => [r.structure_id, r]));
    const gateExists   = new Map(gateNames.rows.map(r => [r.gate_id, r.label]));
    const structExists = new Map(structNames.rows.map(r => [r.structure_id, r.structure_name]));

    const rows = PIONEER_ROWS.map(def => {
      const sources = [
        ...(def.gates || []).map(id => ({ kind: 'gate', id, read: gateRead.get(id), exists: gateExists.has(id), name: gateExists.get(id) })),
        ...(def.structures || []).map(id => ({ kind: 'structure', id, read: structRead.get(id), exists: structExists.has(id), name: structExists.get(id) })),
      ];
      const read = sources.filter(s => s.read);
      // A row with no readings shows blank, not 0.00 — "not read" and "read zero"
      // are different things on a daily sheet.
      const cfs = read.length
        ? Number(read.reduce((t, s) => t + (parseFloat(s.read.flow_cfs) || 0), 0).toFixed(2))
        : null;
      // Time and operator come from the latest of the sources that make up the row.
      const latest = read.reduce((best, s) =>
        !best || String(s.read.reading_time || '') > String(best.read.reading_time || '') ? s : best, null);
      return {
        label: def.label,
        cfs,
        reading_time: latest?.read.reading_time || null,
        operator: latest?.read.entered_by || null,
        read_count: read.length,
        source_count: sources.length,
        missing_ids: sources.filter(s => !s.exists).map(s => `${s.kind} ${s.id}`),
        source_names: sources.filter(s => s.exists).map(s => s.name),
      };
    });

    res.json({ date, rows });
  } catch (err) { handleErr(res, err); }
});

app.get('/api/reports/ponds/gates', requireAuth, async (req, res) => {
  const date = req.query.date || new Date().toISOString().slice(0,10);
  try {
    const { rows } = await pool.query(`
      SELECT
        pl.location_id, pl.name AS location_name, pl.sort_order AS location_sort,
        p.pond_id, p.name AS pond_name, p.sort_order AS pond_sort,
        sg.level_ft AS gauge_level, sg.reading_time AS gauge_time,
        pc.connection_id, pc.name AS connection_name, pc.sort_order AS connection_sort,
        pg.gate_id, pg.label AS gate_label, pg.width_in, pg.gate_type,
        pg.sort_order AS gate_sort,
        gr.head_ft, gr.opening_in, gr.overpour_in, gr.flow_cfs,
        gr.notes AS gate_notes
      FROM pond_locations pl
      JOIN ponds p ON p.location_id = pl.location_id
      LEFT JOIN LATERAL (
        SELECT level_ft, reading_time FROM readings_staff_gauge
        WHERE pond_id = p.pond_id AND reading_date = $1
        ORDER BY reading_time DESC NULLS LAST LIMIT 1
      ) sg ON true
      LEFT JOIN pond_connections pc
        ON pc.destination_pond_id = p.pond_id AND (pc.active IS NULL OR pc.active = true)
      LEFT JOIN pond_gates pg
        ON pg.connection_id = pc.connection_id AND (pg.active IS NULL OR pg.active = true)
      LEFT JOIN LATERAL (
        SELECT head_ft, opening_in, overpour_in, flow_cfs, notes
        FROM readings_pond_gates
        WHERE gate_id = pg.gate_id AND reading_date = $1
        ORDER BY reading_time DESC NULLS LAST LIMIT 1
      ) gr ON pg.gate_id IS NOT NULL
      ORDER BY pl.sort_order, pl.name, p.sort_order, p.name,
               pc.sort_order, pc.name, pg.sort_order, pg.label
    `, [date]);
    res.json(rows);
  } catch (err) { handleErr(res, err); }
});

// Piezometer status/compare XLSX export (token-authenticated)
app.get('/api/reports/piezometers/export', async (req, res) => {
  const { start_date, end_date, token } = req.query;
  if (!start_date || !end_date) return res.status(400).json({ error: 'start_date and end_date required' });
  if (token) {
    const t = downloadTokens.get(token);
    if (!t || Date.now() > t.expires) return res.status(401).json({ error: 'Invalid or expired token' });
    downloadTokens.delete(token);
  } else {
    const sessionUser = getSession(req.cookies?.fo_session);
    if (!sessionUser) return res.status(401).json({ error: 'Unauthorized' });
    if (sessionUser.role !== 'admin' && sessionUser.role !== 'supervisor')
      return res.status(403).json({ error: 'Forbidden' });
  }
  try {
    const { rows } = await pool.query(`
      SELECT p.piezometer_name, p.pool, p.sort_order,
             r.reading_date, r.dtw_reading, r.operator, r.plopper_sounder, r.wet_dry_moist
      FROM piezometers p
      LEFT JOIN LATERAL (
        SELECT reading_date, dtw_reading, operator, plopper_sounder, wet_dry_moist
        FROM readings_piezometers
        WHERE piezometer_id = p.piezometer_id
          AND reading_date BETWEEN $1 AND $2
        ORDER BY reading_date DESC, reading_time DESC LIMIT 1
      ) r ON true
      WHERE LOWER(p.status) != 'inactive'
      ORDER BY p.pool NULLS LAST, p.sort_order, p.piezometer_name
    `, [start_date, end_date]);

    const wb = XLSX.utils.book_new();
    const data = [
      ['Piezometer Readings', `${start_date} to ${end_date}`],
      [],
      ['Pool', 'Name', 'DTW (ft)', 'Method', 'Operator', 'Date'],
      ...rows.map(r => [
        r.pool || '', r.piezometer_name,
        r.dtw_reading != null ? Number(r.dtw_reading) : '',
        [r.plopper_sounder, r.wet_dry_moist].filter(Boolean).join(' / ') || '',
        r.operator || '',
        r.reading_date ? r.reading_date.toISOString().slice(0, 10) : '',
      ]),
    ];
    const ws = XLSX.utils.aoa_to_sheet(data);
    ws['!cols'] = [{ wch: 18 }, { wch: 22 }, { wch: 10 }, { wch: 16 }, { wch: 14 }, { wch: 12 }];
    XLSX.utils.book_append_sheet(wb, ws, 'Piezometers');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="Piezometers_${start_date}_${end_date}.xlsx"`);
    return res.send(buf);
  } catch (err) { handleErr(res, err); }
});

app.get('/api/reports/piezometers/compare/export', async (req, res) => {
  const { s1, e1, s2, e2, token } = req.query;
  if (!s1 || !e1 || !s2 || !e2) return res.status(400).json({ error: 'Four date params required' });
  if (token) {
    const t = downloadTokens.get(token);
    if (!t || Date.now() > t.expires) return res.status(401).json({ error: 'Invalid or expired token' });
    downloadTokens.delete(token);
  } else {
    const sessionUser = getSession(req.cookies?.fo_session);
    if (!sessionUser) return res.status(401).json({ error: 'Unauthorized' });
    if (sessionUser.role !== 'admin' && sessionUser.role !== 'supervisor')
      return res.status(403).json({ error: 'Forbidden' });
  }
  try {
    const latestReading = (piezId, start, end) => pool.query(`
      SELECT dtw_reading FROM readings_piezometers
      WHERE piezometer_id = $1 AND reading_date BETWEEN $2 AND $3
      ORDER BY reading_date DESC, reading_time DESC LIMIT 1
    `, [piezId, start, end]);

    const { rows: piez } = await pool.query(`
      SELECT piezometer_id, piezometer_name, pool, sort_order
      FROM piezometers WHERE LOWER(status) != 'inactive'
      ORDER BY pool NULLS LAST, sort_order, piezometer_name
    `);

    const rows = await Promise.all(piez.map(async p => {
      const [r1, r2] = await Promise.all([latestReading(p.piezometer_id, s1, e1), latestReading(p.piezometer_id, s2, e2)]);
      const d1 = r1.rows[0]?.dtw_reading != null ? Number(r1.rows[0].dtw_reading) : null;
      const d2 = r2.rows[0]?.dtw_reading != null ? Number(r2.rows[0].dtw_reading) : null;
      const diff = d1 != null && d2 != null ? d2 - d1 : null;
      return [p.pool || '', p.piezometer_name, d1 ?? '', d2 ?? '', diff != null ? Number(diff.toFixed(2)) : ''];
    }));

    const wb = XLSX.utils.book_new();
    const data = [
      ['Piezometer Comparison', `${s1}–${e1}  vs  ${s2}–${e2}`],
      [],
      ['Pool', 'Name', `DTW 1 (${s1}–${e1})`, `DTW 2 (${s2}–${e2})`, 'Difference'],
      ...rows,
    ];
    const ws = XLSX.utils.aoa_to_sheet(data);
    ws['!cols'] = [{ wch: 18 }, { wch: 22 }, { wch: 16 }, { wch: 16 }, { wch: 12 }];
    XLSX.utils.book_append_sheet(wb, ws, 'Comparison');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="Piezometers_Compare_${s1}_${s2}.xlsx"`);
    return res.send(buf);
  } catch (err) { handleErr(res, err); }
});

// KF set-by-set breakdown
app.get('/api/reports/kf-sets', requireAuth, requireRole(...SUPERVISOR_ROLES), async (req, res) => {
  const { start_date, end_date } = req.query;
  if (!start_date || !end_date) return res.status(400).json({ error: 'start_date and end_date required' });
  try {
    const { rows } = await pool.query(`
      SELECT
        ws.set_name,
        COUNT(DISTINCT w.well_id)                                              AS total_wells,
        COUNT(DISTINCT CASE WHEN r.well_id IS NOT NULL THEN r.well_id END)     AS wells_read
      FROM well_sets ws
      JOIN wells w ON w.kf_set_id = ws.set_id
        AND (LOWER(w.status) != 'inactive' OR w.status IS NULL)
      LEFT JOIN readings_kf_monthly r
        ON r.well_id = w.well_id
        AND r.reading_date BETWEEN $1 AND $2
      GROUP BY ws.set_id, ws.set_name
      ORDER BY ws.set_name
    `, [start_date, end_date]);
    res.json(rows);
  } catch (err) {
    handleErr(res, err);
  }
});

// Open maintenance issues across all three categories
app.get('/api/reports/maintenance-issues', requireAuth, requireRole(...SUPERVISOR_ROLES), async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT 'Wells' AS category, issue_id,
        COALESCE(well_name, 'Unknown') AS location_name,
        description, status, reported_date, assigned_to, action_taken
      FROM well_issues
      WHERE status IN ('open','in_progress')
      UNION ALL
      SELECT 'Buildings', issue_id,
        TRIM(COALESCE(site_name,'') ||
          CASE WHEN building_name IS NOT NULL THEN ' — ' || building_name ELSE '' END
        ) AS location_name,
        description, status, reported_date, assigned_to, action_taken
      FROM building_issues
      WHERE status IN ('open','in_progress')
      UNION ALL
      SELECT 'Equipment', issue_id,
        COALESCE(equipment_name, equipment_type, 'Unknown') AS location_name,
        description, status, reported_date, assigned_to, action_taken
      FROM equipment_issues
      WHERE status IN ('open','in_progress')
      ORDER BY category, reported_date ASC
    `);
    res.json(rows);
  } catch (err) {
    handleErr(res, err);
  }
});

// Issue look-up — all issues (open + resolved) across wells, buildings, and
// equipment, tagged with their subject so the client can search/group by the
// specific piece of equipment and see its full issue history.
app.get('/api/reports/issues-all', requireAuth, requireRole(...SUPERVISOR_ROLES), async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT 'Wells' AS category, 'well' AS subject_type,
        well_id::text AS subject_id,
        COALESCE(well_name, 'Unknown') AS subject_name,
        well_area AS subject_detail,
        issue_id, description, status, reported_date, resolved_date,
        assigned_to, action_taken, resolution_notes, po_number, cost
      FROM well_issues
      UNION ALL
      SELECT 'Buildings', 'building',
        building_id::text,
        TRIM(COALESCE(site_name,'') ||
          CASE WHEN building_name IS NOT NULL THEN ' — ' || building_name ELSE '' END
        ),
        site_name,
        issue_id, description, status, reported_date, resolved_date,
        assigned_to, action_taken, resolution_notes, po_number, cost
      FROM building_issues
      UNION ALL
      SELECT 'Equipment', 'equipment',
        COALESCE(equipment_id::text, 'n:' || equipment_name),
        COALESCE(equipment_name, equipment_type, 'Unknown'),
        equipment_type,
        issue_id, description, status, reported_date, resolved_date,
        assigned_to, action_taken, resolution_notes, po_number, cost
      FROM equipment_issues
      ORDER BY reported_date DESC NULLS LAST
    `);
    res.json(rows);
  } catch (err) {
    handleErr(res, err);
  }
});

// PM Grid report — latest per-plant siphon breaker + air compressor records + positions
app.get('/api/reports/pm-grid', requireAuth, requireRole(...SUPERVISOR_ROLES), async (req, res) => {
  const { year, month } = req.query;
  let dateClause = '';
  const params = [];
  if (year && month) {
    const from = `${parseInt(year)}-${String(parseInt(month)).padStart(2,'0')}-01`;
    const d = new Date(parseInt(year), parseInt(month), 0); // last day of month
    const to = `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
    dateClause = `AND p.completed_date >= '${from}' AND p.completed_date <= '${to}'`;
  }
  try {
    const [sbRes, acRes, posRes] = await Promise.all([
      pool.query(`
        SELECT DISTINCT ON (p.building)
          p.building, p.completed_date, p.completed_time,
          u.full_name AS applied_by, p.checklist
        FROM pm_records p
        LEFT JOIN users u ON u.user_id = p.completed_by
        WHERE p.pm_type = 'siphon_breaker' AND p.building IS NOT NULL ${dateClause}
        ORDER BY p.building, p.completed_date DESC, p.completed_time DESC
      `),
      pool.query(`
        SELECT DISTINCT ON (p.building)
          p.building, p.completed_date, p.completed_time,
          u.full_name AS applied_by, p.checklist
        FROM pm_records p
        LEFT JOIN users u ON u.user_id = p.completed_by
        WHERE p.pm_type = 'air_compressor' AND p.building IS NOT NULL ${dateClause}
        ORDER BY p.building, p.completed_date DESC, p.completed_time DESC
      `),
      pool.query(`
        SELECT pp.position_id, pp.pump_letter, b.building_letter,
               s.site_id, s.site_name,
               REGEXP_REPLACE(s.site_name, '[^0-9]', '', 'g') AS site_number
        FROM pump_positions pp
        JOIN buildings b ON pp.building_id = b.building_id
        JOIN sites     s ON b.site_id = s.site_id
        WHERE LOWER(pp.status) != 'inactive' OR pp.status IS NULL
        ORDER BY s.site_name, b.building_letter, pp.pump_letter
      `),
    ]);
    const sbRecords = {}, acRecords = {};
    sbRes.rows.forEach(r => { sbRecords[r.building] = r; });
    acRes.rows.forEach(r => { acRecords[r.building] = r; });
    res.json({ sbRecords, acRecords, positions: posRes.rows });
  } catch (err) {
    handleErr(res, err);
  }
});

// ── Well Readings Report ───────────────────────────────────────────────────────

app.get('/api/reports/wells/list', requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT well_id, common_name, area
      FROM wells
      WHERE LOWER(well_type) LIKE '%operational%'
        AND LOWER(COALESCE(status,'')) NOT IN ('inactive','removed')
      ORDER BY area NULLS LAST, common_name
    `);
    res.json(rows);
  } catch (err) {
    handleErr(res, err);
  }
});

app.get('/api/reports/wells/daily', requireAuth, async (req, res) => {
  const date = req.query.date || new Date().toISOString().slice(0,10);
  try {
    const { rows } = await pool.query(`
      SELECT
        w.well_id, w.common_name, w.area,
        r.reading_time, r.on_off,
        r.flow_cfs, r.totalizer, r.dripper_oil, r.motor_oil,
        r.pge_kwh, r.hour_reading, r.notes,
        CASE
          WHEN r.totalizer IS NULL OR prev.totalizer IS NULL
            OR prev.elapsed_secs IS NULL OR prev.elapsed_secs <= 0
          THEN NULL
          ELSE ROUND(
            ((r.totalizer - prev.totalizer) * 43560.0 / prev.elapsed_secs)::numeric, 2)
        END AS totalizer_calc
      FROM wells w
      LEFT JOIN LATERAL (
        SELECT reading_id, reading_date, reading_time, on_off, flow_cfs, totalizer,
               dripper_oil, motor_oil, pge_kwh, hour_reading, notes
        FROM readings_well
        WHERE well_id = w.well_id AND reading_date = $1
        ORDER BY reading_time DESC NULLS LAST LIMIT 1
      ) r ON true
      LEFT JOIN LATERAL (
        SELECT p.totalizer,
               EXTRACT(EPOCH FROM (
                 (r.reading_date + COALESCE(r.reading_time,'00:00:00'::time))::timestamp -
                 (p.reading_date + COALESCE(p.reading_time,'00:00:00'::time))::timestamp
               )) AS elapsed_secs
        FROM readings_well p
        WHERE p.well_id = w.well_id
          AND (p.reading_date + COALESCE(p.reading_time,'00:00:00'::time)) <
              (r.reading_date + COALESCE(r.reading_time,'00:00:00'::time))
        ORDER BY (p.reading_date + COALESCE(p.reading_time,'00:00:00'::time)) DESC LIMIT 1
      ) prev ON r.reading_time IS NOT NULL
      WHERE LOWER(w.well_type) LIKE '%operational%'
        AND LOWER(COALESCE(w.status,'')) NOT IN ('inactive','removed')
      ORDER BY w.area NULLS LAST, w.common_name
    `, [date]);
    res.json(rows);
  } catch (err) {
    handleErr(res, err);
  }
});

// Distinct discharge pools (for the monthly grid pool selector).
app.get('/api/reports/wells/pools', requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT DISTINCT discharge_pool
      FROM wells
      WHERE discharge_pool IS NOT NULL AND discharge_pool <> ''
        AND LOWER(well_type) LIKE '%operational%'
        AND LOWER(COALESCE(status,'')) NOT IN ('inactive','removed')
      ORDER BY discharge_pool
    `);
    res.json(rows.map(r => r.discharge_pool));
  } catch (err) { handleErr(res, err); }
});

// Monthly grid: every day of the month (rows) × every well discharging in a pool
// (columns, grouped by area). Cell = calculated cfs for that day from the
// totalizer delta ((ΔAF × 43560) / elapsed seconds) between the day's last
// reading and the prior reading. The day's last reading is the interval end, so
// a shut-off ("off") reading naturally bounds the calc for its day. Blank if the
// well wasn't read that day or the totalizer math isn't possible.
app.get('/api/reports/wells/monthly', requireAuth, async (req, res) => {
  const month = /^\d{4}-\d{2}$/.test(String(req.query.month || '')) ? String(req.query.month) : null;
  const poolName = req.query.pool ? String(req.query.pool) : null;
  if (!month || !poolName) return res.status(400).json({ error: 'month and pool required' });
  const [y, m] = month.split('-').map(Number);
  const start = `${month}-01`;
  const nextM = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
  const daysInMonth = new Date(y, m, 0).getDate();
  try {
    const wellsQ = await pool.query(`
      SELECT well_id, common_name, area
      FROM wells
      WHERE discharge_pool = $1
        AND LOWER(well_type) LIKE '%operational%'
        AND LOWER(COALESCE(status,'')) NOT IN ('inactive','removed')
      ORDER BY area NULLS LAST, common_name
    `, [poolName]);

    const readingsQ = await pool.query(`
      SELECT w.well_id,
             EXTRACT(DAY FROM r.reading_date)::int AS day,
             CASE
               WHEN r.totalizer IS NULL OR prev.totalizer IS NULL
                 OR prev.elapsed_secs IS NULL OR prev.elapsed_secs <= 0
               THEN NULL
               ELSE ROUND(((r.totalizer - prev.totalizer) * 43560.0 / prev.elapsed_secs)::numeric, 2)
             END AS cfs
      FROM wells w
      JOIN LATERAL (
        SELECT DISTINCT ON (reading_date) reading_date, reading_time, totalizer
        FROM readings_well
        WHERE well_id = w.well_id AND reading_date >= $2 AND reading_date < $3
        ORDER BY reading_date, reading_time DESC NULLS LAST
      ) r ON true
      LEFT JOIN LATERAL (
        SELECT p.totalizer,
               EXTRACT(EPOCH FROM (
                 (r.reading_date + COALESCE(r.reading_time,'00:00:00'::time))::timestamp -
                 (p.reading_date + COALESCE(p.reading_time,'00:00:00'::time))::timestamp
               )) AS elapsed_secs
        FROM readings_well p
        WHERE p.well_id = w.well_id
          AND (p.reading_date + COALESCE(p.reading_time,'00:00:00'::time))::timestamp <
              (r.reading_date + COALESCE(r.reading_time,'00:00:00'::time))::timestamp
        ORDER BY (p.reading_date + COALESCE(p.reading_time,'00:00:00'::time))::timestamp DESC LIMIT 1
      ) prev ON true
      WHERE w.discharge_pool = $1
        AND LOWER(w.well_type) LIKE '%operational%'
        AND LOWER(COALESCE(w.status,'')) NOT IN ('inactive','removed')
    `, [poolName, start, nextM]);

    const data = {};
    readingsQ.rows.forEach(r => {
      if (r.cfs == null) return;
      if (!data[r.well_id]) data[r.well_id] = {};
      data[r.well_id][r.day] = Number(r.cfs);
    });
    res.json({ month, pool: poolName, daysInMonth, wells: wellsQ.rows, data });
  } catch (err) { handleErr(res, err); }
});

app.get('/api/reports/wells/daily/export', async (req, res) => {
  const { date, token } = req.query;
  const exportDate = date || new Date().toISOString().slice(0,10);
  if (token) {
    const t = downloadTokens.get(token);
    if (!t || Date.now() > t.expires) return res.status(401).json({ error: 'Invalid or expired token' });
    downloadTokens.delete(token);
  } else {
    const sessionUser = getSession(req.cookies?.fo_session);
    if (!sessionUser) return res.status(401).json({ error: 'Unauthorized' });
    if (sessionUser.role !== 'admin' && sessionUser.role !== 'supervisor')
      return res.status(403).json({ error: 'Forbidden' });
  }
  try {
    const { rows } = await pool.query(`
      SELECT
        w.well_id, w.common_name, w.area,
        r.reading_time, r.on_off,
        r.flow_cfs, r.totalizer, r.dripper_oil, r.motor_oil,
        r.pge_kwh, r.hour_reading, r.notes,
        CASE
          WHEN r.totalizer IS NULL OR prev.totalizer IS NULL
            OR prev.elapsed_secs IS NULL OR prev.elapsed_secs <= 0
          THEN NULL
          ELSE ROUND(
            ((r.totalizer - prev.totalizer) * 43560.0 / prev.elapsed_secs)::numeric, 2)
        END AS totalizer_calc
      FROM wells w
      LEFT JOIN LATERAL (
        SELECT reading_id, reading_date, reading_time, on_off, flow_cfs, totalizer,
               dripper_oil, motor_oil, pge_kwh, hour_reading, notes
        FROM readings_well
        WHERE well_id = w.well_id AND reading_date = $1
        ORDER BY reading_time DESC NULLS LAST LIMIT 1
      ) r ON true
      LEFT JOIN LATERAL (
        SELECT p.totalizer,
               EXTRACT(EPOCH FROM (
                 (r.reading_date + COALESCE(r.reading_time,'00:00:00'::time))::timestamp -
                 (p.reading_date + COALESCE(p.reading_time,'00:00:00'::time))::timestamp
               )) AS elapsed_secs
        FROM readings_well p
        WHERE p.well_id = w.well_id
          AND (p.reading_date + COALESCE(p.reading_time,'00:00:00'::time)) <
              (r.reading_date + COALESCE(r.reading_time,'00:00:00'::time))
        ORDER BY (p.reading_date + COALESCE(p.reading_time,'00:00:00'::time)) DESC LIMIT 1
      ) prev ON r.reading_time IS NOT NULL
      WHERE LOWER(w.well_type) LIKE '%operational%'
        AND LOWER(COALESCE(w.status,'')) NOT IN ('inactive','removed')
      ORDER BY w.area NULLS LAST, w.common_name
    `, [exportDate]);

    const wb = XLSX.utils.book_new();
    const data = [
      ['Well Readings Daily Report', exportDate],
      [],
      ['Area', 'Well', 'Time', 'On/Off', 'Flow (cfs)', 'Totalizer (AF)', 'Calc. cfs', 'Dripper Oil', 'Motor Oil', 'kWh', 'Notes'],
      ...rows.map(r => [
        r.area || '',
        r.common_name,
        r.reading_time ? String(r.reading_time).slice(0,5) : '',
        r.on_off || '',
        r.flow_cfs != null ? Number(r.flow_cfs) : '',
        r.totalizer != null ? Number(r.totalizer) : '',
        r.totalizer_calc != null ? Number(r.totalizer_calc) : '',
        r.dripper_oil != null ? Number(r.dripper_oil) : '',
        r.motor_oil != null ? Number(r.motor_oil) : '',
        r.pge_kwh != null ? Number(r.pge_kwh) : '',
        r.notes || '',
      ]),
    ];
    const ws = XLSX.utils.aoa_to_sheet(data);
    ws['!cols'] = [{ wch: 16 }, { wch: 24 }, { wch: 8 }, { wch: 8 }, { wch: 10 }, { wch: 14 }, { wch: 10 }, { wch: 12 }, { wch: 12 }, { wch: 8 }, { wch: 30 }];
    XLSX.utils.book_append_sheet(wb, ws, 'Well Readings');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="WellReadings_${exportDate}.xlsx"`);
    return res.send(buf);
  } catch (err) { handleErr(res, err); }
});

app.get('/api/reports/wells/history', requireAuth, async (req, res) => {
  const { well_id, end_date } = req.query;
  if (!well_id) return res.status(400).json({ error: 'well_id required' });
  const endDate = end_date || new Date().toISOString().slice(0,10);
  try {
    const [flowRes, dtwRes, infoRes] = await Promise.all([
      pool.query(`
        SELECT reading_date, reading_time, flow_cfs, totalizer, hour_reading,
               dripper_oil, motor_oil, on_off, entered_by, notes
        FROM readings_well WHERE well_id = $1 AND reading_date <= $2
        ORDER BY reading_date DESC, reading_time DESC NULLS LAST LIMIT 5
      `, [well_id, endDate]),
      pool.query(`
        SELECT reading_date, reading_time, dtw_reading, plopper_sounder, operator, notes
        FROM readings_kf_monthly WHERE well_id = $1 AND reading_date <= $2
        ORDER BY reading_date DESC, reading_time DESC NULLS LAST LIMIT 5
      `, [well_id, endDate]),
      pool.query(`
        SELECT common_name, area, state_well_number, pump_hp, total_depth_ft
        FROM wells WHERE well_id = $1
      `, [well_id]),
    ]);
    res.json({
      well: infoRes.rows[0] || null,
      flow_readings: flowRes.rows,
      dtw_readings:  dtwRes.rows,
    });
  } catch (err) {
    handleErr(res, err);
  }
});

app.get('/api/reports/wells/dripper/export', async (req, res) => {
  const { fill_to, token, wells } = req.query;
  const fillTo = parseFloat(fill_to) || 12;
  if (token) {
    const t = downloadTokens.get(token);
    if (!t || Date.now() > t.expires) return res.status(401).json({ error: 'Invalid or expired token' });
    downloadTokens.delete(token);
  } else {
    const sessionUser = getSession(req.cookies?.fo_session);
    if (!sessionUser) return res.status(401).json({ error: 'Unauthorized' });
    if (sessionUser.role !== 'admin' && sessionUser.role !== 'supervisor')
      return res.status(403).json({ error: 'Forbidden' });
  }
  try {
    // Parse optional well_id filter (comma-separated integers from client checkboxes)
    const wellIds = wells ? wells.split(',').map(Number).filter(n => Number.isInteger(n) && n > 0) : [];
    const whereExtra = wellIds.length > 0 ? `AND w.well_id = ANY($1::int[])` : '';
    const queryParams = wellIds.length > 0 ? [wellIds] : [];
    const { rows } = await pool.query(`
      SELECT w.well_id, w.common_name, w.area, r.dripper_oil, r.reading_date
      FROM wells w
      LEFT JOIN LATERAL (
        SELECT dripper_oil, reading_date FROM readings_well
        WHERE well_id = w.well_id AND dripper_oil IS NOT NULL
        ORDER BY reading_date DESC, reading_time DESC NULLS LAST LIMIT 1
      ) r ON true
      WHERE LOWER(w.well_type) LIKE '%operational%'
        AND LOWER(COALESCE(w.status,'')) NOT IN ('inactive','removed')
        ${whereExtra}
      ORDER BY w.area NULLS LAST, w.common_name
    `, queryParams);
    let xlsxTotal = 0;
    const dataRows = rows.map(r => {
      const dripper = r.dripper_oil != null ? Number(r.dripper_oil) : null;
      const atf = dripper != null ? Math.max(0, fillTo - dripper) : null;
      if (atf != null) xlsxTotal += atf;
      return [r.area || '', r.common_name, dripper != null ? dripper : '', atf != null ? atf : '', r.reading_date ? r.reading_date.toISOString().slice(0,10) : ''];
    });
    const wb = XLSX.utils.book_new();
    const data = [
      ['Dripper Oil Levels', `Fill target: ${fillTo} gal`],
      [],
      ['Area', 'Well', 'Dripper Oil (gal)', 'Amt to Full (gal)', 'Last Read'],
      ...dataRows,
      [],
      [`Total oil needed (${rows.length} wells)`, '', '', xlsxTotal.toFixed(2), ''],
    ];
    const ws = XLSX.utils.aoa_to_sheet(data);
    ws['!cols'] = [{ wch: 16 }, { wch: 26 }, { wch: 16 }, { wch: 16 }, { wch: 12 }];
    XLSX.utils.book_append_sheet(wb, ws, 'Dripper Oil');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="DripperOil.xlsx"`);
    return res.send(buf);
  } catch (err) { handleErr(res, err); }
});

app.get('/api/reports/wells/dripper', requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT
        w.well_id, w.common_name, w.area,
        r.dripper_oil, r.reading_date
      FROM wells w
      LEFT JOIN LATERAL (
        SELECT dripper_oil, reading_date
        FROM readings_well
        WHERE well_id = w.well_id AND dripper_oil IS NOT NULL
        ORDER BY reading_date DESC, reading_time DESC NULLS LAST LIMIT 1
      ) r ON true
      WHERE LOWER(w.well_type) LIKE '%operational%'
        AND LOWER(COALESCE(w.status,'')) NOT IN ('inactive','removed')
      ORDER BY w.area NULLS LAST, w.common_name
    `);
    res.json(rows);
  } catch (err) {
    handleErr(res, err);
  }
});

// ── Pesticides ────────────────────────────────────────────────────────────────

// List pesticides (active only for operators; all for supervisor/admin)
app.get('/api/pesticides', requireAuth, async (req, res) => {
  try {
    const showAll = SUPERVISOR_ROLES.includes(req.user.role);
    // Label and SDS PDFs live in the shared attachments table under
    // table_name='pesticides', distinguished by file_type.
    const { rows } = await pool.query(
      `SELECT p.pesticide_id, p.name, p.epa_reg_number, p.unit_of_measure, p.active, p.created_at,
              -- read through to_jsonb so this list still works if the spray-map
              -- columns haven't been added yet
              to_jsonb(p)->>'map_color' AS map_color,
              (to_jsonb(p)->>'needs_watering_in')::boolean AS needs_watering_in,
              lb.rel_path AS label_path, lb.original_name AS label_name,
              sd.rel_path AS sds_path,   sd.original_name AS sds_name
       FROM pesticides p
       LEFT JOIN LATERAL (
         SELECT rel_path, original_name FROM maintenance_attachments
         WHERE table_name = 'pesticides' AND record_id = p.pesticide_id AND file_type = 'label'
         ORDER BY uploaded_at DESC LIMIT 1
       ) lb ON TRUE
       LEFT JOIN LATERAL (
         SELECT rel_path, original_name FROM maintenance_attachments
         WHERE table_name = 'pesticides' AND record_id = p.pesticide_id AND file_type = 'sds'
         ORDER BY uploaded_at DESC LIMIT 1
       ) sd ON TRUE
       ${showAll ? '' : 'WHERE p.active = TRUE'}
       ORDER BY p.name`
    );
    res.json(rows);
  } catch (err) {
    handleErr(res, err);
  }
});

// Add a new pesticide (all roles)
app.post('/api/pesticides', requireAuth, async (req, res) => {
  const { name, epa_reg_number, unit_of_measure } = req.body;
  if (!name || !unit_of_measure) return res.status(400).json({ error: 'name and unit_of_measure required' });
  try {
    const { rows } = await pool.query(
      `INSERT INTO pesticides (name, epa_reg_number, unit_of_measure)
       VALUES ($1, $2, $3)
       RETURNING *`,
      [name.trim(), epa_reg_number?.trim() || null, unit_of_measure.trim()]
    );
    res.json(rows[0]);
  } catch (err) {
    handleErr(res, err);
  }
});

// Deactivate / reactivate a pesticide (supervisor/admin only)
app.patch('/api/pesticides/:id', requireAuth, requireRole(...SUPERVISOR_ROLES), async (req, res) => {
  const { active } = req.body;
  if (active === undefined) return res.status(400).json({ error: 'active required' });
  try {
    const { rows } = await pool.query(
      `UPDATE pesticides SET active = $1 WHERE pesticide_id = $2 RETURNING *`,
      [active, req.params.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    res.json(rows[0]);
  } catch (err) {
    handleErr(res, err);
  }
});

// List usage entries (most recent first, joined with pesticide name)
app.get('/api/pesticide-usage', requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT u.usage_id, u.pesticide_id, p.name AS pesticide_name, p.unit_of_measure,
              u.used_date, u.used_time, u.applied_by,
              usr.full_name AS applicator_name,
              u.quantity, u.location_description, u.notes, u.created_at
       FROM pesticide_usage u
       JOIN pesticides p ON p.pesticide_id = u.pesticide_id
       LEFT JOIN users usr ON usr.user_id = u.applied_by
       ORDER BY u.used_date DESC, u.used_time DESC
       LIMIT 200`
    );
    res.json(rows);
  } catch (err) {
    handleErr(res, err);
  }
});

// Log new usage entry. used_date may be back-dated to record a missed
// application; time and user still come from the server.
app.post('/api/pesticide-usage', requireAuth, async (req, res) => {
  const { pesticide_id, quantity, used_date } = req.body;
  if (!pesticide_id || quantity == null) return res.status(400).json({ error: 'pesticide_id and quantity required' });
  try {
    const { rows } = await pool.query(
      `INSERT INTO pesticide_usage (pesticide_id, quantity, used_date, applied_by)
       VALUES ($1, $2, COALESCE($3::date, CURRENT_DATE), $4)
       RETURNING *`,
      [pesticide_id, quantity, used_date || null, req.user.user_id]
    );
    res.json(rows[0]);
  } catch (err) {
    handleErr(res, err);
  }
});

// Update a usage entry. Location/notes stay open to any user (the Application
// Location panel writes them); changing what/how much/when is supervisor-only.
app.patch('/api/pesticide-usage/:id', requireAuth, async (req, res) => {
  const { location_description, notes, pesticide_id, quantity, used_date } = req.body;
  const editsRecord = pesticide_id !== undefined || quantity !== undefined || used_date !== undefined;
  if (editsRecord && !SUPERVISOR_ROLES.includes(req.user.role)) {
    return res.status(403).json({ error: 'Insufficient permissions' });
  }
  if (quantity !== undefined && !(Number(quantity) > 0)) {
    return res.status(400).json({ error: 'quantity must be greater than zero' });
  }
  try {
    const { rows } = await pool.query(
      `UPDATE pesticide_usage SET
         location_description = COALESCE($1, location_description),
         notes                = COALESCE($2, notes),
         pesticide_id         = COALESCE($3, pesticide_id),
         quantity             = COALESCE($4, quantity),
         used_date            = COALESCE($5::date, used_date)
       WHERE usage_id = $6
       RETURNING *`,
      [location_description ?? null, notes ?? null,
       pesticide_id ?? null, quantity ?? null, used_date || null, req.params.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    res.json(rows[0]);
  } catch (err) {
    handleErr(res, err);
  }
});

app.delete('/api/pesticide-usage/:id', requireAuth, requireRole(...SUPERVISOR_ROLES), async (req, res) => {
  try {
    const { rowCount } = await pool.query('DELETE FROM pesticide_usage WHERE usage_id = $1', [req.params.id]);
    if (!rowCount) return res.status(404).json({ error: 'Not found' });
    res.json({ ok: true });
  } catch (err) { handleErr(res, err); }
});

// ── Pesticide document PDFs (product label + SDS) ─────────────────────────────
// Anyone may attach one; only supervisors may remove one. Stored in the shared
// attachments table so this reuses the existing upload plumbing.
const PEST_DOC_KINDS = new Set(['label', 'sds']);

app.post('/api/pesticides/:id/docs/:kind', requireAuth, upload.single('file'), async (req, res) => {
  const cleanup = () => { try { if (req.file) fs.unlinkSync(req.file.path); } catch {} };
  if (!req.file) return res.status(400).json({ error: 'No file received' });
  const pid  = parseInt(req.params.id, 10);
  const kind = String(req.params.kind);
  if (!Number.isFinite(pid) || !PEST_DOC_KINDS.has(kind)) {
    cleanup();
    return res.status(400).json({ error: 'bad pesticide id or document type' });
  }
  const rel = path.relative(UPLOADS_ROOT, req.file.path).replace(/\\/g, '/');
  try {
    const { rows } = await pool.query(
      `INSERT INTO maintenance_attachments
         (table_name, record_id, rel_path, original_name, file_type, mime_type, uploaded_by)
       VALUES ('pesticides',$1,$2,$3,$4,$5,$6) RETURNING attachment_id`,
      [pid, rel, req.file.originalname, kind, req.file.mimetype, req.user.username]);
    res.json({ ok: true, attachment_id: rows[0].attachment_id, rel_path: rel });
  } catch (err) {
    cleanup();
    handleErr(res, err);
  }
});

app.delete('/api/pesticides/:id/docs/:kind', requireAuth, requireRole(...SUPERVISOR_ROLES), async (req, res) => {
  const kind = String(req.params.kind);
  if (!PEST_DOC_KINDS.has(kind)) return res.status(400).json({ error: 'bad document type' });
  try {
    const { rows } = await pool.query(
      `DELETE FROM maintenance_attachments
       WHERE table_name = 'pesticides' AND record_id = $1 AND file_type = $2
       RETURNING rel_path`, [parseInt(req.params.id, 10), kind]);
    if (!rows.length) return res.status(404).json({ error: 'Nothing to delete' });
    for (const r of rows) {
      const abs = path.join(UPLOADS_ROOT, r.rel_path);
      if (fs.existsSync(abs)) fs.unlinkSync(abs);
    }
    res.json({ ok: true });
  } catch (err) { handleErr(res, err); }
});

// ── Treatment List (shared spray/bait checklist) ───────────────────────────
// Active (unchecked) tasks by default; pass ?history=1 for checked-off tasks.
// ── Spray map ─────────────────────────────────────────────────────────────────
// The Map page keeps areas on the device and syncs: it PUTs each area it has
// changed (newer updated_at wins), DELETEs removed ones (soft delete), then
// GETs everything changed since its last pull. Editing or deleting someone
// else's area needs supervisor level — the creator-or-supervisor rule.
const SPRAY_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SPRAY_METHODS = new Set(['outline', 'trace', 'strip', 'import']);

async function sprayCanEdit(req, id) {
  const { rows } = await pool.query('SELECT created_by FROM spray_applications WHERE id = $1', [id]);
  if (!rows.length) return { exists: false, ok: true };
  return { exists: true, ok: rows[0].created_by === req.user.username || SUPERVISOR_ROLES.includes(req.user.role) };
}

app.get('/api/spray-areas', requireAuth, async (req, res) => {
  const since = req.query.since && !isNaN(Date.parse(req.query.since)) ? new Date(req.query.since).toISOString() : null;
  try {
    const { rows } = await pool.query(`
      SELECT json_build_object(
        'type', 'FeatureCollection',
        'features', coalesce(json_agg(json_build_object(
          'type', 'Feature', 'id', id,
          'geometry', ST_AsGeoJSON(geom, 7)::json,
          'properties', json_build_object(
            'id', id, 'applied_at', applied_at, 'pesticide_id', pesticide_id,
            'product', product, 'epa_reg_number', epa_reg_number, 'rate', rate,
            'rate_unit', rate_unit, 'applicator', applicator, 'target', target,
            'rei_hours', rei_hours, 'notes', notes, 'watered_in', watered_in,
            'method', method, 'swath_ft', swath_ft, 'created_by', created_by,
            'created_at', created_at, 'updated_at', updated_at, 'deleted_at', deleted_at)
        ) ORDER BY applied_at), '[]'::json)) AS fc
      FROM spray_applications
      WHERE ($1::timestamptz IS NULL AND deleted_at IS NULL)
         OR ($1::timestamptz IS NOT NULL AND updated_at > $1::timestamptz)`, [since]);
    res.json(rows[0].fc);
  } catch (err) { handleErr(res, err); }
});

app.put('/api/spray-areas/:id', requireAuth, async (req, res) => {
  const { id } = req.params;
  const f = req.body || {};
  const p = f.properties || {};
  const g = f.geometry;
  if (!SPRAY_ID_RE.test(id)) return res.status(400).json({ error: 'Invalid id' });
  if (!g || !['Polygon', 'MultiPolygon'].includes(g.type)) return res.status(400).json({ error: 'Area must be a polygon' });
  if (!p.applied_at || isNaN(Date.parse(p.applied_at))) return res.status(400).json({ error: 'applied_at required' });
  if (!String(p.product || '').trim()) return res.status(400).json({ error: 'product required' });
  const num = v => (v === '' || v == null || isNaN(Number(v)) ? null : Number(v));
  const txt = v => (v == null || String(v).trim() === '' ? null : String(v).trim());
  const updatedAt = p.updated_at && !isNaN(Date.parse(p.updated_at)) ? new Date(p.updated_at).toISOString() : new Date().toISOString();
  try {
    const perm = await sprayCanEdit(req, id);
    if (!perm.ok) return res.status(403).json({ error: 'Only the person who drew this area or a supervisor can change it' });
    const { rows } = await pool.query(`
      INSERT INTO spray_applications
        (id, geom, applied_at, pesticide_id, product, epa_reg_number, rate, rate_unit, applicator, target,
         rei_hours, notes, watered_in, method, swath_ft, created_by, updated_at)
      VALUES ($1, ST_Multi(ST_CollectionExtract(ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON($2), 4326)), 3)),
              $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
      ON CONFLICT (id) DO UPDATE SET
        geom = EXCLUDED.geom, applied_at = EXCLUDED.applied_at, pesticide_id = EXCLUDED.pesticide_id,
        product = EXCLUDED.product, epa_reg_number = EXCLUDED.epa_reg_number, rate = EXCLUDED.rate,
        rate_unit = EXCLUDED.rate_unit, applicator = EXCLUDED.applicator, target = EXCLUDED.target,
        rei_hours = EXCLUDED.rei_hours, notes = EXCLUDED.notes, watered_in = EXCLUDED.watered_in,
        method = COALESCE(spray_applications.method, EXCLUDED.method),
        swath_ft = COALESCE(spray_applications.swath_ft, EXCLUDED.swath_ft),
        updated_at = EXCLUDED.updated_at, deleted_at = NULL
      WHERE spray_applications.updated_at <= EXCLUDED.updated_at
      RETURNING id`,
      [id, JSON.stringify(g), new Date(p.applied_at).toISOString(), num(p.pesticide_id),
       String(p.product).trim(), txt(p.epa_reg_number), num(p.rate), txt(p.rate_unit), txt(p.applicator),
       txt(p.target), num(p.rei_hours), txt(p.notes), p.watered_in === true,
       SPRAY_METHODS.has(p.method) ? p.method : null, num(p.swath_ft), req.user.username, updatedAt]);
    // No row back = the server already has a newer edit; the next pull brings it down.
    res.json({ ok: true, applied: rows.length > 0 });
  } catch (err) {
    if (/geojson|geometry|ST_/i.test(err.message)) return res.status(400).json({ error: 'That shape could not be saved' });
    handleErr(res, err);
  }
});

// Supervisors, after rain: mark every live area of a product that needs
// watering in as watered in. "Needs watering in" is pesticides.needs_watering_in
// when set, otherwise the product name looks like Cleantraxx — the same rule
// the Map page uses for its colours and the Watered in checkbox.
app.post('/api/spray-areas/watered-in', requireAuth, requireRole(...SUPERVISOR_ROLES), async (req, res) => {
  try {
    const { rowCount } = await pool.query(`
      UPDATE spray_applications sa SET watered_in = true, updated_at = now()
      WHERE sa.deleted_at IS NULL AND NOT sa.watered_in AND sa.applied_at <= now()
        AND COALESCE(
          (SELECT (to_jsonb(p)->>'needs_watering_in')::boolean FROM pesticides p WHERE p.pesticide_id = sa.pesticide_id),
          sa.product ~* 'clean\\s*-?\\s*traxx')`);
    res.json({ ok: true, updated: rowCount });
  } catch (err) { handleErr(res, err); }
});

app.delete('/api/spray-areas/:id', requireAuth, async (req, res) => {
  const { id } = req.params;
  if (!SPRAY_ID_RE.test(id)) return res.status(400).json({ error: 'Invalid id' });
  try {
    const perm = await sprayCanEdit(req, id);
    if (!perm.exists) return res.status(404).json({ error: 'Not found' });
    if (!perm.ok) return res.status(403).json({ error: 'Only the person who drew this area or a supervisor can delete it' });
    await pool.query('UPDATE spray_applications SET deleted_at = now(), updated_at = now() WHERE id = $1', [id]);
    res.json({ ok: true });
  } catch (err) { handleErr(res, err); }
});

app.get('/api/pest-tasks', requireAuth, async (req, res) => {
  const history = req.query.history === '1';
  try {
    const { rows } = history
      ? await pool.query(
          `SELECT task_id, description, created_by, created_at, done, done_by, done_at
           FROM pest_tasks WHERE done = TRUE
           ORDER BY done_at DESC NULLS LAST LIMIT 200`)
      : await pool.query(
          `SELECT task_id, description, created_by, created_at, done, done_by, done_at
           FROM pest_tasks WHERE done = FALSE
           ORDER BY created_at ASC`);
    res.json(rows);
  } catch (err) {
    handleErr(res, err);
  }
});

// Add a task (any role). Records who created it.
app.post('/api/pest-tasks', requireAuth, async (req, res) => {
  const description = (req.body.description || '').trim();
  if (!description) return res.status(400).json({ error: 'description required' });
  try {
    const { rows } = await pool.query(
      `INSERT INTO pest_tasks (description, created_by) VALUES ($1, $2) RETURNING *`,
      [description, req.user.full_name]);
    res.json(rows[0]);
  } catch (err) {
    handleErr(res, err);
  }
});

// Check off / re-open a task (any role). Records who checked it off.
app.patch('/api/pest-tasks/:id', requireAuth, async (req, res) => {
  const { done } = req.body;
  if (done === undefined) return res.status(400).json({ error: 'done required' });
  try {
    const { rows } = done
      ? await pool.query(
          `UPDATE pest_tasks SET done = TRUE, done_by = $1, done_at = NOW()
           WHERE task_id = $2 RETURNING *`, [req.user.full_name, req.params.id])
      : await pool.query(
          `UPDATE pest_tasks SET done = FALSE, done_by = NULL, done_at = NULL
           WHERE task_id = $1 RETURNING *`, [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    res.json(rows[0]);
  } catch (err) {
    handleErr(res, err);
  }
});

// Monthly totals report
app.get('/api/pesticide-usage/monthly', requireAuth, async (req, res) => {
  const { year, month } = req.query;
  if (!year || !month) return res.status(400).json({ error: 'year and month required' });
  try {
    const { rows } = await pool.query(
      `SELECT p.name AS pesticide_name, p.unit_of_measure,
              SUM(u.quantity) AS total_quantity,
              COUNT(*) AS entry_count
       FROM pesticide_usage u
       JOIN pesticides p ON p.pesticide_id = u.pesticide_id
       WHERE EXTRACT(YEAR  FROM u.used_date) = $1
         AND EXTRACT(MONTH FROM u.used_date) = $2
       GROUP BY p.pesticide_id, p.name, p.unit_of_measure
       ORDER BY p.name`,
      [parseInt(year), parseInt(month)]
    );
    res.json(rows);
  } catch (err) {
    handleErr(res, err);
  }
});

// ── PM Records ────────────────────────────────────────────────────────────────

// Last completed date per PM type (for tile badges)
app.get('/api/pm-records/last-completed', requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT DISTINCT ON (pm_type)
         pm_type, completed_date, completed_time, u.full_name AS completed_by_name
       FROM pm_records p
       LEFT JOIN users u ON u.user_id = p.completed_by
       ORDER BY pm_type, completed_date DESC, completed_time DESC`
    );
    res.json(rows);
  } catch (err) {
    handleErr(res, err);
  }
});

// List records for a PM type
app.get('/api/pm-records', requireAuth, async (req, res) => {
  const { type, building } = req.query;
  if (!type) return res.status(400).json({ error: 'type required' });
  try {
    const params = [type];
    const buildingClause = building ? ` AND LOWER(p.building) = LOWER($2)` : '';
    if (building) params.push(building);
    const { rows } = await pool.query(
      `SELECT p.pm_id, p.pm_type, p.building, p.completed_date, p.completed_time,
              u.full_name AS completed_by_name, p.checklist, p.notes, p.created_at
       FROM pm_records p
       LEFT JOIN users u ON u.user_id = p.completed_by
       WHERE p.pm_type = $1${buildingClause}
       ORDER BY p.completed_date DESC, p.completed_time DESC
       LIMIT 100`,
      params
    );
    res.json(rows);
  } catch (err) {
    handleErr(res, err);
  }
});

// Submit a new PM record (date/time/user auto from server)
app.post('/api/pm-records', requireAuth, async (req, res) => {
  const { pm_type, building, checklist, notes } = req.body;
  if (!pm_type || !checklist) return res.status(400).json({ error: 'pm_type and checklist required' });
  // Wells PM records carry a well and are checked by POST /api/pm-records/wells.
  if (pm_type === 'wells') return res.status(400).json({ error: 'Use /api/pm-records/wells for Wells PM' });
  try {
    const { rows } = await pool.query(
      `INSERT INTO pm_records (pm_type, building, completed_by, checklist, notes)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [pm_type, building || null, req.user.user_id, JSON.stringify(checklist), notes || null]
    );
    res.json(rows[0]);
  } catch (err) {
    handleErr(res, err);
  }
});

// ── Wells PM (Procedure A-45 Well Site Electrical Maintenance) ───────────────
// Semi-annual. The checklist is stored in pm_records.checklist as
//   { operator, items: { step_key: true|false }, megger: { field: number } }
// Megger fields are fixed here; anything else in the request is dropped.
const WELL_PM_MEGGER_KEYS = ['buss_ab', 'buss_bc', 'buss_ca', 'buss_ag', 'buss_bg', 'buss_cg',
                             'motor_ag', 'motor_bg', 'motor_cg', 'temp_f'];

// Operational wells (the Well Readings list) with each one's last Wells PM.
app.get('/api/pm-records/wells', requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT w.well_id, w.common_name, w.state_well_number, w.area,
             w.gps_latitude, w.gps_longitude,
             p.pm_id AS last_pm_id,
             to_char(p.completed_date, 'YYYY-MM-DD') AS last_pm_date,
             (CURRENT_DATE - p.completed_date) AS days_since_pm
      FROM wells w
      LEFT JOIN LATERAL (
        SELECT pm_id, completed_date FROM pm_records
        WHERE pm_type = 'wells' AND well_id = w.well_id
        ORDER BY completed_date DESC, completed_time DESC NULLS LAST, pm_id DESC
        LIMIT 1
      ) p ON true
      WHERE LOWER(w.well_type) LIKE '%operational%'
        AND (LOWER(w.status) NOT IN ('inactive','removed') OR w.status IS NULL)
      ORDER BY w.discharge_pool NULLS LAST, w.common_name
    `);
    res.json(rows);
  } catch (err) {
    handleErr(res, err);
  }
});

// One well's Wells PM history (newest first), plus what the form shows from it:
// the latest megger value and date for each field, and the last hour reading.
app.get('/api/pm-records/wells/:wellId', requireAuth, async (req, res) => {
  const wellId = parseInt(req.params.wellId, 10);
  if (!Number.isInteger(wellId) || wellId < 1) return res.status(400).json({ error: 'Invalid well' });
  try {
    const { rows: records } = await pool.query(`
      SELECT p.pm_id, p.pm_type, p.building, p.well_id,
             to_char(p.completed_date, 'YYYY-MM-DD') AS completed_date,
             to_char(p.completed_time, 'HH24:MI')    AS completed_time,
             u.full_name AS completed_by_name, p.checklist, p.notes, p.closing_meter
      FROM pm_records p
      LEFT JOIN users u ON u.user_id = p.completed_by
      WHERE p.pm_type = 'wells' AND p.well_id = $1
      ORDER BY p.completed_date DESC, p.completed_time DESC NULLS LAST, p.pm_id DESC
      LIMIT 50`, [wellId]);
    const prev_megger = {};
    for (const r of records) {
      const m = r.checklist?.megger || {};
      for (const k of WELL_PM_MEGGER_KEYS) {
        if (prev_megger[k] || m[k] == null || m[k] === '') continue;
        prev_megger[k] = { value: Number(m[k]), date: r.completed_date };
      }
    }
    const { rows: [hr] } = await pool.query(`
      SELECT hour_reading, to_char(reading_date, 'YYYY-MM-DD') AS reading_date
      FROM readings_well WHERE well_id = $1 AND hour_reading IS NOT NULL
      ORDER BY reading_date DESC, reading_time DESC NULLS LAST LIMIT 1`, [wellId]);
    res.json({ records, prev_megger, last_hour_reading: hr || null });
  } catch (err) {
    handleErr(res, err);
  }
});

// Save a Wells PM. Date/time/operator default to now and the signed-in user;
// completed_by is always the signed-in user.
app.post('/api/pm-records/wells', requireAuth, async (req, res) => {
  const b = req.body || {};
  const wellId = parseInt(b.well_id, 10);
  if (!Number.isInteger(wellId) || wellId < 1) return res.status(400).json({ error: 'well_id required' });
  const date = /^\d{4}-\d{2}-\d{2}$/.test(b.completed_date || '') ? b.completed_date : null;
  const time = /^\d{2}:\d{2}(:\d{2})?$/.test(b.completed_time || '') ? b.completed_time : null;
  let meter = null;
  if (b.closing_meter != null && b.closing_meter !== '') {
    meter = Number(b.closing_meter);
    if (!Number.isFinite(meter)) return res.status(400).json({ error: 'Closing meter must be a number' });
  }
  const items = {};
  if (b.items && typeof b.items === 'object' && !Array.isArray(b.items)) {
    for (const [k, v] of Object.entries(b.items).slice(0, 60)) {
      if (/^[a-z0-9_]{1,40}$/.test(k)) items[k] = v === true;
    }
  }
  const megger = {};
  if (b.megger && typeof b.megger === 'object') {
    for (const k of WELL_PM_MEGGER_KEYS) {
      const v = b.megger[k];
      if (v == null || v === '') continue;
      const n = Number(v);
      if (!Number.isFinite(n)) return res.status(400).json({ error: 'Megger readings must be numbers' });
      megger[k] = n;
    }
  }
  const notes = typeof b.notes === 'string' ? b.notes.trim() : '';
  // Something has to be recorded: at least one step checked, or a note.
  if (!Object.values(items).some(Boolean) && !notes) {
    return res.status(400).json({ error: 'Check at least one step or enter a note' });
  }
  const operator = String(b.operator || req.user.initials || req.user.username || '').trim().slice(0, 40);
  try {
    const { rows: [well] } = await pool.query('SELECT common_name FROM wells WHERE well_id = $1', [wellId]);
    if (!well) return res.status(404).json({ error: 'Well not found' });
    const { rows } = await pool.query(
      `INSERT INTO pm_records (pm_type, building, well_id, completed_date, completed_time,
                               completed_by, checklist, notes, closing_meter)
       VALUES ('wells', $1, $2, COALESCE($3::date, CURRENT_DATE), COALESCE($4::time, LOCALTIME(0)),
               $5, $6, $7, $8) RETURNING pm_id, to_char(completed_date, 'YYYY-MM-DD') AS completed_date`,
      [well.common_name, wellId, date, time, req.user.user_id,
       JSON.stringify({ operator, items, megger }), notes || null, meter]);
    res.json(rows[0]);
  } catch (err) {
    handleErr(res, err);
  }
});

// ── Change Password ────────────────────────────────────────────────────────────
app.post('/api/auth/change-password', requireAuth, async (req, res) => {
  const { current_password, new_password } = req.body;
  if (!current_password || !new_password) return res.status(400).json({ error: 'current_password and new_password required' });
  if (new_password.length < 4) return res.status(400).json({ error: 'New password must be at least 4 characters' });
  try {
    const { rows } = await pool.query('SELECT password FROM users WHERE user_id = $1', [req.user.user_id]);
    if (!rows.length) return res.status(404).json({ error: 'User not found' });
    const stored = rows[0].password;
    let valid = false;
    if (stored && stored.startsWith('$2')) {
      valid = await bcrypt.compare(current_password, stored);
    } else {
      valid = stored === current_password;
    }
    if (!valid) return res.status(401).json({ error: 'Current password is incorrect' });
    const hashed = await bcrypt.hash(new_password, 10);
    await pool.query('UPDATE users SET password = $1 WHERE user_id = $2', [hashed, req.user.user_id]);
    clearLoginFailures(req.user.username);
    res.json({ ok: true });
  } catch (err) {
    handleErr(res, err);
  }
});

// ── Today's Readings ───────────────────────────────────────────────────────────
app.get('/api/readings/today', requireAuth, async (req, res) => {
  const username = req.user.username;
  try {
    const { rows } = await pool.query(`
      SELECT type, id, name, reading_time, summary FROM (
        SELECT 'well' AS type, reading_id::text AS id, common_name AS name, reading_time,
          CONCAT_WS(' / ',
            CASE WHEN hour_reading IS NOT NULL THEN 'Hrs: '||hour_reading END,
            CASE WHEN flow_cfs IS NOT NULL THEN 'Flow: '||flow_cfs||' cfs' END,
            CASE WHEN totalizer IS NOT NULL THEN 'Total: '||totalizer END
          ) AS summary
        FROM readings_well
        WHERE reading_date = CURRENT_DATE AND entered_by = $1

        UNION ALL

        SELECT 'kf', kf_reading_id::text, common_name, reading_time,
          'DTW: '||dtw_reading
        FROM readings_kf_monthly
        WHERE reading_date = CURRENT_DATE AND operator = $1

        UNION ALL

        SELECT 'pump', rph.reading_id::text,
          COALESCE(s.site_name,'Plant')||' — Pump '||pp.pump_letter,
          rph.reading_time, 'Hrs: '||rph.hour_reading
        FROM readings_pump_hours rph
        JOIN pump_positions pp ON pp.position_id = rph.position_id
        LEFT JOIN sites s ON s.site_id = pp.site_id
        WHERE rph.reading_date = CURRENT_DATE AND rph.entered_by = $1

        UNION ALL

        SELECT 'compressor', rch.reading_id::text,
          COALESCE(ac.manufacturer,'Air Compressor'),
          rch.reading_time, 'Hrs: '||rch.hour_reading
        FROM readings_compressor_hours rch
        JOIN air_compressors ac ON ac.compressor_id = rch.compressor_id
        WHERE rch.reading_date = CURRENT_DATE AND rch.entered_by = $1

        UNION ALL

        SELECT 'pge', rpm.reading_id::text,
          COALESCE(pm.meter_name,'PG&E Meter'),
          rpm.reading_time, 'kWh: '||rpm.kwh_reading
        FROM readings_pge_meters rpm
        JOIN pge_meters pm ON pm.pge_meter_id = rpm.pge_meter_id
        WHERE rpm.reading_date = CURRENT_DATE AND rpm.entered_by = $1

        UNION ALL

        SELECT 'monitor', rmon.reading_id::text,
          COALESCE(pmon.manufacturer,'Power Monitor'),
          rmon.reading_time, 'kWh: '||rmon.kwh_reading
        FROM readings_power_monitors rmon
        JOIN power_monitors pmon ON pmon.monitor_id = rmon.monitor_id
        WHERE rmon.reading_date = CURRENT_DATE AND rmon.entered_by = $1

        UNION ALL

        SELECT 'vehicle', rvm.reading_id::text,
          v.vehicle_number||' '||COALESCE(v.make,'')||' '||COALESCE(v.model,''),
          rvm.reading_time,
          CONCAT_WS(' / ',
            CASE WHEN rvm.odometer_miles IS NOT NULL THEN 'Odo: '||to_char(rvm.odometer_miles,'FM999,999') END,
            CASE WHEN rvm.engine_hours IS NOT NULL THEN 'Hrs: '||rvm.engine_hours END
          )
        FROM readings_vehicle_monthly rvm
        JOIN vehicles v ON v.vehicle_id = rvm.vehicle_id
        WHERE rvm.reading_date = CURRENT_DATE AND rvm.entered_by = $1
      ) t
      ORDER BY reading_time DESC NULLS LAST
    `, [username]);
    res.json(rows);
  } catch (err) {
    handleErr(res, err);
  }
});

// ── Bug Reports ───────────────────────────────────────────────────────────────
app.post('/api/bug-reports', requireAuth, async (req, res) => {
  const { screen_area, severity, is_repeatable, description, app_version } = req.body;
  if (!description || !description.trim()) return res.status(400).json({ error: 'Description is required' });
  try {
    const { rows } = await pool.query(
      `INSERT INTO bug_reports (submitted_by, screen_area, severity, is_repeatable, description, app_version)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING report_id`,
      [req.user.username, screen_area || null, severity || 'minor',
       is_repeatable ?? false, description.trim(), app_version || null]
    );
    res.json({ ok: true, report_id: rows[0].report_id });
  } catch (err) { handleErr(res, err); }
});

app.get('/api/bug-reports', requireAuth, requireRole(...SUPERVISOR_ROLES), async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT report_id, submitted_by, submitted_at, screen_area, severity,
              is_repeatable, description, app_version, resolved, resolved_by, resolved_at
       FROM bug_reports ORDER BY resolved ASC, submitted_at DESC`
    );
    res.json(rows);
  } catch (err) { handleErr(res, err); }
});

app.put('/api/bug-reports/:id/resolve', requireAuth, requireRole(...SUPERVISOR_ROLES), async (req, res) => {
  const { resolved } = req.body;
  try {
    await pool.query(
      `UPDATE bug_reports SET resolved=$1, resolved_by=$2, resolved_at=$3 WHERE report_id=$4`,
      [resolved, resolved ? req.user.username : null, resolved ? new Date() : null, parseInt(req.params.id)]
    );
    res.json({ ok: true });
  } catch (err) { handleErr(res, err); }
});

// ── User Management ───────────────────────────────────────────────────────────
app.get('/api/users', requireAuth, requireRole(...SUPERVISOR_ROLES), async (req, res) => {
  try {
    const { rows } = await pool.query(
      'SELECT user_id, username, full_name, role, initials, email, is_active FROM users ORDER BY full_name'
    );
    res.json(rows);
  } catch (err) {
    handleErr(res, err);
  }
});

app.post('/api/users', requireAuth, requireRole('admin'), async (req, res) => {
  const { username, full_name, role, initials, email, password } = req.body;
  if (!username || !password || !role) {
    return res.status(400).json({ error: 'username, password, and role are required' });
  }
  try {
    const hashed = await bcrypt.hash(password, 10);
    const { rows } = await pool.query(
      `INSERT INTO users (username, full_name, role, initials, email, password, is_active)
       VALUES (LOWER($1), $2, $3, $4, $5, $6, true) RETURNING user_id`,
      [username, full_name || null, role, initials || null, email || null, hashed]
    );
    res.json({ ok: true, user_id: rows[0].user_id });
  } catch (err) {
    if (err.code === '23505') return res.status(400).json({ error: 'Username already exists' });
    handleErr(res, err);
  }
});

app.put('/api/users/:id', requireAuth, async (req, res) => {
  const targetId = parseInt(req.params.id);
  const { full_name, role, initials, email, is_active } = req.body;

  // Role / active changes: admin only
  if ((role !== undefined || is_active !== undefined) && req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Only admins can change role or active status' });
  }
  // Non-supervisor roles can only edit themselves
  if (!SUPERVISOR_ROLES.includes(req.user.role) && req.user.user_id !== targetId) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  try {
    await pool.query(
      `UPDATE users SET
         full_name  = COALESCE($1, full_name),
         role       = COALESCE($2, role),
         initials   = COALESCE($3, initials),
         email      = COALESCE($4, email),
         is_active  = COALESCE($5, is_active)
       WHERE user_id = $6`,
      [full_name ?? null, role ?? null, initials ?? null, email ?? null, is_active ?? null, targetId]
    );
    res.json({ ok: true });
  } catch (err) {
    handleErr(res, err);
  }
});

app.put('/api/users/:id/password', requireAuth, async (req, res) => {
  const targetId = parseInt(req.params.id);
  const { password } = req.body;
  if (!password) return res.status(400).json({ error: 'password required' });

  if (req.user.role !== 'admin' && req.user.user_id !== targetId) {
    return res.status(403).json({ error: 'Forbidden' });
  }
  try {
    const hashed = await bcrypt.hash(password, 10);
    const { rows } = await pool.query(
      'UPDATE users SET password = $1 WHERE user_id = $2 RETURNING username', [hashed, targetId]);
    // Password reset instantly clears any login lockout for this user (S-2)
    if (rows[0]) clearLoginFailures(rows[0].username);
    res.json({ ok: true });
  } catch (err) {
    handleErr(res, err);
  }
});

// ── Charge Codes ──────────────────────────────────────────────────────────────
// Reference codes + description; any authed user can view. Writes are supervisor+.
app.get('/api/charge-codes', requireAuth, async (req, res) => {
  const includeInactive = req.query.include_inactive === 'true';
  try {
    const { rows } = await pool.query(`
      SELECT code_id, code, description, status
      FROM charge_codes
      WHERE $1 OR status = 'active'
      ORDER BY code
    `, [includeInactive]);
    res.json(rows);
  } catch (err) { handleErr(res, err); }
});

app.post('/api/charge-codes', requireAuth, requireRole(...SUPERVISOR_ROLES), async (req, res) => {
  const code = String(req.body.code || '').trim();
  const description = String(req.body.description || '').trim();
  if (!code) return res.status(400).json({ error: 'code is required' });
  try {
    const { rows } = await pool.query(
      `INSERT INTO charge_codes (code, description, created_by) VALUES ($1,$2,$3) RETURNING code_id`,
      [code, description || null, req.user.username]);
    res.json({ ok: true, code_id: rows[0].code_id });
  } catch (err) {
    if (err.code === '23505') return res.status(400).json({ error: 'That charge code already exists' });
    handleErr(res, err);
  }
});

app.patch('/api/charge-codes/:id', requireAuth, requireRole(...SUPERVISOR_ROLES), async (req, res) => {
  const { id } = req.params;
  const { code, description, status } = req.body;
  try {
    await pool.query(`
      UPDATE charge_codes SET
        code        = COALESCE($1, code),
        description = COALESCE($2, description),
        status      = COALESCE($3, status),
        updated_at  = NOW()
      WHERE code_id = $4
    `, [code != null ? String(code).trim() : null, description ?? null, status || null, id]);
    res.json({ ok: true });
  } catch (err) {
    if (err.code === '23505') return res.status(400).json({ error: 'That charge code already exists' });
    handleErr(res, err);
  }
});

app.delete('/api/charge-codes/:id', requireAuth, requireRole(...SUPERVISOR_ROLES), async (req, res) => {
  try {
    await pool.query(`DELETE FROM charge_codes WHERE code_id = $1`, [req.params.id]);
    res.json({ ok: true });
  } catch (err) { handleErr(res, err); }
});

// Split tools (breakdowns). components = [{ code, percent }], percents total 100.
function validateSplitComponents(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return { error: 'At least one component is required' };
  const components = [];
  let sum = 0;
  for (const c of raw) {
    const code = String(c?.code || '').trim();
    const percent = Number(c?.percent);
    if (!code) return { error: 'Each component needs a code' };
    if (!isFinite(percent) || percent <= 0) return { error: 'Each component needs a positive percent' };
    components.push({ code, percent });
    sum += percent;
  }
  if (Math.abs(sum - 100) > 0.01) return { error: `Percentages must total 100% (currently ${sum}%)` };
  return { components };
}

app.get('/api/charge-code-splits', requireAuth, async (req, res) => {
  const includeInactive = req.query.include_inactive === 'true';
  try {
    const { rows } = await pool.query(`
      SELECT split_id, name, components, status
      FROM charge_code_splits
      WHERE $1 OR status = 'active'
      ORDER BY name
    `, [includeInactive]);
    res.json(rows);
  } catch (err) { handleErr(res, err); }
});

app.post('/api/charge-code-splits', requireAuth, requireRole(...SUPERVISOR_ROLES), async (req, res) => {
  const name = String(req.body.name || '').trim();
  if (!name) return res.status(400).json({ error: 'name is required' });
  const v = validateSplitComponents(req.body.components);
  if (v.error) return res.status(400).json({ error: v.error });
  try {
    const { rows } = await pool.query(
      `INSERT INTO charge_code_splits (name, components, created_by) VALUES ($1,$2::jsonb,$3) RETURNING split_id`,
      [name, JSON.stringify(v.components), req.user.username]);
    res.json({ ok: true, split_id: rows[0].split_id });
  } catch (err) { handleErr(res, err); }
});

app.patch('/api/charge-code-splits/:id', requireAuth, requireRole(...SUPERVISOR_ROLES), async (req, res) => {
  const { id } = req.params;
  const { name, components, status } = req.body;
  let componentsJson = null;
  if (components !== undefined) {
    const v = validateSplitComponents(components);
    if (v.error) return res.status(400).json({ error: v.error });
    componentsJson = JSON.stringify(v.components);
  }
  try {
    await pool.query(`
      UPDATE charge_code_splits SET
        name       = COALESCE($1, name),
        components = COALESCE($2::jsonb, components),
        status     = COALESCE($3, status),
        updated_at = NOW()
      WHERE split_id = $4
    `, [name != null ? String(name).trim() : null, componentsJson, status || null, id]);
    res.json({ ok: true });
  } catch (err) { handleErr(res, err); }
});

app.delete('/api/charge-code-splits/:id', requireAuth, requireRole(...SUPERVISOR_ROLES), async (req, res) => {
  try {
    await pool.query(`DELETE FROM charge_code_splits WHERE split_id = $1`, [req.params.id]);
    res.json({ ok: true });
  } catch (err) { handleErr(res, err); }
});

// ── KF By-Set Dashboard ───────────────────────────────────────────────────────
app.get('/api/dashboard/kf-by-set', requireAuth, async (req, res) => {
  try {
    const settingsRes = await pool.query(
      `SELECT key, value FROM app_settings WHERE key IN ('kf_widget_start','kf_widget_end')`
    ).catch(() => ({ rows: [] }));
    const m = Object.fromEntries(settingsRes.rows.map(r => [r.key, r.value]));
    const now = new Date();
    const pad = n => String(n).padStart(2, '0');
    const defaultStart = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-01`;
    const lastDay = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
    const defaultEnd = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(lastDay)}`;
    const kfStart = m['kf_widget_start'] || defaultStart;
    const kfEnd   = m['kf_widget_end']   || defaultEnd;

    const { rows } = await pool.query(`
      SELECT
        ws.set_name,
        COUNT(DISTINCT w.well_id)::int                                          AS total_wells,
        COUNT(DISTINCT CASE WHEN r.well_id IS NOT NULL THEN r.well_id END)::int AS wells_read
      FROM well_sets ws
      JOIN wells w ON w.kf_set_id = ws.set_id
        AND (LOWER(w.status) != 'inactive' OR w.status IS NULL)
      LEFT JOIN readings_kf_monthly r
        ON r.well_id = w.well_id
        AND r.reading_date BETWEEN $1 AND $2
      GROUP BY ws.set_id, ws.set_name
      ORDER BY ws.set_name
    `, [kfStart, kfEnd]);

    res.json({ sets: rows, kf_start: kfStart, kf_end: kfEnd });
  } catch (err) {
    handleErr(res, err);
  }
});

// ── GPS Selector Access Setting ───────────────────────────────────────────────
app.get('/api/settings/gps-selector', requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(`SELECT value FROM app_settings WHERE key = 'gps_selector_public'`);
    res.json({ public: rows[0]?.value === 'true' });
  } catch (err) { handleErr(res, err); }
});

app.put('/api/settings/gps-selector', requireAuth, requireRole('admin'), async (req, res) => {
  const val = req.body.public ? 'true' : 'false';
  try {
    await pool.query(
      `INSERT INTO app_settings (key, value, updated_at) VALUES ('gps_selector_public', $1, NOW())
       ON CONFLICT (key) DO UPDATE SET value=$1, updated_at=NOW()`, [val]);
    res.json({ ok: true });
  } catch (err) { handleErr(res, err); }
});

// ── Running Wells Settings ────────────────────────────────────────────────────
app.get('/api/settings/running-wells', requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(`SELECT value FROM app_settings WHERE key = 'running_wells'`);
    const raw         = rows.length ? JSON.parse(rows[0].value) : {};
    const ids         = Array.isArray(raw) ? raw : (raw.well_ids    || []);
    const pool_extras = Array.isArray(raw) ? {} : (raw.pool_extras  || {});
    res.json({ well_ids: ids, pool_extras });
  } catch (err) {
    handleErr(res, err);
  }
});

app.put('/api/settings/running-wells', requireAuth, requireRole(...SUPERVISOR_ROLES), async (req, res) => {
  const { well_ids, pool_extras } = req.body;
  if (!Array.isArray(well_ids)) return res.status(400).json({ error: 'well_ids must be an array' });
  try {
    await pool.query(
      `INSERT INTO app_settings (key, value, updated_at) VALUES ('running_wells', $1, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [JSON.stringify({ well_ids, pool_extras: pool_extras || {} })]
    );
    res.json({ ok: true });
  } catch (err) {
    handleErr(res, err);
  }
});

// ── Time Off Settings ─────────────────────────────────────────────────────────
// Who HR → Time Off Request emails go to: supervisor/admin user ids kept in
// app_settings 'time_off_recipients'. Supervisor level picks them in Settings;
// every user can read the resolved addresses, since the request form needs them.
const TIME_OFF_KEY   = 'time_off_recipients';
const TIME_OFF_ROLES = ['supervisor', 'admin'];

async function timeOffSelectedIds() {
  const { rows } = await pool.query('SELECT value FROM app_settings WHERE key = $1', [TIME_OFF_KEY]);
  try {
    const ids = rows.length ? JSON.parse(rows[0].value) : [];
    return Array.isArray(ids) ? ids.map(Number).filter(Number.isInteger) : [];
  } catch { return []; }
}

app.get('/api/settings/time-off', requireAuth, requireRole(...SUPERVISOR_ROLES), async (req, res) => {
  try {
    const selected = new Set(await timeOffSelectedIds());
    const { rows } = await pool.query(
      `SELECT user_id, username, full_name, role, email FROM users
       WHERE role = ANY($1) AND is_active IS NOT FALSE
       ORDER BY COALESCE(full_name, username)`, [TIME_OFF_ROLES]);
    res.json({ people: rows.map(u => ({ ...u, selected: selected.has(u.user_id) })) });
  } catch (err) { handleErr(res, err); }
});

app.put('/api/settings/time-off', requireAuth, requireRole(...SUPERVISOR_ROLES), async (req, res) => {
  const { user_ids } = req.body;
  if (!Array.isArray(user_ids)) return res.status(400).json({ error: 'user_ids must be an array' });
  const ids = [...new Set(user_ids.map(Number))];
  if (!ids.every(Number.isInteger)) return res.status(400).json({ error: 'user_ids must be numbers' });
  try {
    // Only active supervisors/admins can be picked
    const { rows } = await pool.query(
      `SELECT user_id FROM users WHERE user_id = ANY($1) AND role = ANY($2) AND is_active IS NOT FALSE`,
      [ids, TIME_OFF_ROLES]);
    if (rows.length !== ids.length) return res.status(400).json({ error: 'Only active supervisors and admins can be picked' });
    await pool.query(
      `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [TIME_OFF_KEY, JSON.stringify(ids)]);
    res.json({ ok: true });
  } catch (err) { handleErr(res, err); }
});

// Addresses for the request email: picked people who are still active
// supervisors/admins and have an email on their user record.
app.get('/api/time-off/recipients', requireAuth, async (req, res) => {
  try {
    const ids = await timeOffSelectedIds();
    const { rows } = await pool.query(
      `SELECT email FROM users
       WHERE user_id = ANY($1) AND role = ANY($2) AND is_active IS NOT FALSE AND COALESCE(email, '') <> ''
       ORDER BY COALESCE(full_name, username)`, [ids, TIME_OFF_ROLES]);
    res.json({ emails: rows.map(r => r.email.trim()) });
  } catch (err) { handleErr(res, err); }
});

// ── Water Orders ─────────────────────────────────────────────────────────────
// Line definitions live here, not in the database, so labels and ordering can
// change without a data migration and a request can never introduce a line.
// line_key is the stable identity; label is display only.
// `pool` is the canal reach the line enters or leaves. It drives the Estimated
// Pumping Plant Operations block: a plant carries everything taken out of the
// pools below it, less everything added into those pools. Transcribed from the
// CVC Water Order formulas workbook.
const WATER_ORDER_INFLOW = [
  { key: 'ca_aqueduct',            label: 'CA Aqueduct',              pool: 1 },
  // Split across pools 1-6 by the wells' discharge_pool — see waterOrderWells().
  { key: 'wells_total_recovery',   label: 'Wells (Total Recovery)', computed: 'running_wells' },
  { key: 'kwb_river_pipeline',     label: 'KWB River Pipeline',       pool: 3 },
  { key: 'pioneer_inlet',          label: 'Pioneer Inlet',            pool: 5 },
  { key: 'arvin_edison_intertie',  label: 'Arvin-Edison Intertie',    pool: 6 },
  { key: 'cvc_friant_kern_intertie', label: 'CVC/Friant-Kern Intertie', pool: 6 },
  { key: 'nkto_reverse_flow',      label: 'NKTO Reverse Flow',        pool: 7 },
];

const WATER_ORDER_OUTFLOW = [
  // Pool 1 sits above PP 1, so nothing here is pumped.
  { key: 'ca_aqueduct_reverse',    label: 'CA Aqueduct - Reverse',    pool: 1 },
  // Refill stays in the canal rather than being delivered, so it is the one
  // outflow line the workbook leaves out of Total Outflow.
  { key: 'refill',                 label: 'Refill',                   pool: 1, excludeFromTotal: true },
  { key: 'n2_siphon',              label: 'N-2 Siphon',               pool: 2 },
  { key: 'rrb_turnout_1',          label: 'Rosedale-Rio Bravo Turnout No. 1',  pool: 3 },
  { key: 'rrb_turnout_1b',         label: 'Rosedale-Rio Bravo Turnout No. 1B', pool: 3 },
  { key: 'strand_siphons',         label: 'Strand Siphons',           pool: 3 },
  { key: 'north_strand_turnout',   label: 'North Strand Turnout',     pool: 3 },
  { key: 'south_strand_turnout',   label: 'South Strand Turnout',     pool: 3 },
  { key: 'kwb_turnout_p11',        label: 'KWB Turnout (P11)',        pool: 3 },
  { key: 'rrb_central_intake',     label: 'RRB Central Intake',       pool: 3 },
  { key: 'kwb_river_pipeline_out', label: 'KWB River Pipeline',       pool: 3 },
  { key: 'nord_turnout',           label: 'Nord Turnout',             pool: 4 },
  { key: 'grimmway_temp_pumps',    label: 'Grimmway Temporary Pumps', pool: 4 },
  { key: 'section_4',              label: 'Section 4',                pool: 4 },
  { key: 'river_turnout_1',        label: 'River Turnout No. 1',      pool: 5 },
  { key: 'rrb_turnout_2',          label: 'Rosedale-Rio Bravo Turnout No. 2',  pool: 6 },
  { key: 'river_turnout_2',        label: 'River Turnout No. 2',      pool: 6 },
  // Pool 7 is fed by two plants: the 6B branch carries its own two lines, PP 6A
  // carries the rest plus everything PP 7 lifts.
  { key: 'arvin_edison_turnouts',  label: 'Arvin-Edison Turnouts',    pool: 7, branch: '6A' },
  { key: 'pp6b_arvin_edison',      label: 'Pumping Plant No. 6B - Arvin Edison', pool: 7, branch: '6B' },
  { key: 'pp6b_friant_kern',       label: 'Pumping Plant No. 6B - Friant-Kern',  pool: 7, branch: '6B' },
  { key: 'north_kern_calloway',    label: 'North Kern Calloway Canal Turnout', pool: 7, branch: '6A' },
  { key: 'big_bertha_siphon',      label: 'Big Bertha Siphon',        pool: 7, branch: '6A' },
  { key: 'river_turnout_3_truxtun', label: 'River Turnout No. 3 to Truxtun Lake', pool: 7, branch: '6A' },
  { key: 'river_turnout_3',        label: 'River Turnout No. 3',      pool: 7, branch: '6A' },
  { key: 'river_turnout_3_pond',   label: 'River Turnout No. 3 to Pond', pool: 7, branch: '6A' },
  { key: 'river_turnout_4',        label: 'River Turnout No. 4',      pool: 8 },
  { key: 'calloway_canal_turnout', label: 'Calloway Canal Turnout',   pool: 8 },
  { key: 'id4_treatment_plant',    label: 'ID4 Treatment Plant',      pool: 8 },
  { key: 'cawelo_pump_station_a',  label: 'Cawelo Pump Station "A"',  pool: 8 },
  { key: 'cvc_losses',             label: 'CVC Losses',               pool: 8 },
];

const WATER_ORDER_SECTIONS = {
  inflow:  WATER_ORDER_INFLOW,
  outflow: WATER_ORDER_OUTFLOW,
};
// Null-prototype lookups so a section/key of "constructor" misses instead of
// resolving up the prototype chain.
const WATER_ORDER_KEYS = Object.assign(Object.create(null), {
  inflow:  new Set(WATER_ORDER_INFLOW.map(l => l.key)),
  outflow: new Set(WATER_ORDER_OUTFLOW.map(l => l.key)),
});

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// Date.parse is not enough on its own: it rolls overflow days over rather than
// failing, so "2026-02-30" parses fine and then Postgres rejects it with a 500.
// Round-trip the components instead.
function isValidIsoDate(str) {
  if (!ISO_DATE_RE.test(str)) return false;
  const [y, m, d] = str.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

// Wells (Total Recovery): the CVC well inflow already computed for the Running
// Wells widget — running wells in Pools 1-6 that are on, plus the pool extras.
// It is always "as of now", so a future-dated order shows the current recovery
// rather than a forecast.
// Wells (Total Recovery), broken down by the pool each well discharges into.
// Same rule the Running Wells widget uses — wells that are on, plus the per-pool
// extras — but kept per pool so each plant can be credited with the recovery
// that lands in the reach it fills. Returns { byPool: {1..6}, total }.
async function waterOrderWells() {
  const byPool = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0 };
  try {
    const st = await pool.query(`SELECT value FROM app_settings WHERE key = 'running_wells'`);
    const raw = st.rows.length ? JSON.parse(st.rows[0].value) : {};
    const ids = Array.isArray(raw) ? raw : (raw.well_ids || []);
    const pool_extras = Array.isArray(raw) ? {} : (raw.pool_extras || {});

    for (const [name, v] of Object.entries(pool_extras)) {
      const m = /^Pool\s*([1-6])$/i.exec(name);
      if (m) byPool[+m[1]] += parseFloat(v) || 0;
    }

    if (ids.length) {
      const { rows } = await pool.query(
        `WITH today_rdg AS (
           SELECT DISTINCT ON (well_id) well_id, on_off, flow_cfs
           FROM readings_well WHERE reading_date = CURRENT_DATE
           ORDER BY well_id, reading_time DESC NULLS LAST
         ),
         latest_flow AS (
           SELECT DISTINCT ON (well_id) well_id, flow_cfs
           FROM readings_well WHERE flow_cfs IS NOT NULL AND flow_cfs > 0
           ORDER BY well_id, reading_date DESC, reading_time DESC NULLS LAST
         )
         SELECT (regexp_match(w.discharge_pool, '^Pool[[:space:]]*([1-6])$', 'i'))[1] AS pool_no,
                tr.on_off, tr.flow_cfs, lf.flow_cfs AS fallback_flow_cfs
         FROM wells w
         JOIN (SELECT unnest($1::int[]) AS wid) r ON r.wid = w.well_id
         LEFT JOIN today_rdg tr ON tr.well_id = w.well_id
         LEFT JOIN latest_flow lf ON lf.well_id = w.well_id
         WHERE w.discharge_pool ~* '^Pool[[:space:]]*[1-6]$'`,
        [ids]
      );
      for (const r of rows) {
        if (!r.on_off) continue;
        const n = parseInt(r.pool_no, 10);
        if (byPool[n] === undefined) continue;
        byPool[n] += parseFloat(r.flow_cfs ?? r.fallback_flow_cfs) || 0;
      }
    }
  } catch { /* widget must still render if Running Wells isn't configured */ }

  const round = v => Number(v.toFixed(2));
  for (const k of Object.keys(byPool)) byPool[k] = round(byPool[k]);
  return { byPool, total: round(Object.values(byPool).reduce((a, b) => a + b, 0)) };
}

// Estimated Pumping Plant Operations.
//
// A plant lifts from its own pool into the next one, so it must carry everything
// taken out of every pool below it, less everything added into those pools:
//
//   PP n = Σ(outflows from pools > n) − Σ(inflows into pools > n)
//
// Pool 7 is the exception: two plants feed it. PP 6B carries only its own two
// lines; PP 6A carries the rest of pool 7 plus whatever PP 7 lifts, less the
// pool 7 inflow. Verified equivalent to the workbook formulas across 400
// randomised trials.
const WATER_ORDER_PLANTS = [
  { key: 'pp1',  label: 'Pumping Plant No. 1',  below: 1 },
  { key: 'pp2',  label: 'Pumping Plant No. 2',  below: 2 },
  { key: 'pp3',  label: 'Pumping Plant No. 3',  below: 3 },
  { key: 'pp4',  label: 'Pumping Plant No. 4',  below: 4 },
  { key: 'pp5',  label: 'Pumping Plant No. 5',  below: 5 },
  { key: 'pp6a', label: 'Pumping Plant No. 6',  branch: '6A' },
  { key: 'pp6b', label: 'Pumping Plant No. 6B', branch: '6B' },
  { key: 'pp7',  label: 'Pumping Plant No. 7',  below: 7 },
];

function waterOrderPlants(inflow, outflow, wellsByPool) {
  const num = v => Number(v) || 0;
  const inAt  = p => WATER_ORDER_INFLOW.reduce((t, def, i) =>
    t + (def.pool === p ? num(inflow[i].cfs) : 0), 0) + num(wellsByPool[p]);
  const outAt = p => WATER_ORDER_OUTFLOW.reduce((t, def, i) =>
    t + (def.pool === p ? num(outflow[i].cfs) : 0), 0);
  const branchAt = b => WATER_ORDER_OUTFLOW.reduce((t, def, i) =>
    t + (def.pool === 7 && def.branch === b ? num(outflow[i].cfs) : 0), 0);

  const POOLS = [1, 2, 3, 4, 5, 6, 7, 8];
  const sumBelow = (fn, n) => POOLS.filter(p => p > n).reduce((t, p) => t + fn(p), 0);
  const round = v => Number(v.toFixed(2));

  const pp7  = round(sumBelow(outAt, 7) - sumBelow(inAt, 7));
  const pp6b = round(branchAt('6B'));
  const pp6a = round(pp7 + branchAt('6A') - inAt(7));

  return WATER_ORDER_PLANTS.map(p => ({
    key: p.key,
    label: p.label,
    cfs: p.key === 'pp7'  ? pp7
       : p.key === 'pp6b' ? pp6b
       : p.key === 'pp6a' ? pp6a
       : round(sumBelow(outAt, p.below) - sumBelow(inAt, p.below)),
  }));
}

// Assemble one date's order: every defined line, with saved values where they
// exist, plus computed totals. Any authenticated user may read it (the
// dashboard widget needs it); only supervisors may write.
async function buildWaterOrder(dateStr) {
  const { rows: orderRows } = await pool.query(
    'SELECT order_id, order_date, entered_by, updated_at FROM water_orders WHERE order_date = $1',
    [dateStr]
  );
  const order = orderRows[0] || null;

  let saved = new Map();
  if (order) {
    const { rows } = await pool.query(
      'SELECT section, line_key, cfs, time_of_change, comments FROM water_order_lines WHERE order_id = $1',
      [order.order_id]
    );
    saved = new Map(rows.map(r => [`${r.section}|${r.line_key}`, r]));
  }

  const wells = await waterOrderWells();
  const wellsCfs = wells.total;

  const build = (section, defs) => defs.map(def => {
    const row = saved.get(`${section}|${def.key}`);
    const computed = def.computed === 'running_wells';
    return {
      key:   def.key,
      label: def.label,
      pool:  def.pool ?? null,
      computed: computed ? def.computed : null,
      cfs: computed ? wellsCfs : (row && row.cfs != null ? Number(row.cfs) : null),
      time_of_change: computed ? null : (row?.time_of_change ?? null),
      comments:       computed ? null : (row?.comments ?? null),
    };
  });

  const inflow  = build('inflow',  WATER_ORDER_INFLOW);
  const outflow = build('outflow', WATER_ORDER_OUTFLOW);

  // What changed since the last order. The baseline is the most recent EARLIER
  // order that actually has lines, not literally yesterday: orders aren't always
  // entered daily, and comparing a Monday against a missing Sunday would flag
  // every turnout as changed. Both sections, inflow first as on the sheet; the
  // Wells line is left out because it is live from Running Wells, not ordered,
  // and today's live figure can't be fairly compared with a past order's.
  const { rows: prevRows } = await pool.query(
    `SELECT o.order_id, to_char(o.order_date, 'YYYY-MM-DD') AS order_date
     FROM water_orders o
     WHERE o.order_date < $1
       AND EXISTS (SELECT 1 FROM water_order_lines l WHERE l.order_id = o.order_id)
     ORDER BY o.order_date DESC
     LIMIT 1`,
    [dateStr]
  );
  const prev = prevRows[0] || null;
  // The next order forward, for the detail view's day arrows. Both arrows step
  // between days that actually have lines, so they never land on a blank sheet
  // left behind by a save with nothing filled in.
  const { rows: nextRows } = await pool.query(
    `SELECT to_char(o.order_date, 'YYYY-MM-DD') AS order_date
     FROM water_orders o
     WHERE o.order_date > $1
       AND EXISTS (SELECT 1 FROM water_order_lines l WHERE l.order_id = o.order_id)
     ORDER BY o.order_date ASC
     LIMIT 1`,
    [dateStr]
  );
  let prevByKey = new Map();
  if (prev) {
    const { rows } = await pool.query(
      'SELECT section, line_key, cfs FROM water_order_lines WHERE order_id = $1',
      [prev.order_id]
    );
    prevByKey = new Map(rows.map(r => [`${r.section}|${r.line_key}`, r.cfs == null ? null : Number(r.cfs)]));
  }
  // A blank line means nothing ordered, so it compares as zero — going 50 -> blank
  // is a real -50. Two blanks are not a change.
  // A save with nothing filled in leaves an order row with no lines. Reading
  // that as every turnout dropping to zero would be noise, so it counts as
  // nothing entered rather than as 30 changes.
  const hasLines = saved.size > 0;
  const changesIn = (section, lines) => lines.reduce((acc, l) => {
    if (l.computed) return acc;
    const now  = l.cfs == null ? null : Number(l.cfs);
    const k    = `${section}|${l.key}`;
    const was  = prevByKey.has(k) ? prevByKey.get(k) : null;
    if (now == null && was == null) return acc;
    const delta = Number(((now || 0) - (was || 0)).toFixed(2));
    if (delta !== 0) acc.push({ section, key: l.key, label: l.label, cfs: now, prev_cfs: was, delta });
    return acc;
  }, []);
  const changes = (!prev || !hasLines) ? []
    : [...changesIn('inflow', inflow), ...changesIn('outflow', outflow)];
  const sum = lines => Number(lines.reduce((t, l) => t + (Number(l.cfs) || 0), 0).toFixed(2));
  const total_inflow  = sum(inflow);
  // Refill is carried on the sheet but stays in the canal, so it is excluded
  // from Total Outflow — matching the formulas workbook.
  const total_outflow = sum(outflow.filter((l, i) => !WATER_ORDER_OUTFLOW[i].excludeFromTotal));
  const plants = waterOrderPlants(inflow, outflow, wells.byPool);

  // DWR Order is the CA Aqueduct inflow; when that is zero (or unset) and water
  // is going back to the aqueduct instead, report the CA Aqueduct - Reverse
  // figure and flag it so the widget can label the direction.
  const aqueductIn  = Number(inflow.find(l => l.key === 'ca_aqueduct')?.cfs) || 0;
  const aqueductOut = Number(outflow.find(l => l.key === 'ca_aqueduct_reverse')?.cfs) || 0;
  const dwr_reverse = aqueductIn === 0 && aqueductOut > 0;

  return {
    order_date: dateStr,
    exists: !!order,
    has_lines: hasLines,
    entered_by: order?.entered_by || null,
    updated_at: order?.updated_at || null,
    inflow, outflow, plants,
    changes,
    // Same lookup, two jobs: the baseline the changes are measured against, and
    // where the back arrow goes.
    compare_date: prev?.order_date || null,
    prev_date: prev?.order_date || null,
    next_date: nextRows[0]?.order_date || null,
    wells_cfs: wellsCfs,
    wells_by_pool: wells.byPool,
    total_inflow, total_outflow,
    dwr_order: dwr_reverse ? aqueductOut : aqueductIn,
    dwr_reverse,
  };
}

app.get('/api/water-orders', requireAuth, async (req, res) => {
  // No date means the dashboard card, which rolls at 07:00 rather than midnight.
  // Validate the whole value: slicing first would quietly turn "2026-09-11xyz"
  // into a valid date instead of rejecting it.
  const date = req.query.date == null || req.query.date === ''
    ? waterOrderDayString() : String(req.query.date);
  if (!isValidIsoDate(date)) return res.status(400).json({ error: 'Invalid date' });
  try {
    res.json(await buildWaterOrder(date));
  } catch (err) { handleErr(res, err); }
});

// The most recent saved order before a date (normally the day before), for the
// entry form's "No Changes" button. Read-only; nothing is saved here.
app.get('/api/water-orders/previous', requireAuth, async (req, res) => {
  const date = String(req.query.date || '');
  if (!isValidIsoDate(date)) return res.status(400).json({ error: 'Invalid date' });
  try {
    const { rows: [r] } = await pool.query(
      `SELECT to_char(MAX(order_date), 'YYYY-MM-DD') AS d FROM water_orders WHERE order_date < $1`, [date]);
    if (!r?.d) return res.status(404).json({ error: 'No earlier water order found' });
    res.json({ ...(await buildWaterOrder(r.d)), source_date: r.d });
  } catch (err) { handleErr(res, err); }
});

// ── Water order PDF import ───────────────────────────────────────────────────
// Reads a printed CVC Water Order sheet and maps its rows back onto the line
// definitions above. Never saves — it returns values for the entry form to
// pre-fill so a supervisor reviews them before hitting Save.
//
// pdf.js gives text items with positions, so rows are rebuilt by y and columns
// split by x, the way the printed sheet actually reads. Column boundaries come
// from the sheet's own layout: label ~35, CFS ~220, time ~278, comments ~420.
// Boundaries are taken from where the VALUES sit, not the headings: the sheet
// centres "Comments" at x~420 but left-aligns the comment text at x~337.
const WO_PDF_COL_CFS      = 180;    // labels land at ~35
const WO_PDF_COL_TIME     = 265;    // CFS values at ~220
const WO_PDF_COL_COMMENTS = 310;    // time at ~278, comments at ~337
const WO_PDF_ROW_TOLERANCE = 2.5;   // points; rows on this sheet are ~12.5 apart

// Labels are compared loosely: case, spacing, quote style and trailing
// punctuation vary between exports, but the wording does not.
function woNormalizeLabel(str) {
  return String(str || '')
    .replace(/[‘’‛]/g, "'")
    .replace(/[“”‟]/g, '"')
    .replace(/[‐-―]/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/[.\s]+$/, '')
    .trim()
    .toLowerCase();
}

function woParseNumber(str) {
  const cleaned = String(str || '').replace(/,/g, '').trim();
  if (cleaned === '') return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

// "Tuesday - September 15, 2026" / "Friday  -  September 11, 2026"
function woParsePdfDate(text) {
  const m = /([A-Z][a-z]+)\s+(\d{1,2}),\s*(\d{4})/.exec(String(text || ''));
  if (!m) return null;
  const MONTHS = ['january','february','march','april','may','june','july',
                  'august','september','october','november','december'];
  const mi = MONTHS.indexOf(m[1].toLowerCase());
  if (mi < 0) return null;
  const day = parseInt(m[2], 10), year = parseInt(m[3], 10);
  const dt = new Date(Date.UTC(year, mi, day));
  if (dt.getUTCMonth() !== mi || dt.getUTCDate() !== day) return null;
  return `${year}-${String(mi + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

// Text items -> rows of { label, cfs, time, comments }, top of page first.
function woPdfRows(items) {
  const rows = [];
  for (const it of items) {
    if (!it.str || !it.str.trim()) continue;
    const x = it.transform[4], y = it.transform[5];
    let row = rows.find(r => Math.abs(r.y - y) <= WO_PDF_ROW_TOLERANCE);
    if (!row) { row = { y, cells: [] }; rows.push(row); }
    row.cells.push({ x, str: it.str });
  }
  rows.sort((a, b) => b.y - a.y);
  return rows.map(r => {
    const cells = r.cells.sort((a, b) => a.x - b.x);
    const join = cs => cs.map(c => c.str).join(' ').trim();
    const label = join(cells.filter(c => c.x < WO_PDF_COL_CFS));
    const cfs   = join(cells.filter(c => c.x >= WO_PDF_COL_CFS && c.x < WO_PDF_COL_TIME));

    // Everything right of the CFS column is time and/or comments. Rather than
    // trusting one boundary, use the cell count where it is unambiguous: two or
    // more cells means the leftmost is the time and the rest is the comment.
    // Only a lone cell has to be placed by position.
    const rest = cells.filter(c => c.x >= WO_PDF_COL_TIME);
    let time = '', comments = '';
    if (rest.length >= 2) {
      time = rest[0].str.trim();
      comments = join(rest.slice(1));
    } else if (rest.length === 1) {
      if (rest[0].x < WO_PDF_COL_COMMENTS) time = rest[0].str.trim();
      else comments = rest[0].str.trim();
    }
    return { label, cfs, time, comments, raw: join(cells) };
  });
}

function woParseOrderRows(rows) {
  // Section markers keep duplicate labels apart — "KWB River Pipeline" is both
  // an inflow and an outflow — and skip the derived pumping plant block, whose
  // labels also collide with two outflow lines.
  const byLabel = {
    inflow:  new Map(WATER_ORDER_INFLOW.map(d => [woNormalizeLabel(d.label), d])),
    outflow: new Map(WATER_ORDER_OUTFLOW.map(d => [woNormalizeLabel(d.label), d])),
  };
  const lines = [];
  const seen = new Set();
  const unmatched = [];
  let section = null;
  let order_date = null;

  for (const row of rows) {
    if (!order_date) order_date = woParsePdfDate(row.raw);

    const norm = woNormalizeLabel(row.label);
    if (norm === 'inflow')  { section = 'inflow';  continue; }
    if (norm === 'outflow') { section = 'outflow'; continue; }
    if (norm === 'total inflow' || norm === 'total outflow') { section = null; continue; }
    if (!section || !norm) continue;

    const def = byLabel[section].get(norm);
    if (!def) {
      // Column headings and the blank spacer rows are expected; anything else
      // is a line we could not place and the operator should know about.
      if (!/^(cfs|cfs ordered|time of|change|comments|estimated pumping plant operations)$/.test(norm)
          && !/^pumping plant no\. \d/.test(norm)) unmatched.push(row.label.trim());
      continue;
    }
    if (def.computed) continue;                 // Wells is derived, never imported
    const key = `${section}|${def.key}`;
    if (seen.has(key)) continue;                // first occurrence wins
    seen.add(key);

    const cfs = woParseNumber(row.cfs);
    const time_of_change = row.time.trim();
    const comments = row.comments.trim();
    if (cfs === null && !time_of_change && !comments) continue;   // blank row
    lines.push({ section, line_key: def.key, label: def.label, cfs, time_of_change, comments });
  }
  return { order_date, lines, unmatched };
}

// One line's values across dates, for the reference history popup. `key` is
// either a known line key or the literal __total__ for that section's total.
// Read-only and open to any authenticated user, like the order itself.
const WATER_ORDER_TOTAL_KEY = '__total__';
// Lines carried on the sheet but left out of the section total (Refill).
const WATER_ORDER_TOTAL_EXCLUDED = [...WATER_ORDER_INFLOW, ...WATER_ORDER_OUTFLOW]
  .filter(d => d.excludeFromTotal).map(d => d.key);

app.get('/api/water-orders/history', requireAuth, async (req, res) => {
  const section = typeof req.query.section === 'string' ? req.query.section : '';
  const key     = typeof req.query.key === 'string' ? req.query.key : '';
  const keys = WATER_ORDER_KEYS[section];
  if (!keys || (key !== WATER_ORDER_TOTAL_KEY && !keys.has(key))) {
    return res.status(400).json({ error: 'Unknown line' });
  }
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 30, 1), 100);

  // The wells line is computed, never stored per-line, so it has no history of
  // its own — only the snapshot that feeds the inflow total.
  const def = keys.has(key) ? WATER_ORDER_SECTIONS[section].find(d => d.key === key) : null;
  if (def?.computed) {
    return res.json({ section, key, label: def.label, computed: def.computed, rows: [] });
  }

  try {
    let rows;
    if (key === WATER_ORDER_TOTAL_KEY) {
      // Same exclusion the live total applies, so the history of a total matches
      // the total shown on the order.
      ({ rows } = await pool.query(
        `SELECT to_char(o.order_date, 'YYYY-MM-DD') AS order_date,
                COALESCE(SUM(l.cfs) FILTER (WHERE NOT (l.line_key = ANY($3::text[]))), 0)
                  + CASE WHEN $1 = 'inflow' THEN COALESCE(o.wells_cfs, 0) ELSE 0 END AS cfs,
                NULL::text AS time_of_change,
                NULL::text AS comments
         FROM water_orders o
         LEFT JOIN water_order_lines l
           ON l.order_id = o.order_id AND l.section = $1
         GROUP BY o.order_id, o.order_date, o.wells_cfs
         HAVING COUNT(l.line_id) > 0 OR o.wells_cfs IS NOT NULL
         ORDER BY o.order_date DESC
         LIMIT $2`,
        [section, limit, WATER_ORDER_TOTAL_EXCLUDED]
      ));
    } else {
      ({ rows } = await pool.query(
        `SELECT to_char(o.order_date, 'YYYY-MM-DD') AS order_date,
                l.cfs, l.time_of_change, l.comments
         FROM water_order_lines l
         JOIN water_orders o USING (order_id)
         WHERE l.section = $1 AND l.line_key = $2
         ORDER BY o.order_date DESC
         LIMIT $3`,
        [section, key, limit]
      ));
    }
    res.json({
      section, key,
      label: key === WATER_ORDER_TOTAL_KEY
        ? (section === 'inflow' ? 'Total Inflow' : 'Total Outflow')
        : def.label,
      computed: null,
      rows: rows.map(r => ({
        order_date: r.order_date,
        cfs: r.cfs == null ? null : Number(r.cfs),
        time_of_change: r.time_of_change,
        comments: r.comments,
      })),
    });
  } catch (err) { handleErr(res, err); }
});

// Parse an uploaded order sheet and hand the values back. Deliberately does not
// write anything: the entry form pre-fills from this and the supervisor saves.
// The file is held in memory and discarded — there is no reason to keep it.
const woPdfUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => {
    const extOk  = path.extname(file.originalname).toLowerCase() === '.pdf';
    const mimeOk = file.mimetype === 'application/pdf';
    cb(null, extOk && mimeOk);
  },
});

app.post('/api/water-orders/parse-pdf',
  requireAuth, requireRole(...SUPERVISOR_ROLES),
  (req, res, next) => woPdfUpload.single('file')(req, res, err => {
    if (err) return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE'
      ? 'PDF is too large (10 MB max).' : 'Upload failed.' });
    next();
  }),
  async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'Attach a PDF water order.' });
    try {
      const { getDocumentProxy } = require('unpdf');
      const pdf = await getDocumentProxy(new Uint8Array(req.file.buffer));
      if (!pdf.numPages) return res.status(400).json({ error: 'That PDF has no pages.' });

      // Page 1 is the order; page 2, when present, is the running-wells sheet,
      // which the app already derives from the Running Wells setting.
      const page = await pdf.getPage(1);
      const { items } = await page.getTextContent();
      const parsed = woParseOrderRows(woPdfRows(items));

      if (!parsed.lines.length) {
        return res.status(422).json({
          error: 'No water order lines found. Is this a Cross Valley Canal water order sheet?',
          order_date: parsed.order_date, lines: [], unmatched: parsed.unmatched,
        });
      }
      res.json(parsed);
    } catch (err) {
      console.error('Water order PDF parse failed:', err);
      res.status(422).json({ error: 'Could not read that PDF.' });
    }
  }
);

app.put('/api/water-orders', requireAuth, requireRole(...SUPERVISOR_ROLES), async (req, res) => {
  const date = String(req.body.order_date ?? '');
  if (!isValidIsoDate(date)) return res.status(400).json({ error: 'Invalid date' });
  const input = Array.isArray(req.body.lines) ? req.body.lines : [];
  if (input.length > 200) return res.status(400).json({ error: 'Too many lines' });

  // Validate everything before opening the transaction so a bad line cannot
  // leave a half-written order behind.
  const lines = [];
  for (const l of input) {
    const section = typeof l?.section === 'string' ? l.section : '';
    const keys = WATER_ORDER_KEYS[section];
    if (!keys || typeof l?.line_key !== 'string' || !keys.has(l.line_key)) {
      return res.status(400).json({ error: 'Unknown line' });
    }
    const def = WATER_ORDER_SECTIONS[section].find(d => d.key === l.line_key);
    if (def.computed) continue;            // Wells line is derived, never stored

    let cfs = null;
    if (l.cfs !== null && l.cfs !== undefined && String(l.cfs).trim() !== '') {
      cfs = Number(l.cfs);
      if (!Number.isFinite(cfs)) return res.status(400).json({ error: `Invalid CFS for ${def.label}` });
    }
    const trim = (v, max) => {
      const t = (v == null ? '' : String(v)).trim();
      return t === '' ? null : t.slice(0, max);
    };
    lines.push({
      section, line_key: l.line_key, cfs,
      time_of_change: trim(l.time_of_change, 40),
      comments:       trim(l.comments, 500),
    });
  }

  const wellsSnapshot = (await waterOrderWells()).total;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `INSERT INTO water_orders (order_date, entered_by, wells_cfs)
       VALUES ($1, $2, $3)
       ON CONFLICT (order_date)
         DO UPDATE SET entered_by = EXCLUDED.entered_by,
                       wells_cfs  = EXCLUDED.wells_cfs,
                       updated_at = NOW()
       RETURNING order_id`,
      [date, req.user.username, wellsSnapshot]
    );
    const orderId = rows[0].order_id;
    // Replace the whole day rather than merging, so clearing a line clears it.
    await client.query('DELETE FROM water_order_lines WHERE order_id = $1', [orderId]);
    for (const l of lines) {
      if (l.cfs == null && !l.time_of_change && !l.comments) continue;  // skip empty rows
      await client.query(
        `INSERT INTO water_order_lines (order_id, section, line_key, cfs, time_of_change, comments)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [orderId, l.section, l.line_key, l.cfs, l.time_of_change, l.comments]
      );
    }
    await client.query('COMMIT');
    res.json(await buildWaterOrder(date));
  } catch (err) {
    await client.query('ROLLBACK');
    handleErr(res, err);
  } finally { client.release(); }
});

app.get('/api/dashboard/running-wells', requireAuth, async (req, res) => {
  try {
    const settingsRes = await pool.query(`SELECT value FROM app_settings WHERE key = 'running_wells'`);
    const raw         = settingsRes.rows.length ? JSON.parse(settingsRes.rows[0].value) : {};
    const ids         = Array.isArray(raw) ? raw : (raw.well_ids    || []);
    const pool_extras = Array.isArray(raw) ? {} : (raw.pool_extras  || {});
    if (!ids.length) return res.json({ wells: [], cvc_total_cfs: 0, krc_total_cfs: 0, read_today_count: 0, total_count: 0, pool_extras });

    const { rows } = await pool.query(
      `WITH today_rdg AS (
         SELECT DISTINCT ON (well_id) well_id, on_off, flow_cfs
         FROM readings_well
         WHERE reading_date = CURRENT_DATE
         ORDER BY well_id, reading_time DESC NULLS LAST
       ),
       latest_flow AS (
         SELECT DISTINCT ON (well_id) well_id, flow_cfs
         FROM readings_well
         WHERE flow_cfs IS NOT NULL AND flow_cfs > 0
         ORDER BY well_id, reading_date DESC, reading_time DESC NULLS LAST
       )
       SELECT w.well_id, w.common_name, w.discharge_pool,
              (tr.well_id IS NOT NULL) AS read_today,
              tr.on_off, tr.flow_cfs,
              CASE WHEN tr.on_off = true AND (tr.flow_cfs IS NULL OR tr.flow_cfs = 0)
                   THEN lf.flow_cfs ELSE NULL END AS fallback_flow_cfs
       FROM wells w
       JOIN (SELECT unnest($1::int[]) AS wid) r ON r.wid = w.well_id
       LEFT JOIN today_rdg tr ON tr.well_id = w.well_id
       LEFT JOIN latest_flow lf ON lf.well_id = w.well_id
       ORDER BY w.discharge_pool NULLS LAST, w.common_name`,
      [ids]
    );

    const read_today_count = rows.filter(r => r.read_today).length;

    // CVC = Pools 1-6 wells + pool_extras for those pools
    const cvc_well_cfs = rows
      .filter(r => r.on_off && /^Pool\s*[1-6]$/i.test(r.discharge_pool || ''))
      .reduce((sum, r) => sum + (parseFloat(r.flow_cfs ?? r.fallback_flow_cfs) || 0), 0);
    const cvc_extra_cfs = Object.entries(pool_extras)
      .filter(([p]) => /^Pool\s*[1-6]$/i.test(p))
      .reduce((sum, [, v]) => sum + (parseFloat(v) || 0), 0);
    const cvc_total_cfs = cvc_well_cfs + cvc_extra_cfs;

    const krc_total_cfs = rows
      .filter(r => r.on_off && /kern\s*river\s*canal/i.test(r.discharge_pool || ''))
      .reduce((sum, r) => sum + (parseFloat(r.flow_cfs ?? r.fallback_flow_cfs) || 0), 0);

    res.json({
      wells: rows,
      cvc_total_cfs:  Math.round(cvc_total_cfs  * 100) / 100,
      krc_total_cfs:  Math.round(krc_total_cfs  * 100) / 100,
      read_today_count,
      total_count: rows.length,
      pool_extras,
    });
  } catch (err) {
    handleErr(res, err);
  }
});

/* ── Safety Meetings ─────────────────────────────────────────────────────── */
app.get('/api/safety-meetings', requireAuth, async (req, res) => {
  const q = (req.query.q || '').trim();
  try {
    const { rows } = await pool.query(`
      SELECT m.meeting_id, m.meeting_date, m.meeting_time, m.presented_by,
             m.topic, m.link, m.notes, m.duration_min, m.created_at,
             COUNT(a.attendee_id)::int AS attendee_count
      FROM safety_meetings m
      LEFT JOIN safety_meeting_attendees a ON a.meeting_id = m.meeting_id
      ${q ? 'WHERE m.topic ILIKE $1' : ''}
      GROUP BY m.meeting_id
      ORDER BY m.meeting_date DESC, m.created_at DESC
    `, q ? [`%${q}%`] : []);
    res.json(rows);
  } catch (err) { handleErr(res, err); }
});

// Meeting length in whole minutes; blank/garbage becomes NULL.
function parseDurationMin(v) {
  if (v === '' || v == null) return null;
  const n = parseInt(v, 10);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

app.post('/api/safety-meetings', requireAuth, async (req, res) => {
  const { meeting_date, meeting_time, presented_by, topic, link, notes, duration_min } = req.body;
  if (!topic) return res.status(400).json({ error: 'topic required' });
  try {
    const { rows } = await pool.query(
      `INSERT INTO safety_meetings (meeting_date, meeting_time, presented_by, topic, link, notes, duration_min, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING meeting_id`,
      [meeting_date, meeting_time || null, presented_by || null, topic,
       link || null, notes || null, parseDurationMin(duration_min), req.user.user_id]
    );
    res.json({ ok: true, meeting_id: rows[0].meeting_id });
  } catch (err) { handleErr(res, err); }
});

// Edit / remove a meeting — supervisors and admins only.
app.patch('/api/safety-meetings/:id', requireAuth, requireRole(...SUPERVISOR_ROLES), async (req, res) => {
  const { meeting_date, meeting_time, presented_by, topic, link, notes, duration_min } = req.body;
  if (topic != null && !String(topic).trim()) return res.status(400).json({ error: 'topic required' });
  try {
    await pool.query(`
      UPDATE safety_meetings SET
        meeting_date = COALESCE($1, meeting_date),
        meeting_time = COALESCE($2, meeting_time),
        presented_by = COALESCE($3, presented_by),
        topic        = COALESCE($4, topic),
        link         = COALESCE($5, link),
        notes        = COALESCE($6, notes),
        duration_min = $7
      WHERE meeting_id = $8
    `, [meeting_date || null, meeting_time || null, presented_by ?? null,
        topic != null ? String(topic).trim() : null, link ?? null, notes ?? null,
        parseDurationMin(duration_min), req.params.id]);
    res.json({ ok: true });
  } catch (err) { handleErr(res, err); }
});

app.delete('/api/safety-meetings/:id', requireAuth, requireRole(...SUPERVISOR_ROLES), async (req, res) => {
  try {
    await pool.query('DELETE FROM safety_meetings WHERE meeting_id = $1', [req.params.id]);
    res.json({ ok: true });
  } catch (err) { handleErr(res, err); }
});

app.get('/api/safety-meetings/:id', requireAuth, async (req, res) => {
  try {
    const { rows: [meeting] } = await pool.query(
      'SELECT * FROM safety_meetings WHERE meeting_id = $1', [req.params.id]
    );
    if (!meeting) return res.status(404).json({ error: 'not found' });
    const { rows: attendees } = await pool.query(
      'SELECT * FROM safety_meeting_attendees WHERE meeting_id = $1 ORDER BY created_at',
      [req.params.id]
    );
    res.json({ ...meeting, attendees });
  } catch (err) { handleErr(res, err); }
});

app.post('/api/safety-meetings/:id/attend', requireAuth, async (req, res) => {
  const { full_name, signature_data, signed_date } = req.body;
  if (!full_name) return res.status(400).json({ error: 'full_name required' });
  try {
    const { rows } = await pool.query(
      `INSERT INTO safety_meeting_attendees (meeting_id, full_name, signature_data, signed_date)
       VALUES ($1,$2,$3,$4) RETURNING attendee_id`,
      [req.params.id, full_name, signature_data || null, signed_date || null]
    );
    res.json({ ok: true, attendee_id: rows[0].attendee_id });
  } catch (err) { handleErr(res, err); }
});

app.delete('/api/safety-meetings/:id/attendees/:aid', requireAuth, requireRole(...SUPERVISOR_ROLES), async (req, res) => {
  try {
    await pool.query('DELETE FROM safety_meeting_attendees WHERE attendee_id = $1 AND meeting_id = $2',
      [req.params.aid, req.params.id]);
    res.json({ ok: true });
  } catch (err) { handleErr(res, err); }
});

// ── Job Hazard Analysis (JHA) ─────────────────────────────────────────────────
app.get('/api/jha', requireAuth, async (req, res) => {
  const q = req.query.q ? `%${String(req.query.q)}%` : null;
  try {
    const { rows } = await pool.query(`
      SELECT j.jha_id, j.title, j.work_location, j.jha_date, j.completed_by, j.status,
             COUNT(s.sig_id)::int AS signature_count
      FROM jha j
      LEFT JOIN jha_signatures s ON s.jha_id = j.jha_id
      WHERE j.status = 'active' AND ($1::text IS NULL OR j.title ILIKE $1 OR j.work_location ILIKE $1)
      GROUP BY j.jha_id
      ORDER BY j.jha_date DESC NULLS LAST, j.created_at DESC
    `, [q]);
    res.json(rows);
  } catch (err) { handleErr(res, err); }
});

app.post('/api/jha', requireAuth, async (req, res) => {
  const { title, work_location, jha_date, template_key, data, completed_by, completed_by_date } = req.body;
  if (!title || !String(title).trim()) return res.status(400).json({ error: 'title is required' });
  try {
    const { rows } = await pool.query(`
      INSERT INTO jha (title, work_location, jha_date, template_key, data, completed_by, completed_by_date, created_by)
      VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8) RETURNING jha_id
    `, [String(title).trim(), work_location || null, jha_date || null, template_key || null,
        JSON.stringify(data || {}), completed_by || null, completed_by_date || null, req.user.user_id]);
    res.json({ ok: true, jha_id: rows[0].jha_id });
  } catch (err) { handleErr(res, err); }
});

app.get('/api/jha/:id', requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM jha WHERE jha_id = $1', [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: 'JHA not found' });
    const sigs = await pool.query(
      'SELECT * FROM jha_signatures WHERE jha_id = $1 ORDER BY created_at', [req.params.id]);
    res.json({ ...rows[0], signatures: sigs.rows });
  } catch (err) { handleErr(res, err); }
});

app.patch('/api/jha/:id', requireAuth, async (req, res) => {
  const { title, work_location, jha_date, data, completed_by, completed_by_date, status } = req.body;
  try {
    await pool.query(`
      UPDATE jha SET
        title             = COALESCE($1, title),
        work_location     = COALESCE($2, work_location),
        jha_date          = COALESCE($3, jha_date),
        data              = COALESCE($4::jsonb, data),
        completed_by      = COALESCE($5, completed_by),
        completed_by_date = COALESCE($6, completed_by_date),
        status            = COALESCE($7, status),
        updated_at        = NOW()
      WHERE jha_id = $8
    `, [title != null ? String(title).trim() : null, work_location ?? null, jha_date || null,
        data !== undefined ? JSON.stringify(data) : null, completed_by ?? null,
        completed_by_date || null, status || null, req.params.id]);
    res.json({ ok: true });
  } catch (err) { handleErr(res, err); }
});

app.post('/api/jha/:id/sign', requireAuth, async (req, res) => {
  const { full_name, signature_data, signed_date } = req.body;
  if (!full_name) return res.status(400).json({ error: 'full_name required' });
  try {
    const { rows } = await pool.query(
      `INSERT INTO jha_signatures (jha_id, full_name, signature_data, signed_date)
       VALUES ($1,$2,$3,$4) RETURNING sig_id`,
      [req.params.id, full_name, signature_data || null, signed_date || null]);
    res.json({ ok: true, sig_id: rows[0].sig_id });
  } catch (err) { handleErr(res, err); }
});

app.delete('/api/jha/:id/signatures/:sid', requireAuth, requireRole(...SUPERVISOR_ROLES), async (req, res) => {
  try {
    await pool.query('DELETE FROM jha_signatures WHERE sig_id = $1 AND jha_id = $2',
      [req.params.sid, req.params.id]);
    res.json({ ok: true });
  } catch (err) { handleErr(res, err); }
});

app.delete('/api/jha/:id', requireAuth, requireRole(...SUPERVISOR_ROLES), async (req, res) => {
  try {
    await pool.query('DELETE FROM jha WHERE jha_id = $1', [req.params.id]);
    res.json({ ok: true });
  } catch (err) { handleErr(res, err); }
});

// ── SCADA Dashboard API ─────────────────────────────────────────────────────
// Access is driven by the `scada_roles` app_setting (admin-managed). Admin is
// always allowed so the setting can never lock everyone out. Live data is
// network-only.

let _scadaRolesCache = null, _scadaRolesCacheAt = 0;
async function getScadaRoles() {
  if (_scadaRolesCache && Date.now() - _scadaRolesCacheAt < 10000) return _scadaRolesCache;
  let roles = [...SCADA_ROLES]; // default ['admin']
  try {
    const { rows } = await pool.query(`SELECT value FROM app_settings WHERE key = 'scada_roles'`);
    if (rows[0]?.value != null) {
      roles = rows[0].value.split(',').map(s => s.trim()).filter(Boolean);
    }
  } catch { /* fall back to default */ }
  if (!roles.includes('admin')) roles.push('admin');
  _scadaRolesCache = roles; _scadaRolesCacheAt = Date.now();
  return roles;
}

// Dynamic gate — reads the current allow-list (cached ~10s) per request.
function requireScadaAccess(req, res, next) {
  getScadaRoles()
    .then(roles => roles.includes(req.user.role)
      ? next()
      : res.status(403).json({ error: 'Insufficient permissions' }))
    .catch(err => handleErr(res, err));
}

// Read current SCADA allow-list (any authed user — drives nav visibility).
app.get('/api/settings/scada-roles', requireAuth, async (req, res) => {
  try { res.json({ roles: await getScadaRoles() }); } catch (err) { handleErr(res, err); }
});

// Update SCADA allow-list (admin only). 'admin' is always forced in.
app.put('/api/settings/scada-roles', requireAuth, requireRole('admin'), async (req, res) => {
  let roles = Array.isArray(req.body.roles) ? req.body.roles.map(String).filter(Boolean) : [];
  if (!roles.includes('admin')) roles.push('admin');
  try {
    await pool.query(
      `INSERT INTO app_settings (key, value, updated_at) VALUES ('scada_roles', $1, NOW())
       ON CONFLICT (key) DO UPDATE SET value=$1, updated_at=NOW()`, [roles.join(',')]);
    _scadaRolesCache = null; // invalidate so the change takes effect immediately
    res.json({ ok: true, roles });
  } catch (err) { handleErr(res, err); }
});

// Site/tag tree for the frontend. No Influx tag paths leak — only display config.
app.get('/api/scada/config', requireAuth, requireScadaAccess, (req, res) => {
  if (!SCADA_CONFIG) return res.status(503).json({ error: 'SCADA not configured' });
  res.json(SCADA_CONFIG);
});

// Latest value of every display tag.
app.get('/api/scada/current', requireAuth, requireScadaAccess, async (req, res) => {
  if (!SCADA_CONFIG) return res.status(503).json({ error: 'SCADA not configured' });
  try {
    res.json(await scadaGetCurrent(scadaAllTagPaths(SCADA_CONFIG)));
  } catch (err) { handleErr(res, err); }
});

// Raw + PV current values for the analog sensors of given sites — used by the
// SCADA Test tool (4-20mA scaling tester). ?sites=CVC_PP1A,CVC_PP1B
// Returns latest { tag: { v, t } } for each sensor's .SCL.Raw and .SCL.PV.
const SCADA_RAW_SENSORS = ['ABLvl', 'AirPSI', 'FBLvl', 'TRLvl', 'DSLvl'];
app.get('/api/scada/raw-current', requireAuth, requireScadaAccess, async (req, res) => {
  if (!SCADA_CONFIG) return res.status(503).json({ error: 'SCADA not configured' });
  const valid = new Set(SCADA_CONFIG.sites.map(s => s.influxSite));
  const sitesList = String(req.query.sites || '').split(',').map(s => s.trim())
    .filter(s => valid.has(s));
  if (!sitesList.length) return res.status(400).json({ error: 'valid sites required' });
  const tags = [];
  for (const site of sitesList) for (const sensor of SCADA_RAW_SENSORS)
    tags.push(`${site}.${sensor}.SCL.Raw`, `${site}.${sensor}.SCL.PV`);
  try {
    res.json(await scadaGetCurrent(tags));
  } catch (err) { handleErr(res, err); }
});

// History endpoint. Supports preset ranges and custom start/end.
// Single:   ?tag=...&range=1h  OR  ?tag=...&start=ISO&end=ISO
// Multi:    ?tags=a,b&range=7d  OR  ?tags=a,b&start=ISO&end=ISO  → { series }
app.get('/api/scada/history', requireAuth, requireScadaAccess, async (req, res) => {
  const { tag, tags, range, start, end } = req.query;
  const rangeOpts = (start && end) ? { start: String(start), end: String(end) } : String(range || '1h');
  const allowed = scadaAllowedTagSet();
  try {
    if (tags) {
      const list = String(tags).split(',').map(s => s.trim()).filter(Boolean).slice(0, 8);
      const valid = list.filter(t => allowed.has(t));
      if (!valid.length) return res.status(400).json({ error: 'no valid tags' });
      const series = {};
      await Promise.all(valid.map(async t => { series[t] = await scadaGetHistory(t, rangeOpts); }));
      return res.json({ series });
    }
    if (!tag) return res.status(400).json({ error: 'tag required' });
    if (!allowed.has(String(tag))) return res.status(400).json({ error: 'unknown tag' });
    res.json(await scadaGetHistory(String(tag), rangeOpts));
  } catch (err) { handleErr(res, err); }
});

// Run-hour totals for all pumps at one site (used by Runtime tab).
// Uses InfluxDB integral(unit:1s) on Run tags — no extra DB needed.
app.get('/api/scada/runtime', requireAuth, requireScadaAccess, async (req, res) => {
  if (!SCADA_CONFIG) return res.status(503).json({ error: 'SCADA not configured' });
  const { site: influxSite, range, start, end } = req.query;
  if (!influxSite) return res.status(400).json({ error: 'site required' });
  const siteConfig = SCADA_CONFIG.sites.find(s => s.influxSite === String(influxSite));
  if (!siteConfig) return res.status(404).json({ error: 'site not found' });
  const rangeOpts = (start && end) ? { start: String(start), end: String(end) } : String(range || '24h');
  const runPaths = siteConfig.pumps.map(p => `${influxSite}.${p}.MTR.Cntrl.Run`);
  try {
    const raw = await scadaGetRuntime(runPaths, rangeOpts);
    const result = {};
    for (const p of siteConfig.pumps) result[p] = raw[`${influxSite}.${p}.MTR.Cntrl.Run`] ?? 0;
    res.json(result);
  } catch (err) { handleErr(res, err); }
});

// Reverse-flow hours per pump at one A-plant: time the plant is in reverse mode
// (Skid.FRmode) AND the pump's siphon breaker is closed (SBVlv.Cntrl.O_Cmd).
// Only A-plants run reverse; B-plants have no FRmode, so they return {}.
app.get('/api/scada/runtime-reverse', requireAuth, requireScadaAccess, async (req, res) => {
  if (!SCADA_CONFIG) return res.status(503).json({ error: 'SCADA not configured' });
  const { site: influxSite, range, start, end } = req.query;
  if (!influxSite) return res.status(400).json({ error: 'site required' });
  const siteConfig = SCADA_CONFIG.sites.find(s => s.influxSite === String(influxSite));
  if (!siteConfig) return res.status(404).json({ error: 'site not found' });
  if (!/A$/.test(String(influxSite))) return res.json({}); // reverse is A-plant only
  const rangeOpts = (start && end) ? { start: String(start), end: String(end) } : String(range || '24h');
  try {
    res.json(await scadaGetReverseHours(String(influxSite), rangeOpts, siteConfig.pumps));
  } catch (err) { handleErr(res, err); }
});

// Seconds spent in each flow step at one A-plant over a range (Steps section of
// the plant page). ?site=CVC_PP7A&range=24h  or  &start=ISO&end=ISO
app.get('/api/scada/steps', requireAuth, requireScadaAccess, async (req, res) => {
  if (!SCADA_CONFIG) return res.status(503).json({ error: 'SCADA not configured' });
  const { site: influxSite, range, start, end } = req.query;
  const siteConfig = SCADA_CONFIG.sites.find(s => s.influxSite === String(influxSite || ''));
  if (!siteConfig) return res.status(404).json({ error: 'site not found' });
  if (!/A$/.test(siteConfig.influxSite)) return res.json({ seconds: {} });   // steps are A-plant only
  const rangeOpts = (start && end) ? { start: String(start), end: String(end) } : String(range || '24h');
  try {
    res.json(await scadaGetStepSeconds(siteConfig.influxSite, rangeOpts));
  } catch (err) { handleErr(res, err); }
});

// ── Power monitoring API ─────────────────────────────────────────────────────
// Latest value of every power field, for one meter (?meter=) or all meters.
// Shape: { meterId: { field: { v, t } } }.
app.get('/api/scada/power/current', requireAuth, requireScadaAccess, async (req, res) => {
  if (!POWER_CFG) return res.status(503).json({ error: 'Power monitoring not configured' });
  const all = powerMeterIds();
  let meters = all;
  if (req.query.meter) {
    meters = all.filter(m => m === String(req.query.meter));
    if (!meters.length) return res.status(404).json({ error: 'meter not found' });
  }
  try {
    res.json(await powerGetCurrent(meters));
  } catch (err) { handleErr(res, err); }
});

// History for one meter. ?meter=...&fields=P1,P2,Psum_kW&range=24h (or &start=&end=).
// Returns { series: { field: [[t,v]] } }. Meter + fields validated against config.
app.get('/api/scada/power/history', requireAuth, requireScadaAccess, async (req, res) => {
  if (!POWER_CFG) return res.status(503).json({ error: 'Power monitoring not configured' });
  const { meter, fields, range, start, end } = req.query;
  if (!meter || !powerMeterIds().includes(String(meter)))
    return res.status(400).json({ error: 'valid meter required' });
  const known = powerKnownFields();
  const fieldList = String(fields || '').split(',').map(s => s.trim())
    .filter(f => known.has(f)).slice(0, 12);
  if (!fieldList.length) return res.status(400).json({ error: 'valid fields required' });
  const rangeOpts = (start && end) ? { start: String(start), end: String(end) } : String(range || '24h');
  try {
    res.json({ series: await powerGetHistory(String(meter), fieldList, rangeOpts) });
  } catch (err) { handleErr(res, err); }
});

// SSE: pushes latest values every pollMs. One interval per connection.
app.get('/api/scada/stream', requireAuth, requireScadaAccess, (req, res) => {
  if (!SCADA_CONFIG) return res.status(503).end();
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.flushHeaders();
  const tagPaths = scadaAllTagPaths(SCADA_CONFIG);
  const push = async () => {
    try {
      const data = await scadaGetCurrent(tagPaths);
      res.write(`event: current\ndata: ${JSON.stringify(data)}\n\n`);
    } catch { res.write('event: sourceError\ndata: {}\n\n'); }
  };
  push();
  const iv = setInterval(push, SCADA_CONFIG.pollMs || 5000);
  req.on('close', () => clearInterval(iv));
});

// ── SCADA Alarms ──────────────────────────────────────────────────────────────
// SCADA Dashboard → Alarms. Setpoints live in scada_alarms (one row per plant
// side + point; 0 = that alarm is off), every alarm is logged in scada_history.
// A monitor reads the live PLC values every 5 s:
//  - Analog points (FB / TR / AB level, building temp, A-side air PSI): an alarm
//    is raised once the value has stayed at/above the high setpoint (or at/below
//    the low one) for SCADA_ALARM_DELAY_MS. A missing value (no data for 5 min)
//    never raises or clears anything.
//  - Each pump's MTR.Cntrl.Fail and each side's Skid.Fail: alarm as soon as the
//    bit turns true.
// One open row per alarm_key until the condition clears (cleared_at). Pushover
// messages walk the call list in Settings → SCADA Alarms: step 1 at once, then
// each next step after its wait, re-sending to everyone already called (so the
// earlier people keep getting it), then optionally repeat to all every N min.
// Paging stops when the alarm is acknowledged in WaterMark or clears.
// Acknowledging is WaterMark-only (Pushover's emergency-priority receipts are
// not used); messages go out at Pushover priority 1 (high).
const SCADA_ALARM_DELAY_MS  = 60 * 1000;
const SCADA_ALARM_TICK_MS   = 5000;
const SCADA_ALARM_SETTINGS_KEY = 'scada_alarm_settings';
// Door intrusion: one armed time range for every plant, every day (Pacific).
// Stored as {start:'HH:MM', end:'HH:MM', updated_by, updated_at}; both blank = off.
const SCADA_DOOR_KEY = 'scada_door_schedule';
const SCADA_DOOR_TAG = 'DoorIntrusion.State';          // <influxSite>.DoorIntrusion.State — false/0 = door open
const SCADA_TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const scadaDoorState = new Map();                     // site_id → { open: true|false|null, at }
async function scadaDoorSchedule() {
  const { rows } = await pool.query(`SELECT value FROM app_settings WHERE key = $1`, [SCADA_DOOR_KEY]);
  try { return { start: '', end: '', ...JSON.parse(rows[0]?.value || '{}') }; } catch { return { start: '', end: '' }; }
}
const scadaHm = hm => { const [h, m] = String(hm).split(':').map(Number); return h * 60 + m; };
const scadaPacificMinutes = (d = new Date()) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(d).map(x => [x.type, x.value]));
  return Number(p.hour) * 60 + Number(p.minute);
};
// Armed when now (Pacific) is in [start, end); a range past midnight wraps;
// the same start and end = armed all day.
function scadaDoorArmed(sch, d = new Date()) {
  if (!SCADA_TIME_RE.test(sch.start || '') || !SCADA_TIME_RE.test(sch.end || '')) return false;
  const now = scadaPacificMinutes(d), a = scadaHm(sch.start), b = scadaHm(sch.end);
  return a === b ? true : a < b ? now >= a && now < b : now >= a || now < b;
}
const scadaHm12 = hm => { const [h, m] = hm.split(':').map(Number); return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`; };
// Booleans may come back as true/false, 1/0 or strings.
const scadaBool = v => (v === true || v === 1 || v === '1' || v === 'true' || v === 'True' ? true
  : v === false || v === 0 || v === '0' || v === 'false' || v === 'False' ? false
  : typeof v === 'number' && isFinite(v) ? v >= 0.5 : null);
const SCADA_PUSHOVER_TOKEN_KEY = 'scada_pushover_token';
const PUSHOVER_API_URL = process.env.PUSHOVER_API_URL || 'https://api.pushover.net/1/messages.json';
const SCADA_ALARM_ROLES = ['supervisor', 'admin'];   // Settings → SCADA Alarms
// Point catalogue. aOnly: only the A side has this alarm.
const SCADA_ALARM_POINTS = [
  { point: 'FBLvl',  label: 'Forebay Level',    unit: 'ft',  high: true, low: true },
  { point: 'TRLvl',  label: 'Trash Rack Level', unit: 'ft',  high: true, low: true },
  { point: 'ABLvl',  label: 'Afterbay Level',   unit: 'ft',  high: true, low: true },
  { point: 'InTmp',  label: 'Building Temp',    unit: '°F',  high: true, low: false },
  { point: 'AirPSI', label: 'Air Pressure',     unit: 'psi', high: true, low: true, aOnly: true },
];

pool.query(`
  CREATE TABLE IF NOT EXISTS scada_alarms (
    alarm_id    SERIAL PRIMARY KEY,
    site_id     TEXT NOT NULL,
    point       TEXT NOT NULL,
    high_sp     NUMERIC NOT NULL DEFAULT 0,
    low_sp      NUMERIC NOT NULL DEFAULT 0,
    updated_by  TEXT,
    updated_at  TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE (site_id, point)
  )
`).then(() => pool.query(`
  CREATE TABLE IF NOT EXISTS scada_history (
    history_id      SERIAL PRIMARY KEY,
    alarm_key       TEXT NOT NULL,
    site_id         TEXT,
    plant           TEXT,
    alarm_type      TEXT NOT NULL,
    label           TEXT,
    message         TEXT,
    value           NUMERIC,
    setpoint        NUMERIC,
    triggered_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    cleared_at      TIMESTAMPTZ,
    acknowledged_at TIMESTAMPTZ,
    acknowledged_by TEXT,
    notify          BOOLEAN NOT NULL DEFAULT true,
    notify_step     INT NOT NULL DEFAULT -1,
    next_notify_at  TIMESTAMPTZ,
    notifications   JSONB NOT NULL DEFAULT '[]'::jsonb
  )
`)).then(() => pool.query(`CREATE INDEX IF NOT EXISTS scada_history_open ON scada_history (alarm_key) WHERE cleared_at IS NULL`))
  .then(() => pool.query(`CREATE INDEX IF NOT EXISTS scada_history_time ON scada_history (triggered_at DESC)`))
  .then(() => setInterval(scadaAlarmTick, SCADA_ALARM_TICK_MS))
  .catch(err => console.error('Migration error (scada_alarms):', err.message));

// Plants 1–7 with their A / B sides and the points each side can alarm on.
function scadaAlarmPlants() {
  if (!SCADA_CONFIG) return [];
  const plants = new Map();
  for (const site of SCADA_CONFIG.sites) {
    const m = /^pp(\d+)([ab])$/.exec(site.id);
    if (!m) continue;
    const num = Number(m[1]), side = m[2].toUpperCase();
    if (!plants.has(num)) plants.set(num, { num, name: `Pumping Plant ${num}`, sides: [] });
    const sensors = site.sensors || SCADA_CONFIG.defaultSensors || [];
    plants.get(num).sides.push({
      site_id: site.id, side, name: site.name, influxSite: site.influxSite, pumps: site.pumps,
      pumpLabels: site.pumpLabels || {},
      points: [
        ...SCADA_ALARM_POINTS.filter(p => sensors.includes(p.point) && (!p.aOnly || side === 'A')),
        // A site's named Overview readings (scada-config.json "overviewRows", e.g.
        // PP 7A's Downstream Level shown as CAWELO) get a high/low alarm under that name.
        ...(site.overviewRows || [])
          .filter(r => r.sensor && r.label && !SCADA_ALARM_POINTS.some(p => p.point === r.sensor))
          .map(r => ({ point: r.sensor, label: r.label,
            unit: r.unit || SCADA_CONFIG.sensorMeta?.[r.sensor]?.unit || '', high: true, low: true })),
      ],
    });
  }
  return [...plants.values()].sort((a, b) => a.num - b.num)
    .map(p => ({ ...p, sides: p.sides.sort((a, b) => a.side.localeCompare(b.side)) }));
}

const scadaAlarmNum = v => (v == null || v === '' || !isFinite(Number(v)) ? 0 : Number(v));

// Settings (cached; saving clears the cache)
let _scadaAlarmCfg = null;
const SCADA_ALARM_DEFAULTS = { enabled: false, accounts: [], steps: [], repeat_min: 15, app_url: '',
  comm_enabled: true, comm_min: 15 };
async function scadaAlarmSettings() {
  if (_scadaAlarmCfg) return _scadaAlarmCfg;
  const { rows } = await pool.query(`SELECT key, value FROM app_settings WHERE key = ANY($1)`,
    [[SCADA_ALARM_SETTINGS_KEY, SCADA_PUSHOVER_TOKEN_KEY]]);
  const get = k => rows.find(r => r.key === k)?.value;
  let saved = {};
  try { saved = JSON.parse(get(SCADA_ALARM_SETTINGS_KEY) || '{}'); } catch { saved = {}; }
  const envToken = process.env.PUSHOVER_APP_TOKEN || process.env.PUSHOVER_TOKEN || '';
  _scadaAlarmCfg = {
    ...SCADA_ALARM_DEFAULTS, ...saved,
    token: envToken || get(SCADA_PUSHOVER_TOKEN_KEY) || '',
    token_source: envToken ? 'env' : (get(SCADA_PUSHOVER_TOKEN_KEY) ? 'settings' : null),
  };
  return _scadaAlarmCfg;
}

// Turns a fetch() network failure into something that says what went wrong —
// fetch's own message is just "fetch failed" or "aborted due to timeout".
function describeFetchError(e, url) {
  let host = url;
  try { host = new URL(url).host; } catch { /* keep url */ }
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError')
    return `No answer from ${host} within 20 s — the server's outbound connection may be blocked or need a proxy`;
  const c = e?.cause || e;
  const list = Array.isArray(c?.errors) && c.errors.length ? c.errors : [c];   // AggregateError: one per address tried
  const why = list.map(x => {
    const code = x?.code || x?.name || 'error';
    const addr = x?.address ? ` ${x.address}${x.port ? ':' + x.port : ''}` : '';
    const hint = { ENOTFOUND: 'DNS lookup failed', EAI_AGAIN: 'DNS lookup timed out', ECONNREFUSED: 'connection refused',
      ETIMEDOUT: 'connection timed out', UND_ERR_CONNECT_TIMEOUT: 'connection timed out', ENETUNREACH: 'network unreachable',
      EHOSTUNREACH: 'host unreachable', ECONNRESET: 'connection reset', SELF_SIGNED_CERT_IN_CHAIN: 'certificate not trusted (proxy/firewall inspecting HTTPS?)',
      UNABLE_TO_GET_ISSUER_CERT_LOCALLY: 'certificate not trusted (proxy/firewall inspecting HTTPS?)' }[code];
    return `${hint || x?.message || code} (${code}${addr})`;
  });
  return `Could not reach ${host}: ${[...new Set(why)].join('; ')}`;
}

async function pushoverSend(token, account, msg) {
  const body = new URLSearchParams({
    token, user: account.user_key, title: msg.title.slice(0, 250), message: msg.message.slice(0, 1024),
    priority: '1', timestamp: String(Math.floor((msg.at || Date.now()) / 1000)),
  });
  if (account.device) body.set('device', account.device);
  if (msg.url) { body.set('url', msg.url); body.set('url_title', 'Open WaterMark to acknowledge'); }
  let r;
  try { r = await fetch(PUSHOVER_API_URL, { method: 'POST', body, signal: AbortSignal.timeout(20000) }); }
  catch (e) { throw new Error(describeFetchError(e, PUSHOVER_API_URL)); }
  let j = {};
  try { j = await r.json(); } catch { /* not JSON */ }
  if (!r.ok || j.status !== 1) throw new Error((j.errors || []).join('; ') || `Pushover HTTP ${r.status}`);
}

// Sends step k of the call list for one open alarm row (and everyone before
// it), logs it in notifications and schedules the next step / repeat.
async function scadaAlarmNotify(row, k, cfg) {
  const steps = (cfg.steps || []).filter(s => cfg.accounts.some(a => a.id === s.account_id));
  if (!steps.length || !cfg.token) {
    await pool.query(`UPDATE scada_history SET next_notify_at = NULL,
        notifications = notifications || $2::jsonb WHERE history_id = $1`,
      [row.history_id, JSON.stringify([{ at: new Date().toISOString(), step: 0, sent: [],
        error: !cfg.token ? 'No Pushover app token set' : 'No one on the call list' }])]);
    return;
  }
  k = Math.min(k, steps.length - 1);
  const repeat = row.notify_step >= k && row.notify_step >= 0;     // past the last step
  const ids = [...new Set(steps.slice(0, k + 1).map(s => s.account_id))];
  const mins = Math.max(0, Math.round((Date.now() - new Date(row.triggered_at).getTime()) / 60000));
  const msg = {
    title: `${row.plant || ''} · ${row.label}`.replace(/^ · /, ''),
    message: (k > 0 || repeat ? `Not acknowledged after ${mins} min. ` : '') + row.message,
    url: cfg.app_url || '', at: new Date(row.triggered_at).getTime(),
  };
  const sent = [], failed = [];
  for (const id of ids) {
    const acct = cfg.accounts.find(a => a.id === id);
    try { await pushoverSend(cfg.token, acct, msg); sent.push(acct.name); }
    catch (e) { failed.push(`${acct.name}: ${e.message}`); }
  }
  const nextMin = k + 1 < steps.length ? Number(steps[k + 1].wait_min) || 0
                : Number(cfg.repeat_min) > 0 ? Number(cfg.repeat_min) : null;
  await pool.query(`
    UPDATE scada_history SET notify_step = $2,
      next_notify_at = CASE WHEN $3::numeric IS NULL THEN NULL ELSE NOW() + ($3::numeric * INTERVAL '1 minute') END,
      notifications = notifications || $4::jsonb
    WHERE history_id = $1`,
    [row.history_id, k, nextMin, JSON.stringify([{ at: new Date().toISOString(), step: k + 1, repeat, sent,
      ...(failed.length ? { error: failed.join('; ') } : {}) }])]);
  if (failed.length) console.warn(`SCADA alarm ${row.history_id}: Pushover failed — ${failed.join('; ')}`);
}

const scadaAlarmPending = new Map();   // alarm_key → ms the condition was first seen
// Lost communication: the newest data time seen per plant side (any of its
// alarm tags). Starts at server start, so a side that is already silent at boot
// alarms comm_min after the restart rather than at once. When every side is
// silent (InfluxDB or the pollers down) one "all plants" alarm is raised
// instead of one per side.
const SCADA_BOOT_MS = Date.now();
const scadaLastSeen = new Map();       // site_id → ms of its newest value
let scadaAllLostAt = 0;                // last tick every side was silent
const SCADA_COMM_RECOVER_MS = 120000;  // after an all-plants outage, wait this long before alarming single sides
let _scadaAlarmBusy = false;
async function scadaAlarmTick() {
  if (_scadaAlarmBusy || !SCADA_CONFIG || !getInfluxQuery()) return;
  _scadaAlarmBusy = true;
  try {
    const cfg = await scadaAlarmSettings();
    const plants = scadaAlarmPlants();
    const { rows: sps } = await pool.query(`SELECT site_id, point, high_sp, low_sp FROM scada_alarms`);
    const spOf = (site, point) => sps.find(r => r.site_id === site && r.point === point) || { high_sp: 0, low_sp: 0 };

    // Every condition to check: { key, active (true/false/null = unknown), delay, ... }
    const conds = [], tags = [];
    for (const plant of plants) for (const s of plant.sides) {
      for (const p of s.points) tags.push(`${s.influxSite}.${p.point}.SCL.PV`);
      for (const pump of s.pumps) tags.push(`${s.influxSite}.${pump}.MTR.Cntrl.Fail`);
      tags.push(`${s.influxSite}.Skid.Fail`);
      tags.push(`${s.influxSite}.${SCADA_DOOR_TAG}`);
    }
    const doorSch = await scadaDoorSchedule();
    const doorArmed = scadaDoorArmed(doorSch);
    let cur = {};
    try { cur = await scadaGetCurrent(tags); }
    catch (e) { console.warn('SCADA alarm check: InfluxDB query failed —', e.message); }   // counts as no data
    const val = t => (cur[t] && cur[t].v != null && isFinite(Number(cur[t].v)) ? Number(cur[t].v) : null);
    const fmt = (v, unit) => `${unit === '°F' ? Math.round(v) : Number(v).toFixed(2)} ${unit}`;
    for (const plant of plants) for (const s of plant.sides) {
      const plantName = `PP ${plant.num}${s.side}`;
      for (const p of s.points) {
        const v = val(`${s.influxSite}.${p.point}.SCL.PV`);
        const sp = spOf(s.site_id, p.point);
        const hi = Number(sp.high_sp) || 0, lo = p.low ? Number(sp.low_sp) || 0 : 0;
        const base = { site_id: s.site_id, plant: plantName, value: v, delay: SCADA_ALARM_DELAY_MS };
        const type = p.point === 'InTmp' ? 'temp' : p.point === 'AirPSI' ? 'psi' : 'level';
        conds.push({ ...base, key: `${s.site_id}:${p.point}:high`, alarm_type: `high_${type}`, setpoint: hi,
          label: `High ${p.label}`, active: !hi ? false : v == null ? null : v >= hi,
          message: v == null ? '' : `${plantName} ${p.label} ${fmt(v, p.unit)} — at or above the high set point of ${fmt(hi, p.unit)}.` });
        if (p.low) conds.push({ ...base, key: `${s.site_id}:${p.point}:low`, alarm_type: `low_${type}`, setpoint: lo,
          label: `Low ${p.label}`, active: !lo ? false : v == null ? null : v <= lo,
          message: v == null ? '' : `${plantName} ${p.label} ${fmt(v, p.unit)} — at or below the low set point of ${fmt(lo, p.unit)}.` });
      }
      for (const pump of s.pumps) {
        const v = val(`${s.influxSite}.${pump}.MTR.Cntrl.Fail`);
        const lbl = s.pumpLabels[pump] || pump;
        conds.push({ site_id: s.site_id, plant: plantName, key: `${s.site_id}:${pump}:mtrfail`, alarm_type: 'motor_fail',
          label: `Pump ${lbl} Motor Control Fail`, value: v, setpoint: null, delay: 0,
          active: v == null ? null : v >= 0.5,
          message: `${plantName} Pump ${lbl} — MTR.Cntrl.Fail is on.` });
      }
      const sv = val(`${s.influxSite}.Skid.Fail`);
      conds.push({ site_id: s.site_id, plant: plantName, key: `${s.site_id}:skidfail`, alarm_type: 'skid_fail',
        label: 'Skid Fail', value: sv, setpoint: null, delay: 0, active: sv == null ? null : sv >= 0.5,
        message: `${plantName} — Skid.Fail is on.` });
      // Door intrusion: State false = door open. Alarms at once while armed (also a
      // door still open when the armed time starts) and latches: it stays open and
      // keeps paging until acknowledged, even if the door is shut again.
      const dRaw = cur[`${s.influxSite}.${SCADA_DOOR_TAG}`];
      const closed = dRaw ? scadaBool(dRaw.v) : null;
      const doorOpen = closed == null ? null : !closed;
      scadaDoorState.set(s.site_id, { open: doorOpen, at: dRaw?.t || null });
      conds.push({ site_id: s.site_id, plant: plantName, key: `${s.site_id}:door`, alarm_type: 'door_intrusion',
        label: 'Door Intrusion', value: null, setpoint: null, delay: 0, latch: true,
        active: !doorArmed ? false : doorOpen,
        message: `${plantName} — a door is open during armed hours (${doorArmed ? `${scadaHm12(doorSch.start)} – ${scadaHm12(doorSch.end)}` : ''}).` });
    }

    // Lost communication (Settings → SCADA Alarms: on/off and minutes)
    const commMs = (Number(cfg.comm_min) || 15) * 60000;
    const sides = plants.flatMap(pl => pl.sides.map(s => ({ ...s, plantName: `PP ${pl.num}${s.side}` })));
    const lost = [];
    for (const s of sides) {
      const prefix = `${s.influxSite}.`;
      const newest = Math.max(SCADA_BOOT_MS, scadaLastSeen.get(s.site_id) || 0,
        ...Object.entries(cur).filter(([t]) => t.startsWith(prefix)).map(([, o]) => Number(o.t) || 0));
      scadaLastSeen.set(s.site_id, newest);
      if (Date.now() - newest >= commMs) lost.push({ s, newest });
    }
    const allLost = sides.length > 1 && lost.length === sides.length;
    const ago = ms => new Date(ms).toLocaleString('en-US', { timeZone: 'America/Los_Angeles', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    const commOn = cfg.comm_enabled !== false;
    if (allLost) scadaAllLostAt = Date.now();
    const recovering = Date.now() - scadaAllLostAt < SCADA_COMM_RECOVER_MS;
    for (const s of sides) {
      const l = lost.find(x => x.s.site_id === s.site_id);
      // While every side is silent the one "All plants" alarm covers it: single-side
      // alarms already open stay open, no new ones start (null = leave as is). Just
      // after that outage ends, sides still silent get a grace period, since pollers
      // come back a few seconds apart.
      const active = !commOn ? false : !l ? false : (allLost || recovering) ? null : true;
      conds.push({ site_id: s.site_id, plant: s.plantName, key: `${s.site_id}:comm`, alarm_type: 'comm_loss',
        label: 'Lost Communication', value: null, setpoint: null, delay: 0, active,
        message: l ? `${s.plantName} — no SCADA data for ${Math.round((Date.now() - l.newest) / 60000)} min (last data ${ago(l.newest)}).` : '' });
    }
    const newestAll = Math.max(0, ...lost.map(l => l.newest));
    conds.push({ site_id: null, plant: 'All plants', key: 'all:comm', alarm_type: 'comm_loss', label: 'Lost Communication',
      value: null, setpoint: null, delay: 0, active: commOn && allLost,
      message: allLost ? `No SCADA data from any pumping plant for ${Math.round((Date.now() - newestAll) / 60000)} min `
        + `(last data ${ago(newestAll)}). InfluxDB or the PLC pollers may be down.` : '' });

    const { rows: open } = await pool.query(`SELECT * FROM scada_history WHERE cleared_at IS NULL`);
    const openByKey = new Map(open.map(r => [r.alarm_key, r]));
    const now = Date.now();
    for (const c of conds) {
      if (c.active === null) { scadaAlarmPending.delete(c.key); continue; }       // no data: leave as is
      if (!c.active) {
        scadaAlarmPending.delete(c.key);
        const o = openByKey.get(c.key);
        // Latching alarms (door intrusion) only clear once acknowledged.
        if (o && !(c.latch && !o.acknowledged_at))
          await pool.query(`UPDATE scada_history SET cleared_at = NOW(), next_notify_at = NULL WHERE history_id = $1`, [o.history_id]);
        continue;
      }
      if (openByKey.has(c.key)) continue;
      if (c.delay) {
        const since = scadaAlarmPending.get(c.key) ?? now;
        scadaAlarmPending.set(c.key, since);
        if (now - since < c.delay) continue;
      }
      scadaAlarmPending.delete(c.key);
      const { rows: [row] } = await pool.query(`
        INSERT INTO scada_history (alarm_key, site_id, plant, alarm_type, label, message, value, setpoint, notify, next_notify_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, CASE WHEN $9 THEN NOW() END) RETURNING *`,
        [c.key, c.site_id, c.plant, c.alarm_type, c.label, c.message, c.value, c.setpoint, !!cfg.enabled]);
      console.log(`SCADA alarm: ${c.plant} ${c.label}${cfg.enabled ? '' : ' (notifications off)'}`);
      openByKey.set(c.key, row);
    }

    // Pushover: anything due (new alarms are due at once)
    if (cfg.enabled) {
      const { rows: due } = await pool.query(`
        SELECT * FROM scada_history WHERE notify AND cleared_at IS NULL AND acknowledged_at IS NULL
          AND next_notify_at IS NOT NULL AND next_notify_at <= NOW() ORDER BY triggered_at`);
      for (const r of due) await scadaAlarmNotify(r, r.notify_step + 1, cfg);
    }
  } catch (err) {
    console.error('SCADA alarm check failed:', err.message);
  } finally {
    _scadaAlarmBusy = false;
  }
}

const SCADA_HISTORY_COLS = `history_id, alarm_key, site_id, plant, alarm_type, label, message, value, setpoint,
  triggered_at, cleared_at, acknowledged_at, acknowledged_by, notify, notifications`;

// Alarms tab: setpoints, open / unacknowledged alarms and the recent log.
app.get('/api/scada/alarms', requireAuth, requireScadaAccess, async (req, res) => {
  if (!SCADA_CONFIG) return res.status(503).json({ error: 'SCADA not configured' });
  try {
    const cfg = await scadaAlarmSettings();
    const { rows: sps } = await pool.query(`SELECT site_id, point, high_sp, low_sp, updated_by, updated_at FROM scada_alarms`);
    const plants = scadaAlarmPlants().map(p => ({ num: p.num, name: p.name,
      sides: p.sides.map(s => ({ site_id: s.site_id, side: s.side, name: s.name,
        points: s.points.map(pt => {
          const sp = sps.find(r => r.site_id === s.site_id && r.point === pt.point);
          return { point: pt.point, label: pt.label, unit: pt.unit, high: pt.high, low: pt.low,
            high_sp: sp ? Number(sp.high_sp) : 0, low_sp: sp ? Number(sp.low_sp) : 0,
            updated_by: sp?.updated_by || null, updated_at: sp?.updated_at || null };
        }),
        door: scadaDoorState.get(s.site_id)?.open ?? null })) }));
    const doorSch = await scadaDoorSchedule();
    const { rows: active } = await pool.query(`SELECT ${SCADA_HISTORY_COLS} FROM scada_history
      WHERE cleared_at IS NULL OR acknowledged_at IS NULL ORDER BY triggered_at DESC LIMIT 200`);
    // Today's alarms (since midnight Pacific); a plant's full history is /history
    const { rows: recent } = await pool.query(`SELECT ${SCADA_HISTORY_COLS} FROM scada_history
      WHERE triggered_at >= (date_trunc('day', NOW() AT TIME ZONE 'America/Los_Angeles') AT TIME ZONE 'America/Los_Angeles')
      ORDER BY triggered_at DESC LIMIT 300`);
    res.json({ enabled: !!cfg.enabled, ready: !!cfg.token && (cfg.steps || []).length > 0,
      influx: !!getInfluxQuery(), delay_sec: SCADA_ALARM_DELAY_MS / 1000,
      comm_enabled: cfg.comm_enabled !== false, comm_min: Number(cfg.comm_min) || 15,
      door: { start: doorSch.start || '', end: doorSch.end || '', updated_by: doorSch.updated_by || null,
        updated_at: doorSch.updated_at || null, armed: scadaDoorArmed(doorSch) },
      plants, active, recent });
  } catch (err) { handleErr(res, err); }
});

// Every alarm from one pumping plant (all its sides), newest first, in pages.
// ?plant=N  &before=<history_id> for the next page  &limit (default 50, max 200)
app.get('/api/scada/alarms/history', requireAuth, requireScadaAccess, async (req, res) => {
  const plant = scadaAlarmPlants().find(p => String(p.num) === String(req.query.plant));
  if (!plant) return res.status(400).json({ error: 'Unknown pumping plant' });
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200);
  const before = parseInt(req.query.before, 10);
  const params = [plant.sides.map(s => s.site_id), limit + 1];
  let where = 'site_id = ANY($1)';
  if (Number.isInteger(before) && before > 0) { params.push(before); where += ' AND history_id < $3'; }
  try {
    const { rows } = await pool.query(`SELECT ${SCADA_HISTORY_COLS} FROM scada_history
      WHERE ${where} ORDER BY history_id DESC LIMIT $2`, params);
    res.json({ plant: plant.num, alarms: rows.slice(0, limit), more: rows.length > limit });
  } catch (err) { handleErr(res, err); }
});

// Door intrusion armed time range (anyone with SCADA access, like set points).
// Both blank = door alarms off; start = end = armed all day.
app.put('/api/scada/alarms/door-schedule', requireAuth, requireScadaAccess, async (req, res) => {
  const start = String(req.body?.start ?? '').trim(), end = String(req.body?.end ?? '').trim();
  if ((start || end) && !(SCADA_TIME_RE.test(start) && SCADA_TIME_RE.test(end)))
    return res.status(400).json({ error: 'Enter both a start and an end time (or leave both blank to turn door alarms off)' });
  const val = { start, end, updated_by: req.user.full_name || req.user.username, updated_at: new Date().toISOString() };
  try {
    await pool.query(`INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, NOW())
      ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = NOW()`, [SCADA_DOOR_KEY, JSON.stringify(val)]);
    res.json({ ...val, armed: scadaDoorArmed(val) });
  } catch (err) { handleErr(res, err); }
});

// Save setpoints (anyone with SCADA access). 0 or blank = that alarm is off.
app.put('/api/scada/alarms/setpoints', requireAuth, requireScadaAccess, async (req, res) => {
  const list = Array.isArray(req.body?.setpoints) ? req.body.setpoints : [];
  const valid = new Map();
  for (const p of scadaAlarmPlants()) for (const s of p.sides) for (const pt of s.points) valid.set(`${s.site_id}:${pt.point}`, pt);
  const rows = [];
  for (const sp of list) {
    const pt = valid.get(`${sp?.site_id}:${sp?.point}`);
    if (!pt) return res.status(400).json({ error: 'Unknown alarm point' });
    const hi = scadaAlarmNum(sp.high_sp), lo = pt.low ? scadaAlarmNum(sp.low_sp) : 0;
    if (Math.abs(hi) > 100000 || Math.abs(lo) > 100000) return res.status(400).json({ error: 'Set point out of range' });
    if (hi && lo && lo >= hi) return res.status(400).json({ error: `${pt.label}: the low set point must be below the high one` });
    rows.push([sp.site_id, sp.point, hi, lo]);
  }
  if (!rows.length) return res.status(400).json({ error: 'Nothing to save' });
  const who = req.user.full_name || req.user.username;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const [site, point, hi, lo] of rows) {
      await client.query(`
        INSERT INTO scada_alarms (site_id, point, high_sp, low_sp, updated_by, updated_at)
        VALUES ($1,$2,$3,$4,$5,NOW())
        ON CONFLICT (site_id, point) DO UPDATE SET high_sp = EXCLUDED.high_sp, low_sp = EXCLUDED.low_sp,
          updated_by = EXCLUDED.updated_by, updated_at = NOW()
        WHERE scada_alarms.high_sp IS DISTINCT FROM EXCLUDED.high_sp OR scada_alarms.low_sp IS DISTINCT FROM EXCLUDED.low_sp`,
        [site, point, hi, lo, who]);
    }
    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (err) { await client.query('ROLLBACK').catch(() => {}); handleErr(res, err); }
  finally { client.release(); }
});

// Acknowledge one alarm, or all open ones (id = 'all'). Anyone with SCADA access.
app.post('/api/scada/alarms/:id/ack', requireAuth, requireScadaAccess, async (req, res) => {
  const all = req.params.id === 'all';
  const id = parseInt(req.params.id, 10);
  if (!all && !(id > 0)) return res.status(400).json({ error: 'Invalid id' });
  const who = req.user.full_name || req.user.username;
  try {
    const { rows } = await pool.query(`
      UPDATE scada_history SET acknowledged_at = NOW(), acknowledged_by = $1, next_notify_at = NULL
      WHERE acknowledged_at IS NULL AND ${all ? 'TRUE' : 'history_id = $2'}
      RETURNING history_id`, all ? [who] : [who, id]);
    if (!all && !rows.length) {
      const { rows: [r] } = await pool.query(`SELECT acknowledged_by FROM scada_history WHERE history_id = $1`, [id]);
      if (!r) return res.status(404).json({ error: 'Alarm not found' });
      return res.json({ ok: true, already: true, acknowledged_by: r.acknowledged_by });
    }
    res.json({ ok: true, count: rows.length });
  } catch (err) { handleErr(res, err); }
});

// ── Settings → SCADA Alarms (supervisor / admin) ──
const PUSHOVER_KEY_RE = /^[A-Za-z0-9]{30}$/;
app.get('/api/settings/scada-alarms', requireAuth, requireRole(...SCADA_ALARM_ROLES), async (req, res) => {
  try {
    const { token, ...cfg } = await scadaAlarmSettings();
    res.json({ ...cfg, token_set: !!token, token_hint: token ? `…${token.slice(-4)}` : '' });
  } catch (err) { handleErr(res, err); }
});

function scadaAlarmCleanSettings(b) {
  const err = m => { const e = new Error(m); e.status = 400; throw e; };
  const accounts = (Array.isArray(b.accounts) ? b.accounts : []).map(a => {
    const name = String(a?.name || '').trim().slice(0, 60);
    const user_key = String(a?.user_key || '').trim();
    const device = String(a?.device || '').trim();
    const id = String(a?.id || '').trim();
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(id)) err('Bad account id');
    if (!name) err('Each Pushover account needs a name');
    if (!PUSHOVER_KEY_RE.test(user_key)) err(`${name}: a Pushover user or group key is 30 letters and numbers`);
    if (device && !/^[A-Za-z0-9_-]{1,25}$/.test(device)) err(`${name}: device names are letters, numbers, - and _ (25 max)`);
    return { id, name, user_key, device };
  });
  if (accounts.length > 30) err('Too many accounts');
  if (new Set(accounts.map(a => a.id)).size !== accounts.length) err('Duplicate account id');
  const steps = (Array.isArray(b.steps) ? b.steps : []).map((s, i) => {
    if (!accounts.some(a => a.id === s?.account_id)) err(`Call order step ${i + 1}: choose an account`);
    const wait = i === 0 ? 0 : Number(s.wait_min);
    if (i > 0 && (!Number.isInteger(wait) || wait < 1 || wait > 240)) err(`Call order step ${i + 1}: wait 1–240 minutes`);
    return { account_id: s.account_id, wait_min: wait };
  });
  if (steps.length > 20) err('Too many call order steps');
  const repeat = Number(b.repeat_min ?? 0);
  if (!Number.isInteger(repeat) || repeat < 0 || repeat > 240) err('Repeat: 0–240 minutes');
  const app_url = String(b.app_url || '').trim();
  if (app_url && !/^https?:\/\/[^\s]{1,200}$/.test(app_url)) err('WaterMark address must start with http:// or https://');
  const comm_min = Number(b.comm_min ?? 15);
  if (!Number.isInteger(comm_min) || comm_min < 5 || comm_min > 240) err('Lost communication: 5–240 minutes');
  return { enabled: !!b.enabled, accounts, steps, repeat_min: repeat, app_url, comm_enabled: b.comm_enabled !== false, comm_min };
}

app.put('/api/settings/scada-alarms', requireAuth, requireRole(...SCADA_ALARM_ROLES), async (req, res) => {
  let clean;
  try { clean = scadaAlarmCleanSettings(req.body || {}); }
  catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
  const token = String(req.body?.token || '').trim();
  if (token && !PUSHOVER_KEY_RE.test(token)) return res.status(400).json({ error: 'A Pushover app token is 30 letters and numbers' });
  try {
    await pool.query(`INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, NOW())
      ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = NOW()`, [SCADA_ALARM_SETTINGS_KEY, JSON.stringify(clean)]);
    if (token) await pool.query(`INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, NOW())
      ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = NOW()`, [SCADA_PUSHOVER_TOKEN_KEY, token]);
    _scadaAlarmCfg = null;
    const { token: t, ...cfg } = await scadaAlarmSettings();
    res.json({ ...cfg, token_set: !!t, token_hint: t ? `…${t.slice(-4)}` : '' });
  } catch (err) { handleErr(res, err); }
});

// Test message to one account. Uses the token typed in (not yet saved) if given.
app.post('/api/settings/scada-alarms/test', requireAuth, requireRole(...SCADA_ALARM_ROLES), async (req, res) => {
  const cfg = await scadaAlarmSettings().catch(() => null);
  const token = String(req.body?.token || '').trim() || cfg?.token;
  const user_key = String(req.body?.user_key || '').trim();
  const device = String(req.body?.device || '').trim();
  if (!token) return res.status(400).json({ error: 'Enter the Pushover app token first' });
  if (!PUSHOVER_KEY_RE.test(token)) return res.status(400).json({ error: 'A Pushover app token is 30 letters and numbers' });
  if (!PUSHOVER_KEY_RE.test(user_key)) return res.status(400).json({ error: 'A Pushover user key is 30 letters and numbers' });
  if (device && !/^[A-Za-z0-9_-]{1,25}$/.test(device)) return res.status(400).json({ error: 'Bad device name' });
  try {
    await pushoverSend(token, { user_key, device }, { title: 'WaterMark test alarm',
      message: `Test from SCADA Alarms settings, sent by ${req.user.full_name || req.user.username}.`, url: cfg?.app_url || '' });
    res.json({ ok: true });
  } catch (e) { res.status(502).json({ error: e.message }); }
});

// ── Start ─────────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 4000;
app.listen(PORT, () => {
  console.log(`Field Ops server running on http://localhost:${PORT}`);
  pool.query('SELECT 1').then(() => console.log('Database connected')).catch(e => console.error('DB connection failed:', e.message));
});
