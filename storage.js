'use strict';

// ╔══════════════════════════════════════════════════════════════════════╗
//   STORAGE v3 — أداء عالي
//
//   كان في v2:
//   • كل candles لكل الأصول في ملف واحد ضخم
//   • قراءة + كتابة الملف الكامل لكل candle جديد
//   • نتيجة: 1500 candle × 13 رمز × 5 دقائق = آلاف عمليات IO
//
//   الحل في v3:
//   • ملف candles لكل رمز مستقل (data/candles/{sym}__{tf}.json)
//   • In-memory cache + debounced atomic flush كل 1.5 ثانية
//   • قراءة من الذاكرة مباشرة (هتشوف speedup x100)
//   • Atomic writes (write-to-tmp ثم rename) لمنع corruption
// ╚══════════════════════════════════════════════════════════════════════╝

const fs   = require('fs');
const path = require('path');
const { Logger, Config, DATA_DIR, weekNumber } = require('./core.js');

const CANDLES_DIR    = path.join(DATA_DIR, 'candles');
const TRADES_FILE    = path.join(DATA_DIR, 'trades.json');
const SIGNALS_FILE   = path.join(DATA_DIR, 'signals.json');
const STATS_FILE     = path.join(DATA_DIR, 'stats.json');
const STRATEGY_PERF  = path.join(DATA_DIR, 'strategy_performance.json');
const NEWS_CACHE     = path.join(DATA_DIR, 'news_cache.json');

if (!fs.existsSync(CANDLES_DIR)) fs.mkdirSync(CANDLES_DIR, { recursive: true });

// ════════════════════════════════════════════════════════════════════════
//  Atomic JSON helpers
// ════════════════════════════════════════════════════════════════════════
function atomicWriteJSON(file, data) {
  try {
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data));
    fs.renameSync(tmp, file);
    return true;
  } catch (e) {
    Logger.error('atomicWriteJSON failed', { file, error: e.message });
    return false;
  }
}

function readJSON(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    Logger.warn('readJSON failed', { file, error: e.message });
    return fallback;
  }
}

function safeFilename(s) {
  return String(s).replace(/[^a-zA-Z0-9._\-=]/g, '_');
}

// ════════════════════════════════════════════════════════════════════════
//  CANDLE STORE — per-symbol files + in-memory cache + debounced flush
// ════════════════════════════════════════════════════════════════════════
const CandleStore = (() => {
  const cache = new Map();        // key -> array of candles
  const dirty = new Set();        // keys pending flush
  let flushTimer = null;

  function pathFor(symbol, tf) {
    return path.join(CANDLES_DIR, safeFilename(symbol + '__' + tf) + '.json');
  }

  function load(symbol, tf) {
    const key = symbol + '__' + tf;
    if (cache.has(key)) return cache.get(key);
    const arr = readJSON(pathFor(symbol, tf), []);
    cache.set(key, arr);
    return arr;
  }

  // batch save: candles array → merge new ones, dedupe by timestamp
  function saveBatch(symbol, tf, candles) {
    if (!candles || !candles.length) return 0;
    const key = symbol + '__' + tf;
    let arr = cache.get(key);
    if (!arr) { arr = readJSON(pathFor(symbol, tf), []); cache.set(key, arr); }

    // build set of existing timestamps for quick dedupe
    const existing = new Set();
    for (let i = 0; i < arr.length; i++) existing.add(arr[i].t);

    let added = 0;
    for (const c of candles) {
      if (!existing.has(c.t)) {
        arr.push(c);
        existing.add(c.t);
        added++;
      } else {
        // update last candle (price changes intra-bar)
        const lastIdx = arr.length - 1;
        if (arr[lastIdx] && arr[lastIdx].t === c.t) arr[lastIdx] = c;
      }
    }

    // sort and trim to max size
    if (added > 0) {
      arr.sort((a, b) => a.t - b.t);
      const max = (Config.get().performance && Config.get().performance.candleCacheSize) || 2000;
      if (arr.length > max) arr.splice(0, arr.length - max);
      dirty.add(key);
      scheduleFlush();
    }
    return added;
  }

  function scheduleFlush() {
    if (flushTimer) return;
    const delay = (Config.get().performance && Config.get().performance.writeFlushIntervalMs) || 1500;
    flushTimer = setTimeout(() => { flushTimer = null; flush(); }, delay);
    if (flushTimer.unref) flushTimer.unref();
  }

  function flush() {
    if (!dirty.size) return;
    const keys = Array.from(dirty);
    dirty.clear();
    for (const key of keys) {
      const arr = cache.get(key);
      if (!arr) continue;
      const [sym, tf] = key.split('__');
      atomicWriteJSON(pathFor(sym, tf), arr);
    }
  }

  function get(symbol, tf) { return load(symbol, tf); }

  function getLast(symbol, tf, n) {
    const arr = load(symbol, tf);
    return arr.slice(-n);
  }

  // graceful shutdown flush
  process.on('beforeExit', flush);
  process.on('SIGINT',  () => { flush(); });
  process.on('SIGTERM', () => { flush(); });

  return { saveBatch, get, getLast, flush, load };
})();

// ════════════════════════════════════════════════════════════════════════
//  GENERIC STORE — for trades/signals/stats with in-memory cache
// ════════════════════════════════════════════════════════════════════════
function makeArrayStore(file, maxLen) {
  let cache = null;
  let dirty = false;
  let flushTimer = null;

  function load() {
    if (cache !== null) return cache;
    cache = readJSON(file, []);
    return cache;
  }

  function flush() {
    if (!dirty || !cache) return;
    dirty = false;
    atomicWriteJSON(file, cache);
  }

  function scheduleFlush() {
    if (flushTimer) return;
    flushTimer = setTimeout(() => { flushTimer = null; flush(); }, 800);
    if (flushTimer.unref) flushTimer.unref();
  }

  function append(item) {
    const arr = load();
    arr.push(item);
    if (maxLen && arr.length > maxLen) arr.splice(0, arr.length - maxLen);
    dirty = true;
    scheduleFlush();
  }

  function update(predicate, modifier) {
    const arr = load();
    let changed = false;
    for (let i = 0; i < arr.length; i++) {
      if (predicate(arr[i])) {
        modifier(arr[i]);
        changed = true;
      }
    }
    if (changed) { dirty = true; scheduleFlush(); }
    return changed;
  }

  function getAll() { return load().slice(); }

  process.on('beforeExit', flush);
  process.on('SIGINT',  flush);
  process.on('SIGTERM', flush);

  return { append, update, getAll, flush, _ref: () => cache };
}

const Trades  = makeArrayStore(TRADES_FILE,  5000);
const Signals = makeArrayStore(SIGNALS_FILE, 2000);

// ════════════════════════════════════════════════════════════════════════
//  STATS — single object, debounced save
// ════════════════════════════════════════════════════════════════════════
const Stats = (() => {
  let cache = null;
  let dirty = false;
  let timer = null;

  function defaults() {
    const cfg = Config.get();
    const acc = cfg.riskManagement.accountSize;
    return {
      startBalance       : acc,
      currentBalance     : acc,
      peakBalance        : acc,
      totalTrades        : 0,
      wins               : 0,
      losses             : 0,
      dailyLoss          : 0,
      weeklyLoss         : 0,
      monthlyLoss        : 0,
      dailyLossDate      : new Date().toDateString(),
      weeklyLossWeek     : weekNumber(new Date()),
      monthlyLossMonth   : new Date().getMonth(),
      consecutiveLosses  : 0,
      cooldownUntil      : 0
    };
  }

  function load() {
    if (cache) return cache;
    cache = readJSON(STATS_FILE, null);
    if (!cache) cache = defaults();
    return cache;
  }

  function save() { if (cache) atomicWriteJSON(STATS_FILE, cache); dirty = false; }
  function markDirty() {
    dirty = true;
    if (timer) return;
    timer = setTimeout(() => { timer = null; save(); }, 500);
    if (timer.unref) timer.unref();
  }
  function get() { return load(); }
  function update(fn) { fn(load()); markDirty(); }

  process.on('beforeExit', () => { if (dirty) save(); });
  process.on('SIGINT',  () => { if (dirty) save(); });
  process.on('SIGTERM', () => { if (dirty) save(); });

  return { get, update, save };
})();

// ════════════════════════════════════════════════════════════════════════
//  STRATEGY PERFORMANCE
// ════════════════════════════════════════════════════════════════════════
const StrategyPerf = (() => {
  let cache = null;
  let dirty = false;
  let timer = null;

  function load() {
    if (cache) return cache;
    cache = readJSON(STRATEGY_PERF, {});
    return cache;
  }
  function save() { if (cache) atomicWriteJSON(STRATEGY_PERF, cache); dirty = false; }
  function markDirty() {
    dirty = true;
    if (timer) return;
    timer = setTimeout(() => { timer = null; save(); }, 800);
    if (timer.unref) timer.unref();
  }
  function get() { return load(); }
  function update(fn) { fn(load()); markDirty(); }

  process.on('beforeExit', () => { if (dirty) save(); });
  process.on('SIGINT',  () => { if (dirty) save(); });
  process.on('SIGTERM', () => { if (dirty) save(); });

  return { get, update, save };
})();

// ════════════════════════════════════════════════════════════════════════
//  NEWS CACHE STORE
// ════════════════════════════════════════════════════════════════════════
const NewsStore = (() => {
  let cache = null;
  let dirty = false;
  let timer = null;

  function load() {
    if (cache) return cache;
    cache = readJSON(NEWS_CACHE, { calendar: [], news: [], lastFetch: 0 });
    return cache;
  }
  function save() { if (cache) atomicWriteJSON(NEWS_CACHE, cache); dirty = false; }
  function set(data) { cache = data; dirty = true; save(); }
  function get() { return load(); }

  process.on('beforeExit', () => { if (dirty) save(); });

  return { get, set, save };
})();

// ════════════════════════════════════════════════════════════════════════
//  BACKWARD-COMPATIBLE EXPORT (v2 Storage API)
// ════════════════════════════════════════════════════════════════════════
const Storage = {
  // Candles
  saveCandle(symbol, tf, candle) { CandleStore.saveBatch(symbol, tf, [candle]); },
  saveCandles(symbol, tf, candles) { return CandleStore.saveBatch(symbol, tf, candles); },
  loadCandles(symbol, tf) { return CandleStore.get(symbol, tf); },
  loadLastCandles(symbol, tf, n) { return CandleStore.getLast(symbol, tf, n); },
  flushCandles() { CandleStore.flush(); },

  // Trades
  saveTrade(t) {
    if (t.status === 'OPEN') {
      Trades.append(t);
    } else {
      // update existing OPEN trade -> CLOSED
      const matched = Trades.update(x => x.id === t.id, x => Object.assign(x, t));
      if (!matched) Trades.append(t);
    }
  },
  loadTrades() { return Trades.getAll(); },

  // Signals
  saveSignal(s) { Signals.append(s); },
  loadSignals() { return Signals.getAll(); },

  // Stats
  loadStats() { return Stats.get(); },
  saveStats(_s) { Stats.save(); },          // signature kept; cache is shared
  updateStats(fn) { Stats.update(fn); },

  // Strategy perf
  loadStrategyPerf() { return StrategyPerf.get(); },
  saveStrategyPerf(_p) { StrategyPerf.save(); },
  updateStrategyPerf(fn) { StrategyPerf.update(fn); },

  // News
  loadNews() { return NewsStore.get(); },
  saveNews(d) { NewsStore.set(d); }
};

module.exports = { Storage, CandleStore, Trades, Signals, Stats, StrategyPerf, NewsStore };
