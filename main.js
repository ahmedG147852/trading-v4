'use strict';

// ╔══════════════════════════════════════════════════════════════════════╗
//   MARKET INTELLIGENCE SYSTEM v4.0 — MAIN ENTRY
//
//   v4 يضيف Crowd Wisdom Engine: StockTwits, Reddit, Polymarket,
//   Yahoo recs/insider, CNN F&G, Crypto F&G — كلها مصادر مجانية.
//
//   Order of startup (CRITICAL for Railway/Render health checks):
//   1. Load config + risk + paper trader (instant)
//   2. Start web dashboard (instant) — /health responds immediately
//   3. Start news engine + Telegram (background, non-blocking)
//   4. Init crowd engine + first global refresh (background)
//   5. Run first warmup cycle (background, non-blocking)
//   6. Schedule periodic cycles
// ╚══════════════════════════════════════════════════════════════════════╝

const { Logger, Config, col, bold, VERSION } = require('./core.js');
const { Storage } = require('./storage.js');
const { DecisionEngine, RiskManager } = require('./strategies.js');
const { PaperTrader, HistoricalLoader, Telegram } = require('./trader.js');
const { NewsEngine } = require('./news.js');
const { CrowdEngine } = require('./crowd.js');
const { startWebDashboard, broadcastSSE } = require('./dashboard.js');

// ════════════════════════════════════════════════════════════════════════
//  MONITOR — orchestrator
// ════════════════════════════════════════════════════════════════════════
const Monitor = (() => {
  const state = {
    symbols: {},
    signalCooldown: {},
    lastUpdate: 0,
    cycleRunning: false,
    cycleCount: 0,
    nextCycleAt: 0,
    lastFetchOk: 0
  };

  const TF_TO_YF = { '15m': '15m', '1h': '60m', '4h': '1h', '1d': '1d' };

  // ────────────────────────────────────────────────────────────────────
  //  fetch one symbol's primary candles (with optional confirm/trend TFs)
  // ────────────────────────────────────────────────────────────────────
  async function fetchSymbol(symbol) {
    const cfg = Config.get();
    const primaryTF = cfg.exchange.primaryTF;
    const confirmTF = cfg.exchange.confirmTF;

    // primary candles
    const yfPrimary = TF_TO_YF[primaryTF] || '60m';
    const primary = await HistoricalLoader.fetchYahoo(symbol, yfPrimary, '60d');
    if (!primary || primary.length < 200) {
      Logger.warn('Not enough primary candles', { symbol, count: primary ? primary.length : 0 });
      return null;
    }

    // higher TF (best-effort)
    let higher = null;
    if (cfg.decisionEngine.requireMultiTimeframeConfirmation && confirmTF) {
      try {
        const yfConfirm = TF_TO_YF[confirmTF] || '1h';
        higher = await HistoricalLoader.fetchYahoo(symbol, yfConfirm, '120d');
      } catch (e) {
        Logger.debug('Higher TF fetch failed', { symbol, error: e.message });
      }
    }

    return { primary, higher };
  }

  // ────────────────────────────────────────────────────────────────────
  //  process one symbol
  // ────────────────────────────────────────────────────────────────────
  async function updateSymbol(symbol) {
    const cfg = Config.get();
    const tf = cfg.exchange.primaryTF;

    try {
      const data = await fetchSymbol(symbol);
      if (!data) return;
      const { primary, higher } = data;

      // batch save (1 file write per symbol instead of 1500)
      Storage.saveCandles(symbol, tf, primary);
      if (higher) Storage.saveCandles(symbol, cfg.exchange.confirmTF, higher);

      // higher trend
      const higherTrend = higher ? DecisionEngine.getTrend(higher) : null;

      // sentiment for symbol (from news lexicon)
      const sentiment = NewsEngine.sentimentBias ? NewsEngine.sentimentBias(symbol) : null;

      // news block check
      const newsBlock = NewsEngine.isBlockedByNews ? NewsEngine.isBlockedByNews(symbol) : { blocked: false };

      // ── Crowd Wisdom (v4) ──
      // refresh per-symbol if cache stale
      let crowd = null;
      if (cfg.crowd && cfg.crowd.enabled) {
        const cached = CrowdEngine.get(symbol);
        const stale = !cached || (Date.now() - cached.fetchedAt) > (cfg.crowd.perSymbolRefreshMin || 60) * 60 * 1000;
        if (stale) {
          crowd = await CrowdEngine.refreshSymbol(symbol).catch(() => null);
        } else {
          crowd = cached;
        }
      }

      // run analysis
      const decision = DecisionEngine.run(primary, symbol, tf, { higherTrend, sentiment, newsBlock, crowd });
      const lastPrice = primary[primary.length - 1].c;

      state.symbols[symbol] = {
        price: lastPrice,
        signal: decision.consolidated,
        indicators: decision.indicators,
        higherTrend,
        sentiment,
        newsBlock,
        crowd,
        lastUpdate: Date.now()
      };

      // update open trades (SL/TP/trailing)
      const closed = PaperTrader.update(symbol, lastPrice, decision.indicators.atr);
      for (const trade of closed) {
        Telegram.sendCloseAlert(trade).catch(() => {});
      }
      if (closed.length) broadcastSSE('signal', { symbol, closed: closed.length });

      // signal handling
      const dec = decision.consolidated;
      if (dec.action === 'WAIT') return;

      const cd = state.signalCooldown[symbol] || 0;
      if (Date.now() < cd) return;

      if (PaperTrader.hasOpen(symbol)) return;

      const can = RiskManager.canTrade();
      if (!can.allowed) {
        Logger.info('Trade blocked', { symbol, reasons: can.reasons });
        return;
      }

      if (PaperTrader.getOpen().length >= cfg.riskManagement.maxOpenPositions) return;

      state.signalCooldown[symbol] = Date.now() + (cfg.decisionEngine.cooldownAfterSignalMin * 60 * 1000);

      Storage.saveSignal({
        symbol, timeframe: tf, timestamp: Date.now(),
        action: dec.action, confidence: dec.confidence,
        entry: dec.entry, stop: dec.stop, target: dec.target,
        rr: dec.rr, strategies: dec.strategies,
        crowdScore: crowd ? crowd.consensusScore : null
      });

      const position = RiskManager.calculatePosition(dec.entry, dec.stop, dec.action.includes('BUY') ? 'BUY' : 'SELL');
      if (!position) return;

      PaperTrader.open(symbol, dec, position);
      Telegram.sendSignalAlert(symbol, tf, dec).catch(() => {});
      broadcastSSE('signal', { symbol, action: dec.action, confidence: dec.confidence });

    } catch (e) {
      Logger.error('updateSymbol failed', { symbol, error: e.message });
    }
  }

  // ────────────────────────────────────────────────────────────────────
  //  full cycle — all symbols, with concurrency control
  // ────────────────────────────────────────────────────────────────────
  async function runCycle() {
    if (state.cycleRunning) {
      Logger.warn('Cycle already running, skipping');
      return;
    }
    state.cycleRunning = true;
    const startTs = Date.now();

    try {
      const cfg = Config.get();
      const ex  = cfg.exchange.symbols;
      const allSymbols = [
        ...(ex.forex       || []),
        ...(ex.stocks      || []),
        ...(ex.commodities || []),
        ...(ex.crypto      || []),
        ...(ex.indices     || [])
      ];

      console.log(col('cyan', `[${new Date().toLocaleTimeString('ar-EG')}] جاري تحديث ${allSymbols.length} رمز...`));

      const concurrency = cfg.exchange.concurrency || 4;
      const queue = allSymbols.slice();
      const workers = new Array(Math.min(concurrency, allSymbols.length)).fill(0).map(async () => {
        while (queue.length) {
          const sym = queue.shift();
          if (!sym) break;
          await updateSymbol(sym);
        }
      });
      await Promise.all(workers);

      state.lastUpdate = Date.now();
      state.cycleCount++;
      state.lastFetchOk = Date.now();

      const dur = Math.round((Date.now() - startTs) / 1000);
      Logger.info('Cycle done', { count: allSymbols.length, durationSec: dur });

      // ensure a flush happens shortly after cycle to persist candles
      Storage.flushCandles();

      // notify dashboard
      broadcastSSE('update', { cycle: state.cycleCount, ts: Date.now() });

      renderConsole();
    } catch (e) {
      Logger.error('Cycle error', { error: e.message });
    } finally {
      state.cycleRunning = false;
    }
  }

  // ────────────────────────────────────────────────────────────────────
  //  console renderer
  // ────────────────────────────────────────────────────────────────────
  function renderConsole() {
    if (!process.stdout.isTTY) return; // skip in non-tty (Railway logs)
    process.stdout.write('\x1b[2J\x1b[H');

    const stats = RiskManager.getStats();
    const positions = PaperTrader.getOpen();
    const cfg = Config.get();
    const ts = new Date().toLocaleString('ar-EG');

    console.log(bold(col('cyan', '╔════════════════════════════════════════════════════════════════════╗')));
    console.log(bold(col('cyan', '║   MARKET INTELLIGENCE SYSTEM v' + VERSION + '                             ║')));
    console.log(bold(col('cyan', '╚════════════════════════════════════════════════════════════════════╝')));
    console.log(col('dim', `  ${ts}  |  Mode: ${cfg.app.mode.toUpperCase()}  |  Symbols: ${Object.keys(state.symbols).length}  |  Cycle: ${state.cycleCount}`));
    console.log();

    const pnl = stats.currentBalance - stats.startBalance;
    const pnlPct = (pnl / stats.startBalance * 100).toFixed(2);
    const wr = stats.totalTrades > 0 ? (stats.wins / stats.totalTrades * 100).toFixed(1) : '—';

    console.log(bold('💰 رأس المال'));
    console.log(`  الرصيد:        $${stats.currentBalance.toFixed(2)}  (${pnl >= 0 ? col('green', '+') : col('red', '')}${pnlPct}%)`);
    console.log(`  خسارة اليوم:   $${stats.dailyLoss.toFixed(2)} / $${(cfg.riskManagement.maxDailyLossPct * stats.startBalance).toFixed(2)}`);
    console.log(`  الصفقات:       ${stats.totalTrades}  W:${col('green', stats.wins)} L:${col('red', stats.losses)}  Win Rate: ${wr}%`);

    if (stats.cooldownUntil > Date.now()) {
      const remain = Math.ceil((stats.cooldownUntil - Date.now()) / 60000);
      console.log(col('red', `  ⛔ COOLDOWN: ${remain} دقيقة`));
    }

    console.log();
    console.log(bold('📊 الإشارات النشطة'));
    console.log(col('dim', '  الرمز         |  السعر         |  الإشارة          |  الثقة  |  R:R    |  مشاعر'));
    for (const [sym, data] of Object.entries(state.symbols)) {
      const px = data.price ? data.price.toFixed(5).padStart(13) : '—'.padStart(13);
      const sig = data.signal ? data.signal.action : '—';
      const sigColor = sig.includes('BUY') ? 'green' : sig.includes('SELL') ? 'red' : 'dim';
      const conf = data.signal ? data.signal.confidence + '%' : '—';
      const rr = data.signal && data.signal.rr ? '1:' + data.signal.rr.toFixed(2) : '—';
      const sent = data.sentiment ? data.sentiment.label : '—';
      console.log(`  ${sym.padEnd(13)} | ${px}  | ${col(sigColor, sig.padEnd(17))} | ${conf.padStart(7)} | ${rr.padEnd(7)} | ${sent}`);
    }

    if (positions.length) {
      console.log();
      console.log(bold(`🔓 الصفقات المفتوحة (${positions.length})`));
      for (const p of positions) {
        const cur = state.symbols[p.symbol] && state.symbols[p.symbol].price;
        const upnl = cur ? (p.side === 'BUY' ? (cur - p.entryPrice) : (p.entryPrice - cur)) * p.units - p.fees : 0;
        const upnlColor = upnl >= 0 ? 'green' : 'red';
        console.log(`  ${p.symbol} ${p.side} | Entry: ${p.entryPrice.toFixed(5)} | SL: ${p.stopLoss.toFixed(5)} | TP: ${p.takeProfit.toFixed(5)} | uPnL: ${col(upnlColor, '$' + upnl.toFixed(2))}`);
      }
    }

    // upcoming high-impact events
    const upcoming = NewsEngine.upcomingHighImpact ? NewsEngine.upcomingHighImpact(6) : [];
    if (upcoming.length) {
      console.log();
      console.log(bold(col('yellow', '🔴 أحداث قوية قادمة (6 ساعات)')));
      for (const e of upcoming.slice(0, 3)) {
        const dt = new Date(e.timestamp).toLocaleString('ar-EG');
        console.log(`  ${e.country} - ${e.title} @ ${dt}`);
      }
    }

    console.log();
    console.log(col('dim', `  Web Dashboard: http://localhost:${cfg.webDashboard.port}`));
    console.log(col('dim', '  /news /calendar /symbol/AAPL  |  Telegram: /help'));
  }

  // ────────────────────────────────────────────────────────────────────
  //  background tasks
  // ────────────────────────────────────────────────────────────────────
  async function refreshNewsLoop() {
    try {
      await NewsEngine.refresh();
    } catch (e) {
      Logger.warn('News refresh error', { error: e.message });
    }
  }

  async function refreshCrowdLoop() {
    try {
      await CrowdEngine.refreshGlobal();
      CrowdEngine.persist();
    } catch (e) {
      Logger.warn('Crowd refresh error', { error: e.message });
    }
  }

  async function start() {
    Logger.info('Monitor starting v' + VERSION);

    Config.load();
    RiskManager.init();
    PaperTrader.load();
    CrowdEngine.init();

    // Start dashboard FIRST so /health responds immediately
    const dashboard = startWebDashboard(() => state, NewsEngine, CrowdEngine);
    Logger.info('Dashboard started');

    // Wire NewsEngine + CrowdEngine to Telegram
    Telegram.attachNewsEngine(NewsEngine);
    Telegram.attachCrowdEngine(CrowdEngine);

    // Telegram polling
    if (Config.get().telegram.enabled && Config.get().telegram.token) {
      Telegram.startPolling();
      const ex = Config.get().exchange.symbols;
      const totalSyms = Object.values(ex).reduce((s, a) => s + (Array.isArray(a) ? a.length : 0), 0);
      const activeStr = Object.keys(Config.get().strategies).filter(s => Config.get().strategies[s].enabled).length;
      const crowdEnabled = Config.get().crowd && Config.get().crowd.enabled;
      const crowdSources = crowdEnabled ? Object.entries(Config.get().crowd.sources).filter(([_, v]) => v).length : 0;
      Telegram.send(
        `🚀 Market Intelligence System v${VERSION}\n` +
        `الوضع: Paper Trading\n` +
        `الاستراتيجيات: ${activeStr} نشطة\n` +
        `الأصول: ${totalSyms} رمز\n` +
        `الأخبار: ${Config.get().news.enabled ? 'نشطة 📰' : 'معطلة'}\n` +
        `Crowd Wisdom: ${crowdEnabled ? `نشط (${crowdSources} مصادر) 👥` : 'معطل'}\n\n` +
        `أرسل /help للأوامر`
      ).catch(() => {});
    } else {
      Logger.info('Telegram disabled or no token');
    }

    // Load cached news, then schedule refresh in background
    NewsEngine.load();
    refreshNewsLoop();   // fire and forget
    refreshCrowdLoop();  // fire and forget — global sources only

    // News refresh every N minutes
    const newsIntervalMs = Math.max(10, Config.get().news.refreshIntervalMin || 30) * 60 * 1000;
    const newsTimer = setInterval(refreshNewsLoop, newsIntervalMs);
    if (newsTimer.unref) newsTimer.unref();

    // Crowd global refresh every N min
    const crowdGlobalMs = Math.max(10, (Config.get().crowd && Config.get().crowd.globalRefreshMin) || 30) * 60 * 1000;
    const crowdTimer = setInterval(refreshCrowdLoop, crowdGlobalMs);
    if (crowdTimer.unref) crowdTimer.unref();

    // First market cycle in background (don't block startup)
    runCycle().catch(e => Logger.error('First cycle error', { error: e.message }));

    // Periodic cycles every 5 minutes
    const cycleTimer = setInterval(() => runCycle().catch(e => Logger.error('Cycle error', { error: e.message })), 5 * 60 * 1000);
    if (cycleTimer.unref) cycleTimer.unref();

    // Daily reset
    const resetTimer = setInterval(() => {
      const today = new Date().toDateString();
      const stats = RiskManager.getStats();
      if (stats.dailyLossDate !== today) {
        Storage.updateStats(s => {
          s.dailyLoss = 0;
          s.dailyLossDate = today;
        });
        RiskManager.refresh();
        Logger.info('Daily reset');
      }
    }, 60000);
    if (resetTimer.unref) resetTimer.unref();
  }

  return { start, getState: () => state };
})();

// ════════════════════════════════════════════════════════════════════════
//  ENTRY
// ════════════════════════════════════════════════════════════════════════
async function main() {
  if (process.argv.includes('--warmup-only')) {
    Config.load();
    const ex = Config.get().exchange.symbols;
    const all = [...(ex.forex||[]), ...(ex.stocks||[]), ...(ex.commodities||[]), ...(ex.crypto||[]), ...(ex.indices||[])];
    const tf = Config.get().exchange.primaryTF;
    let total = 0;
    for (const s of all) total += await HistoricalLoader.warmup(s, tf);
    console.log(`Warmed up: ${all.length} symbols, ${total} candles`);
    Storage.flushCandles();
    process.exit(0);
  }

  await Monitor.start();
}

// global handlers
process.on('uncaughtException', e => {
  Logger.error('Uncaught', { error: e.message, stack: e.stack });
  console.error('Uncaught:', e.message);
});
process.on('unhandledRejection', e => {
  Logger.error('Unhandled rejection', { error: String(e && e.message || e) });
});

let shuttingDown = false;
function gracefulShutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  Logger.info('Shutting down');
  Storage.flushCandles();
  try { CrowdEngine.persist(); } catch (_) {}
  Logger.flush();
  Telegram.send('🛑 النظام متوقف').catch(() => {})
    .then(() => setTimeout(() => process.exit(0), 800));
}
process.on('SIGINT',  gracefulShutdown);
process.on('SIGTERM', gracefulShutdown);

main().catch(e => {
  Logger.error('Fatal', { error: e.message, stack: e.stack });
  console.error(col('red', 'Fatal: ' + e.message));
  process.exit(1);
});
