# <picture><source media="(prefers-color-scheme: dark)" srcset="frontend/src/assets/brand/huseynovlar-mark-dark.svg" /><source media="(prefers-color-scheme: light)" srcset="frontend/src/assets/brand/huseynovlar-mark-light.svg" /><img src="frontend/src/assets/brand/huseynovlar-mark-light.svg" alt="Huseynovlar Terminal" width="28" height="28" valign="middle" /></picture> Huseynovlar Terminal

Институциональный мульти-рыночный торговый, аналитический и инфраструктурный терминал (Web + Tauri v2 Desktop) с архитектурой **Zero-Reload**, 6 выделенными WebSocket-каналами, сквозным ИИ-инспектором (`FreeLLMAPI` + `/ws/ai`), изоляцией режима `LIVE | DEMO`, `MT5 Watchdog` и `Huseynovlar Docker Drop`.

---

## 1. Архитектура системы

- **Frontend:** React 19 + Vite + TanStack Router/Start + Tailwind CSS v4 + Zustand + KLineChart v10 + Apache ECharts v6 + MapLibre GL JS (`IBM Plex Sans` + `IBM Plex Mono` `tabular-nums`, тёмная `#0B0E14` и дневная светлая тема + системная тема ОС).
- **Backend:** FastAPI (Python 3.12, async SQLAlchemy 2 + PostgreSQL 16 + Redis 7), строгие серверные расчёты (Thin Client), автоматическая конвертация `USC → USD`, исключение внутренних переводов `ALLINT`, append-only `AuditLog`.
- **Desktop (`apps/desktop/`):** Tauri v2 (macOS / Linux / Windows) с нативным WebView, `Keep-Awake`, `Lock Screen`, VPN Pre-Flight Gate и передачей заголовков `X-Client-Platform: tauri-desktop` / `X-App-Version`.
- **Linux-клиент контейнеров (`apps/docker-drop/`):** лёгкая утилита для доставки `.ex5/.mq5/.set` и временных сниппетов в MT5 Docker-контейнеры по `/ws/docker-drop`.
- **6 выделенных WebSocket-каналов (Zero-Polling):**
  1. `/api/v1/ws/account` — постоянный поток счетов, позиций, роботов MT5 (`seq`), алертов, событий контейнеров и `entity.changed`.
  2. `/api/v1/ws/market` — подписной поток котировок, тиков, стакана `DOM` и ликвидаций (строго прямые рыночные WS, без MT5 Bridge; обязательный `unsubscribe`).
  3. `/api/v1/ws/news` — лента новостей (очищена от HTML на сервере) и макро-релизов.
  4. `/api/v1/ws/quant` — стат-арбитраж (`Z-Score`), RVOL, деривативы.
  5. `/api/v1/ws/bmap` — глобальная карта (`AIS`, авиация, геополитика).
  6. `/api/v1/ws/ai` — потоковый AI-инспектор с автоматическим сбором обезличенного контекста текущей страницы и сохранением в `ai_interactions`.
  - Дополнительно: изолированный внутренний канал `/api/v1/ws/docker-drop` (1 контейнер = 1 `Drop Token` в сети `huseynovlar_webhooks`).

---

## 2. Карта страниц и чистых маршрутов

| Раздел | Маршрут | Назначение |
| --- | --- | --- |
| Главная панель | `/dashboard` | Настраиваемая 12-колоночная сетка виджетов, Net Worth (`LIVE`), эквити, роботы |
| Мои активы | `/portfolio`, `/portfolio/$code` | Хаб портфеля, внешние/демо портфели (`REAL \| DEMO`), `AssetTerminalView` |
| Счета и Брокеры | `/accounts` | Универсальные брокеры, счета MT5 (`LIVE \| DEMO`), Execution Quality |
| Торговые роботы | `/robots` | Мониторинг EA + Мостов MT5, Drift, Backtest Combiner, Kill-Switch (2FA) |
| Журнал сделок | `/journal` | Round-Trip сделки, `MAE/MFE`, теги, экспорт CSV/Excel |
| Казна и переводы | `/treasury` | Депозиты/выводы с исключением внутренних переводов `ALLINT` |
| Справочник рынков | `/markets`, `/markets/$symbol` | Живой скринер, 24ч `% + Тренд` спарклайны, `AssetTerminalView` |
| Мультиграфик | `/multichart` | Синхронизированные графики `KLineChart v10` (`2×2` / `3×2`) |
| Карта рынка | `/heatmap` | `Apache ECharts v6` Treemap (S&P 500, Nasdaq, Крипто, Сектора) |
| Стат. арбитраж | `/stat-arb` | Парный трейдинг, `Z-Score`, коинтеграция, `Half-Life`, `Hurst` |
| Деривативы и Ончейн | `/onchain` | Deribit, Binance/Bybit OI/Funding, DefiLlama, Mempool |
| Аналитика и риски | `/analytics` | Эквити, Drawdown, Session Edge, VaR, Sharpe/Sortino, Монте-Карло |
| Макро и COT | `/macro` | FRED, U.S. Treasury, CFTC COT, Polymarket |
| Владение и Фонды | `/ownership` | SEC EDGAR 13F / 13D / Form 4 граф владений |
| Глобальная карта | `/bmap` | MapLibre GL JS (OpenFreeMap Dark/Positron), AISStream, GDELT |
| Календари | `/calendars` | Макро, Отчётность/IPO, Крипто-разлоки, Праздники бирж |
| Лента новостей | `/news` | Поток `/ws/news`, Split-View, реестр проверенных источников |
| Инфраструктура MT5 | `/infrastructure`, `/dashboard/containers`, `/dashboard/wiki` | Docker stats (CPU/RAM/Net I/O/Uptime), `MT5 Watchdog`, Ночной бэкап, `Docker Drop`, Wiki |
| Настройки | `/settings`, `/dashboard/security`, `/dashboard/users`, `/dashboard/audit` | Профиль, Единый 2FA, Read-Only API Tokens (`htro_*`), RBAC, неизменяемый Audit Log |

---

## 3. Сквозной ИИ (`FreeLLMAPI` + `/ws/ai`) и `AI History`

- Контейнер `freellmapi` работает строго внутри приватной Docker-сети `huseynovlar_webhooks` на порту `3001` (наружу не публикуется). Бэкенд подключается к `http://freellmapi:3001/v1`.
- Поддерживается пул бесплатных китайских и западных моделей (`DeepSeek`, `Qwen`, `GLM` через OpenRouter `:free` / NVIDIA NIM / OrcaRouter + `Google AI Studio Gemini` + `Groq`) с автоматическим failover и прямым OpenAI-compatible/Gemini fallback из `/etc/huseynovlar/config.env`.
- **Санитизация промптов:** перед отправкой в LLM бэкенд автоматически вырезает номера счетов MT5, пароли, приватные ключи, токены (`htk_*`, `htro_*`, `htd_*`) и адреса крипто-кошельков.
- Кнопка **`AI Сводка`** доступна в шапке каждой страницы и открывает непрозрачный 420px `AI-инспектор` со стримингом токенов по `/ws/ai` и вкладкой **`История`** (таблица `ai_interactions` в PostgreSQL: поиск `?q=`, закрепление, экспорт в Markdown, отправка в Telegram).

---

## 4. Серверная конфигурация `/etc/huseynovlar/config.env`

Все секреты, API-ключи провайдеров, внутренний Telegram Webhook и настройки бэкапов хранятся **только на сервере** в `/etc/huseynovlar/config.env` (монтируется `:ro` в `backend` и `worker`) и не редактируются из браузера:

```env
# Внутренний Telegram Webhook (строго через Docker-сеть huseynovlar_webhooks)
TELEGRAM_WEBHOOK_URL=http://huseynovlar-core:8080/internal/webhooks/trading
TELEGRAM_WEBHOOK_SECRET=your_shared_secret

# FreeLLMAPI + Fallback LLM
FREELLMAPI_URL=http://freellmapi:3001/v1
FREELLMAPI_API_KEY=your_internal_key
FREELLMAPI_MODEL=auto
OPENROUTER_API_KEY=
NVIDIA_NIM_API_KEY=
GROQ_API_KEY=
GOOGLE_AI_API_KEY=
GOOGLE_AI_DEFAULT_MODEL=gemini-2.5-flash

# Рыночные и макро-провайдеры
FRED_API_KEY=
FINNHUB_API_KEY=
EIA_API_KEY=
NASA_FIRMS_API_KEY=
AISSTREAM_API_KEY=
ALPACA_API_KEY=
ALPACA_API_SECRET=
TIINGO_API_KEY=

# Ночной зашифрованный бэкап PostgreSQL
BACKUP_DIR=/var/backups/huseynovlar
BACKUP_AGE_RECIPIENT=age1...
BACKUP_S3_ENDPOINT=
BACKUP_S3_BUCKET=
```

---

## 5. Развёртывание, MT5 Watchdog, Docker Drop и Tauri v2

### Подъём стека на сервере (`docker compose`)
```bash
docker network create exness_mt5_ingest --internal || true
docker network create huseynovlar_webhooks --internal || true
sudo docker compose -p huseynovlar-terminal \
  --env-file /etc/huseynovlar/config.env \
  -f deploy/docker-compose.yml up -d
```

### Установка `MT5 Watchdog` (на VPS с MT5-контейнерами)
```bash
curl -fsSL https://terminal.huseynovlar.org/downloads/tools/install-mt5-watchdog.sh | bash
```

### Установка `Huseynovlar Docker Drop` (внутри Linux-контейнера MT5)
```bash
curl -fsSL https://terminal.huseynovlar.org/downloads/tools/install-docker-drop.sh | bash
```

### Сборка десктопного приложения Tauri v2
```bash
cd frontend && npm ci && npm run build
cd ../apps/desktop && cargo tauri build
```
