'use strict';

// ╔══════════════════════════════════════════════════════════════════════╗
//   PATTERN DETECTION ENGINE
//   كشف النماذج السعرية المذكورة في المحاضرات:
//
//   نماذج انعكاسية:
//   • Double Top / Double Bottom (القمة/القاع المزدوج)
//   • Triple Top / Triple Bottom
//   • Head & Shoulders (الرأس والكتفين)
//   • Inverse Head & Shoulders (مقلوب الرأس والكتفين)
//
//   نماذج استمرارية:
//   • Symmetric Triangle (المثلث المتماثل)
//   • Ascending Triangle (المثلث الصاعد)
//   • Descending Triangle (المثلث الهابط)
//   • Wedge - Rising/Falling (الوتد)
//   • Rectangle (المستطيل)
//
//   كشف الـ Divergence:
//   • Classic Divergence (انفراج كلاسيكي إيجابي/سلبي)
//   • Hidden Divergence (انفراج مستتر إيجابي/سلبي)
//
//   تحديد الدعم والمقاومة + خطوط الاتجاه + القنوات
// ╚══════════════════════════════════════════════════════════════════════╝

const { Indicators } = require('./core.js');

// ════════════════════════════════════════════════════════════════════════
//  Helpers - تحديد القمم والقيعان (swing highs/lows)
// ════════════════════════════════════════════════════════════════════════
function findSwings(candles, lookback = 3) {
  const highs = [], lows = [];
  for (let i = lookback; i < candles.length - lookback; i++) {
    let isHigh = true, isLow = true;
    for (let j = i - lookback; j <= i + lookback; j++) {
      if (j === i) continue;
      if (candles[j].h >= candles[i].h) isHigh = false;
      if (candles[j].l <= candles[i].l) isLow = false;
    }
    if (isHigh) highs.push({ idx: i, price: candles[i].h, t: candles[i].t });
    if (isLow)  lows.push({ idx: i, price: candles[i].l, t: candles[i].t });
  }
  return { highs, lows };
}

// نسبة التقارب — هل قمتان عند نفس المستوى؟
function isAtSameLevel(p1, p2, tolerancePct = 0.005) {
  return Math.abs(p1 - p2) / Math.max(p1, p2) <= tolerancePct;
}

// ════════════════════════════════════════════════════════════════════════
//  SUPPORT & RESISTANCE - تحديد مستويات الدعم والمقاومة
// ════════════════════════════════════════════════════════════════════════
const SupportResistance = {

  // تحديد كل مستويات الدعم والمقاومة من القمم والقيعان
  detect(candles, lookback = 3, tolerancePct = 0.005) {
    const { highs, lows } = findSwings(candles, lookback);
    const allLevels = [...highs.map(h => ({ ...h, type: 'resistance' })),
                       ...lows.map(l => ({ ...l, type: 'support' }))];

    // تجميع المستويات المتقاربة
    const grouped = [];
    for (const level of allLevels) {
      let merged = false;
      for (const g of grouped) {
        if (isAtSameLevel(g.avgPrice, level.price, tolerancePct)) {
          g.touches.push(level);
          g.avgPrice = g.touches.reduce((s, t) => s + t.price, 0) / g.touches.length;
          merged = true;
          break;
        }
      }
      if (!merged) grouped.push({ avgPrice: level.price, touches: [level] });
    }

    // ترتيب حسب القوة (عدد اللمسات)
    return grouped
      .filter(g => g.touches.length >= 2)
      .map(g => ({
        price: g.avgPrice,
        strength: g.touches.length,
        firstTouch: g.touches[0].t,
        lastTouch: g.touches[g.touches.length - 1].t,
        // النوع الغالب
        dominantType: g.touches.filter(t => t.type === 'resistance').length >
                      g.touches.filter(t => t.type === 'support').length ? 'resistance' : 'support'
      }))
      .sort((a, b) => b.strength - a.strength);
  },

  // إيجاد أقرب دعم ومقاومة للسعر الحالي
  findNearest(levels, currentPrice) {
    let nearestSupport = null, nearestResistance = null;
    for (const level of levels) {
      if (level.price < currentPrice) {
        if (!nearestSupport || level.price > nearestSupport.price) nearestSupport = level;
      } else {
        if (!nearestResistance || level.price < nearestResistance.price) nearestResistance = level;
      }
    }
    return { support: nearestSupport, resistance: nearestResistance };
  },

  // هل السعر عند مستوى دعم/مقاومة؟
  isAtLevel(currentPrice, level, atrToleranceMult = 0.5, atr = null) {
    const tolerance = atr ? atr * atrToleranceMult : level.price * 0.003;
    return Math.abs(currentPrice - level.price) <= tolerance;
  }
};

// ════════════════════════════════════════════════════════════════════════
//  TRENDLINES - رسم خطوط الاتجاه
// ════════════════════════════════════════════════════════════════════════
const Trendlines = {

  // رسم خط اتجاه صاعد (يربط القيعان الصاعدة)
  drawUptrendLine(candles, lookback = 3) {
    const { lows } = findSwings(candles, lookback);
    if (lows.length < 2) return null;
    // أحدث قاعين صاعدين
    const ascending = [];
    for (let i = lows.length - 1; i >= 0 && ascending.length < 4; i--) {
      if (ascending.length === 0 || lows[i].price < ascending[ascending.length - 1].price) {
        ascending.push(lows[i]);
      }
    }
    if (ascending.length < 2) return null;
    ascending.reverse();
    const a = ascending[0], b = ascending[ascending.length - 1];
    const slope = (b.price - a.price) / (b.idx - a.idx);
    return {
      slope,
      intercept: a.price - slope * a.idx,
      points: ascending,
      type: 'uptrend',
      // قيمة الخط عند idx معين
      valueAt: (idx) => a.price + slope * (idx - a.idx)
    };
  },

  // رسم خط اتجاه هابط (يربط القمم الهابطة)
  drawDowntrendLine(candles, lookback = 3) {
    const { highs } = findSwings(candles, lookback);
    if (highs.length < 2) return null;
    const descending = [];
    for (let i = highs.length - 1; i >= 0 && descending.length < 4; i--) {
      if (descending.length === 0 || highs[i].price > descending[descending.length - 1].price) {
        descending.push(highs[i]);
      }
    }
    if (descending.length < 2) return null;
    descending.reverse();
    const a = descending[0], b = descending[descending.length - 1];
    const slope = (b.price - a.price) / (b.idx - a.idx);
    return {
      slope,
      intercept: a.price - slope * a.idx,
      points: descending,
      type: 'downtrend',
      valueAt: (idx) => a.price + slope * (idx - a.idx)
    };
  },

  // كشف كسر خط الاتجاه
  detectBreak(candles, trendline, currentIdx) {
    if (!trendline) return null;
    const lastCandle = candles[currentIdx];
    const lineValue = trendline.valueAt(currentIdx);
    if (trendline.type === 'uptrend' && lastCandle.c < lineValue) {
      return { broken: true, direction: 'down', breakPrice: lineValue };
    }
    if (trendline.type === 'downtrend' && lastCandle.c > lineValue) {
      return { broken: true, direction: 'up', breakPrice: lineValue };
    }
    return { broken: false };
  }
};

// ════════════════════════════════════════════════════════════════════════
//  CHART PATTERNS - النماذج السعرية
// ════════════════════════════════════════════════════════════════════════
const ChartPatterns = {

  // Double Top - القمة المزدوجة (انعكاسي للترند الصاعد)
  detectDoubleTop(candles, tolerancePct = 0.01) {
    const { highs, lows } = findSwings(candles, 3);
    if (highs.length < 2 || lows.length < 1) return null;

    // آخر قمتين
    const peak2 = highs[highs.length - 1];
    const peak1 = highs[highs.length - 2];

    if (!isAtSameLevel(peak1.price, peak2.price, tolerancePct)) return null;

    // القاع بين القمتين (خط العنق)
    const neckline = lows.find(l => l.idx > peak1.idx && l.idx < peak2.idx);
    if (!neckline) return null;

    const lastClose = candles[candles.length - 1].c;
    const broken = lastClose < neckline.price;

    const distance = (peak1.price + peak2.price) / 2 - neckline.price;
    const target = neckline.price - distance;
    const stopLoss = Math.max(peak1.price, peak2.price) * 1.005;

    return {
      pattern: 'double_top',
      direction: 'bearish',
      peaks: [peak1, peak2],
      neckline: neckline.price,
      broken,
      entry: broken ? lastClose : neckline.price,
      stopLoss,
      target,
      strength: broken ? 'CONFIRMED' : 'FORMING'
    };
  },

  // Double Bottom - القاع المزدوج (انعكاسي للترند الهابط)
  detectDoubleBottom(candles, tolerancePct = 0.01) {
    const { highs, lows } = findSwings(candles, 3);
    if (lows.length < 2 || highs.length < 1) return null;

    const bottom2 = lows[lows.length - 1];
    const bottom1 = lows[lows.length - 2];

    if (!isAtSameLevel(bottom1.price, bottom2.price, tolerancePct)) return null;

    const neckline = highs.find(h => h.idx > bottom1.idx && h.idx < bottom2.idx);
    if (!neckline) return null;

    const lastClose = candles[candles.length - 1].c;
    const broken = lastClose > neckline.price;

    const distance = neckline.price - (bottom1.price + bottom2.price) / 2;
    const target = neckline.price + distance;
    const stopLoss = Math.min(bottom1.price, bottom2.price) * 0.995;

    return {
      pattern: 'double_bottom',
      direction: 'bullish',
      bottoms: [bottom1, bottom2],
      neckline: neckline.price,
      broken,
      entry: broken ? lastClose : neckline.price,
      stopLoss,
      target,
      strength: broken ? 'CONFIRMED' : 'FORMING'
    };
  },

  // Triple Top
  detectTripleTop(candles, tolerancePct = 0.01) {
    const { highs, lows } = findSwings(candles, 3);
    if (highs.length < 3) return null;
    const last3 = highs.slice(-3);
    if (!isAtSameLevel(last3[0].price, last3[1].price, tolerancePct)) return null;
    if (!isAtSameLevel(last3[1].price, last3[2].price, tolerancePct)) return null;
    const necklineCandidates = lows.filter(l => l.idx > last3[0].idx && l.idx < last3[2].idx);
    if (necklineCandidates.length < 2) return null;
    let neckline = Infinity;
    for (let i = 0; i < necklineCandidates.length; i++) if (necklineCandidates[i].price < neckline) neckline = necklineCandidates[i].price;

    const lastClose = candles[candles.length - 1].c;
    const broken = lastClose < neckline;
    const distance = (last3[0].price + last3[1].price + last3[2].price) / 3 - neckline;

    let maxPeak = -Infinity;
    for (let i = 0; i < last3.length; i++) if (last3[i].price > maxPeak) maxPeak = last3[i].price;

    return {
      pattern: 'triple_top',
      direction: 'bearish',
      peaks: last3,
      neckline,
      broken,
      entry: broken ? lastClose : neckline,
      stopLoss: maxPeak * 1.005,
      target: neckline - distance,
      strength: broken ? 'CONFIRMED' : 'FORMING'
    };
  },

  // Triple Bottom
  detectTripleBottom(candles, tolerancePct = 0.01) {
    const { highs, lows } = findSwings(candles, 3);
    if (lows.length < 3) return null;
    const last3 = lows.slice(-3);
    if (!isAtSameLevel(last3[0].price, last3[1].price, tolerancePct)) return null;
    if (!isAtSameLevel(last3[1].price, last3[2].price, tolerancePct)) return null;
    const necklineCandidates = highs.filter(h => h.idx > last3[0].idx && h.idx < last3[2].idx);
    if (necklineCandidates.length < 2) return null;
    let neckline = -Infinity;
    for (let i = 0; i < necklineCandidates.length; i++) if (necklineCandidates[i].price > neckline) neckline = necklineCandidates[i].price;

    const lastClose = candles[candles.length - 1].c;
    const broken = lastClose > neckline;
    const distance = neckline - (last3[0].price + last3[1].price + last3[2].price) / 3;

    let minBottom = Infinity;
    for (let i = 0; i < last3.length; i++) if (last3[i].price < minBottom) minBottom = last3[i].price;

    return {
      pattern: 'triple_bottom',
      direction: 'bullish',
      bottoms: last3,
      neckline,
      broken,
      entry: broken ? lastClose : neckline,
      stopLoss: minBottom * 0.995,
      target: neckline + distance,
      strength: broken ? 'CONFIRMED' : 'FORMING'
    };
  },

  // Head & Shoulders - الرأس والكتفين (انعكاسي للصاعد)
  detectHeadAndShoulders(candles, tolerancePct = 0.015) {
    const { highs, lows } = findSwings(candles, 3);
    if (highs.length < 3 || lows.length < 2) return null;

    // 3 قمم: كتف يسرى - رأس - كتف يمنى
    const last3 = highs.slice(-3);
    const [leftShoulder, head, rightShoulder] = last3;

    // الرأس أعلى من الكتفين
    if (head.price <= leftShoulder.price || head.price <= rightShoulder.price) return null;

    // الكتفان متقاربان في الارتفاع
    if (!isAtSameLevel(leftShoulder.price, rightShoulder.price, tolerancePct)) return null;

    // قاعا الكتفين (خط العنق)
    const neckLeft  = lows.find(l => l.idx > leftShoulder.idx && l.idx < head.idx);
    const neckRight = lows.find(l => l.idx > head.idx && l.idx < rightShoulder.idx);
    if (!neckLeft || !neckRight) return null;

    // خط العنق = متوسط القاعين (يمكن أن يكون مائلًا)
    const necklineSlope = (neckRight.price - neckLeft.price) / (neckRight.idx - neckLeft.idx);
    const necklineAtCurrent = neckRight.price + necklineSlope * (candles.length - 1 - neckRight.idx);

    const lastClose = candles[candles.length - 1].c;
    const broken = lastClose < necklineAtCurrent;
    const distance = head.price - (neckLeft.price + neckRight.price) / 2;

    return {
      pattern: 'head_and_shoulders',
      direction: 'bearish',
      leftShoulder, head, rightShoulder,
      neckline: necklineAtCurrent,
      broken,
      entry: broken ? lastClose : necklineAtCurrent,
      stopLoss: rightShoulder.price * 1.005,
      target: necklineAtCurrent - distance,
      strength: broken ? 'CONFIRMED' : 'FORMING'
    };
  },

  // Inverse Head & Shoulders - مقلوب الرأس والكتفين
  detectInverseHeadAndShoulders(candles, tolerancePct = 0.015) {
    const { highs, lows } = findSwings(candles, 3);
    if (lows.length < 3 || highs.length < 2) return null;

    const last3 = lows.slice(-3);
    const [leftShoulder, head, rightShoulder] = last3;

    if (head.price >= leftShoulder.price || head.price >= rightShoulder.price) return null;
    if (!isAtSameLevel(leftShoulder.price, rightShoulder.price, tolerancePct)) return null;

    const neckLeft  = highs.find(h => h.idx > leftShoulder.idx && h.idx < head.idx);
    const neckRight = highs.find(h => h.idx > head.idx && h.idx < rightShoulder.idx);
    if (!neckLeft || !neckRight) return null;

    const necklineSlope = (neckRight.price - neckLeft.price) / (neckRight.idx - neckLeft.idx);
    const necklineAtCurrent = neckRight.price + necklineSlope * (candles.length - 1 - neckRight.idx);

    const lastClose = candles[candles.length - 1].c;
    const broken = lastClose > necklineAtCurrent;
    const distance = (neckLeft.price + neckRight.price) / 2 - head.price;

    return {
      pattern: 'inverse_head_and_shoulders',
      direction: 'bullish',
      leftShoulder, head, rightShoulder,
      neckline: necklineAtCurrent,
      broken,
      entry: broken ? lastClose : necklineAtCurrent,
      stopLoss: rightShoulder.price * 0.995,
      target: necklineAtCurrent + distance,
      strength: broken ? 'CONFIRMED' : 'FORMING'
    };
  },

  // Triangle - المثلثات (متماثل / صاعد / هابط)
  detectTriangle(candles) {
    const upperLine = Trendlines.drawDowntrendLine(candles); // قمم هابطة = الجزء العلوي
    const lowerLine = Trendlines.drawUptrendLine(candles);   // قيعان صاعدة = الجزء السفلي

    if (!upperLine || !lowerLine) return null;

    const lastIdx = candles.length - 1;
    const upperVal = upperLine.valueAt(lastIdx);
    const lowerVal = lowerLine.valueAt(lastIdx);

    if (upperVal <= lowerVal) return null;

    const lastClose = candles[lastIdx].c;
    const upperSlope = upperLine.slope;
    const lowerSlope = lowerLine.slope;

    // تحديد نوع المثلث
    let type = 'symmetric';
    const upperFlat = Math.abs(upperSlope) < 0.0001 * lastClose;
    const lowerFlat = Math.abs(lowerSlope) < 0.0001 * lastClose;

    if (upperFlat && !lowerFlat && lowerSlope > 0) type = 'ascending';
    else if (lowerFlat && !upperFlat && upperSlope < 0) type = 'descending';

    // أوسع جزء من المثلث (بداية)
    let startIdx = Infinity;
    for (let i = 0; i < upperLine.points.length; i++) if (upperLine.points[i].idx < startIdx) startIdx = upperLine.points[i].idx;
    for (let i = 0; i < lowerLine.points.length; i++) if (lowerLine.points[i].idx < startIdx) startIdx = lowerLine.points[i].idx;
    const widestHeight = upperLine.valueAt(startIdx) - lowerLine.valueAt(startIdx);

    let breakDirection = null, target = null, entry = null, stopLoss = null;
    if (lastClose > upperVal) {
      breakDirection = 'up';
      entry = lastClose;
      stopLoss = lowerVal;
      target = lastClose + widestHeight;
    } else if (lastClose < lowerVal) {
      breakDirection = 'down';
      entry = lastClose;
      stopLoss = upperVal;
      target = lastClose - widestHeight;
    }

    return {
      pattern: type === 'ascending' ? 'ascending_triangle' :
               type === 'descending' ? 'descending_triangle' : 'symmetric_triangle',
      direction: breakDirection === 'up' ? 'bullish' :
                 breakDirection === 'down' ? 'bearish' :
                 (type === 'ascending' ? 'bullish' : type === 'descending' ? 'bearish' : 'neutral'),
      upperLine: upperVal,
      lowerLine: lowerVal,
      broken: !!breakDirection,
      breakDirection,
      entry, stopLoss, target,
      strength: breakDirection ? 'CONFIRMED' : 'FORMING'
    };
  },

  // Wedge - الوتد (الصاعد بيدعم هابط/الهابط بيدعم صاعد)
  detectWedge(candles) {
    const upperLine = Trendlines.drawDowntrendLine(candles);
    const lowerLine = Trendlines.drawUptrendLine(candles);

    if (!upperLine || !lowerLine) return null;

    const upperSlope = upperLine.slope;
    const lowerSlope = lowerLine.slope;

    let wedgeType = null;
    // وتد صاعد: الخطان صاعدان لكن السفلي أكثر انحدارًا → انعكاسي للهبوط
    if (upperSlope > 0 && lowerSlope > 0 && lowerSlope > upperSlope) {
      wedgeType = 'rising_wedge';
    }
    // وتد هابط: الخطان هابطان لكن العلوي أكثر انحدارًا → انعكاسي للصعود
    else if (upperSlope < 0 && lowerSlope < 0 && upperSlope < lowerSlope) {
      wedgeType = 'falling_wedge';
    }

    if (!wedgeType) return null;

    const lastIdx = candles.length - 1;
    const upperVal = upperLine.valueAt(lastIdx);
    const lowerVal = lowerLine.valueAt(lastIdx);
    const lastClose = candles[lastIdx].c;

    let broken = false, entry = null, stopLoss = null, target = null;
    if (wedgeType === 'rising_wedge' && lastClose < lowerVal) {
      broken = true;
      entry = lastClose;
      stopLoss = upperVal;
      let startIdx = Infinity;
      for (let i = 0; i < upperLine.points.length; i++) if (upperLine.points[i].idx < startIdx) startIdx = upperLine.points[i].idx;
      for (let i = 0; i < lowerLine.points.length; i++) if (lowerLine.points[i].idx < startIdx) startIdx = lowerLine.points[i].idx;
      target = lastClose - (upperLine.valueAt(startIdx) - lowerLine.valueAt(startIdx));
    } else if (wedgeType === 'falling_wedge' && lastClose > upperVal) {
      broken = true;
      entry = lastClose;
      stopLoss = lowerVal;
      let startIdx = Infinity;
      for (let i = 0; i < upperLine.points.length; i++) if (upperLine.points[i].idx < startIdx) startIdx = upperLine.points[i].idx;
      for (let i = 0; i < lowerLine.points.length; i++) if (lowerLine.points[i].idx < startIdx) startIdx = lowerLine.points[i].idx;
      target = lastClose + (upperLine.valueAt(startIdx) - lowerLine.valueAt(startIdx));
    }

    return {
      pattern: wedgeType,
      direction: wedgeType === 'rising_wedge' ? 'bearish' : 'bullish',
      upperLine: upperVal,
      lowerLine: lowerVal,
      broken,
      entry, stopLoss, target,
      strength: broken ? 'CONFIRMED' : 'FORMING'
    };
  },

  // Rectangle - المستطيل (استمراري)
  detectRectangle(candles, tolerancePct = 0.005) {
    const { highs, lows } = findSwings(candles, 3);
    if (highs.length < 2 || lows.length < 2) return null;

    const recentHighs = highs.slice(-3);
    const recentLows  = lows.slice(-3);

    // كل القمم متقاربة وكل القيعان متقاربة
    const avgHigh = recentHighs.reduce((s, h) => s + h.price, 0) / recentHighs.length;
    const avgLow  = recentLows.reduce((s, l) => s + l.price, 0) / recentLows.length;

    const highsAligned = recentHighs.every(h => isAtSameLevel(h.price, avgHigh, tolerancePct));
    const lowsAligned  = recentLows.every(l => isAtSameLevel(l.price, avgLow, tolerancePct));

    if (!highsAligned || !lowsAligned) return null;

    const lastClose = candles[candles.length - 1].c;
    const height = avgHigh - avgLow;

    let broken = false, direction = 'neutral', entry = null, stopLoss = null, target = null;
    if (lastClose > avgHigh) {
      broken = true;
      direction = 'bullish';
      entry = lastClose;
      stopLoss = avgLow;
      target = lastClose + height;
    } else if (lastClose < avgLow) {
      broken = true;
      direction = 'bearish';
      entry = lastClose;
      stopLoss = avgHigh;
      target = lastClose - height;
    }

    return {
      pattern: 'rectangle',
      direction,
      upperBound: avgHigh,
      lowerBound: avgLow,
      broken,
      entry, stopLoss, target,
      strength: broken ? 'CONFIRMED' : 'FORMING'
    };
  },

  // كل النماذج دفعة واحدة
  detectAll(candles) {
    if (candles.length < 30) return [];
    const detected = [];
    const checks = [
      this.detectDoubleTop(candles),
      this.detectDoubleBottom(candles),
      this.detectTripleTop(candles),
      this.detectTripleBottom(candles),
      this.detectHeadAndShoulders(candles),
      this.detectInverseHeadAndShoulders(candles),
      this.detectTriangle(candles),
      this.detectWedge(candles),
      this.detectRectangle(candles)
    ];
    for (const r of checks) if (r) detected.push(r);
    return detected;
  }
};

// ════════════════════════════════════════════════════════════════════════
//  DIVERGENCE DETECTION - كشف الانفراجات
// ════════════════════════════════════════════════════════════════════════
const Divergence = {

  // انفراج كلاسيكي إيجابي: السعر يصنع قاع أدنى، المؤشر يصنع قاع أعلى → bullish
  detectBullishClassic(candles, indicatorSeries) {
    const { lows } = findSwings(candles, 3);
    if (lows.length < 2 || indicatorSeries.length < lows[lows.length - 1].idx + 1) return null;

    const last2Lows = lows.slice(-2);
    const [low1, low2] = last2Lows;

    // السعر صنع قاع أدنى
    if (low2.price >= low1.price) return null;

    // قيمة المؤشر عند كل قاع
    const ind1 = indicatorSeries[low1.idx] != null ? indicatorSeries[low1.idx] : null;
    const ind2 = indicatorSeries[low2.idx] != null ? indicatorSeries[low2.idx] : null;
    if (ind1 == null || ind2 == null) return null;

    // المؤشر صنع قاع أعلى
    if (ind2 <= ind1) return null;

    return {
      type: 'classic_bullish',
      priceLow1: low1.price,
      priceLow2: low2.price,
      indicatorLow1: ind1,
      indicatorLow2: ind2,
      signal: 'BUY'
    };
  },

  // انفراج كلاسيكي سلبي: السعر يصنع قمة أعلى، المؤشر يصنع قمة أدنى → bearish
  detectBearishClassic(candles, indicatorSeries) {
    const { highs } = findSwings(candles, 3);
    if (highs.length < 2 || indicatorSeries.length < highs[highs.length - 1].idx + 1) return null;

    const last2Highs = highs.slice(-2);
    const [high1, high2] = last2Highs;

    if (high2.price <= high1.price) return null;

    const ind1 = indicatorSeries[high1.idx] != null ? indicatorSeries[high1.idx] : null;
    const ind2 = indicatorSeries[high2.idx] != null ? indicatorSeries[high2.idx] : null;
    if (ind1 == null || ind2 == null) return null;

    if (ind2 >= ind1) return null;

    return {
      type: 'classic_bearish',
      priceHigh1: high1.price,
      priceHigh2: high2.price,
      indicatorHigh1: ind1,
      indicatorHigh2: ind2,
      signal: 'SELL'
    };
  },

  // انفراج مستتر إيجابي: السعر قاع أعلى، المؤشر قاع أدنى → استمرار صعود
  detectBullishHidden(candles, indicatorSeries) {
    const { lows } = findSwings(candles, 3);
    if (lows.length < 2 || indicatorSeries.length < lows[lows.length - 1].idx + 1) return null;

    const last2Lows = lows.slice(-2);
    const [low1, low2] = last2Lows;

    if (low2.price <= low1.price) return null; // السعر قاع أعلى

    const ind1 = indicatorSeries[low1.idx];
    const ind2 = indicatorSeries[low2.idx];
    if (ind1 == null || ind2 == null) return null;

    if (ind2 >= ind1) return null; // المؤشر قاع أدنى

    return {
      type: 'hidden_bullish',
      priceLow1: low1.price,
      priceLow2: low2.price,
      indicatorLow1: ind1,
      indicatorLow2: ind2,
      signal: 'BUY'
    };
  },

  // انفراج مستتر سلبي: السعر قمة أدنى، المؤشر قمة أعلى → استمرار هبوط
  detectBearishHidden(candles, indicatorSeries) {
    const { highs } = findSwings(candles, 3);
    if (highs.length < 2 || indicatorSeries.length < highs[highs.length - 1].idx + 1) return null;

    const last2Highs = highs.slice(-2);
    const [high1, high2] = last2Highs;

    if (high2.price >= high1.price) return null;

    const ind1 = indicatorSeries[high1.idx];
    const ind2 = indicatorSeries[high2.idx];
    if (ind1 == null || ind2 == null) return null;

    if (ind2 <= ind1) return null;

    return {
      type: 'hidden_bearish',
      priceHigh1: high1.price,
      priceHigh2: high2.price,
      indicatorHigh1: ind1,
      indicatorHigh2: ind2,
      signal: 'SELL'
    };
  },

  // كشف كل الانفراجات
  detectAll(candles, rsiSeries) {
    if (!rsiSeries || rsiSeries.length < 20) return [];
    // محاذاة سلسلة RSI مع الشموع (RSI تبدأ من period+1)
    const offset = candles.length - rsiSeries.length;
    const aligned = new Array(offset).fill(null).concat(rsiSeries);

    const results = [];
    const r1 = this.detectBullishClassic(candles, aligned);
    const r2 = this.detectBearishClassic(candles, aligned);
    const r3 = this.detectBullishHidden(candles, aligned);
    const r4 = this.detectBearishHidden(candles, aligned);
    if (r1) results.push(r1);
    if (r2) results.push(r2);
    if (r3) results.push(r3);
    if (r4) results.push(r4);
    return results;
  }
};

// ════════════════════════════════════════════════════════════════════════
//  CHANNELS - القنوات السعرية
// ════════════════════════════════════════════════════════════════════════
const Channels = {

  // قناة صاعدة
  detectAscendingChannel(candles) {
    const lower = Trendlines.drawUptrendLine(candles);
    if (!lower) return null;

    // خط مواز يمر من أعلى قمة
    const { highs } = findSwings(candles, 3);
    if (highs.length < 2) return null;

    const lastIdx = candles.length - 1;
    // إيجاد أعلى قمة فوق الخط السفلي
    const candidateUppers = highs.filter(h => h.price > lower.valueAt(h.idx));
    if (!candidateUppers.length) return null;

    // اختيار النقطة التي تعطي خط مواز يمر فوق أكثر القمم
    let upperIntercept = -Infinity;
    for (let i = 0; i < candidateUppers.length; i++) {
      const v = candidateUppers[i].price - lower.slope * candidateUppers[i].idx;
      if (v > upperIntercept) upperIntercept = v;
    }

    return {
      type: 'ascending',
      upperLine: { slope: lower.slope, intercept: upperIntercept,
                   valueAt: (i) => upperIntercept + lower.slope * i },
      lowerLine: lower,
      currentUpper: upperIntercept + lower.slope * lastIdx,
      currentLower: lower.valueAt(lastIdx)
    };
  },

  // قناة هابطة
  detectDescendingChannel(candles) {
    const upper = Trendlines.drawDowntrendLine(candles);
    if (!upper) return null;

    const { lows } = findSwings(candles, 3);
    if (lows.length < 2) return null;

    const lastIdx = candles.length - 1;
    const candidateLowers = lows.filter(l => l.price < upper.valueAt(l.idx));
    if (!candidateLowers.length) return null;

    let lowerIntercept = Infinity;
    for (let i = 0; i < candidateLowers.length; i++) {
      const v = candidateLowers[i].price - upper.slope * candidateLowers[i].idx;
      if (v < lowerIntercept) lowerIntercept = v;
    }

    return {
      type: 'descending',
      upperLine: upper,
      lowerLine: { slope: upper.slope, intercept: lowerIntercept,
                   valueAt: (i) => lowerIntercept + upper.slope * i },
      currentUpper: upper.valueAt(lastIdx),
      currentLower: lowerIntercept + upper.slope * lastIdx
    };
  }
};

module.exports = {
  findSwings,
  isAtSameLevel,
  SupportResistance,
  Trendlines,
  ChartPatterns,
  Divergence,
  Channels
};
