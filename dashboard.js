'use strict';

// ╔══════════════════════════════════════════════════════════════════════╗
//   WEB DASHBOARD v3.0
//   • Express + compression + response cache
//   • Server-Sent Events (SSE) للتحديث الفوري بدون polling
//   • Lightweight Charts (TradingView's free lib) - أسرع 10x من tv.js
//   • صفحة /news و /calendar
//   • صفحة symbol مع شارت + إشارات + أخبار خاصة
//   • Response caching للـ endpoints (تقليل I/O)
// ╚══════════════════════════════════════════════════════════════════════╝

const express = require('express');
const compression = require('compression');
const { Logger, Config, VERSION } = require('./core.js');
const { Storage } = require('./storage.js');
const { RiskManager } = require('./strategies.js');
const { PaperTrader } = require('./trader.js');

// ════════════════════════════════════════════════════════════════════════
//  Response cache
// ════════════════════════════════════════════════════════════════════════
function makeCache(defaultMs) {
  const store = new Map();
  return {
    get(key) {
      const entry = store.get(key);
      if (!entry) return null;
      if (Date.now() - entry.t > entry.ttl) { store.delete(key); return null; }
      return entry.v;
    },
    set(key, v, ttl) {
      store.set(key, { v, t: Date.now(), ttl: ttl || defaultMs });
    },
    invalidate(key) { store.delete(key); },
    clear() { store.clear(); }
  };
}

// ════════════════════════════════════════════════════════════════════════
//  SSE clients
// ════════════════════════════════════════════════════════════════════════
const sseClients = new Set();
function broadcastSSE(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try { res.write(payload); } catch (_) {}
  }
}

function startWebDashboard(getMonitorState, newsEngine, crowdEngine) {
  const cfg = Config.get();
  if (!cfg.webDashboard.enabled) return null;

  const app = express();
  const cache = makeCache((cfg.performance && cfg.performance.responseCacheMs) || 2000);

  app.disable('x-powered-by');
  app.use(compression());
  app.use(express.json({ limit: '64kb' }));

  // Health check FIRST — must respond instantly even before warmup
  app.get('/health', (req, res) => res.json({ status: 'ok', uptime: process.uptime(), version: VERSION }));
  app.get('/healthz', (req, res) => res.json({ ok: true }));

  // Pages
  app.get('/',                (req, res) => res.send(DASHBOARD_HTML));
  app.get('/symbol/:sym',     (req, res) => res.send(symbolDetailHTML(req.params.sym)));
  app.get('/news',            (req, res) => res.send(NEWS_HTML));
  app.get('/calendar',        (req, res) => res.send(CALENDAR_HTML));
  app.get('/crowd',           (req, res) => res.send(CROWD_HTML));

  // SSE
  app.get('/api/stream', (req, res) => {
    res.set({
      'Content-Type'     : 'text/event-stream',
      'Cache-Control'    : 'no-cache, no-transform',
      'Connection'       : 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.flushHeaders();
    res.write('retry: 5000\n\n');
    sseClients.add(res);
    // initial heartbeat
    res.write('event: ping\ndata: {}\n\n');
    req.on('close', () => sseClients.delete(res));
  });

  // ═══ APIs ═══
  app.get('/api/status', (req, res) => {
    const cached = cache.get('status');
    if (cached) return res.json(cached);
    const stats = RiskManager.getStats();
    const data = {
      version: VERSION,
      mode: cfg.app.mode,
      uptime: process.uptime(),
      balance: stats.currentBalance,
      startBalance: stats.startBalance,
      peakBalance: stats.peakBalance,
      totalPnL: stats.currentBalance - stats.startBalance,
      totalPnLPct: ((stats.currentBalance - stats.startBalance) / stats.startBalance * 100),
      dailyLoss: stats.dailyLoss,
      maxDailyLoss: stats.startBalance * cfg.riskManagement.maxDailyLossPct,
      totalTrades: stats.totalTrades,
      wins: stats.wins,
      losses: stats.losses,
      winRate: stats.totalTrades > 0 ? (stats.wins / stats.totalTrades * 100) : 0,
      consecutiveLosses: stats.consecutiveLosses,
      cooldownRemaining: stats.cooldownUntil > Date.now() ? Math.ceil((stats.cooldownUntil - Date.now()) / 60000) : 0,
      symbolCount: Object.values(cfg.exchange.symbols).reduce((s, a) => s + (Array.isArray(a) ? a.length : 0), 0),
      activeStrategies: Object.keys(cfg.strategies).filter(k => cfg.strategies[k].enabled).length,
      newsEnabled: !!(cfg.news && cfg.news.enabled),
      newsLastFetch: newsEngine ? newsEngine.getLastFetch() : 0
    };
    cache.set('status', data);
    res.json(data);
  });

  app.get('/api/positions', (req, res) => {
    const positions = PaperTrader.getOpen();
    const state = getMonitorState();
    const enriched = positions.map(p => {
      const currentPx = state.symbols[p.symbol] && state.symbols[p.symbol].price;
      const unrealized = currentPx ? (p.side === 'BUY' ? (currentPx - p.entryPrice) : (p.entryPrice - currentPx)) * p.units - p.fees : 0;
      const initialRisk = Math.abs(p.entryPrice - p.stopLoss);
      const rMultiple = initialRisk > 0 && currentPx ? (p.side === 'BUY' ? (currentPx - p.entryPrice) : (p.entryPrice - currentPx)) / initialRisk : 0;
      return Object.assign({}, p, { currentPrice: currentPx, unrealizedPnL: unrealized, rMultiple });
    });
    res.json(enriched);
  });

  app.get('/api/trades', (req, res) => {
    const limit = Math.min(200, parseInt(req.query.limit) || 50);
    res.json(Storage.loadTrades().filter(t => t.status === 'CLOSED').slice(-limit).reverse());
  });

  app.get('/api/symbols', (req, res) => {
    const cached = cache.get('symbols');
    if (cached) return res.json(cached);
    const state = getMonitorState();
    const ex = cfg.exchange.symbols;
    const all = [
      ...(ex.forex       || []).map(s => ({ symbol: s, type: 'forex' })),
      ...(ex.stocks      || []).map(s => ({ symbol: s, type: 'stocks' })),
      ...(ex.commodities || []).map(s => ({ symbol: s, type: 'commodities' })),
      ...(ex.crypto      || []).map(s => ({ symbol: s, type: 'crypto' })),
      ...(ex.indices     || []).map(s => ({ symbol: s, type: 'indices' }))
    ];
    const out = all.map(s => {
      const data = state.symbols[s.symbol] || {};
      return {
        symbol: s.symbol, type: s.type,
        price: data.price,
        signal: data.signal && data.signal.action,
        confidence: data.signal && data.signal.confidence,
        rsi: data.indicators && data.indicators.rsi,
        rr: data.signal && data.signal.rr,
        sentiment: data.sentiment && data.sentiment.label,
        crowdScore: data.crowd && data.crowd.consensusScore,
        crowdSources: data.crowd && data.crowd.sourcesUsed && data.crowd.sourcesUsed.length,
        higherTrend: data.higherTrend,
        lastUpdate: data.lastUpdate
      };
    });
    cache.set('symbols', out, 1500);
    res.json(out);
  });

  app.get('/api/symbol/:sym', (req, res) => {
    const sym = req.params.sym;
    const state = getMonitorState();
    const data = state.symbols[sym];
    if (!data) return res.status(404).json({ error: 'Symbol not found' });
    res.json(Object.assign({}, data, {
      symbol: sym,
      tvSymbol: mapToTradingViewSymbol(sym),
      news: newsEngine ? newsEngine.recentNewsFor(sym, 5) : []
    }));
  });

  // candles for lightweight chart
  app.get('/api/candles/:sym', (req, res) => {
    const sym = req.params.sym;
    const tf  = req.query.tf || cfg.exchange.primaryTF;
    const limit = Math.min(500, parseInt(req.query.limit) || 200);
    const candles = Storage.loadCandles(sym, tf).slice(-limit);
    res.json(candles);
  });

  app.get('/api/strategies', (req, res) => {
    const cached = cache.get('strategies');
    if (cached) return res.json(cached);
    const perf = Storage.loadStrategyPerf();
    const data = Object.entries(perf).map(([name, p]) => Object.assign({ name }, p, {
      winRatePct: (p.winRate * 100).toFixed(1),
      profitFactorStr: p.profitFactor === Infinity ? '∞' : p.profitFactor.toFixed(2)
    }));
    cache.set('strategies', data);
    res.json(data);
  });

  // News APIs
  app.get('/api/news', (req, res) => {
    if (!newsEngine) return res.json([]);
    res.json(newsEngine.generalNews(parseInt(req.query.limit) || 30));
  });

  app.get('/api/calendar', (req, res) => {
    if (!newsEngine) return res.json([]);
    const cal = newsEngine.getCalendar();
    res.json(cal);
  });

  app.get('/api/sentiment/:sym', (req, res) => {
    if (!newsEngine) return res.json({ score: 0, label: 'neutral', count: 0 });
    res.json(newsEngine.sentimentBias(req.params.sym));
  });

  // ── Crowd Wisdom APIs ──
  app.get('/api/crowd', (req, res) => {
    if (!crowdEngine) return res.json([]);
    res.json(crowdEngine.getAll().sort((a, b) => Math.abs((b.consensusScore||0)) - Math.abs((a.consensusScore||0))));
  });

  app.get('/api/crowd/:sym', async (req, res) => {
    if (!crowdEngine) return res.status(503).json({ error: 'Crowd engine not available' });
    const sym = req.params.sym;
    let cw = crowdEngine.get(sym);
    if (!cw && req.query.refresh === '1') {
      cw = await crowdEngine.refreshSymbol(sym).catch(() => null);
    }
    if (!cw) return res.status(404).json({ error: 'No crowd data for symbol' });
    res.json(cw);
  });

  app.get('/api/polymarket', (req, res) => {
    if (!crowdEngine) return res.json([]);
    res.json(crowdEngine.getPolymarketEvents(parseInt(req.query.limit) || 20));
  });

  app.get('/api/feargreed', (req, res) => {
    if (!crowdEngine) return res.json({});
    res.json({ stocks: crowdEngine.getCNNFG(), crypto: crowdEngine.getCryptoFG() });
  });

  // 404
  app.use((req, res) => res.status(404).json({ error: 'Not found' }));

  // error handler
  app.use((err, req, res, next) => {
    Logger.error('Express error', { error: err.message });
    res.status(500).json({ error: 'Internal' });
  });

  const port = process.env.PORT || cfg.webDashboard.port;
  const server = app.listen(port, cfg.webDashboard.host, () => {
    console.log(`🌐 Web Dashboard: http://localhost:${port}`);
  });

  // SSE keepalive ping every 25s
  const keepAlive = setInterval(() => broadcastSSE('ping', { t: Date.now() }), 25000);
  if (keepAlive.unref) keepAlive.unref();

  return { server, broadcast: broadcastSSE, cache };
}

function mapToTradingViewSymbol(symbol) {
  const map = {
    'EURUSD=X': 'FX:EURUSD', 'GBPUSD=X': 'FX:GBPUSD', 'USDJPY=X': 'FX:USDJPY',
    'AUDUSD=X': 'FX:AUDUSD', 'USDCHF=X': 'FX:USDCHF', 'USDCAD=X': 'FX:USDCAD',
    'NZDUSD=X': 'FX:NZDUSD',
    'AAPL': 'NASDAQ:AAPL', 'TSLA': 'NASDAQ:TSLA', 'NVDA': 'NASDAQ:NVDA',
    'MSFT': 'NASDAQ:MSFT', 'GOOGL': 'NASDAQ:GOOGL', 'AMZN': 'NASDAQ:AMZN',
    'META': 'NASDAQ:META',
    'GC=F': 'TVC:GOLD', 'SI=F': 'TVC:SILVER', 'CL=F': 'TVC:USOIL',
    'BTC-USD': 'BINANCE:BTCUSDT', 'ETH-USD': 'BINANCE:ETHUSDT',
    '^GSPC': 'TVC:SPX', '^IXIC': 'NASDAQ:IXIC', '^DJI': 'TVC:DJI'
  };
  return map[symbol] || symbol;
}

// ════════════════════════════════════════════════════════════════════════
//  HTML — main dashboard
// ════════════════════════════════════════════════════════════════════════
const COMMON_STYLES = `
* { box-sizing: border-box; margin: 0; padding: 0; }
:root {
  --bg-primary: #0a0e1a; --bg-secondary: #0f1422; --bg-card: #131829;
  --bg-card-hover: #1a2138; --border: #1f2a44; --text-primary: #e6e9f0;
  --text-secondary: #8a93a8; --text-tertiary: #5a6378;
  --accent-blue: #3b82f6; --accent-cyan: #06b6d4; --accent-green: #10b981;
  --accent-red: #ef4444; --accent-amber: #f59e0b; --accent-purple: #8b5cf6;
  --gradient-1: linear-gradient(135deg, #3b82f6 0%, #06b6d4 100%);
  --gradient-2: linear-gradient(135deg, #10b981 0%, #06b6d4 100%);
  --gradient-3: linear-gradient(135deg, #f59e0b 0%, #ef4444 100%);
}
html, body { background: var(--bg-primary); color: var(--text-primary); font-family: 'Cairo', sans-serif; min-height: 100vh; -webkit-font-smoothing: antialiased; }
body::before { content: ''; position: fixed; inset: 0; background: radial-gradient(ellipse at 20% 0%, rgba(59,130,246,0.06) 0%, transparent 50%), radial-gradient(ellipse at 80% 100%, rgba(139,92,246,0.06) 0%, transparent 50%); z-index: -1; pointer-events: none; }
.container { max-width: 1600px; margin: 0 auto; padding: 24px; }
.header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 32px; padding-bottom: 24px; border-bottom: 1px solid var(--border); flex-wrap: wrap; gap: 12px; }
.logo { display: flex; align-items: center; gap: 14px; }
.logo-icon { width: 44px; height: 44px; background: var(--gradient-1); border-radius: 12px; display: flex; align-items: center; justify-content: center; font-weight: 900; font-size: 20px; }
.logo-text { font-size: 22px; font-weight: 700; }
.logo-sub { font-size: 12px; color: var(--text-secondary); }
.nav { display: flex; gap: 8px; }
.nav a { color: var(--text-secondary); text-decoration: none; padding: 8px 14px; border-radius: 8px; font-size: 14px; transition: all 0.2s; }
.nav a:hover, .nav a.active { background: var(--bg-card); color: var(--text-primary); }
.status-pill { display: inline-flex; align-items: center; gap: 8px; padding: 8px 16px; background: rgba(16,185,129,0.1); border: 1px solid rgba(16,185,129,0.3); color: var(--accent-green); border-radius: 100px; font-size: 13px; font-weight: 600; }
.status-pill.disconnected { background: rgba(239,68,68,0.1); border-color: rgba(239,68,68,0.3); color: var(--accent-red); }
.pulse { width: 8px; height: 8px; background: var(--accent-green); border-radius: 50%; animation: pulse 2s ease-in-out infinite; }
.disconnected .pulse { background: var(--accent-red); }
@keyframes pulse { 0%,100% { opacity: 1; transform: scale(1); } 50% { opacity: 0.5; transform: scale(1.2); } }
.stats-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 16px; margin-bottom: 32px; }
.stat-card { background: var(--bg-card); border: 1px solid var(--border); border-radius: 16px; padding: 20px; position: relative; overflow: hidden; transition: all 0.3s; }
.stat-card:hover { background: var(--bg-card-hover); transform: translateY(-2px); }
.stat-card::before { content: ''; position: absolute; top: 0; left: 0; right: 0; height: 3px; background: var(--gradient-1); }
.stat-card.positive::before { background: var(--gradient-2); }
.stat-card.negative::before { background: var(--gradient-3); }
.stat-label { font-size: 12px; color: var(--text-secondary); text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 12px; font-weight: 500; }
.stat-value { font-size: 28px; font-weight: 700; font-family: 'JetBrains Mono', monospace; margin-bottom: 4px; }
.stat-change { font-size: 13px; color: var(--text-secondary); }
.stat-change.positive { color: var(--accent-green); }
.stat-change.negative { color: var(--accent-red); }
.section { background: var(--bg-card); border: 1px solid var(--border); border-radius: 16px; padding: 24px; margin-bottom: 24px; }
.section-title { display: flex; justify-content: space-between; align-items: center; margin-bottom: 20px; padding-bottom: 16px; border-bottom: 1px solid var(--border); }
.section-title h2 { font-size: 18px; font-weight: 600; display: flex; align-items: center; gap: 10px; }
.badge { background: rgba(59,130,246,0.1); color: var(--accent-blue); padding: 4px 10px; border-radius: 100px; font-size: 12px; font-weight: 600; border: 1px solid rgba(59,130,246,0.2); }
.grid-2 { display: grid; grid-template-columns: 2fr 1fr; gap: 24px; }
@media (max-width: 1024px) { .grid-2 { grid-template-columns: 1fr; } }
table { width: 100%; border-collapse: collapse; font-size: 14px; }
thead tr { border-bottom: 1px solid var(--border); }
th { text-align: right; padding: 12px 8px; color: var(--text-secondary); font-weight: 500; font-size: 12px; text-transform: uppercase; letter-spacing: 0.5px; }
td { padding: 14px 8px; border-bottom: 1px solid rgba(31,42,68,0.5); font-family: 'JetBrains Mono', monospace; }
tbody tr:hover { background: rgba(255,255,255,0.02); }
.signal-badge { display: inline-flex; align-items: center; padding: 4px 10px; border-radius: 6px; font-size: 11px; font-weight: 700; font-family: 'Cairo', sans-serif; }
.signal-badge.buy { background: rgba(16,185,129,0.15); color: var(--accent-green); border: 1px solid rgba(16,185,129,0.3); }
.signal-badge.sell { background: rgba(239,68,68,0.15); color: var(--accent-red); border: 1px solid rgba(239,68,68,0.3); }
.signal-badge.wait { background: rgba(138,147,168,0.15); color: var(--text-secondary); border: 1px solid rgba(138,147,168,0.3); }
.signal-badge.strong { background: rgba(245,158,11,0.15); color: var(--accent-amber); border: 1px solid rgba(245,158,11,0.3); }
.empty-state { text-align: center; padding: 48px 24px; color: var(--text-tertiary); font-size: 14px; }
.empty-state .icon { font-size: 48px; margin-bottom: 12px; opacity: 0.5; }
.strategy-list { display: flex; flex-direction: column; gap: 12px; }
.strategy-item { background: var(--bg-secondary); border: 1px solid var(--border); border-radius: 10px; padding: 14px 16px; }
.strategy-name { font-size: 13px; font-weight: 600; margin-bottom: 6px; }
.strategy-stats { display: flex; gap: 16px; font-size: 12px; color: var(--text-secondary); flex-wrap: wrap; }
.strategy-stats span strong { color: var(--text-primary); font-family: 'JetBrains Mono', monospace; }
.progress { width: 100%; height: 6px; background: var(--bg-secondary); border-radius: 100px; overflow: hidden; margin-top: 8px; }
.progress-fill { height: 100%; background: var(--gradient-1); transition: width 0.5s; }
.loading { text-align: center; padding: 48px; color: var(--text-secondary); }
.spinner { display: inline-block; width: 32px; height: 32px; border: 3px solid var(--border); border-top-color: var(--accent-blue); border-radius: 50%; animation: spin 0.8s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }
.type-tag { display: inline-block; padding: 2px 8px; border-radius: 4px; font-size: 11px; font-weight: 500; font-family: 'Cairo', sans-serif; }
.type-tag.forex { background: rgba(59,130,246,0.15); color: var(--accent-blue); }
.type-tag.stocks { background: rgba(139,92,246,0.15); color: var(--accent-purple); }
.type-tag.commodities { background: rgba(245,158,11,0.15); color: var(--accent-amber); }
.type-tag.crypto { background: rgba(16,185,129,0.15); color: var(--accent-green); }
.type-tag.indices { background: rgba(6,182,212,0.15); color: var(--accent-cyan); }
.clickable-row { cursor: pointer; position: relative; transition: background 0.15s; }
.clickable-row:hover { background: rgba(59,130,246,0.04); }
.sentiment-dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; margin-left: 6px; }
.sentiment-dot.positive { background: var(--accent-green); }
.sentiment-dot.negative { background: var(--accent-red); }
.sentiment-dot.neutral { background: var(--text-tertiary); }
.news-card { background: var(--bg-secondary); border: 1px solid var(--border); border-radius: 10px; padding: 14px 16px; margin-bottom: 10px; }
.news-title { font-weight: 600; font-size: 14px; margin-bottom: 6px; line-height: 1.5; }
.news-meta { font-size: 11px; color: var(--text-tertiary); display: flex; gap: 12px; flex-wrap: wrap; }
.event-row { display: grid; grid-template-columns: auto 1fr auto; gap: 16px; padding: 14px; background: var(--bg-secondary); border: 1px solid var(--border); border-radius: 10px; margin-bottom: 8px; align-items: center; }
.event-impact { font-weight: 700; font-size: 11px; padding: 3px 8px; border-radius: 4px; text-transform: uppercase; }
.impact-high { background: rgba(239,68,68,0.15); color: var(--accent-red); }
.impact-medium { background: rgba(245,158,11,0.15); color: var(--accent-amber); }
.impact-low { background: rgba(138,147,168,0.15); color: var(--text-secondary); }
.event-title { font-weight: 500; font-size: 14px; }
.event-meta { font-size: 12px; color: var(--text-secondary); margin-top: 2px; }
.event-time { font-size: 13px; color: var(--text-secondary); font-family: 'JetBrains Mono', monospace; text-align: left; }
`;

const FONTS_LINK = `<link href="https://fonts.googleapis.com/css2?family=Cairo:wght@300;400;500;600;700;900&family=JetBrains+Mono:wght@400;700&display=swap" rel="stylesheet">`;

const NAV_HTML = `
<nav class="nav">
  <a href="/" id="navHome">الرئيسية</a>
  <a href="/crowd" id="navCrowd">👥 الأغلبية</a>
  <a href="/news" id="navNews">📰 الأخبار</a>
  <a href="/calendar" id="navCal">🗓 التقويم</a>
</nav>`;

const SSE_SCRIPT = `
let sseSource = null;
function connectSSE() {
  if (sseSource) try { sseSource.close(); } catch(e){}
  sseSource = new EventSource('/api/stream');
  sseSource.addEventListener('update', (e) => {
    try {
      const data = JSON.parse(e.data);
      if (typeof onSSEUpdate === 'function') onSSEUpdate(data);
    } catch (_) {}
  });
  sseSource.addEventListener('signal', (e) => {
    try {
      const data = JSON.parse(e.data);
      if (typeof onSSESignal === 'function') onSSESignal(data);
    } catch (_) {}
  });
  sseSource.onerror = () => {
    document.getElementById('connStatus') && document.getElementById('connStatus').classList.add('disconnected');
    setTimeout(connectSSE, 5000);
  };
  sseSource.onopen = () => {
    document.getElementById('connStatus') && document.getElementById('connStatus').classList.remove('disconnected');
  };
}
`;

const DASHBOARD_HTML = `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Market Intelligence System</title>
${FONTS_LINK}
<style>${COMMON_STYLES}</style>
</head>
<body>
<div class="container">
  <header class="header">
    <div class="logo">
      <div class="logo-icon">M</div>
      <div>
        <div class="logo-text">Market Intelligence System</div>
        <div class="logo-sub">v<span id="version">--</span> · <span id="activeStrategies">0</span> استراتيجية · <span id="newsBadge">📰</span></div>
      </div>
    </div>
    ${NAV_HTML}
    <div class="status-pill" id="connStatus"><div class="pulse"></div><span>متصل</span></div>
  </header>

  <div class="stats-grid" id="statsGrid"><div class="loading"><div class="spinner"></div></div></div>

  <div class="grid-2">
    <div class="section">
      <div class="section-title"><h2>📍 الأصول المراقبة <span class="badge" id="symbolCount">0</span></h2></div>
      <div id="symbolsTable"><div class="loading"><div class="spinner"></div></div></div>
    </div>
    <div class="section">
      <div class="section-title"><h2>🧠 أداء الاستراتيجيات</h2></div>
      <div id="strategiesList"><div class="empty-state"><div class="icon">📊</div><div>لا توجد بيانات بعد</div></div></div>
    </div>
  </div>

  <div class="section">
    <div class="section-title"><h2>🔓 الصفقات المفتوحة <span class="badge" id="openCount">0</span></h2></div>
    <div id="positionsTable"><div class="empty-state"><div class="icon">💼</div><div>لا توجد صفقات مفتوحة</div></div></div>
  </div>

  <div class="section">
    <div class="section-title"><h2>📜 آخر الصفقات</h2></div>
    <div id="historyTable"><div class="empty-state"><div class="icon">📋</div><div>لا توجد صفقات مغلقة</div></div></div>
  </div>
</div>

<script>
async function fetchJSON(url) {
  try { const r = await fetch(url, { cache: 'no-cache' }); if (!r.ok) return null; return await r.json(); }
  catch (e) { return null; }
}
function fmtNum(n, d = 2) { if (n == null || isNaN(n)) return '--'; return Number(n).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }); }
function fmtPrice(n) { if (n == null) return '--'; return n < 10 ? n.toFixed(5) : n.toFixed(2); }
function openSymbol(sym) { window.location.href = '/symbol/' + encodeURIComponent(sym); }

async function loadStatus() {
  const s = await fetchJSON('/api/status'); if (!s) return;
  document.getElementById('version').textContent = s.version;
  document.getElementById('symbolCount').textContent = s.symbolCount;
  document.getElementById('activeStrategies').textContent = s.activeStrategies;
  document.getElementById('newsBadge').textContent = s.newsEnabled ? '📰 الأخبار نشطة' : '';
  const dailyPct = s.maxDailyLoss > 0 ? (s.dailyLoss / s.maxDailyLoss * 100) : 0;
  const pnlClass = s.totalPnL >= 0 ? 'positive' : 'negative';
  const pnlSign = s.totalPnL >= 0 ? '+' : '';
  document.getElementById('statsGrid').innerHTML = \`
    <div class="stat-card \${pnlClass}"><div class="stat-label">الرصيد الحالي</div><div class="stat-value">$\${fmtNum(s.balance)}</div><div class="stat-change \${pnlClass}">\${pnlSign}\${fmtNum(s.totalPnLPct)}% · \${pnlSign}$\${fmtNum(s.totalPnL)}</div></div>
    <div class="stat-card"><div class="stat-label">معدل الفوز</div><div class="stat-value">\${fmtNum(s.winRate, 1)}%</div><div class="stat-change">\${s.wins}W · \${s.losses}L من \${s.totalTrades}</div></div>
    <div class="stat-card"><div class="stat-label">خسارة اليوم</div><div class="stat-value">$\${fmtNum(s.dailyLoss)}</div><div class="stat-change">من $\${fmtNum(s.maxDailyLoss)} الحد الأقصى</div><div class="progress"><div class="progress-fill" style="width:\${Math.min(100, dailyPct)}%"></div></div></div>
    <div class="stat-card"><div class="stat-label">الذروة</div><div class="stat-value">$\${fmtNum(s.peakBalance)}</div><div class="stat-change">أعلى رصيد محقق</div></div>
    <div class="stat-card \${s.consecutiveLosses >= 2 ? 'negative' : ''}"><div class="stat-label">خسائر متتالية</div><div class="stat-value">\${s.consecutiveLosses}</div><div class="stat-change">\${s.cooldownRemaining > 0 ? 'Cooldown: ' + s.cooldownRemaining + ' دقيقة' : 'لا cooldown'}</div></div>\`;
}

async function loadSymbols() {
  const symbols = await fetchJSON('/api/symbols'); if (!symbols) return;
  if (!symbols.length) { document.getElementById('symbolsTable').innerHTML = '<div class="empty-state">لا توجد بيانات</div>'; return; }
  let html = '<table><thead><tr><th>الرمز</th><th>النوع</th><th>السعر</th><th>RSI</th><th>الإشارة</th><th>الثقة</th><th>المشاعر</th><th>👥 الأغلبية</th></tr></thead><tbody>';
  for (const s of symbols) {
    const sigClass = !s.signal || s.signal === 'WAIT' ? 'wait' : s.signal.startsWith('STRONG') ? 'strong' : s.signal.includes('BUY') ? 'buy' : 'sell';
    const sigText = s.signal || 'WAIT';
    const rsi = s.rsi != null ? s.rsi.toFixed(1) : '--';
    const conf = s.confidence != null ? s.confidence + '%' : '--';
    const sentClass = s.sentiment === 'positive' ? 'positive' : s.sentiment === 'negative' ? 'negative' : 'neutral';
    let crowdHtml = '<span style="color:var(--text-tertiary);font-size:11px">--</span>';
    if (s.crowdScore != null) {
      const cs = s.crowdScore;
      const color = cs > 0.3 ? 'var(--accent-green)' : cs < -0.3 ? 'var(--accent-red)' : 'var(--text-secondary)';
      const arrow = cs > 0.3 ? '↑' : cs < -0.3 ? '↓' : '·';
      crowdHtml = \`<span style="color:\${color};font-weight:600;font-size:12px">\${arrow} \${cs.toFixed(2)}</span><span style="color:var(--text-tertiary);font-size:10px"> ·\${s.crowdSources||0}</span>\`;
    }
    html += \`<tr class="clickable-row" onclick="openSymbol('\${s.symbol}')">
      <td style="font-weight:600">\${s.symbol}</td>
      <td><span class="type-tag \${s.type}">\${s.type}</span></td>
      <td>\${fmtPrice(s.price)}</td>
      <td>\${rsi}</td>
      <td><span class="signal-badge \${sigClass}">\${sigText}</span></td>
      <td>\${conf}</td>
      <td><span class="sentiment-dot \${sentClass}"></span></td>
      <td>\${crowdHtml}</td>
    </tr>\`;
  }
  document.getElementById('symbolsTable').innerHTML = html + '</tbody></table>';
}

async function loadPositions() {
  const positions = await fetchJSON('/api/positions'); if (!positions) return;
  document.getElementById('openCount').textContent = positions.length;
  if (!positions.length) { document.getElementById('positionsTable').innerHTML = '<div class="empty-state"><div class="icon">💼</div><div>لا توجد صفقات مفتوحة</div></div>'; return; }
  let html = '<table><thead><tr><th>الرمز</th><th>الجهة</th><th>الدخول</th><th>SL</th><th>TP</th><th>الحالي</th><th>P&L</th><th>R</th></tr></thead><tbody>';
  for (const p of positions) {
    const upnl = p.unrealizedPnL || 0;
    const sigClass = p.side === 'BUY' ? 'buy' : 'sell';
    const r = p.rMultiple || 0;
    html += \`<tr class="clickable-row" onclick="openSymbol('\${p.symbol}')"><td style="font-weight:600">\${p.symbol}</td><td><span class="signal-badge \${sigClass}">\${p.side}</span></td><td>\${fmtPrice(p.entryPrice)}</td><td style="color:var(--accent-red)">\${fmtPrice(p.stopLoss)}</td><td style="color:var(--accent-green)">\${fmtPrice(p.takeProfit)}</td><td>\${fmtPrice(p.currentPrice)}</td><td style="color:\${upnl >= 0 ? 'var(--accent-green)' : 'var(--accent-red)'}; font-weight:600">$\${fmtNum(upnl)}</td><td style="color:\${r >= 0 ? 'var(--accent-green)' : 'var(--accent-red)'}; font-weight:600">\${r >= 0 ? '+' : ''}\${r.toFixed(2)}R</td></tr>\`;
  }
  document.getElementById('positionsTable').innerHTML = html + '</tbody></table>';
}

async function loadHistory() {
  const trades = await fetchJSON('/api/trades?limit=20');
  if (!trades || !trades.length) return;
  let html = '<table><thead><tr><th>الرمز</th><th>الجهة</th><th>الدخول</th><th>الخروج</th><th>P&L</th><th>السبب</th><th>التاريخ</th></tr></thead><tbody>';
  for (const t of trades) {
    const sigClass = t.side === 'BUY' ? 'buy' : 'sell';
    const date = new Date(t.exitTime).toLocaleString('ar-EG', { dateStyle: 'short', timeStyle: 'short' });
    html += \`<tr><td style="font-weight:600">\${t.symbol}</td><td><span class="signal-badge \${sigClass}">\${t.side}</span></td><td>\${fmtPrice(t.entryPrice)}</td><td>\${fmtPrice(t.exitPrice)}</td><td style="color:\${t.pnl >= 0 ? 'var(--accent-green)' : 'var(--accent-red)'}; font-weight:600">$\${fmtNum(t.pnl)}</td><td style="font-family:'Cairo'; font-size:12px; color:var(--text-secondary)">\${t.exitReason}</td><td style="font-family:'Cairo'; font-size:12px; color:var(--text-tertiary)">\${date}</td></tr>\`;
  }
  document.getElementById('historyTable').innerHTML = html + '</tbody></table>';
}

async function loadStrategies() {
  const strategies = await fetchJSON('/api/strategies');
  if (!strategies || !strategies.length) return;
  let html = '<div class="strategy-list">';
  for (const s of strategies) {
    const wrColor = s.winRate > 0.5 ? 'var(--accent-green)' : 'var(--accent-amber)';
    const pfColor = s.profitFactor > 1.5 ? 'var(--accent-green)' : s.profitFactor > 1 ? 'var(--accent-amber)' : 'var(--accent-red)';
    html += \`<div class="strategy-item"><div class="strategy-name">\${s.name}</div><div class="strategy-stats"><span>صفقات: <strong>\${s.trades}</strong></span><span>WR: <strong style="color:\${wrColor}">\${s.winRatePct}%</strong></span><span>PF: <strong style="color:\${pfColor}">\${s.profitFactorStr}</strong></span><span>P&L: <strong style="color:\${s.totalPnL >= 0 ? 'var(--accent-green)' : 'var(--accent-red)'}">$\${fmtNum(s.totalPnL)}</strong></span></div></div>\`;
  }
  document.getElementById('strategiesList').innerHTML = html + '</div>';
}

let lastRefresh = 0;
async function refreshAll() {
  if (document.hidden) return;
  if (Date.now() - lastRefresh < 1000) return;
  lastRefresh = Date.now();
  await Promise.all([loadStatus(), loadSymbols(), loadPositions(), loadHistory(), loadStrategies()]);
}

function onSSEUpdate(data) { refreshAll(); }
function onSSESignal(data) { refreshAll(); }

${SSE_SCRIPT}

document.getElementById('navHome').classList.add('active');
refreshAll();
setInterval(refreshAll, 8000);
connectSSE();
document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshAll(); });
</script>
</body>
</html>`;

// ════════════════════════════════════════════════════════════════════════
//  News page
// ════════════════════════════════════════════════════════════════════════
const NEWS_HTML = `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>📰 الأخبار · Market Intelligence</title>
${FONTS_LINK}
<style>${COMMON_STYLES}</style>
</head>
<body>
<div class="container">
  <header class="header">
    <div class="logo"><div class="logo-icon">M</div><div><div class="logo-text">📰 الأخبار الاقتصادية</div><div class="logo-sub">آخر الأخبار من جميع المصادر</div></div></div>
    ${NAV_HTML}
  </header>
  <div class="section">
    <div class="section-title"><h2>📰 آخر الأخبار <span class="badge" id="newsCount">0</span></h2></div>
    <div id="newsList"><div class="loading"><div class="spinner"></div></div></div>
  </div>
</div>
<script>
async function loadNews() {
  try {
    const r = await fetch('/api/news?limit=50'); const news = await r.json();
    document.getElementById('newsCount').textContent = news.length;
    if (!news.length) { document.getElementById('newsList').innerHTML = '<div class="empty-state"><div class="icon">📭</div><div>لا توجد أخبار حالياً</div></div>'; return; }
    let html = '';
    for (const n of news) {
      const sentClass = n.sentiment ? n.sentiment.label : 'neutral';
      const sentEmo = sentClass === 'positive' ? '🟢' : sentClass === 'negative' ? '🔴' : '⚪';
      const date = n.timestamp ? new Date(n.timestamp).toLocaleString('ar-EG', { dateStyle: 'short', timeStyle: 'short' }) : '';
      html += \`<div class="news-card">
        <div class="news-title">\${sentEmo} \${(n.title || '').replace(/</g, '&lt;')}</div>
        <div class="news-meta">
          <span>\${n.source || ''}</span>
          <span>\${date}</span>
          \${n.highImpact ? '<span style="color:var(--accent-red)">⚠️ تأثير عالٍ</span>' : ''}
          \${n.link ? '<a href="' + n.link + '" target="_blank" rel="noopener" style="color:var(--accent-blue)">مصدر ←</a>' : ''}
        </div>
      </div>\`;
    }
    document.getElementById('newsList').innerHTML = html;
  } catch (e) { document.getElementById('newsList').innerHTML = '<div class="empty-state">خطأ في التحميل</div>'; }
}
document.getElementById('navNews').classList.add('active');
loadNews(); setInterval(loadNews, 60000);
</script>
</body>
</html>`;

// ════════════════════════════════════════════════════════════════════════
//  Calendar page
// ════════════════════════════════════════════════════════════════════════
const CALENDAR_HTML = `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>🗓 التقويم · Market Intelligence</title>
${FONTS_LINK}
<style>${COMMON_STYLES}</style>
</head>
<body>
<div class="container">
  <header class="header">
    <div class="logo"><div class="logo-icon">M</div><div><div class="logo-text">🗓 التقويم الاقتصادي</div><div class="logo-sub">الأحداث الكبرى لهذا الأسبوع</div></div></div>
    ${NAV_HTML}
  </header>
  <div class="section">
    <div class="section-title">
      <h2>🔴 الأحداث القادمة</h2>
      <div>
        <select id="impactFilter" style="background: var(--bg-secondary); color: var(--text-primary); border: 1px solid var(--border); padding: 6px 10px; border-radius: 6px;">
          <option value="all">كل الأحداث</option>
          <option value="high" selected>عالي التأثير</option>
          <option value="medium">متوسط</option>
          <option value="low">منخفض</option>
        </select>
      </div>
    </div>
    <div id="eventsList"><div class="loading"><div class="spinner"></div></div></div>
  </div>
</div>
<script>
let allEvents = [];
async function loadCal() {
  try {
    const r = await fetch('/api/calendar'); allEvents = await r.json();
    render();
  } catch (e) { document.getElementById('eventsList').innerHTML = '<div class="empty-state">خطأ</div>'; }
}
function render() {
  const filter = document.getElementById('impactFilter').value;
  const now = Date.now();
  let events = allEvents.filter(e => e.timestamp >= now - 60*60*1000);
  if (filter !== 'all') events = events.filter(e => e.impact === filter);
  if (!events.length) { document.getElementById('eventsList').innerHTML = '<div class="empty-state"><div class="icon">📅</div><div>لا توجد أحداث مطابقة</div></div>'; return; }
  let html = '';
  for (const e of events.slice(0, 60)) {
    const dt = new Date(e.timestamp);
    const isPast = e.timestamp < now;
    html += \`<div class="event-row" style="\${isPast ? 'opacity:0.55' : ''}">
      <div><span class="event-impact impact-\${e.impact}">\${e.impact}</span></div>
      <div>
        <div class="event-title">\${(e.title || '').replace(/</g,'&lt;')}</div>
        <div class="event-meta">\${e.country || ''} \${e.forecast ? '· توقع: ' + e.forecast : ''} \${e.previous ? '· سابق: ' + e.previous : ''}</div>
      </div>
      <div class="event-time">\${dt.toLocaleString('ar-EG', { dateStyle: 'short', timeStyle: 'short' })}</div>
    </div>\`;
  }
  document.getElementById('eventsList').innerHTML = html;
}
document.getElementById('navCal').classList.add('active');
document.getElementById('impactFilter').addEventListener('change', render);
loadCal();
setInterval(loadCal, 5 * 60 * 1000);
</script>
</body>
</html>`;

// ════════════════════════════════════════════════════════════════════════
//  Crowd Wisdom page — رأي الأغلبية + Polymarket + Fear & Greed
// ════════════════════════════════════════════════════════════════════════
const CROWD_HTML = `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>👥 الأغلبية · Market Intelligence</title>
${FONTS_LINK}
<style>${COMMON_STYLES}
.fg-meter { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; margin-bottom: 20px; }
.fg-card { background: var(--bg-secondary); border: 1px solid var(--border); border-radius: 12px; padding: 20px; text-align: center; }
.fg-value { font-size: 56px; font-weight: 700; font-family: 'JetBrains Mono', monospace; }
.fg-label { font-size: 14px; color: var(--text-secondary); margin-top: 4px; text-transform: uppercase; letter-spacing: 0.5px; }
.fg-bar { width: 100%; height: 10px; background: linear-gradient(to right, #ef4444 0%, #f59e0b 50%, #10b981 100%); border-radius: 100px; margin-top: 16px; position: relative; }
.fg-marker { position: absolute; top: -4px; width: 4px; height: 18px; background: var(--text-primary); border-radius: 2px; transition: left 0.5s; }
.fg-history { font-size: 11px; color: var(--text-tertiary); margin-top: 12px; display: flex; justify-content: space-around; }
.crowd-row { display: grid; grid-template-columns: auto 1fr auto auto; gap: 14px; padding: 14px; background: var(--bg-secondary); border: 1px solid var(--border); border-radius: 10px; margin-bottom: 8px; align-items: center; cursor: pointer; transition: background 0.2s; }
.crowd-row:hover { background: var(--bg-card-hover); }
.crowd-arrow { font-size: 22px; font-weight: 700; width: 32px; text-align: center; }
.crowd-arrow.bull { color: var(--accent-green); }
.crowd-arrow.bear { color: var(--accent-red); }
.crowd-arrow.neutral { color: var(--text-tertiary); }
.crowd-symbol { font-size: 15px; font-weight: 600; }
.crowd-meta { font-size: 11px; color: var(--text-tertiary); margin-top: 2px; }
.crowd-score { font-size: 18px; font-weight: 700; font-family: 'JetBrains Mono', monospace; min-width: 60px; text-align: right; }
.crowd-strength { width: 60px; text-align: right; font-size: 11px; color: var(--text-secondary); }
.poly-row { background: var(--bg-secondary); border: 1px solid var(--border); border-radius: 10px; padding: 14px 16px; margin-bottom: 8px; }
.poly-title { font-weight: 500; font-size: 14px; line-height: 1.5; margin-bottom: 8px; }
.poly-prob-bar { width: 100%; height: 8px; background: var(--bg-card); border-radius: 100px; overflow: hidden; margin: 6px 0; }
.poly-prob-fill { height: 100%; background: var(--gradient-1); transition: width 0.5s; }
.poly-meta { display: flex; justify-content: space-between; font-size: 11px; color: var(--text-tertiary); margin-top: 4px; }
</style>
</head>
<body>
<div class="container">
  <header class="header">
    <div class="logo"><div class="logo-icon">M</div><div><div class="logo-text">👥 رأي الأغلبية</div><div class="logo-sub">معنويات المتداولين + سوق التوقعات</div></div></div>
    ${NAV_HTML}
  </header>

  <div class="section">
    <div class="section-title"><h2>😱 مؤشرات الخوف والطمع</h2></div>
    <div class="fg-meter" id="fgMeter">
      <div class="fg-card"><div class="fg-label">جاري التحميل...</div></div>
      <div class="fg-card"><div class="fg-label">جاري التحميل...</div></div>
    </div>
  </div>

  <div class="grid-2">
    <div class="section">
      <div class="section-title"><h2>📊 توافق المتداولين</h2><span class="badge" id="crowdCount">0</span></div>
      <div id="crowdList"><div class="loading"><div class="spinner"></div></div></div>
    </div>
    <div class="section">
      <div class="section-title"><h2>🎲 Polymarket — أكبر الأحداث</h2></div>
      <div id="polyList"><div class="loading"><div class="spinner"></div></div></div>
    </div>
  </div>
</div>
<script>
function fmtN(n, d) { return Number(n).toLocaleString('en-US', { minimumFractionDigits: d || 0, maximumFractionDigits: d || 0 }); }

function fgEmoji(v) {
  if (v < 25) return '😱';
  if (v < 45) return '😨';
  if (v < 55) return '😐';
  if (v < 75) return '😊';
  return '🤑';
}

async function loadFG() {
  try {
    const r = await fetch('/api/feargreed'); const fg = await r.json();
    const cards = [];
    if (fg.stocks) {
      const v = fg.stocks.value;
      cards.push(\`<div class="fg-card">
        <div style="font-size:42px">\${fgEmoji(v)}</div>
        <div class="fg-value" style="color:\${v < 30 ? 'var(--accent-red)' : v > 70 ? 'var(--accent-green)' : 'var(--accent-amber)'}">\${v.toFixed(0)}</div>
        <div class="fg-label">الأسهم (CNN) — \${fg.stocks.label}</div>
        <div class="fg-bar"><div class="fg-marker" style="left:\${v}%"></div></div>
        <div class="fg-history">
          \${fg.stocks.previousClose != null ? '<span>أمس: ' + fg.stocks.previousClose.toFixed(0) + '</span>' : ''}
          \${fg.stocks.previousWeek != null ? '<span>أسبوع: ' + fg.stocks.previousWeek.toFixed(0) + '</span>' : ''}
          \${fg.stocks.previousMonth != null ? '<span>شهر: ' + fg.stocks.previousMonth.toFixed(0) + '</span>' : ''}
        </div>
      </div>\`);
    } else cards.push('<div class="fg-card"><div class="fg-label">الأسهم: غير متاح</div></div>');

    if (fg.crypto) {
      const v = fg.crypto.value;
      cards.push(\`<div class="fg-card">
        <div style="font-size:42px">\${fgEmoji(v)}</div>
        <div class="fg-value" style="color:\${v < 30 ? 'var(--accent-red)' : v > 70 ? 'var(--accent-green)' : 'var(--accent-amber)'}">\${v}</div>
        <div class="fg-label">الكريبتو (Alternative.me) — \${fg.crypto.label}</div>
        <div class="fg-bar"><div class="fg-marker" style="left:\${v}%"></div></div>
      </div>\`);
    } else cards.push('<div class="fg-card"><div class="fg-label">الكريبتو: غير متاح</div></div>');

    document.getElementById('fgMeter').innerHTML = cards.join('');
  } catch (e) { /* ignore */ }
}

async function loadCrowd() {
  try {
    const r = await fetch('/api/crowd'); const list = await r.json();
    document.getElementById('crowdCount').textContent = list.length;
    if (!list.length) { document.getElementById('crowdList').innerHTML = '<div class="empty-state"><div class="icon">👥</div><div>لم يتم جمع البيانات بعد</div></div>'; return; }
    let html = '';
    for (const c of list.slice(0, 30)) {
      if (c.consensusScore == null) continue;
      const cs = c.consensusScore;
      const arrowCls = cs > 0.3 ? 'bull' : cs < -0.3 ? 'bear' : 'neutral';
      const arrow = cs > 0.3 ? '↑' : cs < -0.3 ? '↓' : '·';
      const color = cs > 0.3 ? 'var(--accent-green)' : cs < -0.3 ? 'var(--accent-red)' : 'var(--text-secondary)';
      html += \`<div class="crowd-row" onclick="window.location.href='/symbol/' + encodeURIComponent('\${c.symbol}')">
        <div class="crowd-arrow \${arrowCls}">\${arrow}</div>
        <div>
          <div class="crowd-symbol">\${c.symbol}</div>
          <div class="crowd-meta">\${c.sourcesUsed.join(' · ')}</div>
        </div>
        <div class="crowd-score" style="color:\${color}">\${cs.toFixed(2)}</div>
        <div class="crowd-strength">قوة \${(c.consensusStrength*100).toFixed(0)}%</div>
      </div>\`;
    }
    document.getElementById('crowdList').innerHTML = html || '<div class="empty-mini">لا توجد بيانات</div>';
  } catch (e) { document.getElementById('crowdList').innerHTML = '<div class="empty-state">خطأ في التحميل</div>'; }
}

async function loadPoly() {
  try {
    const r = await fetch('/api/polymarket?limit=15'); const events = await r.json();
    if (!events.length) { document.getElementById('polyList').innerHTML = '<div class="empty-state"><div class="icon">🎲</div><div>لا توجد بيانات حالياً</div></div>'; return; }
    let html = '';
    for (const e of events) {
      const m = e.markets[0];
      let prob = null;
      if (m && m.outcomePrices) {
        try {
          let p = m.outcomePrices;
          if (typeof p === 'string') p = JSON.parse(p);
          if (Array.isArray(p) && p.length) prob = parseFloat(p[0]) * 100;
        } catch (_) {}
      }
      html += \`<div class="poly-row">
        <div class="poly-title">\${(e.title || '').replace(/</g,'&lt;')}</div>
        \${prob != null ? '<div class="poly-prob-bar"><div class="poly-prob-fill" style="width:' + prob.toFixed(0) + '%"></div></div>' : ''}
        <div class="poly-meta">
          <span>\${prob != null ? 'احتمال: ' + prob.toFixed(0) + '%' : 'متعدد النتائج'}</span>
          <span>حجم 24س: $\${fmtN(e.volume24hr || 0)}</span>
        </div>
      </div>\`;
    }
    document.getElementById('polyList').innerHTML = html;
  } catch (e) { document.getElementById('polyList').innerHTML = '<div class="empty-state">خطأ في التحميل</div>'; }
}

document.getElementById('navCrowd').classList.add('active');
loadFG(); loadCrowd(); loadPoly();
setInterval(() => { loadFG(); loadCrowd(); loadPoly(); }, 60000);
</script>
</body>
</html>`;

// ════════════════════════════════════════════════════════════════════════
//  Symbol detail (lightweight chart - much faster than tv.js)
// ════════════════════════════════════════════════════════════════════════
function symbolDetailHTML(symbol) {
  return `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${symbol} · Market Intelligence</title>
${FONTS_LINK}
<style>${COMMON_STYLES}
.back-link { display: inline-flex; align-items: center; gap: 8px; color: var(--accent-blue); text-decoration: none; margin-bottom: 24px; font-size: 14px; padding: 10px 16px; background: var(--bg-card); border: 1px solid var(--border); border-radius: 8px; }
.back-link:hover { background: var(--bg-secondary); }
.symbol-title { font-size: 32px; font-weight: 700; }
.symbol-price { font-size: 36px; font-weight: 700; font-family: 'JetBrains Mono', monospace; }
.header-row { display: flex; justify-content: space-between; align-items: center; margin-bottom: 24px; flex-wrap: wrap; gap: 12px; }
#chart_container { width: 100%; height: 500px; border-radius: 12px; overflow: hidden; background: var(--bg-secondary); border: 1px solid var(--border); }
.signal-display { text-align: center; padding: 16px 0; }
.signal-action { font-size: 36px; font-weight: 700; margin-bottom: 8px; letter-spacing: -1px; }
.signal-action.buy { color: var(--accent-green); }
.signal-action.sell { color: var(--accent-red); }
.signal-action.wait { color: var(--text-secondary); }
.confidence-bar { width: 100%; height: 8px; background: var(--bg-secondary); border-radius: 100px; overflow: hidden; margin: 16px 0; }
.confidence-fill { height: 100%; transition: width 0.5s; border-radius: 100px; }
.info-row { display: flex; justify-content: space-between; padding: 10px 0; border-bottom: 1px solid rgba(31,42,68,0.5); font-size: 14px; }
.info-row:last-child { border-bottom: none; }
.info-row .label { color: var(--text-secondary); }
.info-row .value { font-family: 'JetBrains Mono', monospace; font-weight: 600; }
.value.positive { color: var(--accent-green); }
.value.negative { color: var(--accent-red); }
.indicators-grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 12px; }
.indicator-box { background: var(--bg-secondary); border: 1px solid var(--border); border-radius: 8px; padding: 12px; }
.indicator-label { font-size: 11px; color: var(--text-secondary); text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 4px; }
.indicator-value { font-size: 18px; font-weight: 700; font-family: 'JetBrains Mono', monospace; }
.indicator-status { font-size: 11px; margin-top: 4px; }
.strategy-block { background: var(--bg-secondary); border: 1px solid var(--border); border-radius: 10px; padding: 16px; margin-bottom: 12px; }
.strategy-header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px; }
.strategy-title { font-weight: 600; font-size: 14px; }
.strategy-signal { padding: 4px 10px; border-radius: 6px; font-size: 11px; font-weight: 700; }
.strategy-reasons { padding-right: 16px; color: var(--text-secondary); font-size: 13px; line-height: 1.8; }
.strategy-reasons li { margin-bottom: 4px; }
.empty-mini { text-align: center; padding: 24px; color: var(--text-secondary); font-size: 13px; }
.tab-btn { background: transparent; border: 1px solid var(--border); color: var(--text-secondary); padding: 6px 12px; border-radius: 6px; cursor: pointer; font-family: 'Cairo'; }
.tab-btn.active { background: var(--accent-blue); color: white; border-color: var(--accent-blue); }
</style>
</head>
<body>
<div class="container">
  <a href="/" class="back-link">← العودة للوحة الرئيسية</a>
  <div class="header-row">
    <div class="symbol-title">${symbol}</div>
    <div class="symbol-price" id="symbolPrice">--</div>
  </div>

  <div class="grid-2">
    <div class="section">
      <div class="section-title">
        <h2>📊 الشارت <span id="chartType" style="font-size:11px; color: var(--text-tertiary)">Lightweight</span></h2>
        <div style="display:flex; gap:6px">
          <button class="tab-btn active" data-mode="light" onclick="switchChart('light')">سريع</button>
          <button class="tab-btn" data-mode="tv" onclick="switchChart('tv')">TradingView</button>
        </div>
      </div>
      <div id="chart_container"></div>
    </div>

    <div class="section">
      <div class="section-title"><h2>🎯 الإشارة الحالية</h2></div>
      <div class="signal-display">
        <div class="signal-action wait" id="signalAction">--</div>
        <div class="confidence-bar"><div class="confidence-fill" id="confFill" style="width:0%; background:var(--accent-blue)"></div></div>
        <div style="font-size: 14px; color: var(--text-secondary)">الثقة: <span id="confValue">--</span></div>
      </div>
      <div id="signalDetails" style="margin-top:20px"></div>
    </div>
  </div>

  <div class="grid-2">
    <div class="section">
      <div class="section-title"><h2>🧠 تحليل الاستراتيجيات</h2></div>
      <div id="strategiesAnalysis"><div class="empty-mini">جاري التحميل...</div></div>
    </div>
    <div class="section">
      <div class="section-title"><h2>📐 المؤشرات الفنية</h2></div>
      <div id="indicatorsGrid" class="indicators-grid"></div>
    </div>
  </div>

  <div class="section">
    <div class="section-title">
      <h2>👥 رأي الأغلبية</h2>
      <div id="crowdConsensus" style="font-size:13px;color:var(--text-secondary)"></div>
    </div>
    <div id="crowdSources"><div class="empty-mini">جاري التحميل...</div></div>
  </div>

  <div class="section">
    <div class="section-title"><h2>📰 أخبار خاصة بـ ${symbol}</h2></div>
    <div id="symbolNews"><div class="empty-mini">جاري التحميل...</div></div>
  </div>
</div>

<script src="https://unpkg.com/lightweight-charts@4.1.3/dist/lightweight-charts.standalone.production.js"></script>
<script>
const SYMBOL = ${JSON.stringify(symbol)};
let lightChart = null, candleSeries = null, currentMode = 'light';

async function loadCandles() {
  try {
    const r = await fetch('/api/candles/' + encodeURIComponent(SYMBOL) + '?limit=300');
    if (!r.ok) return null;
    return await r.json();
  } catch (_) { return null; }
}

async function initLightChart() {
  const container = document.getElementById('chart_container');
  container.innerHTML = '';
  if (typeof LightweightCharts === 'undefined') {
    container.innerHTML = '<div class="empty-mini">مكتبة الشارت غير متاحة (تحقق من الاتصال بالإنترنت)</div>';
    return;
  }
  lightChart = LightweightCharts.createChart(container, {
    layout: { background: { color: '#0f1422' }, textColor: '#8a93a8' },
    grid: { vertLines: { color: '#1f2a44' }, horzLines: { color: '#1f2a44' } },
    timeScale: { timeVisible: true, secondsVisible: false, borderColor: '#1f2a44' },
    rightPriceScale: { borderColor: '#1f2a44' },
    crosshair: { mode: 1 },
    width: container.clientWidth, height: 500
  });
  candleSeries = lightChart.addCandlestickSeries({
    upColor: '#10b981', downColor: '#ef4444',
    borderUpColor: '#10b981', borderDownColor: '#ef4444',
    wickUpColor: '#10b981', wickDownColor: '#ef4444'
  });
  const candles = await loadCandles();
  if (candles && candles.length) {
    const data = candles.map(c => ({ time: Math.floor(c.t / 1000), open: c.o, high: c.h, low: c.l, close: c.c }));
    candleSeries.setData(data);
    lightChart.timeScale().fitContent();
  } else {
    container.innerHTML = '<div class="empty-mini">لا توجد بيانات. الرجاء الانتظار حتى أول دورة تحديث.</div>';
  }
  window.addEventListener('resize', () => {
    if (lightChart) lightChart.applyOptions({ width: container.clientWidth });
  });
}

async function initTvChart() {
  const data = await fetch('/api/symbol/' + encodeURIComponent(SYMBOL)).then(r => r.json()).catch(() => null);
  const container = document.getElementById('chart_container');
  container.innerHTML = '';
  if (!data || !data.tvSymbol) { container.innerHTML = '<div class="empty-mini">لا يمكن تحميل الشارت</div>'; return; }
  // Lazy-load tv.js only on demand
  if (!window._tvLoaded) {
    await new Promise((res, rej) => {
      const s = document.createElement('script');
      s.src = 'https://s3.tradingview.com/tv.js'; s.async = true;
      s.onload = () => { window._tvLoaded = true; res(); };
      s.onerror = rej;
      document.head.appendChild(s);
    }).catch(() => null);
  }
  if (!window.TradingView) { container.innerHTML = '<div class="empty-mini">تعذر تحميل TradingView</div>'; return; }
  new TradingView.widget({
    container_id: 'chart_container',
    autosize: true, symbol: data.tvSymbol, interval: '60',
    timezone: 'Africa/Cairo', theme: 'dark', style: '1', locale: 'ar',
    enable_publishing: false, allow_symbol_change: false,
    studies: ['RSI@tv-basicstudies', 'MACD@tv-basicstudies'],
    height: 500
  });
}

async function switchChart(mode) {
  currentMode = mode;
  document.querySelectorAll('.tab-btn').forEach(b => b.classList.toggle('active', b.dataset.mode === mode));
  document.getElementById('chartType').textContent = mode === 'tv' ? 'TradingView' : 'Lightweight';
  if (lightChart) try { lightChart.remove(); } catch(e) {}
  lightChart = null;
  if (mode === 'tv') await initTvChart();
  else await initLightChart();
}

async function loadAnalysis() {
  const data = await fetch('/api/symbol/' + encodeURIComponent(SYMBOL)).then(r => r.json()).catch(() => null);
  if (!data) { document.getElementById('signalDetails').innerHTML = '<div class="empty-mini">لا توجد بيانات بعد</div>'; return; }

  if (data.price != null) document.getElementById('symbolPrice').textContent = data.price < 10 ? data.price.toFixed(5) : data.price.toFixed(2);

  // update last candle on live chart
  if (candleSeries && data.price != null) {
    const candles = await loadCandles();
    if (candles && candles.length) {
      const last = candles[candles.length - 1];
      candleSeries.update({ time: Math.floor(last.t / 1000), open: last.o, high: last.h, low: last.l, close: last.c });
    }
  }

  const sig = data.signal;
  if (sig) {
    const action = sig.action || 'WAIT';
    const actionEl = document.getElementById('signalAction');
    actionEl.textContent = action;
    actionEl.className = 'signal-action ' + (action.includes('BUY') ? 'buy' : action.includes('SELL') ? 'sell' : 'wait');

    document.getElementById('confValue').textContent = (sig.confidence || 0) + '%';
    const fill = document.getElementById('confFill');
    fill.style.width = (sig.confidence || 0) + '%';
    fill.style.background = sig.confidence >= 80 ? 'var(--accent-green)' : sig.confidence >= 65 ? 'var(--accent-amber)' : 'var(--accent-red)';

    if (sig.entry && sig.stop && sig.target) {
      const slPips = Math.abs((sig.entry - sig.stop) * 10000).toFixed(1);
      const tpPips = Math.abs((sig.target - sig.entry) * 10000).toFixed(1);
      document.getElementById('signalDetails').innerHTML = \`
        <div class="info-row"><span class="label">الدخول</span><span class="value">\${sig.entry.toFixed(5)}</span></div>
        <div class="info-row"><span class="label">وقف الخسارة</span><span class="value negative">\${sig.stop.toFixed(5)} (\${slPips} pips)</span></div>
        <div class="info-row"><span class="label">الهدف</span><span class="value positive">\${sig.target.toFixed(5)} (\${tpPips} pips)</span></div>
        <div class="info-row"><span class="label">R:R</span><span class="value">1 : \${sig.rr ? sig.rr.toFixed(2) : '--'}</span></div>
        \${sig.higherTrend ? '<div class="info-row"><span class="label">الفريم الأعلى</span><span class="value">' + sig.higherTrend + '</span></div>' : ''}
        \${data.sentiment ? '<div class="info-row"><span class="label">المشاعر</span><span class="value">' + (data.sentiment.label || 'neutral') + ' (' + (data.sentiment.count || 0) + ' خبر)</span></div>' : ''}
      \`;
    } else {
      document.getElementById('signalDetails').innerHTML = '<div class="empty-mini">السوق في حالة انتظار - لا توجد إشارة كافية</div>';
    }

    if (sig.reasons && sig.reasons.length) {
      let html = '';
      let currentStrategy = null;
      let currentReasons = [];
      for (const reason of sig.reasons) {
        if (typeof reason === 'string' && reason.startsWith('[') && reason.endsWith(']')) {
          if (currentStrategy) html += renderStrategyBlock(currentStrategy, currentReasons, sig.action);
          currentStrategy = reason.slice(1, -1); currentReasons = [];
        } else {
          currentReasons.push(String(reason).replace(/^\\s*•\\s*/, ''));
        }
      }
      if (currentStrategy) html += renderStrategyBlock(currentStrategy, currentReasons, sig.action);
      if (!html && sig.reasons.length) html = renderStrategyBlock('عام', sig.reasons, sig.action);
      document.getElementById('strategiesAnalysis').innerHTML = html || '<div class="empty-mini">لا توجد استراتيجية نشطة</div>';
    }
  }

  // Indicators
  if (data.indicators) {
    const ind = data.indicators; let html = '';
    if (ind.rsi != null) {
      const rsiColor = ind.rsi < 30 ? 'var(--accent-green)' : ind.rsi > 70 ? 'var(--accent-red)' : 'var(--text-secondary)';
      const rsiText = ind.rsi < 30 ? 'تشبع بيع' : ind.rsi > 70 ? 'تشبع شراء' : 'متوازن';
      html += \`<div class="indicator-box"><div class="indicator-label">RSI (14)</div><div class="indicator-value">\${ind.rsi.toFixed(1)}</div><div class="indicator-status" style="color:\${rsiColor}">\${rsiText}</div></div>\`;
    }
    if (ind.macd) {
      const histColor = ind.macd.histogram >= 0 ? 'var(--accent-green)' : 'var(--accent-red)';
      html += \`<div class="indicator-box"><div class="indicator-label">MACD Histogram</div><div class="indicator-value" style="color:\${histColor}">\${ind.macd.histogram.toFixed(5)}</div><div class="indicator-status">\${ind.macd.histogram >= 0 ? 'صاعد' : 'هابط'}</div></div>\`;
    }
    if (ind.atr != null) html += \`<div class="indicator-box"><div class="indicator-label">ATR (14)</div><div class="indicator-value">\${ind.atr.toFixed(5)}</div><div class="indicator-status">تقلب السعر</div></div>\`;
    if (ind.adx != null) {
      const adxStatus = ind.adx > 25 ? 'ترند قوي' : ind.adx > 20 ? 'ترند ضعيف' : 'سوق جانبي';
      const adxColor = ind.adx > 25 ? 'var(--accent-green)' : 'var(--text-secondary)';
      html += \`<div class="indicator-box"><div class="indicator-label">ADX (14)</div><div class="indicator-value">\${ind.adx.toFixed(1)}</div><div class="indicator-status" style="color:\${adxColor}">\${adxStatus}</div></div>\`;
    }
    if (ind.ema20 != null && ind.ema50 != null) {
      const cross = ind.ema20 > ind.ema50 ? 'صعودي' : 'هبوطي';
      const crossColor = ind.ema20 > ind.ema50 ? 'var(--accent-green)' : 'var(--accent-red)';
      html += \`<div class="indicator-box"><div class="indicator-label">EMA 20 / 50</div><div class="indicator-value">\${ind.ema20.toFixed(4)}</div><div class="indicator-status" style="color:\${crossColor}">تقاطع \${cross}</div></div>\`;
    }
    if (ind.volumeRatio != null) {
      const volColor = ind.volumeRatio >= 1.5 ? 'var(--accent-green)' : 'var(--text-secondary)';
      html += \`<div class="indicator-box"><div class="indicator-label">Volume Ratio</div><div class="indicator-value" style="color:\${volColor}">\${ind.volumeRatio.toFixed(2)}×</div><div class="indicator-status">\${ind.volumeRatio >= 1.5 ? 'حجم مرتفع' : 'حجم عادي'}</div></div>\`;
    }
    document.getElementById('indicatorsGrid').innerHTML = html || '<div class="empty-mini">لا توجد بيانات</div>';
  }

  // Symbol-specific news
  if (data.news && data.news.length) {
    let nh = '';
    for (const n of data.news) {
      const sentEmo = n.sentiment ? (n.sentiment.label === 'positive' ? '🟢' : n.sentiment.label === 'negative' ? '🔴' : '⚪') : '⚪';
      const date = n.timestamp ? new Date(n.timestamp).toLocaleString('ar-EG') : '';
      nh += \`<div class="news-card">
        <div class="news-title">\${sentEmo} \${(n.title || '').replace(/</g,'&lt;')}</div>
        <div class="news-meta"><span>\${date}</span>\${n.link ? '<a href="' + n.link + '" target="_blank" rel="noopener" style="color:var(--accent-blue)">مصدر ←</a>' : ''}</div>
      </div>\`;
    }
    document.getElementById('symbolNews').innerHTML = nh;
  } else {
    document.getElementById('symbolNews').innerHTML = '<div class="empty-mini">لا توجد أخبار خاصة</div>';
  }

  // Crowd Wisdom panel
  renderCrowd(data.crowd);
}

async function renderCrowd(crowd) {
  // If no crowd in current state, try fetching directly
  if (!crowd || !crowd.sources) {
    try {
      const r = await fetch('/api/crowd/' + encodeURIComponent(SYMBOL));
      if (r.ok) crowd = await r.json();
    } catch (_) {}
  }
  if (!crowd || !crowd.sources || !Object.keys(crowd.sources).length) {
    document.getElementById('crowdSources').innerHTML = '<div class="empty-mini">لم يتم جمع آراء الأغلبية لهذا الرمز بعد</div>';
    document.getElementById('crowdConsensus').textContent = '';
    return;
  }
  const cs = crowd.consensusScore;
  const arrow = cs > 0.3 ? '↑' : cs < -0.3 ? '↓' : '·';
  const color = cs > 0.3 ? 'var(--accent-green)' : cs < -0.3 ? 'var(--accent-red)' : 'var(--text-secondary)';
  document.getElementById('crowdConsensus').innerHTML =
    \`<span style="color:\${color};font-weight:700;font-size:18px;font-family:monospace">\${arrow} \${cs.toFixed(2)}</span> · قوة \${(crowd.consensusStrength*100).toFixed(0)}%\`;

  let html = '<div style="display:flex;flex-direction:column;gap:10px">';
  const sourceLabels = {
    stocktwits: '🐦 StockTwits',
    reddit: '🟠 Reddit',
    polymarket: '🎲 Polymarket',
    yahoo_recs: '📊 Yahoo (محللون + insiders)',
    cnn_fg: '😱 CNN F&G',
    crypto_fg: '😱 Crypto F&G'
  };
  for (const [name, src] of Object.entries(crowd.sources)) {
    const label = sourceLabels[name] || name;
    const c = src.score > 0.2 ? 'var(--accent-green)' : src.score < -0.2 ? 'var(--accent-red)' : 'var(--text-secondary)';
    let extra = '';
    if (src.bullishCount != null) extra = \`<span style="font-size:11px;color:var(--text-tertiary)">  Bull: \${src.bullishCount} · Bear: \${src.bearishCount}</span>\`;
    if (src.mentions != null) extra = \`<span style="font-size:11px;color:var(--text-tertiary)">  \${src.mentions} mentions</span>\`;
    if (src.details && src.details.recommendation) {
      const r = src.details.recommendation;
      extra = \`<span style="font-size:11px;color:var(--text-tertiary)">  SB:\${r.strongBuy} B:\${r.buy} H:\${r.hold} S:\${r.sell} SS:\${r.strongSell}</span>\`;
    }
    if (src.details && src.details.insiderNetUSD != null) {
      const v = src.details.insiderNetUSD;
      const vColor = v >= 0 ? 'var(--accent-green)' : 'var(--accent-red)';
      extra += \` <span style="font-size:11px;color:\${vColor}">insider: \${v >= 0 ? '+' : ''}$\${(v/1e6).toFixed(2)}M</span>\`;
    }
    if (src.raw != null) extra = \`<span style="font-size:11px;color:var(--text-tertiary)">  \${src.raw}/100 (\${src.label})</span>\`;
    html += \`<div style="display:flex;justify-content:space-between;align-items:center;padding:10px 14px;background:var(--bg-secondary);border:1px solid var(--border);border-radius:8px">
      <div><strong style="font-size:13px">\${label}</strong>\${extra}</div>
      <div style="color:\${c};font-weight:700;font-family:monospace">\${src.score.toFixed(2)}</div>
    </div>\`;

    // sample preview
    if (src.samples && src.samples.length) {
      html += '<div style="padding:0 14px 0 26px;font-size:11px;color:var(--text-tertiary)">';
      for (const sm of src.samples.slice(0, 2)) {
        if (sm.body) html += \`<div style="margin-bottom:4px">▸ \${(sm.body || '').replace(/</g,'&lt;')}</div>\`;
        else if (sm.title) html += \`<div style="margin-bottom:4px">▸ \${(sm.title || '').replace(/</g,'&lt;')}</div>\`;
      }
      html += '</div>';
    }
  }
  html += '</div>';
  document.getElementById('crowdSources').innerHTML = html;
}

function renderStrategyBlock(name, reasons, action) {
  const sigClass = action.includes('BUY') ? 'buy' : action.includes('SELL') ? 'sell' : 'wait';
  const sigColor = sigClass === 'buy' ? 'rgba(16,185,129,0.15)' : sigClass === 'sell' ? 'rgba(239,68,68,0.15)' : 'rgba(138,147,168,0.15)';
  const textColor = sigClass === 'buy' ? 'var(--accent-green)' : sigClass === 'sell' ? 'var(--accent-red)' : 'var(--text-secondary)';
  return \`<div class="strategy-block">
    <div class="strategy-header"><div class="strategy-title">\${name}</div><div class="strategy-signal" style="background:\${sigColor}; color:\${textColor}">\${action}</div></div>
    <ul class="strategy-reasons">\${reasons.map(r => '<li>' + r + '</li>').join('')}</ul>
  </div>\`;
}

initLightChart();
loadAnalysis();
setInterval(loadAnalysis, 8000);
</script>
</body>
</html>`;
}

module.exports = { startWebDashboard, broadcastSSE };
