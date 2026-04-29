# 🧠 كيف يعمل النظام — Market Intelligence System v4.0

دليل تفصيلي للمعمارية، المصادر، والمنطق.

---

## 📐 المعمارية العامة

```
┌─────────────────────────────────────────────────────────────────┐
│                        main.js (Orchestrator)                    │
└─────────────────────────────────────────────────────────────────┘
            │
            ├─→ [1] Config + Risk + PaperTrader + CrowdEngine.init  (instant)
            │
            ├─→ [2] Web Dashboard (instant — /health responds)
            │       └── Express + SSE + Lightweight Charts
            │
            ├─→ [3] Telegram polling (background)
            │
            ├─→ [4] News Engine (every 30 min)
            │       ├── Forex Factory weekly calendar
            │       ├── Yahoo Finance RSS per-symbol
            │       └── Finnhub (optional)
            │
            ├─→ [5] CROWD ENGINE (every 30 min global, 60 min per-symbol)  🆕
            │       ├── StockTwits per-symbol stream
            │       ├── Reddit hot posts (5 subreddits)
            │       ├── Polymarket events (macro)
            │       ├── Yahoo recs/insiders/upgrades
            │       ├── CNN Fear & Greed
            │       └── Crypto F&G
            │
            └─→ [6] Market Cycle (every 5 min)
                    │
                    For each symbol:
                    ├── Fetch primary + confirm TF candles
                    ├── Save candles (debounced)
                    ├── Compute indicators
                    ├── Get higher-TF trend
                    ├── Get sentiment (NewsEngine)
                    ├── Check news block
                    ├── Get crowd score (CrowdEngine) 🆕
                    ├── Run 8 strategies → consolidate
                    │   └── adjudicate against crowd  🆕
                    ├── Update open positions (SL/TP/trailing)
                    └── If signal → Open paper trade + alert
```

---

## 👥 Crowd Engine — التفاصيل الكاملة

### 1. StockTwits
- **Endpoint**: `https://api.stocktwits.com/api/2/streams/symbol/{SYMBOL}.json`
- **Auth**: ❌ غير مطلوب
- **يرد**: آخر 30 رسالة + tag (Bullish/Bearish/None) + معلومات user (followers).
- **الحساب**:
  ```
  bullW  = Σ followers of bullish users
  bearW  = Σ followers of bearish users
  score  = (bullW - bearW) / (bullW + bearW)   ∈ [-1, +1]
  strength = min(1, totalLabeled / 5000)
  ```
- **Symbol mapping**: `EURUSD=X` → `EURUSD`, `BTC-USD` → `BTC`.

### 2. Reddit
- **Endpoint**: `https://www.reddit.com/r/{subreddit}/hot.json?limit=50`
- **Auth**: ❌ غير مطلوب (User-Agent header كافي)
- **Subreddits per type**:
  - `stocks` → wallstreetbets, stocks, options, investing
  - `crypto` → cryptocurrency, CryptoMarkets
  - `forex` → Forex
  - `commodities` → Commodities
- **Cache**: posts بتنحفظ مرة كل 30 دقيقة (global refresh).
- **Per-symbol**:
  ```
  لكل post:
    لو ticker (مثلاً $AAPL) ظاهر بـ word boundary
      sentiment = quickSentiment(title + first 300 chars)
      weight = log(post_score + 1)
      weighted_avg += sentiment × weight
  
  score = weighted_avg / total_weight
  strength = min(1, mentions / 10)
  ```
- **Variants**: ticker variants تتولد تلقائياً (EURUSD → EUR/USD، BTC → bitcoin).

### 3. Polymarket Gamma API
- **Endpoint**: `https://gamma-api.polymarket.com/events?limit=40&active=true&order=volume24hr&ascending=false`
- **Auth**: ❌ غير مطلوب
- **يرد**: أحداث نشطة + markets + outcomes + prices (احتمالات).
- **Macro mapping**:
  - **stocks/indices**: أحداث فيها fed/recession/inflation/election/sp500/nasdaq/dow/tariff/economy
  - **crypto**: أحداث فيها bitcoin/btc/ethereum/eth/crypto
  - **commodities**: أحداث فيها gold/oil/crude/opec/silver
  - **forex**: أحداث فيها dollar/fed/inflation/recession/usd/euro/tariff
- **الحساب لكل event**:
  ```
  yesProb = parseFloat(outcomePrices[0])   # احتمال "Yes"
  
  لو event سلبي (recession, crash, hike, war, tariff):
    evScore = -yesProb   # احتمالية حدث سيئ → bearish
  لو event إيجابي (rate cut, ATH, bull):
    evScore = +yesProb
  
  weight = log(volume24hr)
  consensus = Σ(evScore × weight) / Σ(weight)
  ```

### 4. Yahoo Finance quoteSummary
- **Endpoint**: `https://query2.finance.yahoo.com/v10/finance/quoteSummary/{SYMBOL}?modules=...`
- **Auth**: ❌ غير مطلوب (User-Agent عادي كافي)
- **Modules used**:
  - `recommendationTrend` — latest period: strongBuy/buy/hold/sell/strongSell counts
  - `upgradeDowngradeHistory` — last 30 days: action="up"/"down" + firm + grades
  - `insiderTransactions` — last 90 days: purchase vs sale dollar value
  - `netSharePurchaseActivity` — net insider activity

- **Recommendation score**:
  ```
  recScore = (strongBuy*2 + buy*1 - sell*1 - strongSell*2) / (2 * total)
  ```

- **Upgrade score**:
  ```
  upgScore = (upgrades_30d - downgrades_30d) / (upgrades + downgrades)
  ```

- **Insider score**:
  ```
  insiderScore = (purchase_count - sale_count) / total
  ```

- **Combined**:
  ```
  weighted average of available sub-scores:
    recommendation × 1.5 + upgrade × 1.0 + insider × 1.2
  ```

- **Limited to**: stocks/indices only (forex/crypto عادةً مفيهاش data).

### 5. CNN Fear & Greed
- **Endpoint**: `https://production.dataviz.cnn.io/index/fearandgreed/graphdata`
- **Auth**: ❌ غير مطلوب (Origin header موصى به)
- **يرد**: score 0-100 + label + history (previousClose/Week/Month/Year).
- **Mapping**:
  ```
  score = (value - 50) / 50    # 0..100 → -1..+1
  ```
- **يطبَّق على**: stocks + indices.

### 6. Crypto F&G
- **Endpoint**: `https://api.alternative.me/fng/?limit=2`
- **Auth**: ❌ غير مطلوب (rate limit: 60/min/10min)
- **يطبَّق على**: crypto.

---

## 🎯 Decision Engine — التدفق الكامل

```
1. Run 8 technical strategies → كل واحدة تطلع BUY/SELL/WAIT
2. Consolidate الـ buys vs sells:
   - dominant side لازم يكون عنده minStrategiesAgreement (افتراضي 2)
   - avgConfidence = weighted average

3. Multi-TF (لو متفعل):
   - aligned (uptrend + BUY) → +8%
   - opposed (uptrend + SELL) → -12%

4. Sentiment (من News):
   - aligned → +5%, opposed → -5%

5. CROWD ADJUDICATION (v4):  🆕
   if technical=BUY:
     if crowd ≤ -0.5 → BLOCK (return WAIT, "الأغلبية معارضة")
     if crowd ≥ +0.4 → +12% (متفقين بقوة)
     elif crowd > 0  → +5% (دعم خفيف)
     elif crowd < 0  → -5% (تردد)
   if technical=SELL:
     mirror opposite

6. News block (لو فيه حدث قوي قادم):
   → return WAIT

7. Confidence < minConfidenceScore (افتراضي 60) → WAIT

8. Final action:
   confidence ≥ 80 → STRONG_BUY/SELL
   else            → BUY/SELL
```

### مثال
```
Technical: 3 strategies say BUY, avg confidence 72
Multi-TF: uptrend (aligned)        → 72 + 8 = 80
Sentiment: positive (aligned)      → 80 + 5 = 85
Crowd: consensus = -0.6 (BEARISH crowd)
        → BLOCK! return WAIT despite all bullish signals.
```

ده الـ behavior اللي طلبته: لما الأغلبية معارضة بقوة، البوت ما يدخلش الصفقة حتى لو كل المؤشرات التانية إيجابية.

---

## 🗄️ Persistence

```
data/
├── candles/{SYM}__{TF}.json    ← per-symbol candles
├── trades.json
├── signals.json                 ← مع crowdScore field
├── stats.json
├── strategy_perf.json
├── news.json                    ← news cache
└── crowd.json                   ← 🆕 crowd cache (per-symbol)
```

كل الكتابة atomic (`tmp` + `rename`).

---

## ⚙️ Tuning

### `config.json` → `crowd.decisionThresholds`
```json
{
  "blockOnStrongOpposite": 0.5,    ← أقل سكور crowd يبلوك الإشارة
  "bonusOnAlignment"     : 0.4,    ← أقل سكور يدّي bonus كبير
  "bonusPct"             : 12,     ← مقدار الـ bonus
  "minorAdjustPct"       : 5,      ← ±5% للحالات الخفيفة
  "minStrength"          : 0.2     ← أقل قوة لتطبيق logic
}
```

### `config.json` → `crowd.weights`
كل source ليها وزن في حساب الـ consensus:
```json
{
  "yahoo_recs": 1.5,    ← المحللون عندهم وزن أعلى
  "stocktwits": 1.0,
  "reddit"    : 0.8,
  "polymarket": 0.7,
  "cnn_fg"    : 0.6,    ← global indicator، وزن أقل
  "crypto_fg" : 0.8
}
```

### تعطيل مصدر معين
```json
"sources": {
  "stocktwits": true,
  "reddit": false,    ← مثلاً تعطيل Reddit
  ...
}
```

---

## 🔁 Refresh Schedule

| المصدر | التحديث |
|---|---|
| Reddit cache (global) | كل 30 دقيقة |
| Polymarket events    | كل 30 دقيقة |
| CNN F&G              | كل 30 دقيقة |
| Crypto F&G           | كل 30 دقيقة |
| StockTwits per-symbol| كل 60 دقيقة (بعد كل cycle) |
| Yahoo recs per-symbol| كل 60 دقيقة |
| News (Forex Factory) | كل 30 دقيقة |
| Market candles       | كل 5 دقائق |

---

## 🧪 الاختبار

```bash
node main.js                  # تشغيل عادي
node main.js --warmup-only    # جلب بيانات وكفى
```

اختبار سريع لـ adjudication logic بدون internet:
```bash
node -e "
const { CrowdEngine } = require('./crowd.js');
const { Config } = require('./core.js');
Config.load();
console.log(CrowdEngine.adjudicate('BUY', 70, 0.6, 0.5, Config.get()));
console.log(CrowdEngine.adjudicate('BUY', 70, -0.7, 0.5, Config.get()));
"
```

النتيجة المتوقعة:
```
{ action: 'BUY', confidence: 82, blocked: false, modifier: 12, ... }
{ action: 'WAIT', confidence: 70, blocked: true, ... }
```

---

## 🤝 إضافة مصدر جديد

في `crowd.js`، أضف function `fetchYourSource(symbol)` ترجع:
```javascript
{
  source: 'your_source',
  score: -1..+1,
  strength: 0..1,
  // any extras (samples, counts...)
  fetchedAt: Date.now()
}
```

ثم في `refreshSymbol()` ضِف:
```javascript
if (cfg.crowd.sources.yourSource) {
  const r = await fetchYourSource(symbol);
  if (r) sources.your_source = r;
}
```

وفي `config.json` ضِف:
```json
"sources": { ..., "yourSource": true },
"weights": { ..., "your_source": 1.0 }
```

خلاص. الـ consensus calculation هياخده تلقائياً.

---

## ⚠️ ملاحظات مهمة

1. **Yahoo recs/insiders** متوفرة بس لـ US stocks. للـ forex/crypto، الـ score مش هيتحسب من المصدر ده.
2. **Polymarket** يأثر بشكل ماكرو فقط — غير مناسب لـ stock-specific signals، بس مفيد جداً لقرارات الأسهم العامة والكريبتو.
3. **StockTwits** له rate limits غير معلنة. الـ retries محدودة لتجنب blocking.
4. **Reddit** بيرجّع 403 لو الـ User-Agent default. الـ bot بيستخدم `MarketIntelBot/4.0 (research)`.
5. **CNN F&G**: الـ endpoint غير موثق رسمياً، ممكن يتغير. لو فشل، الـ source يتجاهل بدون crash.
