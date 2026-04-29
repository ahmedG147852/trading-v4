# 📊 Market Intelligence System v4.0

نظام تحليل وتداول ذكي مبني على Node.js — **Paper Trading** بـ 8 استراتيجيات تقنية، **Crowd Wisdom Engine** يجمع آراء المتداولين من 7 مصادر مجانية، تأكيد متعدد الإطارات، وتحليل أخبار اقتصادية فوري.

> **v4.0**: إضافة Crowd Wisdom Engine. البوت دلوقتي بيدخل صفقة فقط لما الـ technical analysis والـ "رأي الأغلبية" متفقين. + توسعة الأصول لكل Dow Jones 30. + 7 مصادر بيانات جديدة.

---

## 🆕 ما الجديد في v4.0

### 👥 Crowd Wisdom Engine — رأي الأغلبية
يجمع آراء المتداولين والمحللين من 7 مصادر مجانية ويحوّلها لـ `consensus_score` بين -1 (سلبي قوي) و +1 (إيجابي قوي):

| المصدر | الوصف | بدون auth |
|---|---|---|
| **StockTwits** | bullish/bearish لكل رسالة، مرجَّحة بعدد متابعي المستخدم | ✅ |
| **Reddit** | WSB, stocks, options, forex, cryptocurrency — يستخرج tickers ويحلل sentiment | ✅ |
| **Polymarket Gamma** | احتمالات أحداث الماكرو (Fed، recession، BTC price...) | ✅ |
| **Yahoo Recs** | consensus المحللين (StrongBuy/Buy/Hold/Sell/StrongSell) | ✅ |
| **Yahoo Insiders** | شراء/بيع المسؤولين خلال 90 يوم | ✅ |
| **Yahoo Upgrades/Downgrades** | تحركات المحللين خلال 30 يوم | ✅ |
| **CNN Fear & Greed** | مزاج السوق العام للأسهم 0–100 | ✅ |
| **Crypto F&G** (alternative.me) | مزاج سوق الكريبتو 0–100 | ✅ |

### 🛑 Block & Bonus على القرار
- **BLOCK**: لو الـ technical يقول BUY والـ crowd_score ≤ -0.5 → الصفقة تُلغى وترجع WAIT
- **BONUS**: لو الاتنين متفقين بقوة (|score| ≥ 0.4) → +12% على الثقة
- **Minor adjust**: ±5% للحالات المتوسطة

### 📊 Dow Jones 30 + توسعة الأصول
كل أسهم الـ Dow كاملة:
```
AAPL, AMGN, AMZN, AXP, BA, CAT, CRM, CSCO, CVX, DIS,
GS, HD, HON, IBM, JNJ, JPM, KO, MCD, MMM, MRK,
MSFT, NKE, NVDA, PG, SHW, TRV, UNH, V, VZ, WMT
```
+ TSLA, GOOGL, META  
+ 4 commodities (GC, SI, CL, NG)  
+ 3 crypto (BTC, ETH, SOL)  
+ 4 indices (^GSPC, ^IXIC, ^DJI, ^RUT)  
+ 7 forex pairs.  
**Total: 51 رمز.**

### 🆕 صفحة /crowd الجديدة
- مؤشرات الخوف والطمع (CNN + Crypto) مع تاريخ.
- جدول مرتب لكل الرموز بـ consensus score.
- أكبر 15 حدث في Polymarket مع احتمال كل حدث.

### 🆕 أوامر Telegram جديدة
- `/crowd SYMBOL` — كل تفاصيل آراء الأغلبية للرمز.
- `/poly` — أكبر أحداث Polymarket مع الاحتمالات.
- `/fg` — مؤشرات الخوف والطمع للأسهم والكريبتو.

---

## ⚡ تحسينات v3 → v4 (مختصرة)

كل تحسينات v3 ما زالت موجودة:
- I/O ~1500× أسرع (per-symbol files + debounced writes)
- Dashboard يبدأ فوراً (`/health` يرد في < 1s)
- SSE بدل polling
- Lightweight Charts (10× أسرع من tv.js)
- News engine (Forex Factory + Yahoo RSS + Finnhub)
- Multi-TF confirmation
- 8 استراتيجيات تقنية

---

## 🚀 التشغيل السريع

### محلياً
```bash
unzip quant_v4.zip
cd v4
cp .env.example .env       # عدّل التوكن
npm install
npm start
```
اللوحة على: `http://localhost:3000`

### على Railway
1. ارفع المشروع على GitHub (تأكد إن `.gitignore` فيه `.env`).
2. New Project → Deploy from GitHub.
3. ضيف Variables:
   - `TELEGRAM_TOKEN`
   - `TELEGRAM_CHAT_ID`
   - `FINNHUB_TOKEN` (اختياري)
   - `MODE=paper`
4. Deploy.

---

## 🤖 أوامر Telegram

```
/help        قائمة الأوامر
/status      حالة كاملة
/positions   الصفقات المفتوحة
/pnl         ملخص الأرباح
/history N   آخر N صفقة
/strategies  أداء كل استراتيجية
/symbols     الأصول المراقبة
/news        آخر الأخبار
/calendar    أحداث اقتصادية قادمة
/sentiment SYMBOL  تحليل مشاعر
/crowd SYMBOL      🆕 رأي الأغلبية الكامل
/poly              🆕 أحداث Polymarket
/fg                🆕 مؤشرات الخوف والطمع
/pause             إيقاف التنبيهات
/resume            استئناف
/reset             إلغاء cooldown
```

---

## 🎯 إدارة المخاطر (لم تتغير من v3)

- 1% risk per trade افتراضياً.
- 3% max daily loss.
- Kill Switch بعد 4 خسائر متتالية.
- Breakeven move عند 1R.
- Trailing stop ATR×2.

---

## 📁 هيكل الملفات v4

```
v4/
├── main.js          ← orchestrator (محدّث لاستدعاء crowd)
├── core.js          ← Logger, Config, HTTP, Indicators
├── storage.js       ← per-symbol cached storage
├── news.js          ← Forex Factory + Yahoo RSS + Finnhub
├── crowd.js         🆕 Crowd Wisdom Engine — 7 مصادر
├── patterns.js      ← Chart patterns + divergence + S/R
├── strategies.js    ← 8 استراتيجيات + DecisionEngine integrates crowd
├── trader.js        ← PaperTrader + Telegram (مع /crowd /poly /fg)
├── dashboard.js     ← Express + SSE + صفحة /crowd
├── config.json      ← Dow 30 + crowd block
├── package.json
├── Procfile         ← Railway/Heroku
└── railway.json
```

---

## ⚠️ تنبيه أمني (مهم!)

في v2.4 كان فيه توكن Telegram **مكشوف** في `config.json`:
```
8585286676:AAGt7wOplZkj14dYGaZtykO8ycJC0A7GxO8
```
لازم تعمل `/revoke` من `@BotFather` فوراً وتنشئ بوت جديد. التوكن الجديد **في `.env` فقط**، مش في الكود.

---

## 📜 الترخيص

استخدام شخصي وتعليمي. **paper trading فقط** — مفيش أوامر حقيقية. لا يوجد ضمان لأي ربح/خسارة.

اقرأ:
- `HOW_IT_WORKS.md` — تفاصيل المعمارية والمصادر
- `DEPLOYMENT.md` — دليل النشر
- `CHANGELOG.md` — كل التغييرات بين الإصدارات
