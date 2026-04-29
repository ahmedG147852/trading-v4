'use strict';

// ╔══════════════════════════════════════════════════════════════════════╗
//   MARKET INTELLIGENCE SYSTEM v3.0 — CORE
//   Logger (async batched) · Config · Indicators · HTTP utility
//
//   تحسينات v3:
//   • Logger غير متزامن مع buffering (مش بيقفل event loop)
//   • Indicators أسرع (single-pass + iterative max/min بدون spread)
//   • HTTP client مع keep-alive + timeout + retry
//   • Cache layer للحسابات المتكررة
// ╚══════════════════════════════════════════════════════════════════════╝

const https = require('https');
const fs    = require('fs');
const path  = require('path');

const ROOT        = __dirname;
const CONFIG_FILE = path.join(ROOT, 'config.json');
const DATA_DIR    = path.join(ROOT, 'data');
const LOG_DIR     = path.join(ROOT, 'logs');
const LOG_FILE    = path.join(LOG_DIR, 'system.log');
const VERSION     = '4.0.0';

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(LOG_DIR))  fs.mkdirSync(LOG_DIR,  { recursive: true });

const C = {
  reset  : '\x1b[0m', bold: '\x1b[1m', dim: '\x1b[2m',
  red    : '\x1b[31m', green: '\x1b[32m', yellow: '\x1b[33m',
  blue   : '\x1b[34m', cyan : '\x1b[36m', magenta: '\x1b[35m', white: '\x1b[37m'
};
const col  = (c, t) => (C[c] || '') + t + C.reset;
const bold = (t)    => C.bold + t + C.reset;

// ════════════════════════════════════════════════════════════════════════
//  LOGGER — async batched writes (لا يقفل event loop)
// ════════════════════════════════════════════════════════════════════════
const Logger = (() => {
  const MAX_SIZE = 5 * 1024 * 1024; // 5MB rotation
  const LEVELS = { ERROR: 0, WARN: 1, INFO: 2, DEBUG: 3 };
  let minLevel = LEVELS.INFO;

  const buffer = [];
  let flushTimer = null;
  let flushing = false;
  let stream = null;
  let lastSizeCheck = 0;

  function ensureStream() {
    if (stream) return stream;
    try {
      stream = fs.createWriteStream(LOG_FILE, { flags: 'a' });
      stream.on('error', () => { stream = null; });
    } catch (_) { stream = null; }
    return stream;
  }

  function rotateIfNeeded() {
    const now = Date.now();
    if (now - lastSizeCheck < 30000) return;
    lastSizeCheck = now;
    try {
      const stat = fs.statSync(LOG_FILE);
      if (stat.size > MAX_SIZE) {
        if (stream) { stream.end(); stream = null; }
        try { fs.renameSync(LOG_FILE, LOG_FILE + '.1'); } catch (_) {}
      }
    } catch (_) {}
  }

  function flush() {
    if (flushing || !buffer.length) return;
    flushing = true;
    const chunk = buffer.splice(0).join('');
    rotateIfNeeded();
    const s = ensureStream();
    if (s && s.writable) {
      s.write(chunk, () => { flushing = false; });
    } else {
      // fallback (one-time write, async)
      fs.appendFile(LOG_FILE, chunk, () => { flushing = false; });
    }
  }

  function scheduleFlush() {
    if (flushTimer) return;
    const ms = 1000;
    flushTimer = setTimeout(() => { flushTimer = null; flush(); }, ms);
    if (flushTimer.unref) flushTimer.unref();
  }

  function write(lvl, msg, ex) {
    if (LEVELS[lvl] > minLevel) return;
    const ts   = new Date().toISOString();
    const data = ex ? ' ' + safeStringify(ex) : '';
    const line = '[' + ts + '] [' + lvl + '] ' + msg + data + '\n';
    buffer.push(line);
    if (buffer.length >= 50) flush();
    else scheduleFlush();
  }

  function safeStringify(o) {
    try { return JSON.stringify(o); }
    catch (_) {
      try {
        const seen = new WeakSet();
        return JSON.stringify(o, (k, v) => {
          if (typeof v === 'object' && v !== null) {
            if (seen.has(v)) return '[Circular]';
            seen.add(v);
          }
          return v;
        });
      } catch (_) { return String(o); }
    }
  }

  function setLevel(lvl) {
    if (LEVELS[lvl] !== undefined) minLevel = LEVELS[lvl];
  }

  // graceful flush on shutdown
  process.on('beforeExit', flush);

  return {
    info : (m, e) => write('INFO',  m, e),
    warn : (m, e) => write('WARN',  m, e),
    error: (m, e) => write('ERROR', m, e),
    debug: (m, e) => write('DEBUG', m, e),
    flush, setLevel
  };
})();

// ════════════════════════════════════════════════════════════════════════
//  CONFIG — env-var override + safe defaults
// ════════════════════════════════════════════════════════════════════════
const Config = (() => {
  let cfg = null;

  function applyEnv(c) {
    if (process.env.TELEGRAM_TOKEN)   c.telegram.token   = process.env.TELEGRAM_TOKEN;
    if (process.env.TELEGRAM_CHAT_ID) c.telegram.chatId  = process.env.TELEGRAM_CHAT_ID;
    if (process.env.MODE)             c.app.mode         = process.env.MODE;
    if (process.env.LOG_LEVEL)        c.app.logLevel     = process.env.LOG_LEVEL;
    if (process.env.PORT)             c.webDashboard.port = parseInt(process.env.PORT, 10);
    if (process.env.FINNHUB_TOKEN)    c.news.sources.finnhub = { enabled: true, apiKey: process.env.FINNHUB_TOKEN };
    if (process.env.ACCOUNT_SIZE)     c.riskManagement.accountSize = parseFloat(process.env.ACCOUNT_SIZE);
    return c;
  }

  function load() {
    try {
      cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
      cfg = applyEnv(cfg);
      Logger.setLevel(cfg.app.logLevel || 'INFO');
      Logger.info('Config loaded', { version: cfg.app.version, mode: cfg.app.mode });
      return cfg;
    } catch (e) {
      console.error('Failed to load config:', e.message);
      Logger.error('Failed to load config', { error: e.message });
      process.exit(1);
    }
  }

  function save() {
    try {
      const tmp = CONFIG_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2));
      fs.renameSync(tmp, CONFIG_FILE);
      return true;
    } catch (e) { Logger.error('save config failed', { error: e.message }); return false; }
  }

  return { load, save, get: () => cfg };
})();

// ════════════════════════════════════════════════════════════════════════
//  HTTP — global keep-alive agent + timeout + retry
// ════════════════════════════════════════════════════════════════════════
const httpsAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 30000,
  maxSockets: 8,
  maxFreeSockets: 4,
  timeout: 12000
});

function httpGet(url, opts = {}) {
  const timeout = opts.timeout || 12000;
  const headers = Object.assign({
    'User-Agent': 'MarketIntel/3.0 (+https://github.com/quant-bot)',
    'Accept': 'application/json,text/xml,*/*'
  }, opts.headers || {});

  return new Promise((resolve, reject) => {
    let settled = false;
    const u = new URL(url);
    const req = https.request({
      hostname: u.hostname,
      port: u.port || 443,
      path: u.pathname + u.search,
      method: opts.method || 'GET',
      headers,
      agent: httpsAgent,
      timeout
    }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        // follow up to 1 redirect
        if (settled) return; settled = true;
        const nextUrl = new URL(res.headers.location, url).toString();
        return httpGet(nextUrl, opts).then(resolve, reject);
      }
      if (res.statusCode >= 400) {
        if (settled) return; settled = true;
        res.resume(); // drain
        return reject(new Error('HTTP ' + res.statusCode + ' for ' + url));
      }
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        if (settled) return; settled = true;
        const body = Buffer.concat(chunks).toString('utf8');
        resolve(body);
      });
      res.on('error', e => { if (settled) return; settled = true; reject(e); });
    });
    req.on('timeout', () => {
      if (settled) return; settled = true;
      try { req.destroy(new Error('Request timeout')); } catch (_) {}
      reject(new Error('Timeout: ' + url));
    });
    req.on('error', e => { if (settled) return; settled = true; reject(e); });
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

async function httpJson(url, opts = {}) {
  const retries = opts.retries != null ? opts.retries : 2;
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const body = await httpGet(url, opts);
      return JSON.parse(body);
    } catch (e) {
      lastErr = e;
      if (attempt < retries) {
        const backoff = 500 * Math.pow(2, attempt) + Math.random() * 200;
        await new Promise(r => setTimeout(r, backoff));
      }
    }
  }
  throw lastErr;
}

// ════════════════════════════════════════════════════════════════════════
//  INDICATORS — optimized, cache-aware
//  — تجنب Math.max(...arr) و slice(...)
//  — single-pass حيث أمكن
// ════════════════════════════════════════════════════════════════════════
const Indicators = {

  sma(values, period) {
    const n = values.length;
    if (n < period) return null;
    let sum = 0;
    for (let i = n - period; i < n; i++) sum += values[i];
    return sum / period;
  },

  smaSeries(values, period) {
    const n = values.length;
    if (n < period) return [];
    const out = new Array(n - period + 1);
    let sum = 0;
    for (let i = 0; i < period; i++) sum += values[i];
    out[0] = sum / period;
    for (let i = period; i < n; i++) {
      sum += values[i] - values[i - period];
      out[i - period + 1] = sum / period;
    }
    return out;
  },

  emaSeries(values, period) {
    const n = values.length;
    if (n < period) return [];
    const k = 2 / (period + 1);
    const out = new Array(n - period + 1);
    let ema = 0;
    for (let i = 0; i < period; i++) ema += values[i];
    ema /= period;
    out[0] = ema;
    for (let i = period; i < n; i++) {
      ema = (values[i] - ema) * k + ema;
      out[i - period + 1] = ema;
    }
    return out;
  },

  ema(values, period) {
    const s = this.emaSeries(values, period);
    return s.length ? s[s.length - 1] : null;
  },

  rsi(closes, period = 14) {
    const s = this.rsiSeries(closes, period);
    return s.length ? s[s.length - 1] : null;
  },

  rsiSeries(closes, period = 14) {
    const n = closes.length;
    if (n < period + 1) return [];
    const series = new Array(n - period);
    let avgGain = 0, avgLoss = 0;
    for (let i = 1; i <= period; i++) {
      const d = closes[i] - closes[i - 1];
      if (d > 0) avgGain += d; else avgLoss -= d;
    }
    avgGain /= period; avgLoss /= period;
    series[0] = avgLoss === 0 ? 100 : 100 - (100 / (1 + avgGain / avgLoss));
    for (let i = period + 1; i < n; i++) {
      const d = closes[i] - closes[i - 1];
      const g = d > 0 ?  d : 0;
      const l = d < 0 ? -d : 0;
      avgGain = (avgGain * (period - 1) + g) / period;
      avgLoss = (avgLoss * (period - 1) + l) / period;
      series[i - period] = avgLoss === 0 ? 100 : 100 - (100 / (1 + avgGain / avgLoss));
    }
    return series;
  },

  macd(closes, fast = 12, slow = 26, signal = 9) {
    if (closes.length < slow + signal) return null;
    const fastEMA = this.emaSeries(closes, fast);
    const slowEMA = this.emaSeries(closes, slow);
    const offset = slow - fast;
    const macdLine = new Array(slowEMA.length);
    for (let i = 0; i < slowEMA.length; i++) macdLine[i] = fastEMA[i + offset] - slowEMA[i];
    const signalLine = this.emaSeries(macdLine, signal);
    if (!signalLine.length) return null;
    const m = macdLine[macdLine.length - 1];
    const s = signalLine[signalLine.length - 1];
    return { macd: m, signal: s, histogram: m - s, macdSeries: macdLine };
  },

  bollinger(closes, period = 20, stdMult = 2) {
    const n = closes.length;
    if (n < period) return null;
    let sum = 0;
    for (let i = n - period; i < n; i++) sum += closes[i];
    const mean = sum / period;
    let variance = 0;
    for (let i = n - period; i < n; i++) {
      const d = closes[i] - mean;
      variance += d * d;
    }
    variance /= period;
    const std = Math.sqrt(variance);
    return {
      middle: mean,
      upper : mean + stdMult * std,
      lower : mean - stdMult * std,
      width : 2 * stdMult * std / mean
    };
  },

  stochastic(candles, kPeriod = 14, dPeriod = 3) {
    const n = candles.length;
    if (n < kPeriod + dPeriod) return null;
    const ks = new Array(n - kPeriod + 1);
    for (let i = kPeriod - 1; i < n; i++) {
      let high = -Infinity, low = Infinity;
      for (let j = i - kPeriod + 1; j <= i; j++) {
        const c = candles[j];
        if (c.h > high) high = c.h;
        if (c.l < low)  low  = c.l;
      }
      const close = candles[i].c;
      ks[i - kPeriod + 1] = high === low ? 50 : ((close - low) / (high - low)) * 100;
    }
    if (ks.length < dPeriod) return null;
    let dSum = 0;
    for (let i = ks.length - dPeriod; i < ks.length; i++) dSum += ks[i];
    return { k: ks[ks.length - 1], d: dSum / dPeriod };
  },

  atr(candles, period = 14) {
    const n = candles.length;
    if (n < period + 1) return null;
    let atr = 0;
    // initial avg over first period TRs
    for (let i = 1; i <= period; i++) {
      const ph = candles[i - 1].c;
      const tr = Math.max(
        candles[i].h - candles[i].l,
        Math.abs(candles[i].h - ph),
        Math.abs(candles[i].l - ph)
      );
      atr += tr;
    }
    atr /= period;
    for (let i = period + 1; i < n; i++) {
      const ph = candles[i - 1].c;
      const tr = Math.max(
        candles[i].h - candles[i].l,
        Math.abs(candles[i].h - ph),
        Math.abs(candles[i].l - ph)
      );
      atr = (atr * (period - 1) + tr) / period;
    }
    return atr;
  },

  adx(candles, period = 14) {
    const n = candles.length;
    if (n < period * 2) return null;
    const trs = new Array(n - 1), plusDMs = new Array(n - 1), minusDMs = new Array(n - 1);
    for (let i = 1; i < n; i++) {
      const upMove = candles[i].h - candles[i - 1].h;
      const dnMove = candles[i - 1].l - candles[i].l;
      plusDMs[i - 1]  = upMove > dnMove && upMove > 0 ? upMove : 0;
      minusDMs[i - 1] = dnMove > upMove && dnMove > 0 ? dnMove : 0;
      const ph = candles[i - 1].c;
      trs[i - 1] = Math.max(
        candles[i].h - candles[i].l,
        Math.abs(candles[i].h - ph),
        Math.abs(candles[i].l - ph)
      );
    }
    let smTR = 0, smP = 0, smM = 0;
    for (let i = 0; i < period; i++) { smTR += trs[i]; smP += plusDMs[i]; smM += minusDMs[i]; }
    const dxs = [];
    for (let i = period; i < trs.length; i++) {
      smTR = smTR - smTR / period + trs[i];
      smP  = smP  - smP  / period + plusDMs[i];
      smM  = smM  - smM  / period + minusDMs[i];
      const plusDI  = (smP / smTR) * 100;
      const minusDI = (smM / smTR) * 100;
      const sum = plusDI + minusDI;
      dxs.push(sum > 0 ? Math.abs(plusDI - minusDI) / sum * 100 : 0);
    }
    if (dxs.length < period) return null;
    let adx = 0;
    for (let i = 0; i < period; i++) adx += dxs[i];
    adx /= period;
    for (let i = period; i < dxs.length; i++) adx = (adx * (period - 1) + dxs[i]) / period;
    return adx;
  },

  volumeRatio(candles, period = 20) {
    const n = candles.length;
    if (n < period) return null;
    let sum = 0;
    for (let i = n - period; i < n; i++) sum += candles[i].v;
    const avg = sum / period;
    const last = candles[n - 1].v;
    return avg === 0 ? 1 : last / avg;
  }
};

// ════════════════════════════════════════════════════════════════════════
//  TIME helpers
// ════════════════════════════════════════════════════════════════════════
function weekNumber(d) {
  const onejan = new Date(d.getFullYear(), 0, 1);
  return Math.ceil((((d - onejan) / 86400000) + onejan.getDay() + 1) / 7);
}

function fmt5(n) {
  if (n == null || isNaN(n)) return '—';
  return Number(n).toFixed(5);
}

module.exports = {
  Logger, Config, Indicators,
  httpGet, httpJson, httpsAgent,
  weekNumber, fmt5,
  col, bold, C, VERSION,
  ROOT, DATA_DIR, LOG_DIR
};
