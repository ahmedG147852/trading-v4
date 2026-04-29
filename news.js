'use strict';

// ╔══════════════════════════════════════════════════════════════════════╗
//   NEWS INTELLIGENCE ENGINE v3.0
//
//   مصادر الأخبار:
//   1. Forex Factory Weekly Calendar (مجاني، JSON)
//      - الأحداث الاقتصادية الكبرى لكل العملات
//      - Impact: high/medium/low
//      - Forecast / Actual / Previous
//
//   2. Yahoo Finance News RSS (مجاني، RSS)
//      - أخبار خاصة بكل رمز
//      - Headlines + summaries
//
//   3. Finnhub General/Forex/Crypto News (اختياري - مفتاح مجاني 60 req/min)
//      - News feed عام
//
//   تحليل المشاعر:
//   • Lexicon-based sentiment (إيجابي / سلبي / محايد)
//   • قوي / ضعيف بناءً على keyword matches
//   • تأثير الخبر على القرار (block / boost / penalize)
// ╚══════════════════════════════════════════════════════════════════════╝

const { Logger, Config, httpGet, httpJson } = require('./core.js');
const { Storage } = require('./storage.js');

// ════════════════════════════════════════════════════════════════════════
//  SENTIMENT LEXICON — كلمات إيجابية وسلبية للسوق
// ════════════════════════════════════════════════════════════════════════
const POSITIVE_WORDS = new Set([
  'rally','surge','soar','gain','gains','jump','jumps','rise','rises','rising','higher','beat','beats','strong','stronger','strength',
  'bullish','bull','optimistic','optimism','upbeat','positive','growth','grow','expand','expanding','expansion','boom','outperform','rebound','recovery','record','high','record-high','breakout','momentum',
  'profit','profits','earnings beat','exceed','exceeded','exceeds','upgrade','upgraded','outlook raised','raised guidance','better-than-expected'
]);
const NEGATIVE_WORDS = new Set([
  'plunge','plunges','crash','crashes','tumble','tumbles','fall','falls','falling','drop','drops','dropping','lower','miss','misses','weak','weaker','weakness',
  'bearish','bear','pessimistic','pessimism','negative','contract','contraction','recession','slowdown','underperform','decline','declines','declining','sink','sinks','sinking','retreat','dip','low','record-low',
  'loss','losses','earnings miss','downgrade','downgraded','outlook cut','lowered guidance','worse-than-expected','warning','default','bankruptcy','crisis','panic','sell-off','selloff','selloff',
  'inflation','rate hike','tightening','hawkish','sanction','sanctions','tariff','war','conflict','attack'
]);
const HIGH_IMPACT_WORDS = [
  'fomc','federal reserve','fed chair','rate decision','interest rate','rate hike','rate cut',
  'nfp','non-farm','non farm payrolls','unemployment',
  'cpi','inflation','pce','ppi',
  'ecb','bank of england','boe','bank of japan','boj','snb','boc','rba','rbnz',
  'gdp','retail sales','manufacturing pmi','services pmi','ism',
  'opec','crude oil inventories','eia',
  'tariff','sanction','war','election'
];

function analyzeSentiment(text) {
  if (!text) return { score: 0, label: 'neutral', strength: 'weak' };
  const lower = String(text).toLowerCase();
  // tokenize on word boundaries
  const words = lower.split(/[^a-z0-9-]+/).filter(Boolean);
  let pos = 0, neg = 0;
  for (const w of words) {
    if (POSITIVE_WORDS.has(w)) pos++;
    if (NEGATIVE_WORDS.has(w)) neg++;
  }
  // multi-word phrase check
  for (const w of HIGH_IMPACT_WORDS) {
    if (w.includes(' ') && lower.includes(w)) {
      // boost — high impact terms
      if (POSITIVE_WORDS.has(w.split(' ')[0])) pos += 1;
      if (NEGATIVE_WORDS.has(w.split(' ')[0])) neg += 1;
    }
  }
  const total = pos + neg;
  let score = 0, label = 'neutral', strength = 'weak';
  if (total > 0) {
    score = (pos - neg) / total;
    if (score > 0.2) label = 'positive';
    else if (score < -0.2) label = 'negative';
    if (total >= 4) strength = 'strong';
    else if (total >= 2) strength = 'medium';
  }
  return { score: +score.toFixed(2), label, strength, posCount: pos, negCount: neg };
}

function isHighImpactText(text) {
  if (!text) return false;
  const lower = String(text).toLowerCase();
  for (const w of HIGH_IMPACT_WORDS) if (lower.includes(w)) return true;
  return false;
}

// ════════════════════════════════════════════════════════════════════════
//  FOREX FACTORY — Weekly economic calendar
// ════════════════════════════════════════════════════════════════════════
const FOREX_FACTORY_URL = 'https://nfs.faireconomy.media/ff_calendar_thisweek.json';

async function fetchForexFactoryCalendar() {
  try {
    const data = await httpJson(FOREX_FACTORY_URL, { timeout: 15000, retries: 2 });
    if (!Array.isArray(data)) return [];
    return data.map(e => ({
      title: e.title || '',
      country: e.country || '',
      date: e.date,                     // ISO timestamp
      impact: (e.impact || 'Low').toLowerCase(),  // high/medium/low/holiday
      forecast: e.forecast || '',
      previous: e.previous || '',
      timestamp: new Date(e.date).getTime()
    })).filter(e => !isNaN(e.timestamp));
  } catch (e) {
    Logger.warn('ForexFactory fetch failed', { error: e.message });
    return [];
  }
}

// ════════════════════════════════════════════════════════════════════════
//  YAHOO FINANCE — News for a specific symbol (RSS)
// ════════════════════════════════════════════════════════════════════════
async function fetchYahooNews(symbol) {
  const url = `https://feeds.finance.yahoo.com/rss/2.0/headline?s=${encodeURIComponent(symbol)}&region=US&lang=en-US`;
  try {
    const xml = await httpGet(url, { timeout: 10000, headers: { 'Accept': 'text/xml,*/*' } });
    return parseRSS(xml).map(item => ({
      symbol,
      title: item.title,
      summary: item.description,
      link: item.link,
      pubDate: item.pubDate,
      timestamp: item.pubDate ? new Date(item.pubDate).getTime() : Date.now(),
      source: 'yahoo'
    }));
  } catch (e) {
    Logger.debug('Yahoo news failed', { symbol, error: e.message });
    return [];
  }
}

function parseRSS(xml) {
  if (!xml || typeof xml !== 'string') return [];
  const items = [];
  // simple regex parser - good enough for RSS
  const itemRegex = /<item[^>]*>([\s\S]*?)<\/item>/gi;
  const tagText = (block, tag) => {
    const re = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i');
    const m = block.match(re);
    if (!m) return '';
    let v = m[1];
    // strip CDATA
    v = v.replace(/<!\[CDATA\[/g, '').replace(/\]\]>/g, '');
    // strip HTML
    v = v.replace(/<[^>]*>/g, '').trim();
    // decode common HTML entities
    v = v.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
    return v;
  };
  let m;
  while ((m = itemRegex.exec(xml))) {
    const block = m[1];
    items.push({
      title: tagText(block, 'title'),
      description: tagText(block, 'description'),
      link: tagText(block, 'link'),
      pubDate: tagText(block, 'pubDate')
    });
    if (items.length >= 30) break;
  }
  return items;
}

// ════════════════════════════════════════════════════════════════════════
//  FINNHUB — optional (free tier 60 req/min)
// ════════════════════════════════════════════════════════════════════════
async function fetchFinnhubNews(category, apiKey) {
  if (!apiKey) return [];
  const url = `https://finnhub.io/api/v1/news?category=${encodeURIComponent(category)}&token=${apiKey}`;
  try {
    const data = await httpJson(url, { timeout: 10000, retries: 1 });
    if (!Array.isArray(data)) return [];
    return data.slice(0, 30).map(n => ({
      title: n.headline || '',
      summary: n.summary || '',
      link: n.url || '',
      pubDate: n.datetime ? new Date(n.datetime * 1000).toISOString() : '',
      timestamp: n.datetime ? n.datetime * 1000 : Date.now(),
      category: n.category || category,
      source: 'finnhub'
    }));
  } catch (e) {
    Logger.debug('Finnhub news failed', { error: e.message });
    return [];
  }
}

async function fetchFinnhubCalendar(apiKey) {
  if (!apiKey) return [];
  const today = new Date();
  const week  = new Date(today.getTime() + 7 * 86400000);
  const fmt = d => d.toISOString().slice(0, 10);
  const url = `https://finnhub.io/api/v1/calendar/economic?from=${fmt(today)}&to=${fmt(week)}&token=${apiKey}`;
  try {
    const data = await httpJson(url, { timeout: 10000, retries: 1 });
    const items = (data && data.economicCalendar) || [];
    return items.map(e => ({
      title: e.event || '',
      country: e.country || '',
      date: e.time,
      impact: (e.impact || 'low').toLowerCase(),
      forecast: e.estimate || '',
      previous: e.prev || '',
      actual: e.actual || '',
      timestamp: e.time ? new Date(e.time).getTime() : 0
    })).filter(e => e.timestamp);
  } catch (e) {
    Logger.debug('Finnhub calendar failed', { error: e.message });
    return [];
  }
}

// ════════════════════════════════════════════════════════════════════════
//  NEWS ENGINE — orchestration + decision support
// ════════════════════════════════════════════════════════════════════════
const NewsEngine = (() => {
  let lastFetch = 0;
  let calendar = [];
  let news     = [];
  let perSymbolNews = {};   // symbol -> [news items]

  async function refresh(force = false) {
    const cfg = Config.get().news;
    if (!cfg || !cfg.enabled) return;

    const interval = (cfg.refreshIntervalMin || 30) * 60 * 1000;
    if (!force && Date.now() - lastFetch < interval && calendar.length) return;

    Logger.info('News refresh starting');
    const tasks = [];

    // Forex Factory calendar
    if (cfg.sources.forexFactory && cfg.sources.forexFactory.enabled) {
      tasks.push(fetchForexFactoryCalendar().then(arr => ({ kind: 'ff_cal', arr })));
    }

    // Finnhub calendar + general news
    const fhKey = cfg.sources.finnhub && cfg.sources.finnhub.enabled && cfg.sources.finnhub.apiKey;
    if (fhKey) {
      tasks.push(fetchFinnhubCalendar(fhKey).then(arr => ({ kind: 'fh_cal', arr })));
      tasks.push(fetchFinnhubNews('general', fhKey).then(arr => ({ kind: 'fh_general', arr })));
      tasks.push(fetchFinnhubNews('forex',   fhKey).then(arr => ({ kind: 'fh_forex',   arr })));
    }

    // Yahoo news for top symbols (sample 5 max to avoid rate limits)
    if (cfg.sources.yahoo && cfg.sources.yahoo.enabled) {
      const ex = Config.get().exchange.symbols;
      const all = [...(ex.forex||[]), ...(ex.stocks||[]), ...(ex.commodities||[]), ...(ex.crypto||[])];
      const sample = all.slice(0, 8); // 8 symbols
      for (const s of sample) {
        tasks.push(fetchYahooNews(s).then(arr => ({ kind: 'yahoo_'+s, sym: s, arr })));
      }
    }

    const results = await Promise.allSettled(tasks);
    const calMerged = [];
    const newsMerged = [];
    const perSym = {};

    for (const r of results) {
      if (r.status !== 'fulfilled') continue;
      const v = r.value;
      if (!v) continue;
      if (v.kind === 'ff_cal' || v.kind === 'fh_cal') calMerged.push(...v.arr);
      else if (v.kind && v.kind.startsWith('yahoo_')) {
        if (!perSym[v.sym]) perSym[v.sym] = [];
        for (const n of v.arr) {
          n.sentiment = analyzeSentiment((n.title || '') + ' ' + (n.summary || ''));
          n.highImpact = isHighImpactText(n.title);
          perSym[v.sym].push(n);
          newsMerged.push(n);
        }
      } else if (v.kind && v.kind.startsWith('fh_')) {
        for (const n of v.arr) {
          n.sentiment = analyzeSentiment((n.title || '') + ' ' + (n.summary || ''));
          n.highImpact = isHighImpactText(n.title);
          newsMerged.push(n);
        }
      }
    }

    // dedupe calendar by (title|country|timestamp)
    const seen = new Set();
    calendar = calMerged.filter(e => {
      const k = (e.title || '') + '|' + (e.country || '') + '|' + e.timestamp;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    }).sort((a, b) => a.timestamp - b.timestamp);

    // dedupe news by title
    const seenN = new Set();
    news = newsMerged.filter(n => {
      const k = (n.title || '').slice(0, 120);
      if (seenN.has(k)) return false;
      seenN.add(k);
      return true;
    }).sort((a, b) => b.timestamp - a.timestamp);

    perSymbolNews = perSym;
    lastFetch = Date.now();

    // persist
    Storage.saveNews({
      calendar, news, perSymbolNews,
      lastFetch
    });

    Logger.info('News refresh done', {
      calendar: calendar.length, news: news.length, symbols: Object.keys(perSym).length
    });
  }

  function load() {
    const cached = Storage.loadNews();
    if (cached && cached.calendar) {
      calendar = cached.calendar || [];
      news     = cached.news || [];
      perSymbolNews = cached.perSymbolNews || {};
      lastFetch = cached.lastFetch || 0;
    }
  }

  // ────────────────────────────────────────────────────────────────────
  //  DECISION SUPPORT
  // ────────────────────────────────────────────────────────────────────

  // Find currencies affected by a symbol (e.g., EURUSD=X -> ['EUR','USD'])
  function currenciesForSymbol(symbol) {
    const cfg = Config.get().news;
    const out = new Set();
    for (const [cur, syms] of Object.entries(cfg.currencyMap || {})) {
      if (cur === 'ALL') continue;
      if (syms.includes(symbol)) out.add(cur);
    }
    // EURUSD=X heuristic
    const m = String(symbol).match(/^([A-Z]{3})([A-Z]{3})=X$/);
    if (m) { out.add(m[1]); out.add(m[2]); }
    return [...out];
  }

  // Block trading near high-impact event for affected currency
  function isBlockedByNews(symbol) {
    const cfg = Config.get().decisionEngine;
    if (!cfg.useNewsAware) return { blocked: false };

    const currencies = currenciesForSymbol(symbol);
    const beforeMs = (cfg.newsBlockBeforeMin || 30) * 60 * 1000;
    const afterMs  = (cfg.newsBlockAfterMin  || 15) * 60 * 1000;
    const now = Date.now();

    for (const e of calendar) {
      if (cfg.newsHighImpactOnly && e.impact !== 'high') continue;
      if (currencies.length && !currencies.includes(e.country)) continue;
      const dt = e.timestamp;
      if (dt > now - afterMs && dt < now + beforeMs) {
        return {
          blocked: true,
          reason: `حدث اقتصادي قوي قريب: ${e.title} (${e.country}) في ${new Date(dt).toLocaleString('ar-EG')}`,
          event: e
        };
      }
    }
    return { blocked: false };
  }

  // Sentiment bias for a symbol — averaged from recent news
  function sentimentBias(symbol) {
    const items = perSymbolNews[symbol] || [];
    const recent = items.filter(n => Date.now() - n.timestamp < 24 * 60 * 60 * 1000); // last 24h
    if (!recent.length) return { score: 0, label: 'neutral', count: 0 };
    let sum = 0;
    for (const n of recent) sum += (n.sentiment && n.sentiment.score) || 0;
    const score = sum / recent.length;
    return {
      score: +score.toFixed(2),
      label: score > 0.15 ? 'positive' : score < -0.15 ? 'negative' : 'neutral',
      count: recent.length
    };
  }

  function upcomingHighImpact(hours = 24) {
    const now = Date.now();
    const cutoff = now + hours * 3600 * 1000;
    return calendar.filter(e => e.impact === 'high' && e.timestamp > now && e.timestamp < cutoff);
  }

  function recentNewsFor(symbol, limit = 5) {
    return (perSymbolNews[symbol] || []).slice(0, limit);
  }

  function generalNews(limit = 20) {
    return news.slice(0, limit);
  }

  function getCalendar() { return calendar; }
  function getLastFetch() { return lastFetch; }

  return {
    refresh, load,
    isBlockedByNews, sentimentBias,
    upcomingHighImpact, recentNewsFor, generalNews,
    getCalendar, getLastFetch,
    analyzeSentiment, currenciesForSymbol
  };
})();

module.exports = { NewsEngine, analyzeSentiment, isHighImpactText };
