# 🚀 دليل النشر — Market Intelligence System v4.0

## ⚠️ خطوة أمنية قبل أي حاجة

لو كنت دفعت v2.4 على GitHub، التوكن `8585286676:AAGt7wOplZkj14dYGaZtykO8ycJC0A7GxO8` كان **مكشوف** في `config.json`. لازم:

1. روح لـ `@BotFather` في تيليجرام.
2. ابعت `/revoke` واختر البوت.
3. أنشئ بوت جديد بـ `/newbot` واحفظ التوكن في مكان آمن.
4. لو الريبو القديم على GitHub، احذف الـ commits اللي فيها التوكن:
   ```bash
   pip install git-filter-repo
   git filter-repo --replace-text <(echo '8585286676:AAGt7wOplZkj14dYGaZtykO8ycJC0A7GxO8==>REMOVED')
   git push --force
   ```
   أو الأسهل: امسح الريبو القديم من GitHub وارفع v3 من جديد.

---

## 🚂 Railway (الأسرع والأسهل)

### خطوة 1 — رفع الكود
```bash
cd /path/to/v3
git init
git add .
git commit -m "v4.0 initial"
# تأكد إن .gitignore فيه .env قبل الـ push
git remote add origin https://github.com/USER/REPO.git
git push -u origin main
```

### خطوة 2 — اربط Railway
1. روح [railway.app](https://railway.app) → New Project → Deploy from GitHub repo.
2. اختر الريبو.
3. Railway هيقرأ `railway.json` و `Procfile` تلقائيًا و يعمل deploy.

### خطوة 3 — متغيرات البيئة
في Project Settings → Variables، ضيف:

| Variable | القيمة |
|---|---|
| `TELEGRAM_TOKEN` | التوكن الجديد من BotFather |
| `TELEGRAM_CHAT_ID` | الـ chat_id بتاعك (من @userinfobot) |
| `MODE` | `paper` |
| `LOG_LEVEL` | `info` |
| `ACCOUNT_SIZE` | `10000` |
| `FINNHUB_TOKEN` | اختياري — سجل من finnhub.io |

> **مش لازم تحط `PORT`** — Railway بيحطه أوتوماتيك.

### خطوة 4 — نطاق
في Settings → Networking → Generate Domain للحصول على رابط للـ dashboard.

### خطوة 5 — التحقق
- افتح `https://YOUR-DOMAIN.up.railway.app/health` → لازم يرجع `{"status":"ok"}` في أقل من ثانية.
- افتح Logs في Railway → لازم تشوف:
  ```
  🌐 Web Dashboard: http://localhost:XXXX
  Monitor starting v4.0.0
  Dashboard started
  Cycle done { count: ..., durationSec: ... }
  ```
- في تيليجرام لازم يجيلك:
  ```
  🚀 Market Intelligence System v4.0.0
  ```

---

## 💻 Local Development

```bash
cp .env.example .env
# عدّل .env بقيمك
npm install
npm start
```

اللوحة: `http://localhost:3000`

### وضع warmup-only (لجلب البيانات بس)
```bash
node main.js --warmup-only
```

---

## 🔁 الـ Health Check

`v3` بيرد على `/health` في أقل من ثانية لإن الـ Express listen() بيشتغل قبل warmup. لو عندك مشكلة:

1. تأكد إن `PORT` متظبط صح (Railway بيظبطه أوتوماتيك).
2. تأكد إن `webDashboard.enabled = true` في `config.json`.
3. شيك `railway.json` فيه `"healthcheckPath": "/health"`.

---

## 📊 رصد الأداء

### من اللوحة
- `/` — الحالة العامة
- `/news` — الأخبار
- `/calendar` — التقويم
- `/symbol/AAPL` — تفاصيل رمز
- `/health` — health check

### من Telegram
```
/status         الحالة الكاملة
/strategies     أداء كل استراتيجية
/pnl           ملخص الأرباح
/positions     الصفقات المفتوحة
```

### من Logs
- `logs/app.log` — السجل الكامل (Auto-rotation عند 5MB)
- Railway Logs — Real-time

---

## 🐛 استكشاف الأخطاء

### "Health check failed" في Railway
- نادر جدًا في v3. لو حصل: تأكد إن النسخة المرفوعة هي v3 مش v2.4.

### "Cannot find module 'express'"
- `npm install` لازم يكون شغال في الـ build. تأكد إن `package.json` صحيح.

### "TypeError: Cannot read properties of undefined" في Yahoo
- Yahoo بيغير format أحيانًا. جرب symbol مختلف. اللوغ هيقولك أي رمز فاشل.

### الأخبار مش بتيجي
- Forex Factory rate-limited (2 req كل 5 min). تأكد إن `news.refreshIntervalMin >= 30`.
- Finnhub: تأكد من التوكن.

### "TooManyRequests" من Telegram
- بتبعت تنبيهات كتير. زود `cooldownAfterSignalMin` في config.json.

---

## 🔐 ملاحظات أمنية

- **مفيش `.env` في الريبو** — الـ `.gitignore` بيحميك.
- التوكنات كلها من Variables في Railway.
- `data/` و `logs/` مش بترفع.
- الـ Telegram webhook غير مفعل — البوت بيعمل polling بدلًا منه.
