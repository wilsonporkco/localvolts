// ─────────────────────────────────────────────────────────────────────────────
// Netlify scheduled function: /.netlify/functions/battery-auto
// Runs every 5 minutes via netlify.toml cron schedule.
//
// Place this file at:  netlify/functions/battery-auto.js
//
// What it does:
//   1. Reads battery auto-rule settings from Supabase (key: batt_rules)
//   2. If auto-rule is disabled, exits immediately
//   3. Fetches current LocalVolts import price for the configured NMI
//   4. Fetches current battery SOC from Sigenergy energyFlow
//   5. Decides action:
//        • Price ≤ threshold AND SOC < maxSoc  → grid charge the battery
//        • SOC ≥ maxSoc                        → stop charging (return to self-consume)
//        • Price > threshold AND battery was grid-charging → return to self-consume
//   6. Writes a log entry to Supabase (key: batt_auto_log) for dashboard display
//
// Required Netlify env vars:
//   SIGEN_APP_KEY       — Sigenergy API key
//   SIGEN_APP_SECRET    — Sigenergy API secret
//   SUPABASE_URL        — your Supabase project URL
//   SUPABASE_ANON_KEY   — Supabase anon/service key
//   LV_PROXY_URL        — full URL of your LocalVolts proxy function
//                         e.g. https://your-site.netlify.app/.netlify/functions/proxy
//
// Optional:
//   SIGEN_BASE_URL      — override Sigenergy REST base (default: https://api-aus.sigencloud.com)
//   SIGEN_MQTT_HOST     — override MQTT broker host (default: mqtt-aus.sigencloud.com)
// ─────────────────────────────────────────────────────────────────────────────

'use strict';

// ── Config ───────────────────────────────────────────────────────────────────
const SUPABASE_URL     = process.env.SUPABASE_URL || 'https://zmljvelkbhzalrniebhz.supabase.co';
const SUPABASE_KEY     = process.env.SUPABASE_ANON_KEY || process.env.SUPABASE_SERVICE_KEY;
const SIGEN_APP_KEY    = process.env.SIGEN_APP_KEY;
const SIGEN_APP_SECRET = process.env.SIGEN_APP_SECRET;
const LV_PROXY_URL     = process.env.LV_PROXY_URL;     // LocalVolts proxy endpoint

// Internal URL of the sigenergy function (same Netlify site)
// Falls back to reading SIGEN_* vars directly if not set.
const SIGEN_PROXY_URL  = process.env.SIGEN_PROXY_URL   // e.g. https://your-site.netlify.app/.netlify/functions/sigenergy
                      || null;

// ── Supabase helpers ──────────────────────────────────────────────────────────
const SB_TABLE  = 'lv_settings';
const SB_KEY_COL = 'key';
const SB_VAL_COL = 'value';

async function sbGet(key) {
  if (!SUPABASE_URL || !SUPABASE_KEY) return null;
  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/${SB_TABLE}?${SB_KEY_COL}=eq.${encodeURIComponent(key)}&select=${SB_VAL_COL}&limit=1`,
    { headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}` } }
  );
  if (!res.ok) return null;
  const rows = await res.json();
  if (!rows || !rows.length) return null;
  const raw = rows[0][SB_VAL_COL];
  try { return typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { return raw; }
}

async function sbSet(key, value) {
  if (!SUPABASE_URL || !SUPABASE_KEY) return;
  const body = JSON.stringify({ [SB_KEY_COL]: key, [SB_VAL_COL]: JSON.stringify(value) });
  await fetch(`${SUPABASE_URL}/rest/v1/${SB_TABLE}`, {
    method:  'POST',
    headers: {
      apikey:          SUPABASE_KEY,
      Authorization:  `Bearer ${SUPABASE_KEY}`,
      'Content-Type':  'application/json',
      Prefer:          'resolution=merge-duplicates'
    },
    body
  });
}

// ── Sigenergy helpers ─────────────────────────────────────────────────────────
// These call sigenergy.js inline (shared code pattern) rather than over HTTP
// to avoid needing to know the site URL. We import the same logic directly.

const BASE      = process.env.SIGEN_BASE_URL  || 'https://api-aus.sigencloud.com';
const MQTT_HOST = process.env.SIGEN_MQTT_HOST || 'mqtt-aus.sigencloud.com';
const MQTT_PORT = parseInt(process.env.SIGEN_MQTT_PORT || '1883', 10);

let _cachedToken = null;
let _tokenExpiry = 0;

async function getToken() {
  if (_cachedToken && Date.now() < _tokenExpiry - 300_000) return _cachedToken;

  const keyB64 = Buffer.from(`${SIGEN_APP_KEY}:${SIGEN_APP_SECRET}`).toString('base64');
  const res    = await fetch(`${BASE}/openapi/auth/login/key`, {
    method:  'POST',
    headers: { 'Content-Type': 'application/json' },
    body:    JSON.stringify({ key: keyB64 })
  });
  const json = await res.json();
  if (json.code !== 0) throw new Error(`Sigenergy auth failed (code ${json.code}): ${json.msg}`);

  let data = json.data;
  if (typeof data === 'string') data = JSON.parse(data);
  _cachedToken = data.accessToken;
  _tokenExpiry = Date.now() + ((data.expiresIn ?? 43199) * 1000);
  return _cachedToken;
}

async function sigenGet(path, params = {}) {
  const token = await getToken();
  const qs    = Object.keys(params).length ? '?' + new URLSearchParams(params).toString() : '';
  const res   = await fetch(`${BASE}${path}${qs}`, {
    headers: { Authorization: `Bearer ${token}` }
  });
  if (res.status === 429) throw new Error('Sigenergy rate limit hit');
  return res.json();
}

async function sigenPost(path, body) {
  const token = await getToken();
  const res   = await fetch(`${BASE}${path}`, {
    method:  'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body:    JSON.stringify(body)
  });
  if (res.status === 429) throw new Error('Sigenergy rate limit hit');
  return res.json();
}

// ── Consumer API (mySigen app credentials) ────────────────────────────────────
// Uses username/password with AES encryption — bypasses developer API restrictions.
const crypto           = require('crypto');
const CBASE            = process.env.SIGEN_CONSUMER_BASE_URL || 'https://api-aus.sigencloud.com';
const SIGEN_USERNAME   = process.env.SIGEN_USERNAME;
const SIGEN_PASSWORD   = process.env.SIGEN_PASSWORD;
const CONSUMER_STATION = process.env.SIGEN_CONSUMER_STATION_ID;  // numeric stationId

let _consumerToken     = null;
let _consumerExpiry    = 0;
let _consumerStationId = CONSUMER_STATION || null;

function encryptSigenPassword(password) {
  const key    = Buffer.from('sigensigensigenp', 'utf8');
  const iv     = Buffer.from('sigensigensigenp', 'latin1');
  const cipher = crypto.createCipheriv('aes-128-cbc', key, iv);
  return cipher.update(password, 'utf8', 'base64') + cipher.final('base64');
}

async function getConsumerToken() {
  if (_consumerToken && Date.now() < _consumerExpiry - 300_000) return _consumerToken;
  if (!SIGEN_USERNAME || !SIGEN_PASSWORD) throw new Error('SIGEN_USERNAME / SIGEN_PASSWORD not set');
  const encPwd = encryptSigenPassword(SIGEN_PASSWORD);
  const res = await fetch(`${CBASE}/auth/oauth/token`, {
    method:  'POST',
    headers: {
      'Content-Type':  'application/x-www-form-urlencoded',
      'Authorization': 'Basic ' + Buffer.from('sigen:sigen').toString('base64')
    },
    body: new URLSearchParams({ username: SIGEN_USERNAME, password: encPwd, grant_type: 'password' }).toString()
  });
  const json = await res.json();
  if (!json.data || !json.data.access_token) throw new Error(`Consumer auth failed: ${JSON.stringify(json)}`);
  _consumerToken  = json.data.access_token;
  _consumerExpiry = Date.now() + ((json.data.expires_in ?? 3600) * 1000);
  return _consumerToken;
}

async function getConsumerStationId(cToken) {
  if (_consumerStationId) return _consumerStationId;
  const res  = await fetch(`${CBASE}/device/owner/station/home`, {
    headers: { 'Authorization': `Bearer ${cToken}` }
  });
  const json = await res.json();
  const id   = json.data && json.data.stationId;
  if (!id) throw new Error('Could not get consumer stationId: ' + JSON.stringify(json));
  _consumerStationId = id;
  return id;
}

async function consumerSetMode(operationMode, _retry) {
  const cToken    = await getConsumerToken();
  const stationId = await getConsumerStationId(cToken);
  const res = await fetch(`${CBASE}/device/energy-profile/mode`, {
    method:  'PUT',
    headers: { 'Authorization': `Bearer ${cToken}`, 'Content-Type': 'application/json' },
    body:    JSON.stringify({ stationId, operationMode, profileId: -1 })
  });
  const json = await res.json();
  if (json.code !== 0 && json.code !== undefined) {
    // Code 1000 = already in this mode — treat as success
    if (json.code === 1000) return json;
    // Code 2090 = token expired — clear cache and retry once
    if (json.code === 2090 && !_retry) {
      _consumerToken = null; _consumerExpiry = 0;
      _consumerStationId = CONSUMER_STATION || null;
      return consumerSetMode(operationMode, true);
    }
    throw new Error(`Set mode failed (code ${json.code}): ${json.msg || 'unknown'}`);
  }
  return json;
}

// ── Solcast solar forecast ────────────────────────────────────────────────────
const SOLCAST_API_KEY     = process.env.SOLCAST_API_KEY;
const SOLCAST_RESOURCE_ID = process.env.SOLCAST_RESOURCE_ID || '912e-7f52-3ffe-f8cf';
const SOLCAST_CACHE_MAX_AGE_MS = 60 * 60 * 1000; // 1 hour during daylight — 10 calls/day on free tier
const SOLCAST_DAY_START_H = 6;  // 6am Brisbane (AEST = UTC+10)
const SOLCAST_DAY_END_H   = 16; // 4pm Brisbane

function isBrisbaneDaytime(now) {
  // Queensland never observes DST — always UTC+10
  const brisHour = new Date(now + 10 * 60 * 60 * 1000).getUTCHours();
  return brisHour >= SOLCAST_DAY_START_H && brisHour < SOLCAST_DAY_END_H;
}

// Returns avg pv_estimate (kW) over the next 2 hours, or null if unavailable.
// Only fetches from Solcast during daylight hours (6am–4pm Brisbane) once per hour.
// Outside daylight, returns the last cached value without making an API call.
async function getSolcastForecast() {
  if (!SOLCAST_API_KEY) return null;

  let cache = null;
  try { cache = await sbGet('solcast_cache'); } catch(e) {}
  const now = Date.now();
  const cacheAge = cache && cache.fetchedAt ? (now - new Date(cache.fetchedAt).getTime()) : Infinity;
  const cacheValid = cacheAge < SOLCAST_CACHE_MAX_AGE_MS;

  // Outside daylight hours — always use cache (no API call)
  if (!isBrisbaneDaytime(now)) {
    return cache ? calcAvg2h(cache.forecasts, now) : null;
  }

  // During daylight — use cache if still fresh
  if (cacheValid) return calcAvg2h(cache.forecasts, now);

  // Cache stale — fetch fresh from Solcast
  try {
    const url = `https://api.solcast.com.au/rooftop_sites/${SOLCAST_RESOURCE_ID}/forecasts?format=json&hours=24`;
    const res  = await fetch(url, { headers: { Authorization: `Bearer ${SOLCAST_API_KEY}` } });
    if (!res.ok) {
      console.log(`[battery-auto] Solcast API returned ${res.status}`);
      return cache ? calcAvg2h(cache.forecasts, now) : null;
    }
    const json = await res.json();
    const forecasts = json.forecasts || [];
    if (forecasts.length) {
      await sbSet('solcast_cache', { fetchedAt: new Date().toISOString(), forecasts });
      console.log(`[battery-auto] Solcast forecast updated (${forecasts.length} periods)`);
      return calcAvg2h(forecasts, now);
    }
  } catch(e) {
    console.log('[battery-auto] Solcast fetch failed:', e.message);
  }
  return cache ? calcAvg2h(cache.forecasts, now) : null;
}

function calcAvg2h(forecasts, now) {
  if (!forecasts || !forecasts.length) return null;
  const upcoming = forecasts
    .filter(f => new Date(f.period_end).getTime() > now)
    .slice(0, 4); // next 4 × 30-min periods = 2 hours
  if (!upcoming.length) return null;
  const sum = upcoming.reduce((s, f) => s + (f.pv_estimate || 0), 0);
  return sum / upcoming.length;
}

// ── LocalVolts price fetch ────────────────────────────────────────────────────
// Returns { importPrice, exportPrice } both in c/kWh.
// Tries all stored lv_accounts in parallel (same as apiFetch in the frontend)
// so the right account's credentials are always used regardless of which NMI.
async function getLvPrices(nmi) {
  if (!LV_PROXY_URL) throw new Error('LV_PROXY_URL env var not set');

  // Load all accounts from Supabase so we use the right credentials for this NMI
  let accounts = [];
  try {
    const stored = await sbGet('lv_accounts');
    if (Array.isArray(stored) && stored.length) accounts = stored;
  } catch(e) {}
  // Always include a default-credential attempt
  if (!accounts.length) accounts = [{}];

  // Query all accounts in parallel, pick the row that matches our NMI
  const results = await Promise.allSettled(accounts.map(async acc => {
    const qs = new URLSearchParams({ NMI: nmi });
    if (acc.apikey)  qs.set('_apikey',  acc.apikey);
    if (acc.partner) qs.set('_partner', acc.partner);
    const res = await fetch(`${LV_PROXY_URL}?${qs}`);
    if (!res.ok) return null;
    const data = await res.json();
    const rows = Array.isArray(data) ? data.filter(r => r.NMI) : [];
    return rows.find(r => r.NMI === nmi) || null;
  }));

  const row = results.map(r => r.value).find(r => r && r.NMI === nmi);
  if (!row) throw new Error('No price data returned for NMI ' + nmi);
  const importPrice = parseFloat(row.costsAllVarRate);
  const exportPrice = parseFloat(row.earningsAllVarRate);
  if (isNaN(importPrice)) throw new Error('price field unavailable');
  return { importPrice, exportPrice };
}

async function setGridChargeMode(_retry) {
  const cTok     = await getConsumerToken();
  const cStation = await getConsumerStationId(cTok);
  const modesRes = await fetch(`${CBASE}/device/energy-profile/mode/all/${cStation}`, {
    headers: { 'Authorization': `Bearer ${cTok}` }
  });
  const modesJson = await modesRes.json();
  const profiles  = (modesJson.data && modesJson.data.energyProfileItems) || [];
  const gcProfile = profiles.find(p => p.name && p.name.toLowerCase().replace(/\s/g,'') === 'gridcharge');
  if (gcProfile) {
    const res = await fetch(`${CBASE}/device/energy-profile/mode`, {
      method: 'PUT',
      headers: { 'Authorization': `Bearer ${cTok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ stationId: cStation, operationMode: 9, profileId: gcProfile.profileId })
    });
    const json = await res.json();
    if (json.code === 2090 && !_retry) {
      _consumerToken = null; _consumerExpiry = 0; _consumerStationId = CONSUMER_STATION || null;
      return setGridChargeMode(true);
    }
    return { result: json, profileId: gcProfile.profileId };
  } else {
    return { result: await consumerSetMode(2), fallback: true };
  }
}

// ── Main handler ─────────────────────────────────────────────────────────────
exports.handler = async (event) => {
  // Support both scheduled runs and manual HTTP triggers (POST from UI)
  if (event && event.httpMethod === 'OPTIONS') return { statusCode: 200, body: '' };
  const startTime = new Date().toISOString();
  const logEntry  = { ts: startTime, action: 'none', reason: '', error: null };

  try {
    // 1 ── Load rule settings from Supabase
    const rules = await sbGet('batt_rules');
    const autoEnabled = rules && rules.enabled;
    // Note: we continue even when disabled so SOC/price history is always recorded

    const threshold          = parseFloat((rules||{}).threshold          ?? 5);
    const minSoc             = parseFloat((rules||{}).minSoc             ?? 15);
    const maxSoc             = parseFloat((rules||{}).maxSoc             ?? 90);
    const sellThreshold      = parseFloat((rules||{}).sellThreshold      ?? 20);
    const sellMinSoc         = parseFloat((rules||{}).sellMinSoc         ?? 20);
    const sellStopSoc        = parseFloat((rules||{}).sellStopSoc        ?? 20);
    const sellEnabled        = (rules||{}).sellEnabled !== false;
    const solarSkipEnabled   = !!(rules||{}).solarSkipEnabled;
    const solarSkipThreshold = parseFloat((rules||{}).solarSkipThreshold ?? 2);

    // 2 ── Identify NMI
    const systemId = (rules||{}).systemId || null;
    let nmi        = (rules||{}).nmi      || null;
    if (!nmi) {
      try {
        const systems = await sbGet('sigen_systems');
        if (Array.isArray(systems) && systems.length) {
          const sys = (systemId && systems.find(s => s.systemId === systemId && s.nmi))
                   || systems.find(s => s.nmi);
          if (sys && sys.nmi) nmi = String(sys.nmi);
        }
      } catch (e) {}
    }

    // 3 ── Get current SOC (always — needed for history even when auto is off)
    const cTok     = await getConsumerToken();
    const cStation = await getConsumerStationId(cTok);
    let soc = -1;
    try {
      const flowRes  = await fetch(`${CBASE}/device/sigen/station/energyflow?id=${cStation}`, {
        headers: { 'Authorization': `Bearer ${cTok}` }
      });
      const flowText = await flowRes.text();
      if (flowText && flowText.trim()) {
        const flowJson = JSON.parse(flowText);
        let flow = flowJson.data || flowJson;
        if (typeof flow === 'string') flow = JSON.parse(flow);
        soc = parseFloat(flow.batterySoc ?? flow.soc ?? flow.storageSoc ?? -1);
      }
    } catch(e) {
      console.log('[battery-auto] consumer energyFlow failed:', e.message);
    }
    if (soc < 0 && systemId) {
      try {
        const flowJson2 = await sigenGet(`/openapi/systems/${systemId}/energyFlow`, { systemId });
        if (flowJson2.code === 0) {
          let flow2 = flowJson2.data;
          if (typeof flow2 === 'string') flow2 = JSON.parse(flow2);
          soc = parseFloat(flow2.batterySoc ?? flow2.soc ?? -1);
        }
      } catch(e) {}
    }
    logEntry.soc = soc;

    // 4 ── Get current LocalVolts prices (always — needed for history)
    let importPrice = NaN, exportPrice = NaN;
    if (nmi) {
      try { ({ importPrice, exportPrice } = await getLvPrices(nmi)); } catch(e) { logEntry.error = e.message; }
    }
    logEntry.price         = importPrice;
    logEntry.exportPrice   = exportPrice;
    logEntry.threshold     = threshold;
    logEntry.sellThreshold = sellThreshold;

    // 4b ── Fetch solar forecast (cached — max 1 Solcast API call per 3 hours)
    let solarForecastKw = null;
    try { solarForecastKw = await getSolcastForecast(); } catch(e) {}
    logEntry.solarForecastKw = solarForecastKw;

    // 5 ── Mode control — only when auto is enabled and we have NMI + valid SOC
    if (!autoEnabled) {
      logEntry.reason = 'Auto-rule disabled';
    } else if (!nmi) {
      logEntry.reason = 'No NMI mapped — set it in Battery → Settings';
      logEntry.error  = 'missing_nmi';
    } else if (soc < 0) {
      logEntry.reason = 'Could not read SOC from energyFlow response';
      logEntry.error  = 'soc_unavailable';
    } else {
      const isCheap      = importPrice <= threshold;
      const socTooHigh   = soc >= maxSoc;
      const socTooLow    = soc <= minSoc;
      const canSell      = !isNaN(exportPrice) && exportPrice >= sellThreshold && soc > sellMinSoc;
      const sellFloor    = soc <= sellStopSoc;
      const solarSkipping = solarSkipEnabled && solarForecastKw !== null && solarForecastKw >= solarSkipThreshold;

      if (sellEnabled && canSell && !sellFloor) {
        logEntry.action = 'feed_in';
        logEntry.reason = `Export ${exportPrice.toFixed(2)} c/kWh ≥ sell threshold ${sellThreshold} c/kWh, SOC ${soc.toFixed(1)}% > floor ${sellMinSoc}%`;
        logEntry.cmdResult = await consumerSetMode(5);

      } else if (solarSkipping && isCheap) {
        logEntry.action = 'self_consume';
        logEntry.reason = `Solar skip: forecast ${solarForecastKw.toFixed(1)} kW ≥ ${solarSkipThreshold} kW — letting solar charge battery`;

      } else if (isCheap && !socTooHigh && !socTooLow) {
        logEntry.action = 'grid_charge';
        logEntry.reason = `Import ${importPrice.toFixed(2)} c/kWh ≤ threshold ${threshold} c/kWh, SOC ${soc.toFixed(1)}% < max ${maxSoc}%`;
        const gcResult = await setGridChargeMode();
        logEntry.cmdResult = gcResult.result;
        if (gcResult.profileId) logEntry.profileId = gcResult.profileId;
        if (gcResult.fallback)  logEntry.reason += ' (GridCharge profile not found — used TOU fallback)';

      } else {
        logEntry.action = 'self_consume';
        logEntry.reason = socTooHigh
          ? `SOC ${soc.toFixed(1)}% ≥ max ${maxSoc}% — returning to TOU`
          : `Price ${importPrice.toFixed(2)} c/kWh > threshold — returning to TOU`;
        logEntry.cmdResult = await consumerSetMode(2);
      }
    }

  } catch (err) {
    logEntry.action = 'error';
    logEntry.error  = err.message;
    console.error('[battery-auto]', err.message);
  }

  // 6 ── Write log to Supabase (also keeps last-run visible in dashboard)
  await sbSet('batt_auto_log', logEntry);

  // 7 ── Append to rolling 72h history (max 864 readings @ 5-min intervals)
  try {
    const hist = await sbGet('batt_history') || [];
    hist.push({
      ts:          logEntry.ts,
      soc:         logEntry.soc,
      price:       logEntry.price,
      exportPrice: logEntry.exportPrice,
      action:      logEntry.action
    });
    // Keep last 864 entries (72h at 5-min intervals)
    if (hist.length > 864) hist.splice(0, hist.length - 864);
    await sbSet('batt_history', hist);
  } catch(e) { console.log('[battery-auto] history write failed:', e.message); }

  return { statusCode: 200 };
};
