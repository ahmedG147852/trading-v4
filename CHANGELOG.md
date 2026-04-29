# CHANGELOG

## v4.0.0 — Crowd Wisdom Engine

### 🆕 NEW: Crowd Wisdom Engine (`crowd.js`)
محرك جديد يجمع آراء المتداولين من 7 مصادر مجانية ويحوّلها لـ consensus score:

#### المصادر
1. **StockTwits** (`api.stocktwits.com`) — last 30 messages لكل symbol مع bullish/bearish tags، مرجَّحة بعدد متابعي كل user.
2. **Reddit** (`reddit.com/.json`) — hot posts من 5 subreddits (wallstreetbets, stocks, options, Forex, cryptocurrency)، استخراج tickers بـ regex، sentiment معجمي.
3. **Polymarket Gamma API** (`gamma-api.polymarket.com`) — أكبر أحداث الماكرو النشطة (Fed rate decisions, recession, BTC price targets, etc.) مع احتمالاتها.
4. **Yahoo Finance quoteSummary** (`query2.finance.yahoo.com/v10/finance/quoteSummary`) — modules:
   - `recommendationTrend` — consensus المحللين
   - `upgradeDowngradeHistory` — تحركات آخر 30 يوم
   - `insiderTransactions` — صفقات executives آخر 90 يوم (دولار صافي)
   - `netSharePurchaseActivity` — مجمل insider buying/selling
5. **CNN Fear & Greed** (`production.dataviz.cnn.io`) — مزاج السوق العام للأسهم 0-100.
6. **Crypto F&G** (`api.alternative.me/fng`) — مزاج سوق الكريبتو 0-100.

كل المصادر **مجانية تماماً** بدون auth (Yahoo بيحتاج User-Agent عادي بس).

#### Decision Engine v4
الـ `consolidate()` في `strategies.js` بقى يستدعي `CrowdEngine.adjudicate()`:
- `BLOCK on strong opposite` (افتراضي ≥ 0.5): لو technical=BUY والـ crowd ≤ -0.5 → الصفقة تتحول لـ WAIT.
- `BONUS on alignment` (افتراضي ≥ 0.4): +12% على الثقة.
- `Minor adjust`: ±5% للحالات المتوسطة.
- `Min strength`: لو قوة الـ crowd signal < 0.2، الـ adjudication يتجاهل.

كل الـ thresholds قابلة للتعديل في `config.json` تحت `crowd.decisionThresholds`.

### 📊 Symbols expansion
- **All Dow Jones 30** stocks added (AAPL, AMGN, AMZN, AXP, BA, CAT, CRM, CSCO, CVX, DIS, GS, HD, HON, IBM, JNJ, JPM, KO, MCD, MMM, MRK, MSFT, NKE, NVDA, PG, SHW, TRV, UNH, V, VZ, WMT).
- + TSLA, GOOGL, META (33 stocks total).
- + NG=F (Natural Gas), SOL-USD (Solana), ^RUT (Russell 2000).
- **Total: 51 symbols** (up from 22 in v3).
- `concurrency` raised to 6 to handle the larger universe.

### 🆕 New Telegram commands
- `/crowd SYMBOL` — تفاصيل كاملة لكل مصادر الـ crowd للرمز (StockTwits bull/bear counts، Reddit mentions، Yahoo recommendations، insider net USD، CNN/Crypto F&G).
- `/poly` — أكبر 8 أحداث في Polymarket مع احتمال كل حدث وحجم تداوله.
- `/fg` — مؤشرات الخوف والطمع للأسهم (CNN) والكريبتو (alternative.me) مع تاريخ.

### 🆕 New Dashboard pages
- `/crowd` — صفحة جديدة بـ:
  - Fear & Greed meters للأسهم والكريبتو مع شريط visual.
  - جدول مرتب بكل الرموز حسب |consensus_score|.
  - قائمة أكبر أحداث Polymarket مع شريط احتمال.
- صفحة الرمز `/symbol/:sym` بقت تعرض panel جديد: "👥 رأي الأغلبية" فيه consensus + كل source individually + samples.
- العمود الجديد "👥 الأغلبية" في الجدول الرئيسي.
- العمود الجديد في nav: "👥 الأغلبية".

### 🆕 New API endpoints
- `GET /api/crowd` — list of all symbols with crowd data sorted by |score|.
- `GET /api/crowd/:sym` — detailed crowd data for a symbol (with `?refresh=1` to force fetch).
- `GET /api/polymarket?limit=N` — top events.
- `GET /api/feargreed` — `{stocks, crypto}` objects.

### Persistence
- `data/crowd.json` — الـ consensus scores تُحفظ بين restarts.
- Graceful shutdown يحفظها قبل ما يقفل.

### Configuration
ضيفنا قسم `crowd` في `config.json`:
```json
"crowd": {
  "enabled": true,
  "globalRefreshMin": 30,
  "perSymbolRefreshMin": 60,
  "sources": { "stocktwits": true, "reddit": true, ... },
  "weights": { "stocktwits": 1.0, "yahoo_recs": 1.5, ... },
  "decisionThresholds": {
    "blockOnStrongOpposite": 0.5,
    "bonusOnAlignment": 0.4,
    "bonusPct": 12,
    "minorAdjustPct": 5,
    "minStrength": 0.2
  }
}
```

### Internal changes
- Signal alert في Telegram دلوقتي يحتوي crowd score + sources.
- Saved signal في `data/signals.json` يحتوي `crowdScore` للـ analytics.
- `DecisionEngine.run()` بقى ياخد `ctx.crowd` ويمرره لـ `consolidate()`.
- New file: `data/crowd.json` للـ persistence.

---

## v3.0.0 — Performance overhaul + News engine

### الأداء
- **Storage**: ملف منفصل لكل (رمز، فريم) بدل ملف واحد عملاق. كتابة مؤجَّلة كل 1.5s. **تحسين I/O ~1500×**.
- **Logger**: Stream غير متزامن مع buffer + flush كل ثانية بدل `fs.appendFileSync`.
- **HTTP**: keep-alive + timeout 12s + retry exponential backoff.
- **Math.max/min spread**: استبدلت بحلقات تكرارية في كل المؤشرات والنماذج.
- **Indicators**: حلقة واحدة لكل مؤشر، O(n).

### Railway / Health Check
- الـ web dashboard يبدأ **قبل** أي warmup. الـ `/health` يرد في < 1s.
- runCycle الأولى تشتغل في الخلفية (fire-and-forget).

### Real-time Updates
- **SSE** بدل polling لخمسة endpoints كل 5s.
- Auto-reconnect.
- Response cache بـ TTL.

### News Engine جديد كلياً
- Forex Factory + Yahoo RSS + Finnhub (اختياري).
- Lexicon-based sentiment analysis.
- News blocking ±30/15 دقيقة قبل/بعد الأحداث القوية.

### Multi-TF Confirmation
- جلب candles من فريم أعلى.
- ±8% / ±12% boost أو penalty.

### Lightweight Charts
- TradingView's free Lightweight Charts افتراضياً (10× أسرع).
- tv.js lazy-loaded عند الطلب.

### Telegram موسع
- `/news`, `/calendar`, `/sentiment SYMBOL`.

### Security
- التوكنات في environment variables، مش في `config.json`.
- `.gitignore` صارم.

---

## v2.4 — الإصدار الأصلي
- 7 استراتيجيات تقنية.
- Storage في ملفات JSON ضخمة (مشاكل أداء).
- Telegram bot أساسي.
- Web dashboard مع TradingView widget ثقيل.
- محرك أخبار غير مُفعَّل.
