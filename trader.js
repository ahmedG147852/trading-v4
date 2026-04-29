'use strict';

// ╔══════════════════════════════════════════════════════════════════════╗
//   TRADING ENGINE v3.0
//   • PaperTrader مع تحديث partial fills + breakeven + trailing stop
//   • HistoricalLoader مع keep-alive + retry + concurrency control
//   • Telegram bot أوامر مُوسعة (news / sentiment / calendar)
// ╚══════════════════════════════════════════════════════════════════════╝

const { Logger, Config, httpJson, httpGet, VERSION } = require('./core.js');
const { Storage } = require('./storage.js');
const { DecisionEngine, RiskManager } = require('./strategies.js');
const https = require('https');

// ════════════════════════════════════════════════════════════════════════
//  PAPER TRADER
// ════════════════════════════════════════════════════════════════════════
const PaperTrader = (() => {
  let openPositions = [];

  function load() {
    const all = Storage.loadTrades();
    openPositions = all.filter(t => t.status === 'OPEN');
  }

  function open(symbol, signal, position) {
    const cfg = Config.get();
    const fee  = position.positionValue * cfg.backtest.feeRate;
    const slip = position.positionValue * cfg.backtest.slippageRate;

    const trade = {
      id              : Date.now() + '-' + Math.random().toString(36).substr(2, 6),
      symbol,
      side            : signal.action.includes('BUY') ? 'BUY' : 'SELL',
      entryPrice      : signal.entry,
      units           : position.units,
      positionValue   : position.positionValue,
      riskAmount      : position.riskAmount,
      stopLoss        : signal.stop,
      takeProfit      : signal.target,
      currentTrailing : signal.stop,
      openTime        : Date.now(),
      strategies      : signal.strategies,
      bestStrategy    : signal.bestStrategy,
      confidence      : signal.confidence,
      rr              : signal.rr,
      fees            : fee + slip,
      status          : 'OPEN',
      exitPrice       : null,
      exitTime        : null,
      exitReason      : null,
      pnl             : 0,
      breakevenMoved  : false
    };

    openPositions.push(trade);
    Storage.saveTrade(trade);
    Logger.info('Paper position opened', {
      symbol, side: trade.side, entry: trade.entryPrice,
      sl: trade.stopLoss, tp: trade.takeProfit, rr: trade.rr
    });
    return trade;
  }

  function update(symbol, currentPrice, atr) {
    const cfg = Config.get().riskManagement;
    const closed = [];

    for (let i = 0; i < openPositions.length; i++) {
      const pos = openPositions[i];
      if (pos.symbol !== symbol) continue;

      let exitReason = null;

      if (cfg.moveStopToBreakeven && !pos.breakevenMoved) {
        const profitDistance = pos.side === 'BUY'
          ? currentPrice - pos.entryPrice
          : pos.entryPrice - currentPrice;
        const initialRisk = Math.abs(pos.entryPrice - pos.stopLoss);
        if (profitDistance >= initialRisk * cfg.breakevenAtR) {
          pos.stopLoss = pos.entryPrice;
          pos.currentTrailing = pos.entryPrice;
          pos.breakevenMoved = true;
          Logger.info('SL moved to breakeven', { symbol, id: pos.id });
        }
      }

      if (cfg.useTrailingStop && atr) {
        const trailDist = atr * cfg.trailingStopATRMult;
        if (pos.side === 'BUY') {
          const newTrail = currentPrice - trailDist;
          if (newTrail > pos.currentTrailing) pos.currentTrailing = newTrail;
        } else {
          const newTrail = currentPrice + trailDist;
          if (newTrail < pos.currentTrailing) pos.currentTrailing = newTrail;
        }
      }

      if (pos.side === 'BUY') {
        if (currentPrice >= pos.takeProfit)         exitReason = 'TAKE_PROFIT';
        else if (currentPrice <= pos.stopLoss)      exitReason = 'STOP_LOSS';
        else if (cfg.useTrailingStop && currentPrice <= pos.currentTrailing) exitReason = 'TRAILING_STOP';
      } else {
        if (currentPrice <= pos.takeProfit)         exitReason = 'TAKE_PROFIT';
        else if (currentPrice >= pos.stopLoss)      exitReason = 'STOP_LOSS';
        else if (cfg.useTrailingStop && currentPrice >= pos.currentTrailing) exitReason = 'TRAILING_STOP';
      }

      if (exitReason) {
        const pnl = pos.side === 'BUY'
          ? (currentPrice - pos.entryPrice) * pos.units - pos.fees
          : (pos.entryPrice - currentPrice) * pos.units - pos.fees;

        pos.exitPrice = currentPrice;
        pos.exitTime  = Date.now();
        pos.exitReason = exitReason;
        pos.pnl = Number(pnl.toFixed(2));
        pos.status = 'CLOSED';

        Storage.saveTrade(pos);
        RiskManager.recordTrade(pnl);
        updateStrategyPerformance(pos);
        closed.push(pos);
      }
    }

    openPositions = openPositions.filter(p => p.status === 'OPEN');
    return closed;
  }

  function updateStrategyPerformance(trade) {
    Storage.updateStrategyPerf(perf => {
      for (const stratName of (trade.strategies || [])) {
        if (!perf[stratName]) {
          perf[stratName] = { trades: 0, wins: 0, losses: 0, totalPnL: 0, winRate: 0, profitFactor: 0, grossProfit: 0, grossLoss: 0 };
        }
        const p = perf[stratName];
        p.trades++;
        p.totalPnL += trade.pnl;
        if (trade.pnl > 0) {
          p.wins++;
          p.grossProfit += trade.pnl;
        } else {
          p.losses++;
          p.grossLoss += Math.abs(trade.pnl);
        }
        p.winRate = p.trades > 0 ? p.wins / p.trades : 0;
        p.profitFactor = p.grossLoss > 0 ? p.grossProfit / p.grossLoss : (p.grossProfit > 0 ? Infinity : 0);
      }
    });
  }

  return {
    load, open, update,
    getOpen: (sym) => sym ? openPositions.filter(p => p.symbol === sym) : openPositions.slice(),
    hasOpen: (sym) => openPositions.some(p => p.symbol === sym)
  };
})();

// ════════════════════════════════════════════════════════════════════════
//  HISTORICAL LOADER — keep-alive, retry, concurrency
// ════════════════════════════════════════════════════════════════════════
const HistoricalLoader = (() => {

  // single fetch with timeout + retry handled by httpJson
  async function fetchYahoo(symbol, interval = '60m', range = '60d') {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=${interval}&range=${range}`;
    const data = await httpJson(url, { timeout: 12000, retries: 2 });

    if (!data || !data.chart || !data.chart.result || !data.chart.result[0]) {
      throw new Error('No data from Yahoo: ' + symbol);
    }
    const result = data.chart.result[0];
    const ts = result.timestamp || [];
    const q  = (result.indicators && result.indicators.quote && result.indicators.quote[0]) || {};
    const open  = q.open  || []; const high  = q.high  || [];
    const low   = q.low   || []; const close = q.close || [];
    const vol   = q.volume || [];

    const candles = [];
    for (let i = 0; i < ts.length; i++) {
      if (open[i] != null && high[i] != null && low[i] != null && close[i] != null) {
        candles.push({ t: ts[i] * 1000, o: open[i], h: high[i], l: low[i], c: close[i], v: vol[i] || 0 });
      }
    }
    return candles;
  }

  // batch fetch with concurrency limit
  async function fetchMany(symbols, interval, range, concurrency) {
    const results = {};
    const queue = symbols.slice();
    const workers = new Array(Math.min(concurrency, symbols.length)).fill(0).map(async () => {
      while (queue.length) {
        const sym = queue.shift();
        if (!sym) break;
        try {
          results[sym] = await fetchYahoo(sym, interval, range);
        } catch (e) {
          Logger.warn('Yahoo fetch failed', { symbol: sym, error: e.message });
          results[sym] = null;
        }
      }
    });
    await Promise.all(workers);
    return results;
  }

  async function warmup(symbol, timeframe) {
    const tfMap = { '15m': '15m', '1h': '60m', '4h': '1h', '1d': '1d' };
    const yfInterval = tfMap[timeframe] || '60m';
    try {
      const candles = await fetchYahoo(symbol, yfInterval, '60d');
      if (candles && candles.length) Storage.saveCandles(symbol, timeframe, candles);
      return candles ? candles.length : 0;
    } catch (e) {
      Logger.warn('Warmup failed', { symbol, timeframe, error: e.message });
      return 0;
    }
  }

  return { fetchYahoo, fetchMany, warmup };
})();

// ════════════════════════════════════════════════════════════════════════
//  TELEGRAM BOT — long polling, more commands, news commands
// ════════════════════════════════════════════════════════════════════════
const Telegram = (() => {
  let lastUpdateId = 0, pollTimer = null, paused = false;
  const tgAgent = new https.Agent({ keepAlive: true, maxSockets: 4 });

  function api(method, payload) {
    return new Promise((resolve) => {
      const cfg = Config.get().telegram;
      if (!cfg || !cfg.token || !cfg.enabled) return resolve(null);
      const data = JSON.stringify(payload || {});
      const req = https.request({
        host: 'api.telegram.org',
        path: '/bot' + cfg.token + '/' + method,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
        agent: tgAgent,
        timeout: 30000
      }, res => {
        let body = '';
        res.on('data', c => body += c);
        res.on('end', () => { try { resolve(JSON.parse(body)); } catch (_) { resolve(null); } });
      });
      req.on('timeout', () => { try { req.destroy(); } catch (_) {} resolve(null); });
      req.on('error', e => { Logger.warn('TG api error', { error: e.message }); resolve(null); });
      req.write(data); req.end();
    });
  }

  async function send(text, opts = {}) {
    if (paused && !opts.bypass) return;
    const cfg = Config.get().telegram;
    if (!cfg.token || !cfg.chatId) return;
    return api('sendMessage', { chat_id: cfg.chatId, text, parse_mode: opts.parseMode });
  }

  async function sendSignalAlert(symbol, timeframe, decision) {
    const cfg = Config.get();
    if (!cfg.telegram.alertOn.includes(decision.action)) return;

    const isBuy = decision.action.includes('BUY');
    const arrow = isBuy ? '⬆️' : '⬇️';
    const tier  = decision.action.startsWith('STRONG_') ? '🔥 إشارة قوية' : '📊 إشارة عادية';
    const slPips = Math.abs((decision.entry - decision.stop) * 10000).toFixed(1);
    const tpPips = Math.abs((decision.target - decision.entry) * 10000).toFixed(1);

    const text =
      `${arrow} ${tier}: ${decision.action}\n` +
      `━━━━━━━━━━━━━━━━━━\n` +
      `🎯 ${symbol} (${timeframe})\n` +
      `الثقة: ${decision.confidence}%\n\n` +
      `📍 تفاصيل التنفيذ:\n` +
      `الدخول:  ${decision.entry.toFixed(5)}\n` +
      `الإيقاف: ${decision.stop.toFixed(5)} (${slPips} pips)\n` +
      `الهدف:   ${decision.target.toFixed(5)} (${tpPips} pips)\n` +
      `R:R:     1 : ${decision.rr.toFixed(2)}\n\n` +
      `🧠 الاستراتيجيات المتفقة:\n` +
      decision.strategies.map(s => '  • ' + s).join('\n') + '\n\n' +
      (decision.higherTrend ? `📈 الفريم الأعلى: ${decision.higherTrend}\n` : '') +
      (decision.sentiment && decision.sentiment.label !== 'neutral' ? `💬 المشاعر: ${decision.sentiment.label} (${decision.sentiment.count} خبر)\n` : '') +
      (decision.crowd && decision.crowd.consensusScore != null ?
        `👥 الأغلبية: ${decision.crowd.consensusScore.toFixed(2)} (${decision.crowd.sourcesUsed.join(', ')})\n` : '') +
      `\n📋 الأسباب:\n` +
      (decision.reasons || []).slice(0, 12).join('\n') + '\n\n' +
      `⏰ ${new Date().toLocaleString('ar-EG')}`;

    await send(text);
  }

  async function sendCloseAlert(trade) {
    const emoji = trade.pnl >= 0 ? '✅ ربح' : '❌ خسارة';
    const pnlPct = trade.positionValue > 0 ? (trade.pnl / trade.positionValue * 100).toFixed(2) : '0';
    const text =
      `${emoji}: ${trade.symbol}\n` +
      `━━━━━━━━━━━━━━━━━━\n` +
      `الجهة:    ${trade.side}\n` +
      `الدخول:   ${trade.entryPrice.toFixed(5)}\n` +
      `الخروج:   ${trade.exitPrice.toFixed(5)}\n` +
      `السبب:    ${trade.exitReason}\n` +
      `الربح/الخسارة: $${trade.pnl.toFixed(2)} (${pnlPct}%)\n` +
      `الاستراتيجية: ${trade.bestStrategy}\n` +
      `المدة:    ${Math.round((trade.exitTime - trade.openTime) / 60000)} دقيقة`;
    await send(text);
  }

  async function sendNewsAlert(event) {
    const text =
      `📢 خبر اقتصادي قوي!\n` +
      `━━━━━━━━━━━━━━━━\n` +
      `${event.title}\n` +
      `العملة: ${event.country}\n` +
      `الأهمية: ${event.impact.toUpperCase()}\n` +
      `الموعد: ${new Date(event.timestamp).toLocaleString('ar-EG')}\n` +
      (event.forecast ? `التوقع: ${event.forecast}\n` : '') +
      (event.previous ? `السابق: ${event.previous}\n` : '') +
      `\n⚠️ التداول محظور قبل وبعد الحدث`;
    await send(text);
  }

  async function pollUpdates() {
    const r = await api('getUpdates', { offset: lastUpdateId + 1, timeout: 20 });
    if (r && r.ok && r.result) {
      for (const upd of r.result) {
        lastUpdateId = upd.update_id;
        if (upd.message && upd.message.text) handleCommand(upd.message.text.trim());
      }
    }
  }

  function startPolling() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(() => pollUpdates().catch(() => {}), 25000);
    if (pollTimer.unref) pollTimer.unref();
    pollUpdates().catch(() => {});
  }

  // injected lazily to avoid cyclic require
  let _newsEngine = null;
  let _crowdEngine = null;
  function attachNewsEngine(engine) { _newsEngine = engine; }
  function attachCrowdEngine(engine) { _crowdEngine = engine; }

  async function handleCommand(text) {
    try {
      const parts = text.split(/\s+/);
      const cmd = parts[0].toLowerCase().replace(/@\w+/, '');
      const arg = parts.slice(1).join(' ');
      const cfg = Config.get();

      switch (cmd) {
        case '/start':
        case '/help':
          await send(
            '📋 الأوامر المتاحة\n' +
            '━━━━━━━━━━━━━━\n' +
            '/status      - الحالة الكاملة\n' +
            '/positions   - الصفقات المفتوحة\n' +
            '/pnl         - ملخص الأرباح\n' +
            '/history N   - آخر N صفقة\n' +
            '/strategies  - أداء كل استراتيجية\n' +
            '/symbols     - الأصول المراقبة\n' +
            '/news        - آخر الأخبار العامة\n' +
            '/calendar    - الأحداث القادمة\n' +
            '/sentiment SYMBOL - تحليل مشاعر\n' +
            '/crowd SYMBOL - رأي الأغلبية للرمز\n' +
            '/poly        - أكبر أحداث Polymarket\n' +
            '/fg          - مؤشرات الخوف والطمع\n' +
            '/pause       - إيقاف التنبيهات\n' +
            '/resume      - استئناف التنبيهات\n' +
            '/reset       - إلغاء cooldown\n' +
            '/version     - الإصدار'
          );
          break;

        case '/version':
          await send(`Market Intelligence System v${VERSION}\nMode: ${cfg.app.mode}\nUptime: ${Math.round(process.uptime() / 60)} min`);
          break;

        case '/status': {
          const stats = RiskManager.getStats();
          const positions = PaperTrader.getOpen();
          const pnl = stats.currentBalance - stats.startBalance;
          const wr = stats.totalTrades > 0 ? (stats.wins / stats.totalTrades * 100).toFixed(1) : '—';
          await send(
            '📊 حالة النظام\n━━━━━━━━━━━━\n' +
            `الوضع:        ${cfg.app.mode}\n` +
            `الرصيد:       $${stats.currentBalance.toFixed(2)}\n` +
            `الذروة:       $${stats.peakBalance.toFixed(2)}\n` +
            `الربح الإجمالي: $${pnl.toFixed(2)} (${(pnl/stats.startBalance*100).toFixed(2)}%)\n` +
            `خسارة اليوم:  $${stats.dailyLoss.toFixed(2)}\n` +
            `إجمالي الصفقات: ${stats.totalTrades} (W:${stats.wins} L:${stats.losses})\n` +
            `Win Rate:     ${wr}%\n` +
            `صفقات مفتوحة: ${positions.length}\n` +
            `Cooldown:     ${stats.cooldownUntil > Date.now() ? Math.ceil((stats.cooldownUntil - Date.now()) / 60000) + ' دقيقة' : 'لا يوجد'}`
          );
          break;
        }

        case '/positions': {
          const positions = PaperTrader.getOpen();
          if (!positions.length) { await send('لا توجد صفقات مفتوحة.'); break; }
          let msg = `🔓 الصفقات المفتوحة (${positions.length})\n━━━━━━━━━━━━\n`;
          for (const p of positions) {
            msg += `${p.symbol} ${p.side}\n  الدخول: ${p.entryPrice.toFixed(5)}\n  SL: ${p.stopLoss.toFixed(5)} | TP: ${p.takeProfit.toFixed(5)}\n  R:R 1:${p.rr.toFixed(2)} | Conf: ${p.confidence}%\n\n`;
          }
          await send(msg);
          break;
        }

        case '/pnl': {
          const trades = Storage.loadTrades().filter(t => t.status === 'CLOSED');
          if (!trades.length) { await send('لا توجد صفقات مغلقة.'); break; }
          const wins = trades.filter(t => t.pnl > 0);
          const losses = trades.filter(t => t.pnl < 0);
          const total = trades.reduce((s, t) => s + t.pnl, 0);
          const gp = wins.reduce((s, t) => s + t.pnl, 0);
          const gl = Math.abs(losses.reduce((s, t) => s + t.pnl, 0));
          const pf = gl > 0 ? (gp / gl).toFixed(2) : '∞';
          await send(
            '💰 ملخص الأرباح\n━━━━━━━━━━━━\n' +
            `الإجمالي: $${total.toFixed(2)}\nالصفقات: ${trades.length}\nالرابحة: ${wins.length}\nالخاسرة: ${losses.length}\nWin Rate: ${(wins.length/trades.length*100).toFixed(1)}%\nProfit Factor: ${pf}\nمتوسط الربح: $${wins.length ? (gp/wins.length).toFixed(2) : '0'}\nمتوسط الخسارة: $${losses.length ? (gl/losses.length).toFixed(2) : '0'}`
          );
          break;
        }

        case '/history': {
          const n = Math.min(20, parseInt(arg) || 10);
          const trades = Storage.loadTrades().filter(t => t.status === 'CLOSED').slice(-n);
          if (!trades.length) { await send('لا توجد سجلات.'); break; }
          let msg = `📜 آخر ${trades.length} صفقة\n━━━━━━━━━━━━\n`;
          for (const t of trades) {
            const e = t.pnl >= 0 ? '✅' : '❌';
            msg += `${e} ${t.symbol} ${t.side} | $${t.pnl.toFixed(2)} | ${t.exitReason}\n`;
          }
          await send(msg);
          break;
        }

        case '/strategies': {
          const perf = Storage.loadStrategyPerf();
          if (!Object.keys(perf).length) { await send('لا توجد بيانات أداء بعد.'); break; }
          let msg = '📈 أداء الاستراتيجيات\n━━━━━━━━━━━━\n';
          for (const [name, p] of Object.entries(perf)) {
            const wr = (p.winRate * 100).toFixed(1);
            const pf = p.profitFactor === Infinity ? '∞' : p.profitFactor.toFixed(2);
            msg += `${name}\n  صفقات: ${p.trades} | WR: ${wr}% | PF: ${pf} | PnL: $${p.totalPnL.toFixed(2)}\n\n`;
          }
          await send(msg);
          break;
        }

        case '/symbols': {
          const ex = cfg.exchange.symbols;
          const all = [
            ...(ex.forex || []).map(s => `Forex: ${s}`),
            ...(ex.stocks || []).map(s => `Stock: ${s}`),
            ...(ex.commodities || []).map(s => `Commodity: ${s}`),
            ...(ex.crypto || []).map(s => `Crypto: ${s}`),
            ...(ex.indices || []).map(s => `Index: ${s}`)
          ];
          await send('📍 الأصول المراقبة:\n' + all.join('\n'));
          break;
        }

        case '/news': {
          if (!_newsEngine) { await send('محرك الأخبار غير متاح.'); break; }
          const items = _newsEngine.generalNews(10);
          if (!items.length) { await send('لا توجد أخبار حالياً. حاول /calendar.'); break; }
          let msg = '📰 آخر الأخبار\n━━━━━━━━━━━\n';
          for (const n of items) {
            const sentEmo = n.sentiment ? (n.sentiment.label === 'positive' ? '🟢' : n.sentiment.label === 'negative' ? '🔴' : '⚪') : '⚪';
            msg += `${sentEmo} ${(n.title || '').slice(0, 100)}\n`;
          }
          await send(msg);
          break;
        }

        case '/calendar': {
          if (!_newsEngine) { await send('محرك الأخبار غير متاح.'); break; }
          const events = _newsEngine.upcomingHighImpact(48);
          if (!events.length) { await send('لا توجد أحداث قوية في الـ 48 ساعة القادمة.'); break; }
          let msg = '🗓 الأحداث الاقتصادية القوية القادمة\n━━━━━━━━━━━━━━\n';
          for (const e of events.slice(0, 15)) {
            const dt = new Date(e.timestamp);
            msg += `🔴 ${e.title}\n   ${e.country} · ${dt.toLocaleString('ar-EG')}\n`;
            if (e.forecast) msg += `   التوقع: ${e.forecast}\n`;
            msg += '\n';
          }
          await send(msg);
          break;
        }

        case '/sentiment': {
          if (!_newsEngine || !arg) { await send('استخدم: /sentiment AAPL'); break; }
          const s = _newsEngine.sentimentBias(arg.toUpperCase());
          const recent = _newsEngine.recentNewsFor(arg.toUpperCase(), 5);
          let msg = `💬 تحليل المشاعر لـ ${arg.toUpperCase()}\n━━━━━━━━━━━━\nالاتجاه: ${s.label}\nالنقاط: ${s.score}\nعدد الأخبار: ${s.count}\n`;
          if (recent.length) {
            msg += '\nأحدث الأخبار:\n';
            for (const n of recent) {
              const e = n.sentiment.label === 'positive' ? '🟢' : n.sentiment.label === 'negative' ? '🔴' : '⚪';
              msg += `${e} ${(n.title || '').slice(0, 80)}\n`;
            }
          }
          await send(msg);
          break;
        }

        case '/crowd': {
          if (!_crowdEngine || !arg) { await send('استخدم: /crowd AAPL'); break; }
          const sym = arg.toUpperCase().trim();
          let cw = _crowdEngine.get(sym);
          if (!cw) {
            await send(`جاري جلب آراء الأغلبية لـ ${sym}...`);
            cw = await _crowdEngine.refreshSymbol(sym).catch(() => null);
          }
          if (!cw) { await send(`لا توجد بيانات لـ ${sym}`); break; }
          const arrow = cw.consensusScore > 0.2 ? '🟢' : cw.consensusScore < -0.2 ? '🔴' : '⚪';
          let msg = `${arrow} رأي الأغلبية: ${sym}\n━━━━━━━━━━━━\n`;
          msg += `النتيجة: ${cw.consensusScore.toFixed(2)} (${cw.consensusScore > 0 ? 'إيجابي' : cw.consensusScore < 0 ? 'سلبي' : 'محايد'})\n`;
          msg += `قوة الإشارة: ${(cw.consensusStrength * 100).toFixed(0)}%\n`;
          msg += `المصادر: ${cw.sourcesUsed.join(', ')}\n\n`;
          for (const [name, src] of Object.entries(cw.sources || {})) {
            const e = src.score > 0.2 ? '🟢' : src.score < -0.2 ? '🔴' : '⚪';
            msg += `${e} ${name}: ${src.score.toFixed(2)}`;
            if (src.bullishCount != null) msg += ` (B:${src.bullishCount} S:${src.bearishCount})`;
            if (src.mentions != null) msg += ` (${src.mentions} mentions)`;
            if (src.details && src.details.recommendation) {
              const r = src.details.recommendation;
              msg += ` (SB:${r.strongBuy} B:${r.buy} H:${r.hold} S:${r.sell} SS:${r.strongSell})`;
            }
            if (src.details && src.details.insiderNetUSD != null) {
              const v = src.details.insiderNetUSD;
              msg += ` (insider net: $${(v/1e6).toFixed(2)}M)`;
            }
            msg += '\n';
          }
          await send(msg);
          break;
        }

        case '/poly': {
          if (!_crowdEngine) { await send('محرك Crowd غير متاح.'); break; }
          const events = _crowdEngine.getPolymarketEvents(8);
          if (!events.length) { await send('لا توجد بيانات Polymarket حالياً.'); break; }
          let msg = '🎲 أكبر أحداث Polymarket\n━━━━━━━━━━━\n';
          for (const e of events) {
            const m = e.markets[0];
            let prob = '?';
            if (m && m.outcomePrices) {
              try {
                let p = m.outcomePrices;
                if (typeof p === 'string') p = JSON.parse(p);
                if (Array.isArray(p) && p.length) prob = (parseFloat(p[0]) * 100).toFixed(0) + '%';
              } catch (_) {}
            }
            msg += `📊 ${(e.title || '').slice(0, 80)}\n   احتمال: ${prob} · حجم 24س: $${(e.volume24hr || 0).toLocaleString()}\n\n`;
          }
          await send(msg);
          break;
        }

        case '/fg': {
          if (!_crowdEngine) { await send('محرك Crowd غير متاح.'); break; }
          const cnn = _crowdEngine.getCNNFG();
          const cry = _crowdEngine.getCryptoFG();
          let msg = '😱 مؤشرات الخوف والطمع\n━━━━━━━━━━━━\n';
          if (cnn) {
            const arrow = cnn.value < 25 ? '😱' : cnn.value < 45 ? '😨' : cnn.value < 55 ? '😐' : cnn.value < 75 ? '😊' : '🤑';
            msg += `${arrow} الأسهم (CNN): ${cnn.value.toFixed(0)}/100 (${cnn.label})\n`;
            if (cnn.previousClose != null) msg += `   أمس: ${cnn.previousClose.toFixed(0)}\n`;
            if (cnn.previousWeek != null) msg += `   الأسبوع الماضي: ${cnn.previousWeek.toFixed(0)}\n`;
          } else msg += 'الأسهم: غير متاح\n';
          msg += '\n';
          if (cry) {
            const arrow = cry.value < 25 ? '😱' : cry.value < 45 ? '😨' : cry.value < 55 ? '😐' : cry.value < 75 ? '😊' : '🤑';
            msg += `${arrow} الكريبتو: ${cry.value}/100 (${cry.label})\n`;
          } else msg += 'الكريبتو: غير متاح\n';
          await send(msg);
          break;
        }

        case '/pause':
          paused = true;
          await send('🔇 التنبيهات متوقفة. /resume للاستئناف', { bypass: true });
          break;

        case '/resume':
          paused = false;
          await send('🔔 التنبيهات نشطة');
          break;

        case '/reset':
          RiskManager.resetCooldown();
          await send('✅ تم إلغاء الـ cooldown');
          break;

        default:
          if (cmd.startsWith('/')) await send('أمر غير معروف. /help للقائمة');
      }
    } catch (e) {
      Logger.error('Command error', { error: e.message, text });
      await send('⚠ خطأ: ' + e.message).catch(() => {});
    }
  }

  return {
    send, sendSignalAlert, sendCloseAlert, sendNewsAlert,
    startPolling, attachNewsEngine, attachCrowdEngine,
    isPaused: () => paused
  };
})();

module.exports = { PaperTrader, HistoricalLoader, Telegram };
