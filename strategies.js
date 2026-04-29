'use strict';

// ╔══════════════════════════════════════════════════════════════════════╗
//   STRATEGY ENGINE v3.0
//   • 8 استراتيجيات (مضاف: MACD Momentum)
//   • Multi-Timeframe Confirmation (TF أعلى يأكد TF الأساسي)
//   • News-Aware (يحجب التداول قبل الأخبار القوية)
//   • Sentiment-Aware (يدمج تحليل المشاعر في القرار)
//   • Indicator memoization
// ╚══════════════════════════════════════════════════════════════════════╝

const { Indicators, Logger, Config } = require('./core.js');
const { Storage } = require('./storage.js');
const { SupportResistance, Trendlines, ChartPatterns, Divergence, Channels, findSwings } = require('./patterns.js');

// ════════════════════════════════════════════════════════════════════════
//  Helpers
// ════════════════════════════════════════════════════════════════════════
function calcRR(entry, stop, target, side) {
  if (side === 'BUY') {
    const risk   = entry - stop;
    const reward = target - entry;
    return risk > 0 ? reward / risk : 0;
  } else {
    const risk   = stop - entry;
    const reward = entry - target;
    return risk > 0 ? reward / risk : 0;
  }
}

// ════════════════════════════════════════════════════════════════════════
//  STRATEGY 1: Support/Resistance Bounce + RSI Divergence
// ════════════════════════════════════════════════════════════════════════
const Strategy_SR_Bounce = {
  name: 'support_resistance_bounce',
  displayName: 'الدعم والمقاومة + Divergence',

  analyze(candles, indicators, config) {
    const reasons = [];
    let signal = 'WAIT';
    const lastClose = candles[candles.length - 1].c;
    const atr = indicators.atr;

    if (!atr || candles.length < 50) return { signal: 'WAIT', confidence: 0, reasons: ['بيانات غير كافية'] };

    const levels = SupportResistance.detect(candles);
    const { support, resistance } = SupportResistance.findNearest(levels, lastClose);

    if (support && SupportResistance.isAtLevel(lastClose, support, 0.5, atr) && support.strength >= config.minTouches) {
      reasons.push(`السعر عند دعم قوي بـ ${support.strength} لمسات`);
      const rsi = indicators.rsi;
      if (rsi != null && rsi < config.rsiOversold) {
        reasons.push(`RSI oversold (${rsi.toFixed(1)})`);
        if (config.requireDivergence) {
          const divergences = Divergence.detectAll(candles, indicators.rsiSeries);
          const bullishDiv = divergences.find(d => d.type === 'classic_bullish' || d.type === 'hidden_bullish');
          if (bullishDiv) {
            reasons.push(`Divergence ${bullishDiv.type === 'classic_bullish' ? 'كلاسيكي إيجابي' : 'مستتر إيجابي'}`);
            signal = 'BUY';
          }
        } else { signal = 'BUY'; }
        if (indicators.volumeRatio >= config.volumeSpikeMultiplier) reasons.push(`Volume spike ${indicators.volumeRatio.toFixed(2)}×`);
      }
    }

    if (resistance && SupportResistance.isAtLevel(lastClose, resistance, 0.5, atr) && resistance.strength >= config.minTouches) {
      reasons.push(`السعر عند مقاومة قوية بـ ${resistance.strength} لمسات`);
      const rsi = indicators.rsi;
      if (rsi != null && rsi > config.rsiOverbought) {
        reasons.push(`RSI overbought (${rsi.toFixed(1)})`);
        if (config.requireDivergence) {
          const divergences = Divergence.detectAll(candles, indicators.rsiSeries);
          const bearishDiv = divergences.find(d => d.type === 'classic_bearish' || d.type === 'hidden_bearish');
          if (bearishDiv) {
            reasons.push(`Divergence ${bearishDiv.type === 'classic_bearish' ? 'كلاسيكي سلبي' : 'مستتر سلبي'}`);
            signal = 'SELL';
          }
        } else { signal = 'SELL'; }
      }
    }

    if (signal === 'WAIT') return { signal, confidence: 0, reasons };

    let entry, stop, target;
    if (signal === 'BUY') {
      entry  = lastClose;
      stop   = support.price - atr * 1.5;
      target = resistance ? resistance.price : entry + (entry - stop) * 2.5;
    } else {
      entry  = lastClose;
      stop   = resistance.price + atr * 1.5;
      target = support ? support.price : entry - (stop - entry) * 2.5;
    }

    const rr = calcRR(entry, stop, target, signal);
    if (rr < 2.0) {
      reasons.push(`R:R ضعيف (${rr.toFixed(2)})`);
      return { signal: 'WAIT', confidence: 0, reasons };
    }

    return { signal, confidence: 75 + (reasons.length * 3), entry, stop, target, rr, reasons };
  }
};

// ════════════════════════════════════════════════════════════════════════
//  STRATEGY 2: Breakout with Volume Confirmation
// ════════════════════════════════════════════════════════════════════════
const Strategy_Breakout = {
  name: 'breakout_volume',
  displayName: 'كسر مستويات + حجم تداول',

  analyze(candles, indicators, config) {
    const reasons = [];
    if (candles.length < 50 || !indicators.atr) return { signal: 'WAIT', confidence: 0, reasons: ['بيانات غير كافية'] };

    const lastCandle = candles[candles.length - 1];
    const lastClose = lastCandle.c;
    const atr = indicators.atr;

    const levels = SupportResistance.detect(candles);
    const { support, resistance } = SupportResistance.findNearest(levels, lastClose);

    if (resistance && lastCandle.o < resistance.price && lastClose > resistance.price) {
      reasons.push(`اختراق مقاومة عند ${resistance.price.toFixed(4)}`);
      reasons.push(`قوة المقاومة: ${resistance.strength} لمسات`);
      if (indicators.volumeRatio >= config.volumeSpikeMultiplier) {
        reasons.push(`Volume confirmation ${indicators.volumeRatio.toFixed(2)}×`);
        const entry  = lastClose;
        const stop   = lastCandle.l - atr * 0.5;
        const rangeHeight = resistance.price - (support ? support.price : lastClose - atr * 5);
        const target = entry + rangeHeight * 1.5;
        const rr = calcRR(entry, stop, target, 'BUY');
        if (rr >= 2.0) {
          return { signal: 'BUY', confidence: 70 + (indicators.volumeRatio >= 2 ? 10 : 0), entry, stop, target, rr, reasons };
        }
      } else reasons.push('لا يوجد تأكيد بالحجم');
    }

    if (support && lastCandle.o > support.price && lastClose < support.price) {
      reasons.push(`كسر دعم عند ${support.price.toFixed(4)}`);
      reasons.push(`قوة الدعم: ${support.strength} لمسات`);
      if (indicators.volumeRatio >= config.volumeSpikeMultiplier) {
        reasons.push(`Volume confirmation ${indicators.volumeRatio.toFixed(2)}×`);
        const entry  = lastClose;
        const stop   = lastCandle.h + atr * 0.5;
        const rangeHeight = (resistance ? resistance.price : lastClose + atr * 5) - support.price;
        const target = entry - rangeHeight * 1.5;
        const rr = calcRR(entry, stop, target, 'SELL');
        if (rr >= 2.0) {
          return { signal: 'SELL', confidence: 70 + (indicators.volumeRatio >= 2 ? 10 : 0), entry, stop, target, rr, reasons };
        }
      }
    }

    return { signal: 'WAIT', confidence: 0, reasons };
  }
};

// ════════════════════════════════════════════════════════════════════════
//  STRATEGY 3: EMA Pullback (Trend Following)
// ════════════════════════════════════════════════════════════════════════
const Strategy_EMAPullback = {
  name: 'ema_pullback',
  displayName: 'الارتداد من EMA',

  analyze(candles, indicators, config) {
    const reasons = [];
    if (candles.length < 200 || !indicators.atr) return { signal: 'WAIT', confidence: 0, reasons: ['بيانات غير كافية'] };

    const lastClose = candles[candles.length - 1].c;
    const { ema20, ema50, ema200, rsi, atr } = indicators;
    if (!ema20 || !ema50 || !ema200 || !rsi) return { signal: 'WAIT', confidence: 0, reasons };

    if (lastClose > ema200 && ema20 > ema50) {
      reasons.push('ترند صاعد مؤكد (السعر > EMA200, EMA20 > EMA50)');
      const distFromEMA50 = Math.abs(lastClose - ema50);
      if (distFromEMA50 <= atr * config.pullbackToleranceATR) {
        reasons.push('السعر عند EMA50 (pullback zone)');
        if (rsi >= config.rsiMin && rsi <= config.rsiMax) {
          reasons.push(`RSI متوازن (${rsi.toFixed(1)})`);
          const entry  = lastClose;
          const swings = findSwings(candles.slice(-50), 3);
          const lastSwingLow = swings.lows.length ? swings.lows[swings.lows.length - 1].price : ema50 - atr;
          const stop   = lastSwingLow - atr * 0.5;
          const target = entry + (entry - stop) * 2.5;
          const rr = calcRR(entry, stop, target, 'BUY');
          if (rr >= 2.0) return { signal: 'BUY', confidence: 72, entry, stop, target, rr, reasons };
        }
      }
    }

    if (lastClose < ema200 && ema20 < ema50) {
      reasons.push('ترند هابط مؤكد (السعر < EMA200, EMA20 < EMA50)');
      const distFromEMA50 = Math.abs(lastClose - ema50);
      if (distFromEMA50 <= atr * config.pullbackToleranceATR) {
        reasons.push('السعر عند EMA50 (pullback zone)');
        if (rsi >= config.rsiMin && rsi <= config.rsiMax) {
          reasons.push(`RSI متوازن (${rsi.toFixed(1)})`);
          const entry  = lastClose;
          const swings = findSwings(candles.slice(-50), 3);
          const lastSwingHigh = swings.highs.length ? swings.highs[swings.highs.length - 1].price : ema50 + atr;
          const stop   = lastSwingHigh + atr * 0.5;
          const target = entry - (stop - entry) * 2.5;
          const rr = calcRR(entry, stop, target, 'SELL');
          if (rr >= 2.0) return { signal: 'SELL', confidence: 72, entry, stop, target, rr, reasons };
        }
      }
    }

    return { signal: 'WAIT', confidence: 0, reasons };
  }
};

// ════════════════════════════════════════════════════════════════════════
//  STRATEGY 4: Chart Patterns
// ════════════════════════════════════════════════════════════════════════
const Strategy_ChartPatterns = {
  name: 'chart_patterns',
  displayName: 'النماذج السعرية',

  analyze(candles, indicators, config) {
    const reasons = [];
    if (candles.length < 50) return { signal: 'WAIT', confidence: 0, reasons };

    const patterns = ChartPatterns.detectAll(candles);
    const confirmed = patterns.filter(p => p.strength === 'CONFIRMED' && config.patterns.includes(p.pattern));

    if (!confirmed.length) {
      const forming = patterns.filter(p => p.strength === 'FORMING' && config.patterns.includes(p.pattern));
      if (forming.length) return { signal: 'WAIT', confidence: 0, reasons: [`نموذج ${forming[0].pattern} يتشكل لكن لم يُؤكد بعد`] };
      return { signal: 'WAIT', confidence: 0, reasons };
    }

    const best = confirmed[0];
    reasons.push(`نموذج مؤكد: ${this._patternArabic(best.pattern)}`);
    reasons.push(`الاتجاه: ${best.direction === 'bullish' ? 'صاعد' : 'هابط'}`);

    const signal = best.direction === 'bullish' ? 'BUY' : 'SELL';
    const rr = calcRR(best.entry, best.stopLoss, best.target, signal);
    if (rr < 2.0) {
      reasons.push(`R:R ضعيف (${rr.toFixed(2)})`);
      return { signal: 'WAIT', confidence: 0, reasons };
    }

    return { signal, confidence: 78, entry: best.entry, stop: best.stopLoss, target: best.target, rr, reasons, patternName: best.pattern };
  },

  _patternArabic(name) {
    const map = {
      'double_top': 'القمة المزدوجة', 'double_bottom': 'القاع المزدوج',
      'triple_top': 'القمة الثلاثية',  'triple_bottom': 'القاع الثلاثي',
      'head_and_shoulders': 'الرأس والكتفين', 'inverse_head_and_shoulders': 'مقلوب الرأس والكتفين',
      'symmetric_triangle': 'المثلث المتماثل', 'ascending_triangle': 'المثلث الصاعد',
      'descending_triangle': 'المثلث الهابط', 'rising_wedge': 'الوتد الصاعد',
      'falling_wedge': 'الوتد الهابط', 'rectangle': 'المستطيل'
    };
    return map[name] || name;
  }
};

// ════════════════════════════════════════════════════════════════════════
//  STRATEGY 5: Divergence Standalone
// ════════════════════════════════════════════════════════════════════════
const Strategy_Divergence = {
  name: 'divergence',
  displayName: 'الانفراجات',

  analyze(candles, indicators, config) {
    const reasons = [];
    if (candles.length < 30 || !indicators.rsiSeries) return { signal: 'WAIT', confidence: 0, reasons };

    const divergences = Divergence.detectAll(candles, indicators.rsiSeries);
    if (!divergences.length) return { signal: 'WAIT', confidence: 0, reasons };

    const allowed = divergences.filter(d => config.types.some(t => d.type.includes(t)));
    if (!allowed.length) return { signal: 'WAIT', confidence: 0, reasons };

    const div = allowed[0];
    const arabic = {
      'classic_bullish': 'كلاسيكي إيجابي', 'classic_bearish': 'كلاسيكي سلبي',
      'hidden_bullish': 'مستتر إيجابي',    'hidden_bearish': 'مستتر سلبي'
    };
    reasons.push(`Divergence ${arabic[div.type]} على RSI`);

    const lastClose = candles[candles.length - 1].c;
    const atr = indicators.atr;
    if (!atr) return { signal: 'WAIT', confidence: 0, reasons };

    let entry, stop, target;
    if (div.signal === 'BUY') {
      entry  = lastClose;
      stop   = div.priceLow2 - atr * 0.5;
      target = entry + (entry - stop) * 2.5;
    } else {
      entry  = lastClose;
      stop   = div.priceHigh2 + atr * 0.5;
      target = entry - (stop - entry) * 2.5;
    }

    const rr = calcRR(entry, stop, target, div.signal);
    if (rr < 2.0) return { signal: 'WAIT', confidence: 0, reasons };
    return { signal: div.signal, confidence: 68, entry, stop, target, rr, reasons };
  }
};

// ════════════════════════════════════════════════════════════════════════
//  STRATEGY 6: Trendline Break
// ════════════════════════════════════════════════════════════════════════
const Strategy_TrendlineBreak = {
  name: 'trendline_break',
  displayName: 'كسر خط الاتجاه',

  analyze(candles, indicators, config) {
    const reasons = [];
    if (candles.length < 30 || !indicators.atr) return { signal: 'WAIT', confidence: 0, reasons };

    const upTrend = Trendlines.drawUptrendLine(candles);
    const dnTrend = Trendlines.drawDowntrendLine(candles);
    const lastIdx = candles.length - 1;
    const lastClose = candles[lastIdx].c;
    const atr = indicators.atr;

    if (upTrend && upTrend.points.length >= config.minTouches) {
      const breakInfo = Trendlines.detectBreak(candles, upTrend, lastIdx);
      if (breakInfo.broken) {
        reasons.push('كسر خط الاتجاه الصاعد');
        reasons.push(`عدد لمسات الخط: ${upTrend.points.length}`);
        const entry  = lastClose;
        const stop   = breakInfo.breakPrice + atr * 0.5;
        let lastHigh = -Infinity;
        const slice = candles.slice(-30);
        for (let i = 0; i < slice.length; i++) if (slice[i].h > lastHigh) lastHigh = slice[i].h;
        const distance = lastHigh - breakInfo.breakPrice;
        const target = entry - distance;
        const rr = calcRR(entry, stop, target, 'SELL');
        if (rr >= 2.0) return { signal: 'SELL', confidence: 70, entry, stop, target, rr, reasons };
      }
    }

    if (dnTrend && dnTrend.points.length >= config.minTouches) {
      const breakInfo = Trendlines.detectBreak(candles, dnTrend, lastIdx);
      if (breakInfo.broken) {
        reasons.push('اختراق خط الاتجاه الهابط');
        reasons.push(`عدد لمسات الخط: ${dnTrend.points.length}`);
        const entry  = lastClose;
        const stop   = breakInfo.breakPrice - atr * 0.5;
        let lastLow = Infinity;
        const slice = candles.slice(-30);
        for (let i = 0; i < slice.length; i++) if (slice[i].l < lastLow) lastLow = slice[i].l;
        const distance = breakInfo.breakPrice - lastLow;
        const target = entry + distance;
        const rr = calcRR(entry, stop, target, 'BUY');
        if (rr >= 2.0) return { signal: 'BUY', confidence: 70, entry, stop, target, rr, reasons };
      }
    }

    return { signal: 'WAIT', confidence: 0, reasons };
  }
};

// ════════════════════════════════════════════════════════════════════════
//  STRATEGY 7: Channel Trading
// ════════════════════════════════════════════════════════════════════════
const Strategy_ChannelTrading = {
  name: 'channel_trading',
  displayName: 'تداول القنوات',

  analyze(candles, indicators, config) {
    const reasons = [];
    if (candles.length < 50 || !indicators.atr) return { signal: 'WAIT', confidence: 0, reasons };

    const lastClose = candles[candles.length - 1].c;
    const atr = indicators.atr;
    const tolerance = atr * 0.5;

    const ascChannel = Channels.detectAscendingChannel(candles);
    if (ascChannel && Math.abs(lastClose - ascChannel.currentLower) <= tolerance) {
      reasons.push('قناة صاعدة - السعر عند الدعم');
      const entry  = lastClose;
      const swings = findSwings(candles.slice(-30), 3);
      const lastLow = swings.lows.length ? swings.lows[swings.lows.length - 1].price : ascChannel.currentLower - atr;
      const stop   = lastLow - atr * 0.3;
      const target = ascChannel.currentUpper;
      const rr = calcRR(entry, stop, target, 'BUY');
      if (rr >= 2.0) return { signal: 'BUY', confidence: 73, entry, stop, target, rr, reasons };
    }

    const descChannel = Channels.detectDescendingChannel(candles);
    if (descChannel && Math.abs(lastClose - descChannel.currentUpper) <= tolerance) {
      reasons.push('قناة هابطة - السعر عند المقاومة');
      const entry  = lastClose;
      const swings = findSwings(candles.slice(-30), 3);
      const lastHigh = swings.highs.length ? swings.highs[swings.highs.length - 1].price : descChannel.currentUpper + atr;
      const stop   = lastHigh + atr * 0.3;
      const target = descChannel.currentLower;
      const rr = calcRR(entry, stop, target, 'SELL');
      if (rr >= 2.0) return { signal: 'SELL', confidence: 73, entry, stop, target, rr, reasons };
    }

    return { signal: 'WAIT', confidence: 0, reasons };
  }
};

// ════════════════════════════════════════════════════════════════════════
//  STRATEGY 8 (NEW): MACD Momentum + EMA confirm
// ════════════════════════════════════════════════════════════════════════
const Strategy_MACDMomentum = {
  name: 'macd_momentum',
  displayName: 'زخم MACD',

  analyze(candles, indicators, config) {
    const reasons = [];
    if (!indicators.macd || !indicators.atr || candles.length < 60) {
      return { signal: 'WAIT', confidence: 0, reasons };
    }

    const m = indicators.macd;
    const series = m.macdSeries;
    if (!series || series.length < 3) return { signal: 'WAIT', confidence: 0, reasons };

    const last = series[series.length - 1];
    const prev = series[series.length - 2];
    const lastClose = candles[candles.length - 1].c;
    const atr = indicators.atr;

    // Bullish: histogram crosses above 0 + macd > signal + price above EMA50
    const histPrev = prev - (m.signal); // approximation; we have only series for macd
    const histLast = m.histogram;

    // signal-line cross detection using histogram zero-cross
    const bullCross = m.macd > m.signal && (histLast > 0) && (last > 0 && prev < last);
    const bearCross = m.macd < m.signal && (histLast < 0) && (last < 0 && prev > last);

    if (bullCross) {
      if (config.requireEmaConfirm && indicators.ema50 && lastClose < indicators.ema50) {
        return { signal: 'WAIT', confidence: 0, reasons: ['MACD صاعد لكن السعر تحت EMA50'] };
      }
      reasons.push(`MACD صاعد فوق Signal (hist: ${histLast.toFixed(5)})`);
      if (indicators.ema50) reasons.push('السعر فوق EMA50');
      const entry  = lastClose;
      const stop   = lastClose - atr * 1.5;
      const target = lastClose + atr * 3.5;
      const rr = calcRR(entry, stop, target, 'BUY');
      if (rr >= 2.0) return { signal: 'BUY', confidence: 70, entry, stop, target, rr, reasons };
    }

    if (bearCross) {
      if (config.requireEmaConfirm && indicators.ema50 && lastClose > indicators.ema50) {
        return { signal: 'WAIT', confidence: 0, reasons: ['MACD هابط لكن السعر فوق EMA50'] };
      }
      reasons.push(`MACD هابط تحت Signal (hist: ${histLast.toFixed(5)})`);
      if (indicators.ema50) reasons.push('السعر تحت EMA50');
      const entry  = lastClose;
      const stop   = lastClose + atr * 1.5;
      const target = lastClose - atr * 3.5;
      const rr = calcRR(entry, stop, target, 'SELL');
      if (rr >= 2.0) return { signal: 'SELL', confidence: 70, entry, stop, target, rr, reasons };
    }

    return { signal: 'WAIT', confidence: 0, reasons };
  }
};

// ════════════════════════════════════════════════════════════════════════
//  REGISTRY
// ════════════════════════════════════════════════════════════════════════
const STRATEGIES = {
  'support_resistance_bounce': Strategy_SR_Bounce,
  'breakout_volume'          : Strategy_Breakout,
  'ema_pullback'             : Strategy_EMAPullback,
  'chart_patterns'           : Strategy_ChartPatterns,
  'divergence'               : Strategy_Divergence,
  'trendline_break'          : Strategy_TrendlineBreak,
  'channel_trading'          : Strategy_ChannelTrading,
  'macd_momentum'            : Strategy_MACDMomentum
};

// ════════════════════════════════════════════════════════════════════════
//  DECISION ENGINE — multi-TF, news-aware, sentiment-aware
// ════════════════════════════════════════════════════════════════════════
const DecisionEngine = {

  computeIndicators(candles) {
    const closes = new Array(candles.length);
    for (let i = 0; i < candles.length; i++) closes[i] = candles[i].c;
    return {
      rsi:        Indicators.rsi(closes, 14),
      rsiSeries:  Indicators.rsiSeries(closes, 14),
      macd:       Indicators.macd(closes, 12, 26, 9),
      ema20:      Indicators.ema(closes, 20),
      ema50:      Indicators.ema(closes, 50),
      ema200:     Indicators.ema(closes, 200),
      bollinger:  Indicators.bollinger(closes, 20, 2),
      stochastic: Indicators.stochastic(candles, 14, 3),
      atr:        Indicators.atr(candles, 14),
      adx:        Indicators.adx(candles, 14),
      volumeRatio: Indicators.volumeRatio(candles, 20)
    };
  },

  // get higher-tf trend (uptrend / downtrend / neutral) from a candles array
  getTrend(candles) {
    if (!candles || candles.length < 60) return 'neutral';
    const closes = new Array(candles.length);
    for (let i = 0; i < candles.length; i++) closes[i] = candles[i].c;
    const ema50  = Indicators.ema(closes, 50);
    const ema200 = Indicators.ema(closes, Math.min(200, closes.length - 1));
    const last = closes[closes.length - 1];
    if (ema50 && ema200) {
      if (last > ema50 && ema50 > ema200) return 'uptrend';
      if (last < ema50 && ema50 < ema200) return 'downtrend';
    }
    return 'neutral';
  },

  // run all strategies on the primary TF candles
  run(candles, symbol, timeframe, ctx = {}) {
    const cfg = Config.get();
    const indicators = this.computeIndicators(candles);

    const results = [];
    const stratNames = Object.keys(STRATEGIES);
    for (let i = 0; i < stratNames.length; i++) {
      const name = stratNames[i];
      const strategy = STRATEGIES[name];
      const stratCfg = cfg.strategies[name];
      if (!stratCfg || !stratCfg.enabled) continue;
      try {
        const result = strategy.analyze(candles, indicators, stratCfg.config);
        if (result.signal !== 'WAIT') {
          results.push({
            strategyName: name,
            displayName: strategy.displayName,
            weight: stratCfg.weight,
            ...result
          });
        }
      } catch (e) {
        Logger.warn('Strategy error', { strategy: name, error: e.message });
      }
    }

    return {
      symbol,
      timeframe,
      timestamp: Date.now(),
      price: candles[candles.length - 1].c,
      indicators,
      strategySignals: results,
      consolidated: this.consolidate(results, indicators, ctx)
    };
  },

  // consolidate: combine strategy votes + multi-TF + news + sentiment
  consolidate(results, indicators, ctx = {}) {
    if (!results.length) return { action: 'WAIT', confidence: 0, reasons: ['لا توجد إشارة من أي استراتيجية'] };

    const cfg = Config.get().decisionEngine;
    const buys  = results.filter(r => r.signal === 'BUY');
    const sells = results.filter(r => r.signal === 'SELL');

    const buyScore  = buys.reduce((s, r) => s + r.confidence * r.weight, 0);
    const sellScore = sells.reduce((s, r) => s + r.confidence * r.weight, 0);

    let dominant, dominantSignals;
    if (buyScore > sellScore) { dominant = 'BUY';  dominantSignals = buys; }
    else if (sellScore > buyScore) { dominant = 'SELL'; dominantSignals = sells; }
    else return { action: 'WAIT', confidence: 0, reasons: ['تعارض بين الإشارات'] };

    if (dominantSignals.length < cfg.minStrategiesAgreement) {
      return {
        action: 'WAIT', confidence: 0,
        reasons: [`فقط ${dominantSignals.length} استراتيجية متفقة (المطلوب ${cfg.minStrategiesAgreement})`]
      };
    }

    const totalWeight = dominantSignals.reduce((s, r) => s + r.weight, 0);
    let avgConfidence = dominantSignals.reduce((s, r) => s + r.confidence * r.weight, 0) / totalWeight;
    const reasonsExtra = [];

    // Multi-TF confirmation
    if (cfg.requireMultiTimeframeConfirmation && ctx.higherTrend) {
      const aligned = (dominant === 'BUY' && ctx.higherTrend === 'uptrend') ||
                      (dominant === 'SELL' && ctx.higherTrend === 'downtrend');
      const opposed = (dominant === 'BUY' && ctx.higherTrend === 'downtrend') ||
                      (dominant === 'SELL' && ctx.higherTrend === 'uptrend');
      if (aligned) {
        avgConfidence += cfg.multiTfBoostPct || 8;
        reasonsExtra.push(`تأكيد من الفريم الأعلى (${ctx.higherTrend})`);
      } else if (opposed) {
        avgConfidence -= cfg.multiTfPenaltyPct || 12;
        reasonsExtra.push(`تعارض مع الفريم الأعلى (${ctx.higherTrend})`);
      }
    }

    // Sentiment
    if (cfg.useSentiment && ctx.sentiment) {
      const s = ctx.sentiment;
      if (s.label !== 'neutral' && s.count > 0) {
        const aligned = (dominant === 'BUY' && s.label === 'positive') ||
                        (dominant === 'SELL' && s.label === 'negative');
        const opposed = (dominant === 'BUY' && s.label === 'negative') ||
                        (dominant === 'SELL' && s.label === 'positive');
        if (aligned) {
          avgConfidence += cfg.sentimentBoostPct || 5;
          reasonsExtra.push(`المشاعر متوافقة (${s.label}, ${s.count} خبر)`);
        } else if (opposed) {
          avgConfidence -= (cfg.sentimentBoostPct || 5);
          reasonsExtra.push(`المشاعر متعارضة (${s.label}, ${s.count} خبر)`);
        }
      }
    }

    // ── Crowd Wisdom adjudication (v4) ──
    // ctx.crowd = { score, strength, sourcesUsed }
    let crowdBlocked = null;
    if (ctx.crowd && ctx.crowd.consensusScore != null) {
      try {
        const fullCfg = Config.get();
        const { CrowdEngine } = require('./crowd.js');
        const verdict = CrowdEngine.adjudicate(
          dominant, avgConfidence,
          ctx.crowd.consensusScore, ctx.crowd.consensusStrength || 0,
          fullCfg
        );
        if (verdict.blocked) {
          crowdBlocked = verdict.reason;
        } else {
          if (verdict.modifier !== 0) {
            avgConfidence = verdict.confidence;
            reasonsExtra.push(`✓ ${verdict.reason} (${verdict.modifier > 0 ? '+' : ''}${verdict.modifier}%)`);
          }
        }
      } catch (e) { /* crowd module not loaded; skip */ }
    }

    if (crowdBlocked) {
      return {
        action: 'WAIT', confidence: avgConfidence,
        reasons: [`🛑 ${crowdBlocked}`, ...reasonsExtra]
      };
    }

    // News block
    if (ctx.newsBlock && ctx.newsBlock.blocked) {
      return {
        action: 'WAIT', confidence: avgConfidence,
        reasons: [ctx.newsBlock.reason, ...reasonsExtra]
      };
    }

    if (avgConfidence < cfg.minConfidenceScore) {
      return {
        action: 'WAIT', confidence: avgConfidence,
        reasons: [`Confidence ضعيف (${avgConfidence.toFixed(0)}/${cfg.minConfidenceScore})`, ...reasonsExtra]
      };
    }

    if (cfg.blockOnHighVolatility && indicators.atr) {
      const atrPct = (indicators.atr / dominantSignals[0].entry) * 100;
      if (atrPct > cfg.atrSpikeMultiplier) {
        return {
          action: 'WAIT', confidence: avgConfidence,
          reasons: [`Volatility مرتفع (ATR ${atrPct.toFixed(2)}%)`, ...reasonsExtra]
        };
      }
    }

    const best = dominantSignals.reduce((max, r) =>
      (r.confidence * r.weight) > (max.confidence * max.weight) ? r : max
    );

    const allReasons = dominantSignals.flatMap(s =>
      [`[${s.displayName}]`, ...s.reasons.map(r => '  • ' + r)]
    ).concat(reasonsExtra.map(r => '✓ ' + r));

    avgConfidence = Math.max(0, Math.min(100, avgConfidence));
    const finalAction = avgConfidence >= 80 ? `STRONG_${dominant}` : dominant;

    return {
      action: finalAction,
      confidence: Math.round(avgConfidence),
      entry: best.entry,
      stop: best.stop,
      target: best.target,
      rr: best.rr,
      strategies: dominantSignals.map(s => s.displayName),
      reasons: allReasons,
      bestStrategy: best.displayName,
      higherTrend: ctx.higherTrend || null,
      sentiment: ctx.sentiment || null,
      crowd: ctx.crowd || null
    };
  }
};

// ════════════════════════════════════════════════════════════════════════
//  RISK MANAGER
// ════════════════════════════════════════════════════════════════════════
const RiskManager = (() => {
  let stats = null;

  function init() {
    stats = Storage.loadStats();
    const today = new Date().toDateString();
    if (stats.dailyLossDate !== today) {
      stats.dailyLoss = 0;
      stats.dailyLossDate = today;
    }
    Storage.updateStats(s => Object.assign(s, stats));
  }

  function refresh() { stats = Storage.loadStats(); }

  function canTrade() {
    const cfg = Config.get().riskManagement;
    const reasons = [];

    if (stats.cooldownUntil > Date.now()) {
      const remain = Math.ceil((stats.cooldownUntil - Date.now()) / 60000);
      reasons.push(`Cooldown نشط - ${remain} دقيقة متبقية`);
    }
    const dailyLossPct = stats.dailyLoss / stats.startBalance;
    if (dailyLossPct >= cfg.maxDailyLossPct) reasons.push(`تم الوصول للحد اليومي للخسارة (${(dailyLossPct * 100).toFixed(2)}%)`);

    const weeklyLossPct = stats.weeklyLoss / stats.startBalance;
    if (weeklyLossPct >= cfg.maxWeeklyLossPct) reasons.push(`تم الوصول للحد الأسبوعي للخسارة (${(weeklyLossPct * 100).toFixed(2)}%)`);

    const monthlyLossPct = stats.monthlyLoss / stats.startBalance;
    if (monthlyLossPct >= cfg.maxMonthlyLossPct) reasons.push(`تم الوصول للحد الشهري للخسارة (${(monthlyLossPct * 100).toFixed(2)}%)`);

    if (stats.consecutiveLosses >= cfg.killSwitchConsecutiveLosses) reasons.push(`Kill Switch: ${stats.consecutiveLosses} خسائر متتالية`);
    if (stats.currentBalance <= stats.startBalance * 0.5) reasons.push('الرصيد عند 50% - مراجعة يدوية مطلوبة');

    return { allowed: reasons.length === 0, reasons };
  }

  function calculatePosition(entryPrice, stopPrice, side) {
    const cfg = Config.get().riskManagement;
    const stopDistance = Math.abs(entryPrice - stopPrice);
    if (stopDistance === 0) return null;

    const riskAmount = stats.currentBalance * cfg.riskPerTradePct;
    const units = riskAmount / stopDistance;
    const positionValue = units * entryPrice;

    return {
      units: Number(units.toFixed(4)),
      positionValue: Number(positionValue.toFixed(2)),
      riskAmount: Number(riskAmount.toFixed(2)),
      stopDistance: Number(stopDistance.toFixed(6))
    };
  }

  function recordTrade(pnl) {
    Storage.updateStats(s => {
      s.totalTrades++;
      s.currentBalance += pnl;
      if (s.currentBalance > s.peakBalance) s.peakBalance = s.currentBalance;

      if (pnl > 0) {
        s.wins++;
        s.consecutiveLosses = 0;
      } else if (pnl < 0) {
        s.losses++;
        s.consecutiveLosses++;
        s.dailyLoss   += Math.abs(pnl);
        s.weeklyLoss  += Math.abs(pnl);
        s.monthlyLoss += Math.abs(pnl);

        const cfg = Config.get().riskManagement;
        if (s.consecutiveLosses >= cfg.killSwitchConsecutiveLosses) {
          s.cooldownUntil = Date.now() + (cfg.cooldownAfterKillSwitchMin * 60 * 1000);
          Logger.warn('Kill Switch مفعل', { losses: s.consecutiveLosses });
        }
      }
      stats = s;
    });
  }

  function resetCooldown() {
    Storage.updateStats(s => {
      s.cooldownUntil = 0;
      s.consecutiveLosses = 0;
      stats = s;
    });
  }

  return {
    init, refresh, canTrade, calculatePosition,
    recordTrade, resetCooldown,
    getStats: () => stats || Storage.loadStats()
  };
})();

module.exports = { DecisionEngine, RiskManager, STRATEGIES };
