'use strict';

// ╔══════════════════════════════════════════════════════════════════════╗
//   CROWD WISDOM ENGINE v4.0
//   يجمع آراء المتداولين من مصادر متعددة ومجانية ويحوّلها لـ
//   consensus_score ∈ [-1, +1] لكل رمز.
//
//   المصادر (كلها مجانية، بدون auth أو على free tier):
//     1. StockTwits  — bullish/bearish per user, weighted by followers
//     2. Reddit      — WSB / stocks / options / forex / cryptocurrency
//     3. Polymarket  — Gamma API (احتمالات أحداث الماكرو)
//     4. Yahoo Recs  — recommendationTrend (consensus محللين)
//     5. Yahoo Insiders — insiderTransactions (شراء/بيع المسؤولين)
//     6. CNN F&G     — مزاج السوق العام للأسهم
//     7. Crypto F&G  — مزاج سوق الكريبتو
// ╚══════════════════════════════════════════════════════════════════════╝

const { Logger, Config, httpJson, httpGet } = require('./core.js');
const { Storage } = require('./storage.js');
const fs = require('fs');
const path = require('path');

// ════════════════════════════════════════════════════════════════════════
//  Lexicon (يضاف للموجود بـ news.js — مختصر هنا)
// ════════════════════════════════════════════════════════════════════════
const POS_WORDS = new Set([
  'buy','long','bull','bullish','calls','moon','rocket','tendies','gain','profit','win','breakout',
  'rally','surge','jump','soar','beat','beats','strong','growth','upgrade','outperform','overweight',
  'bull run','to the moon','printing','squeeze','green','rip','pump','breakthrough','record','highs'
]);
const NEG_WORDS = new Set([
  'sell','short','bear','bearish','puts','crash','dump','loss','losses','drop','plunge','fall',
  'down','red','tank','rug','rugpull','bag','bagholder','miss','missed','weak','downgrade',
  'underperform','underweight','recession','bubble','correction','collapse','panic','fear'
]);

function quickSentiment(text) {
  if (!text) return 0;
  const lower = text.toLowerCase().replace(/[^a-z\s]/g, ' ');
  const words = lower.split(/\s+/);
  let pos = 0, neg = 0;
  for (let i = 0; i < words.length; i++) {
    if (POS_WORDS.has(words[i])) pos++;
    if (NEG_WORDS.has(words[i])) neg++;
  }
  if (pos === 0 && neg === 0) return 0;
  return (pos - neg) / Math.max(pos + neg, 1);
}

// ════════════════════════════════════════════════════════════════════════
//  Source 1: StockTwits
//  مجاني تماماً، بدون auth. يرد بآخر 30 رسالة + tag (Bullish/Bearish)
// ════════════════════════════════════════════════════════════════════════
async function fetchStockTwits(symbol) {
  // StockTwits بيستخدم symbols بدون suffix (AAPL مش AAPL.US)
  // لـ forex زي EURUSD=X بنحوّلها لـ EURUSD
  const stwSym = symbol.replace(/=X$/, '').replace(/[-^]/g, '').replace(/\.\w+$/, '');
  const url = `https://api.stocktwits.com/api/2/streams/symbol/${stwSym}.json`;

  try {
    const data = await httpJson(url, { timeout: 10000, retries: 1 });
    if (!data || !Array.isArray(data.messages)) return null;

    let bullW = 0, bearW = 0, totalFollowers = 0, posts = 0, bullCount = 0, bearCount = 0;
    const samples = [];

    for (const m of data.messages) {
      const followers = (m.user && m.user.followers) || 1;
      const sentiment = m.entities && m.entities.sentiment && m.entities.sentiment.basic;
      posts++;
      totalFollowers += followers;

      if (sentiment === 'Bullish')      { bullW += followers; bullCount++; }
      else if (sentiment === 'Bearish') { bearW += followers; bearCount++; }

      if (samples.length < 3) {
        samples.push({
          body: (m.body || '').slice(0, 140),
          sentiment: sentiment || 'neutral',
          user: m.user && m.user.username,
          followers
        });
      }
    }

    const totalLabeled = bullW + bearW;
    let score = 0;
    if (totalLabeled > 0) {
      score = (bullW - bearW) / totalLabeled;
    }

    return {
      source: 'stocktwits',
      score,                 // -1..+1
      strength: totalLabeled > 0 ? Math.min(1, totalLabeled / 5000) : 0,
      bullishCount: bullCount,
      bearishCount: bearCount,
      totalPosts: posts,
      totalFollowers,
      samples,
      fetchedAt: Date.now()
    };
  } catch (e) {
    Logger.debug('StockTwits fetch failed', { symbol, error: e.message });
    return null;
  }
}

// ════════════════════════════════════════════════════════════════════════
//  Source 2: Reddit (multi-subreddit)
//  /r/wallstreetbets, /r/stocks, /r/options, /r/forex, /r/cryptocurrency
//  بنستخدم public JSON endpoint بدون auth
// ════════════════════════════════════════════════════════════════════════
const SUBREDDITS_BY_TYPE = {
  forex      : ['Forex'],
  stocks     : ['wallstreetbets', 'stocks', 'options', 'investing'],
  commodities: ['Commodities'],
  crypto     : ['cryptocurrency', 'CryptoMarkets'],
  indices    : ['stocks', 'investing']
};

// Cache: نجلب hot posts من كل subreddit ساعة، نحلل كل مرة
let _redditCache = { posts: {}, fetchedAt: 0 };

async function fetchRedditPosts(subreddit, limit = 50) {
  const url = `https://www.reddit.com/r/${subreddit}/hot.json?limit=${limit}`;
  try {
    const data = await httpJson(url, {
      timeout: 12000,
      retries: 1,
      headers: { 'User-Agent': 'MarketIntelBot/4.0 (research)' }
    });
    if (!data || !data.data || !Array.isArray(data.data.children)) return [];
    return data.data.children.map(c => ({
      title: c.data.title || '',
      selftext: (c.data.selftext || '').slice(0, 800),
      score: c.data.score || 0,
      ups: c.data.ups || 0,
      comments: c.data.num_comments || 0,
      created: c.data.created_utc * 1000,
      flair: c.data.link_flair_text || '',
      permalink: c.data.permalink ? 'https://reddit.com' + c.data.permalink : null
    }));
  } catch (e) {
    Logger.debug('Reddit fetch failed', { subreddit, error: e.message });
    return [];
  }
}

async function refreshRedditCache(symbolTypes) {
  const subsToFetch = new Set();
  for (const t of symbolTypes) {
    const subs = SUBREDDITS_BY_TYPE[t] || [];
    for (const s of subs) subsToFetch.add(s);
  }

  const all = {};
  for (const sub of subsToFetch) {
    all[sub] = await fetchRedditPosts(sub, 60);
  }
  _redditCache = { posts: all, fetchedAt: Date.now() };
  Logger.info('Reddit cache refreshed', {
    subs: Array.from(subsToFetch),
    totalPosts: Object.values(all).reduce((s, a) => s + a.length, 0)
  });
}

function tickerVariants(symbol) {
  // EURUSD=X → EURUSD, EUR/USD, EUR USD
  // BTC-USD → BTC, Bitcoin
  // AAPL → AAPL, $AAPL
  const out = new Set();
  const base = symbol.replace(/=X$/, '').replace(/-USD$/, '').replace(/\.\w+$/, '').replace(/[-^]/g, '');
  out.add(base.toUpperCase());
  if (symbol.endsWith('=X') && base.length === 6) {
    // forex: EURUSD → EUR/USD
    out.add(base.slice(0, 3) + '/' + base.slice(3));
    out.add(base.slice(0, 3) + ' ' + base.slice(3));
  }
  // crypto common names
  const crypto = { 'BTC': ['bitcoin'], 'ETH': ['ethereum'] };
  if (crypto[base]) crypto[base].forEach(n => out.add(n.toLowerCase()));
  return Array.from(out);
}

function getRedditScore(symbol, type) {
  const subs = SUBREDDITS_BY_TYPE[type] || [];
  if (!subs.length) return null;

  const variants = tickerVariants(symbol);
  const upperVariants = variants.map(v => v.toUpperCase());

  let mentions = 0;
  let weightedSentiment = 0;
  let totalWeight = 0;
  const samples = [];
  let totalScore = 0;

  for (const sub of subs) {
    const posts = _redditCache.posts[sub] || [];
    for (const p of posts) {
      const text = (p.title + ' ' + p.selftext).toUpperCase();
      // البحث عن variant كامل (word boundary)
      let matched = null;
      for (let i = 0; i < upperVariants.length; i++) {
        const v = upperVariants[i];
        // word boundary match: $TICKER, ' TICKER ', start/end
        const re = new RegExp('(^|\\W)\\$?' + v.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\$&') + '(\\W|$)');
        if (re.test(text)) { matched = v; break; }
      }
      if (!matched) continue;

      mentions++;
      const weight = Math.max(1, Math.log(Math.max(p.score, 1) + 1));
      const sent = quickSentiment(p.title + ' ' + p.selftext.slice(0, 300));
      weightedSentiment += sent * weight;
      totalWeight += weight;
      totalScore += p.score;

      if (samples.length < 3) {
        samples.push({
          subreddit: sub,
          title: p.title.slice(0, 140),
          score: p.score,
          comments: p.comments,
          permalink: p.permalink,
          sentiment: sent
        });
      }
    }
  }

  if (mentions === 0) return null;
  const score = totalWeight > 0 ? weightedSentiment / totalWeight : 0;
  return {
    source: 'reddit',
    score,
    strength: Math.min(1, mentions / 10),
    mentions,
    totalRedditScore: totalScore,
    samples,
    fetchedAt: _redditCache.fetchedAt
  };
}

// ════════════════════════════════════════════════════════════════════════
//  Source 3: Polymarket Gamma API
//  مجاني تماماً بدون auth. بنجيب أكبر markets نشطة، نحلل عناوينها لو
//  ليها علاقة بأسواقنا (Fed rate cuts, recession, BTC price...)
// ════════════════════════════════════════════════════════════════════════
let _polymarketCache = { events: [], fetchedAt: 0 };

async function fetchPolymarketEvents() {
  const url = 'https://gamma-api.polymarket.com/events?limit=40&active=true&closed=false&order=volume24hr&ascending=false';
  try {
    const data = await httpJson(url, { timeout: 12000, retries: 1 });
    if (!Array.isArray(data)) return [];
    return data.map(e => ({
      id: e.id,
      slug: e.slug,
      title: e.title || e.question,
      description: (e.description || '').slice(0, 500),
      volume: parseFloat(e.volume || 0),
      volume24hr: parseFloat(e.volume24hr || 0),
      liquidity: parseFloat(e.liquidity || 0),
      endDate: e.endDate,
      tags: (e.tags || []).map(t => (t.label || t.slug || '').toLowerCase()),
      markets: (e.markets || []).slice(0, 5).map(m => ({
        question: m.question,
        outcomePrices: m.outcomePrices,  // string of JSON array
        outcomes: m.outcomes
      }))
    }));
  } catch (e) {
    Logger.warn('Polymarket fetch failed', { error: e.message });
    return [];
  }
}

async function refreshPolymarketCache() {
  const events = await fetchPolymarketEvents();
  _polymarketCache = { events, fetchedAt: Date.now() };
  Logger.info('Polymarket cache refreshed', { events: events.length });
}

// macro-relevant tags / keywords
const POLY_KEYWORDS = {
  'fed-rate-hike'  : ['rate hike', 'rate increase', 'fed hike'],
  'fed-rate-cut'   : ['rate cut', 'rate decrease', 'fed cut'],
  'recession'      : ['recession', 'economic downturn'],
  'btc-100k'       : ['bitcoin reach', 'btc reach', 'bitcoin hit'],
  'btc-price'      : ['bitcoin price', 'btc price'],
  'eth-price'      : ['ethereum price', 'eth price'],
  'us-election'    : ['us election', 'presidential election'],
  'sp500-record'   : ['s&p 500', 'sp500'],
  'crash'          : ['market crash', 'stock crash']
};

// for a symbol, find related Polymarket events (heuristic)
function getPolymarketScore(symbol, type) {
  if (!_polymarketCache.events.length) return null;

  const events = _polymarketCache.events;
  const matched = [];

  // crypto: تأثر بأحداث Bitcoin / Ethereum / Crypto
  if (type === 'crypto') {
    for (const e of events) {
      const t = (e.title + ' ' + e.description).toLowerCase();
      const tags = e.tags.join(' ');
      if (/bitcoin|btc|ethereum|eth|crypto/.test(t) || /crypto|bitcoin/.test(tags)) {
        matched.push(e);
      }
    }
  }
  // stocks/indices: تأثر بـ Fed، recession، election
  else if (type === 'stocks' || type === 'indices') {
    for (const e of events) {
      const t = (e.title + ' ' + e.description).toLowerCase();
      if (/fed|recession|inflation|election|s&p|stocks|nasdaq|dow|tariff|trump|economy/.test(t)) {
        matched.push(e);
      }
    }
  }
  // commodities: gold, oil
  else if (type === 'commodities') {
    for (const e of events) {
      const t = (e.title + ' ' + e.description).toLowerCase();
      if (/gold|oil|crude|opec|silver|commodities/.test(t)) matched.push(e);
    }
  }
  // forex: dollar / inflation / Fed
  else if (type === 'forex') {
    for (const e of events) {
      const t = (e.title + ' ' + e.description).toLowerCase();
      if (/dollar|fed|inflation|recession|usd|euro|tariff/.test(t)) matched.push(e);
    }
  }

  if (!matched.length) return null;

  // build a coarse "macro_risk" score: high prob of negative events = bearish
  let score = 0, weight = 0;
  const samples = [];
  for (const e of matched.slice(0, 10)) {
    // outcomePrices is typically a stringified array like "[\"0.45\", \"0.55\"]"
    const m0 = e.markets[0];
    if (!m0 || !m0.outcomePrices) continue;
    let prices = m0.outcomePrices;
    if (typeof prices === 'string') {
      try { prices = JSON.parse(prices); } catch (_) { continue; }
    }
    if (!Array.isArray(prices) || !prices.length) continue;
    const yesProb = parseFloat(prices[0]);
    if (isNaN(yesProb)) continue;

    const titleLower = e.title.toLowerCase();
    const isNegativeEvent =
      /recession|crash|hike|inflation surge|war|conflict|tariff/.test(titleLower);
    const isPositiveEvent =
      /rate cut|reach .* high|bull|hit \$?[\d,]+k|all.time high/.test(titleLower);

    let evScore = 0;
    if (isNegativeEvent) evScore = -yesProb;        // higher prob of bad event → more bearish
    else if (isPositiveEvent) evScore = yesProb;    // higher prob of good event → more bullish
    else continue;

    const w = Math.log(Math.max(e.volume24hr, 100));
    score += evScore * w;
    weight += w;

    if (samples.length < 3) {
      samples.push({
        title: e.title.slice(0, 100),
        yesProbability: yesProb,
        volume24hr: e.volume24hr,
        polarity: isNegativeEvent ? 'negative' : 'positive',
        slug: e.slug
      });
    }
  }

  if (weight === 0) return null;
  return {
    source: 'polymarket',
    score: Math.max(-1, Math.min(1, score / weight)),
    strength: Math.min(1, matched.length / 5),
    matchedCount: matched.length,
    samples,
    fetchedAt: _polymarketCache.fetchedAt
  };
}

// ════════════════════════════════════════════════════════════════════════
//  Source 4 + 5: Yahoo Finance (Recommendations + Insiders + Upgrades)
//  unofficial endpoint quoteSummary — مجاني، بدون auth، بس crumb أحياناً.
//  مهم: مش كل modules بترجع لكل symbol (forex/crypto عادةً مفيهاش).
// ════════════════════════════════════════════════════════════════════════
async function fetchYahooQuoteSummary(symbol, modules) {
  const url = `https://query2.finance.yahoo.com/v10/finance/quoteSummary/${encodeURIComponent(symbol)}?modules=${modules.join(',')}`;
  try {
    const data = await httpJson(url, {
      timeout: 12000,
      retries: 1,
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; MarketIntelBot/4.0)',
        'Accept': 'application/json'
      }
    });
    if (!data || !data.quoteSummary || !data.quoteSummary.result || !data.quoteSummary.result[0]) {
      return null;
    }
    return data.quoteSummary.result[0];
  } catch (e) {
    Logger.debug('Yahoo quoteSummary failed', { symbol, error: e.message });
    return null;
  }
}

async function fetchYahooRecsAndInsider(symbol) {
  // متاح بس للأسهم الأمريكية تقريباً
  const result = await fetchYahooQuoteSummary(symbol, [
    'recommendationTrend',
    'upgradeDowngradeHistory',
    'insiderTransactions',
    'netSharePurchaseActivity'
  ]);
  if (!result) return null;

  const out = { source: 'yahoo_recs', score: 0, strength: 0, fetchedAt: Date.now(), details: {} };

  // Recommendation Trend (latest period)
  if (result.recommendationTrend && Array.isArray(result.recommendationTrend.trend) && result.recommendationTrend.trend.length) {
    const latest = result.recommendationTrend.trend[0];
    const sb = latest.strongBuy || 0;
    const b  = latest.buy || 0;
    const h  = latest.hold || 0;
    const s  = latest.sell || 0;
    const ss = latest.strongSell || 0;
    const total = sb + b + h + s + ss;
    if (total > 0) {
      // score = (strongBuy*2 + buy*1 - sell*1 - strongSell*2) / (2*total)
      const recScore = (sb * 2 + b * 1 - s * 1 - ss * 2) / (2 * total);
      out.details.recommendationScore = recScore;
      out.details.recommendation = { strongBuy: sb, buy: b, hold: h, sell: s, strongSell: ss, total };
    }
  }

  // Upgrade/Downgrade history (last 30 days only)
  if (result.upgradeDowngradeHistory && Array.isArray(result.upgradeDowngradeHistory.history)) {
    const cutoff = Date.now() - 30 * 24 * 3600 * 1000;
    let upgrades = 0, downgrades = 0;
    const recent = [];
    for (const h of result.upgradeDowngradeHistory.history.slice(0, 20)) {
      const ts = (h.epochGradeDate || 0) * 1000;
      if (ts < cutoff) continue;
      const action = (h.action || '').toLowerCase();
      if (action === 'up' || action === 'upgrade') upgrades++;
      else if (action === 'down' || action === 'downgrade') downgrades++;
      recent.push({
        firm: h.firm,
        toGrade: h.toGrade,
        fromGrade: h.fromGrade,
        action,
        date: ts ? new Date(ts).toISOString() : null
      });
    }
    out.details.upgrades30d = upgrades;
    out.details.downgrades30d = downgrades;
    out.details.recentChanges = recent.slice(0, 5);
    if (upgrades + downgrades > 0) {
      out.details.upgradeScore = (upgrades - downgrades) / (upgrades + downgrades);
    }
  }

  // Insider transactions (last 90 days net)
  if (result.insiderTransactions && Array.isArray(result.insiderTransactions.transactions)) {
    const cutoff = Date.now() - 90 * 24 * 3600 * 1000;
    let netPurchaseValue = 0, purchaseCount = 0, saleCount = 0;
    for (const t of result.insiderTransactions.transactions) {
      const ts = (t.startDate && t.startDate.raw) ? t.startDate.raw * 1000 : 0;
      if (ts < cutoff) continue;
      const value = (t.value && t.value.raw) || 0;
      const txType = (t.transactionText || '').toLowerCase();
      if (/purchase|buy/.test(txType)) {
        netPurchaseValue += value;
        purchaseCount++;
      } else if (/sale|sell/.test(txType)) {
        netPurchaseValue -= value;
        saleCount++;
      }
    }
    out.details.insiderPurchases90d = purchaseCount;
    out.details.insiderSales90d = saleCount;
    out.details.insiderNetUSD = netPurchaseValue;
    if (purchaseCount + saleCount > 0) {
      // normalize to [-1, +1]: scale by total
      const total = purchaseCount + saleCount;
      out.details.insiderScore = (purchaseCount - saleCount) / total;
    }
  }

  // Combined score (weighted average of the three sub-scores that exist)
  const subScores = [];
  if (out.details.recommendationScore != null) subScores.push({ s: out.details.recommendationScore, w: 1.5 });
  if (out.details.upgradeScore != null)        subScores.push({ s: out.details.upgradeScore,        w: 1.0 });
  if (out.details.insiderScore != null)        subScores.push({ s: out.details.insiderScore,        w: 1.2 });

  if (!subScores.length) return null;
  const wsum = subScores.reduce((a, x) => a + x.w, 0);
  out.score = subScores.reduce((a, x) => a + x.s * x.w, 0) / wsum;
  out.strength = Math.min(1, subScores.length / 3);
  return out;
}

// ════════════════════════════════════════════════════════════════════════
//  Source 6: CNN Fear & Greed (للأسهم)
//  Endpoint غير موثق رسمياً لكن مجاني وبدون auth
// ════════════════════════════════════════════════════════════════════════
let _cnnFGCache = { value: null, fetchedAt: 0 };

async function fetchCNNFearGreed() {
  const url = 'https://production.dataviz.cnn.io/index/fearandgreed/graphdata';
  try {
    const data = await httpJson(url, {
      timeout: 12000,
      retries: 1,
      headers: {
        'User-Agent': 'Mozilla/5.0',
        'Accept': 'application/json',
        'Origin': 'https://www.cnn.com',
        'Referer': 'https://www.cnn.com/'
      }
    });
    if (!data || !data.fear_and_greed) return null;
    const fg = data.fear_and_greed;
    return {
      value: fg.score,
      label: fg.rating,        // "extreme fear" / "fear" / "neutral" / "greed" / "extreme greed"
      previousClose: fg.previous_close,
      previousWeek: fg.previous_1_week,
      previousMonth: fg.previous_1_month,
      previousYear: fg.previous_1_year,
      timestamp: fg.timestamp || Date.now()
    };
  } catch (e) {
    Logger.debug('CNN F&G fetch failed', { error: e.message });
    return null;
  }
}

async function refreshCNNFearGreed() {
  const fg = await fetchCNNFearGreed();
  if (fg) _cnnFGCache = { value: fg, fetchedAt: Date.now() };
  return fg;
}

function getCNNFearGreedAsScore() {
  if (!_cnnFGCache.value) return null;
  const v = _cnnFGCache.value.value;
  // 0..100 → -1..+1 (extreme fear = -1, extreme greed = +1)
  // المهم: ده "contrarian" indicator:
  //   - extreme fear قد يكون فرصة شراء
  //   - extreme greed قد يكون تحذير من ارتفاع زيادة
  // لكن بنستخدمه كـ momentum أولاً (greedy = bullish)
  const score = (v - 50) / 50;
  return {
    source: 'cnn_fg',
    score,
    strength: 1.0,
    raw: v,
    label: _cnnFGCache.value.label,
    fetchedAt: _cnnFGCache.fetchedAt
  };
}

// ════════════════════════════════════════════════════════════════════════
//  Source 7: Crypto Fear & Greed (alternative.me) — للكريبتو فقط
// ════════════════════════════════════════════════════════════════════════
let _cryptoFGCache = { value: null, fetchedAt: 0 };

async function fetchCryptoFearGreed() {
  try {
    const data = await httpJson('https://api.alternative.me/fng/?limit=2', { timeout: 10000, retries: 1 });
    if (!data || !Array.isArray(data.data) || !data.data.length) return null;
    const latest = data.data[0];
    return {
      value: parseInt(latest.value),
      label: latest.value_classification,
      timestamp: parseInt(latest.timestamp) * 1000
    };
  } catch (e) {
    Logger.debug('Crypto F&G fetch failed', { error: e.message });
    return null;
  }
}

async function refreshCryptoFearGreed() {
  const fg = await fetchCryptoFearGreed();
  if (fg) _cryptoFGCache = { value: fg, fetchedAt: Date.now() };
  return fg;
}

function getCryptoFearGreedAsScore() {
  if (!_cryptoFGCache.value) return null;
  const score = (_cryptoFGCache.value.value - 50) / 50;
  return {
    source: 'crypto_fg',
    score,
    strength: 1.0,
    raw: _cryptoFGCache.value.value,
    label: _cryptoFGCache.value.label,
    fetchedAt: _cryptoFGCache.fetchedAt
  };
}

// ════════════════════════════════════════════════════════════════════════
//  CrowdEngine — اللي بـ orchestrate كل المصادر
// ════════════════════════════════════════════════════════════════════════
const CrowdEngine = (() => {

  // Per-symbol cache: { symbol: { sources: {...}, consensusScore, fetchedAt } }
  let _bySymbol = new Map();
  let _cacheFile = null;

  function init() {
    const { DATA_DIR } = require('./core.js');
    _cacheFile = path.join(DATA_DIR, 'crowd.json');
    try {
      if (fs.existsSync(_cacheFile)) {
        const j = JSON.parse(fs.readFileSync(_cacheFile, 'utf8'));
        if (j && typeof j === 'object') {
          for (const [k, v] of Object.entries(j.bySymbol || {})) _bySymbol.set(k, v);
        }
      }
    } catch (e) { /* ignore corrupt cache */ }
  }

  function persist() {
    try {
      const obj = { bySymbol: Object.fromEntries(_bySymbol), savedAt: Date.now() };
      const tmp = _cacheFile + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(obj));
      fs.renameSync(tmp, _cacheFile);
    } catch (e) { Logger.warn('Crowd persist failed', { error: e.message }); }
  }

  function symbolType(symbol) {
    const cfg = Config.get();
    const ex = cfg.exchange.symbols;
    if ((ex.forex || []).includes(symbol))       return 'forex';
    if ((ex.stocks || []).includes(symbol))      return 'stocks';
    if ((ex.commodities || []).includes(symbol)) return 'commodities';
    if ((ex.crypto || []).includes(symbol))      return 'crypto';
    if ((ex.indices || []).includes(symbol))     return 'indices';
    return 'unknown';
  }

  // refresh global sources (Reddit cache + Polymarket + CNN FG + Crypto FG)
  async function refreshGlobal() {
    const cfg = Config.get();
    if (!cfg.crowd || !cfg.crowd.enabled) return;

    const types = new Set();
    for (const t of Object.keys(SUBREDDITS_BY_TYPE)) {
      if ((cfg.exchange.symbols[t] || []).length) types.add(t);
    }

    const tasks = [];
    if (cfg.crowd.sources.reddit)        tasks.push(refreshRedditCache(Array.from(types)));
    if (cfg.crowd.sources.polymarket)    tasks.push(refreshPolymarketCache());
    if (cfg.crowd.sources.cnnFearGreed)  tasks.push(refreshCNNFearGreed());
    if (cfg.crowd.sources.cryptoFearGreed) tasks.push(refreshCryptoFearGreed());

    await Promise.all(tasks.map(p => p.catch(() => null)));
    Logger.info('Crowd global sources refreshed');
  }

  // refresh per-symbol (StockTwits + Yahoo recs)
  async function refreshSymbol(symbol) {
    const cfg = Config.get();
    if (!cfg.crowd || !cfg.crowd.enabled) return null;

    const type = symbolType(symbol);
    const sources = {};

    // 1) StockTwits — works for stocks/forex/crypto/indices
    if (cfg.crowd.sources.stocktwits) {
      const stw = await fetchStockTwits(symbol);
      if (stw) sources.stocktwits = stw;
    }

    // 2) Reddit — uses global cache, just compute symbol score
    if (cfg.crowd.sources.reddit) {
      const r = getRedditScore(symbol, type);
      if (r) sources.reddit = r;
    }

    // 3) Polymarket — same
    if (cfg.crowd.sources.polymarket) {
      const p = getPolymarketScore(symbol, type);
      if (p) sources.polymarket = p;
    }

    // 4) Yahoo recs+insider — only for stocks/indices
    if (cfg.crowd.sources.yahooRecs && (type === 'stocks' || type === 'indices')) {
      const y = await fetchYahooRecsAndInsider(symbol);
      if (y) sources.yahoo_recs = y;
    }

    // 5) CNN F&G — applies to all stocks/indices (global, not per-symbol)
    if (cfg.crowd.sources.cnnFearGreed && (type === 'stocks' || type === 'indices')) {
      const c = getCNNFearGreedAsScore();
      if (c) sources.cnn_fg = c;
    }

    // 6) Crypto F&G — applies to crypto
    if (cfg.crowd.sources.cryptoFearGreed && type === 'crypto') {
      const c = getCryptoFearGreedAsScore();
      if (c) sources.crypto_fg = c;
    }

    // Compute consensus
    const consensus = computeConsensus(sources, cfg.crowd.weights || {});

    const record = {
      symbol,
      type,
      sources,
      consensusScore: consensus.score,
      consensusStrength: consensus.strength,
      sourcesUsed: Object.keys(sources),
      fetchedAt: Date.now()
    };

    _bySymbol.set(symbol, record);
    return record;
  }

  function computeConsensus(sources, weights) {
    if (!Object.keys(sources).length) return { score: 0, strength: 0 };

    const defaultWeights = {
      stocktwits: 1.0,
      reddit: 0.8,
      polymarket: 0.7,
      yahoo_recs: 1.5,
      cnn_fg: 0.6,
      crypto_fg: 0.8
    };

    let weighted = 0, totalW = 0, totalStrength = 0;
    for (const [name, src] of Object.entries(sources)) {
      const w = (weights[name] != null ? weights[name] : defaultWeights[name] || 1.0) * (src.strength || 0.5);
      weighted += src.score * w;
      totalW += w;
      totalStrength += src.strength || 0.5;
    }
    const score = totalW > 0 ? Math.max(-1, Math.min(1, weighted / totalW)) : 0;
    const strength = Math.min(1, totalStrength / 4); // max 4 sources expected
    return { score, strength };
  }

  function get(symbol) { return _bySymbol.get(symbol) || null; }
  function getAll() { return Array.from(_bySymbol.values()); }
  function getCNNFG() { return _cnnFGCache.value; }
  function getCryptoFG() { return _cryptoFGCache.value; }
  function getPolymarketEvents(limit = 10) {
    return _polymarketCache.events.slice(0, limit);
  }

  // Decision logic: how does crowd_score affect a technical signal?
  function adjudicate(technicalAction, technicalConfidence, crowdScore, crowdStrength, cfg) {
    // technicalAction: 'BUY' | 'SELL' | 'WAIT'
    // crowdScore: -1..+1 (positive = bullish crowd)
    // returns: { action, confidence, blocked, reason, modifier }
    const c = cfg.crowd && cfg.crowd.decisionThresholds || {};
    const blockOpposite   = c.blockOnStrongOpposite != null ? c.blockOnStrongOpposite : 0.5;
    const bonusAlign      = c.bonusOnAlignment != null ? c.bonusOnAlignment : 0.4;
    const bonusPct        = c.bonusPct != null ? c.bonusPct : 12;
    const minorAdjustPct  = c.minorAdjustPct != null ? c.minorAdjustPct : 5;
    const minStrength     = c.minStrength != null ? c.minStrength : 0.2;

    if (technicalAction === 'WAIT' || crowdStrength < minStrength) {
      return { action: technicalAction, confidence: technicalConfidence, blocked: false, reason: null, modifier: 0 };
    }

    const bullish = technicalAction === 'BUY' || technicalAction === 'STRONG_BUY';
    const bearish = technicalAction === 'SELL' || technicalAction === 'STRONG_SELL';

    // BLOCK: technical bullish but crowd strongly bearish (or vice-versa)
    if (bullish && crowdScore <= -blockOpposite) {
      return {
        action: 'WAIT',
        confidence: technicalConfidence,
        blocked: true,
        reason: `الأغلبية معارضة (crowd=${crowdScore.toFixed(2)})`,
        modifier: 0
      };
    }
    if (bearish && crowdScore >= blockOpposite) {
      return {
        action: 'WAIT',
        confidence: technicalConfidence,
        blocked: true,
        reason: `الأغلبية معارضة (crowd=${crowdScore.toFixed(2)})`,
        modifier: 0
      };
    }

    // BONUS: aligned
    let modifier = 0;
    let reason = null;
    if (bullish && crowdScore >= bonusAlign) {
      modifier = bonusPct;
      reason = `الأغلبية متفقة (crowd=${crowdScore.toFixed(2)})`;
    } else if (bearish && crowdScore <= -bonusAlign) {
      modifier = bonusPct;
      reason = `الأغلبية متفقة (crowd=${crowdScore.toFixed(2)})`;
    }
    // minor adjust
    else if (bullish && crowdScore > 0) { modifier = minorAdjustPct; reason = 'دعم خفيف من الأغلبية'; }
    else if (bullish && crowdScore < 0) { modifier = -minorAdjustPct; reason = 'تردد من الأغلبية'; }
    else if (bearish && crowdScore < 0) { modifier = minorAdjustPct; reason = 'دعم خفيف من الأغلبية'; }
    else if (bearish && crowdScore > 0) { modifier = -minorAdjustPct; reason = 'تردد من الأغلبية'; }

    const newConf = Math.max(0, Math.min(100, technicalConfidence + modifier));
    return { action: technicalAction, confidence: newConf, blocked: false, reason, modifier };
  }

  return {
    init,
    refreshGlobal,
    refreshSymbol,
    get, getAll,
    getCNNFG, getCryptoFG,
    getPolymarketEvents,
    adjudicate,
    persist,
    // expose for testing
    _internal: { fetchStockTwits, fetchPolymarketEvents, fetchCNNFearGreed, fetchCryptoFearGreed }
  };
})();

module.exports = { CrowdEngine, quickSentiment };
