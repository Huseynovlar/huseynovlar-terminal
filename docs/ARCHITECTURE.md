# Мастер-архитектура: Huseynovlar Institutional Multi-Asset Trading & Risk Terminal

> [!NOTE]
> **Актуальная архитектура (v1.0 rev 1.3 / Stage 4 Motion & Performance Verified)** — персональный институциональный терминал мониторинга, аналитики и контроля автоматической торговли на домене **`https://terminal.huseynovlar.org`**, доступный **исключительно внутри NetBird VPN**.
> **Визуальный стандарт и производительность:** **Huseynovlar Institutional Terminal UI v1.0 (редакция 1.3)** — локальный `Inter` (`tabular-nums`), палитра Light `#E9EEF5` / Dark `#10151D`, единый импорт `@/design-system`, элементы управления `40/36/32/24 px`, таблицы `30/24 px`, полная локализация **`RU / EN / AZ`**, Motion System (§31, zero-reflow twin keyframes, `observeResizeRaf`, on-demand canvas rAF, rAF-coalesced `DataTable`/`Splitter`), 100% серверная персистентность настроек и графиков (см. [`TERMINAL_DESIGN_SYSTEM.md`](./TERMINAL_DESIGN_SYSTEM.md), [`MOTION_SYSTEM.md`](./MOTION_SYSTEM.md) и [`TERMINAL_MASTER_DEVELOPMENT_GUIDE.md`](./TERMINAL_MASTER_DEVELOPMENT_GUIDE.md)).

---

## 1. Общая архитектура и сетевая изоляция (Zero Public Exposure)

```mermaid
flowchart LR
    subgraph NetBird["NetBird Private Mesh VPN (Zero Public Access)"]
        USER["Web Browser / Tauri Desktop App (macOS / Windows)<br/>https://terminal.huseynovlar.org<br/>(FIDO2 Passkey + Touch ID + Caddy DNS-01 TLS)"]
    end

    subgraph VPS["VPS Server (huseynovlar.org Host)"]
        CADDY["Caddy TLS + NetBird IP ACL"]
        subgraph MT5C["MT5 Docker Containers (mt5-xau, mt5-ustec)"]
            EA1["Trading EA (Chart Tab 1)<br/>+ optional ExnessPanelHook.mqh"]
            BR1["ExnessPanelBridge.mq5 (Chart Tab 2)<br/>Ticks, Bars, Deals, Snapshots, Sibling EAs"]
            EA1 -.->|"ep_ipc/events_<login>.jsonl (<0.05ms)"| BR1
        end

        subgraph Stack["Huseynovlar Terminal Docker Stack (Monorepo)"]
            NGINX["terminal-frontend (Nginx :8080)<br/>Bind ONLY 127.0.0.1:18443<br/>TanStack Start + Nitro SSR + WS Proxy"]
            API["terminal-backend (FastAPI :8000)<br/>REST + WS /api/v1/ws/live + WebAuthn<br/>Alias: ingest.terminal.local"]
            WORKER["terminal-worker (Async Engine)<br/>News, Calendar, Yahoo Treemap, Alerts"]
            REDIS[("terminal-redis (Redis 7)<br/>Pub/Sub terminal:live, Cache, Challenges")]
            PG[("terminal-postgres (PostgreSQL 16)<br/>Accounts, Deals, Bars, News, Chart States, Audit")]
            DPROXY["terminal-docker-proxy<br/>Allowlist / Label Only"]
        end

        ETC["/opt/huseynovlar-terminal/.env<br/>(0640: GEMINI_API_KEY, TELEGRAM_WEBHOOK_*)"]
        DSOCK[("/var/run/docker.sock:ro")]
        BOT["server_telegram_bot (huseynovlar-core:8080)<br/>POST /internal/webhooks/trading"]
    end

    USER -->|"HTTPS / WSS (NetBird Only)"| CADDY
    CADDY -->|"loopback :18443 / panel_edge"| NGINX
    NGINX -->|"panel_proxy"| API
    BR1 -->|"exness_mt5_ingest (<1ms)<br/>http://ingest.terminal.local:8000/api/v1/ingest<br/>Header: X-Account-Api-Key: htk_..."| API
    ETC -.->|"env_file (required: false)"| API
    ETC -.->|"env_file (required: false)"| WORKER
    API <-->|"Redis Pub/Sub terminal:live"| REDIS
    WORKER <-->|"Redis Pub/Sub terminal:live"| REDIS
    API --> PG
    WORKER --> PG
    API --> DPROXY --> DSOCK
    API -->|"panel_egress + DNS [1.1.1.1, 9.9.9.9]"| EXT["Yahoo Finance / RSS / ForexFactory / Gemini / GeoIP"]
    WORKER -->|"panel_egress + DNS [1.1.1.1, 9.9.9.9]"| EXT
    API -->|"X-Trading-Webhook-Secret"| BOT
    WORKER -->|"X-Trading-Webhook-Secret"| BOT
```

### Сетевые сегменты (`deploy/docker-compose.yml`)
1. **`panel_internal` (`internal: true`):** изолированная шина для `postgres`, `redis`, `backend`, `worker`.
2. **`panel_egress` (bridge + `dns: [1.1.1.1, 9.9.9.9]`):** исходящий доступ в интернет для `backend` и `worker`. Входящих публичных портов нет.
3. **`exness_mt5_ingest` (`external: true`, internal):** выделенная сеть для MT5-контейнеров. Сервис `backend` зарегистрирован под доменным алиасом **`ingest.terminal.local`** (`http://ingest.terminal.local:8000/api/v1/ingest`), что проходит валидацию *«Разрешить WebRequest»* в MT5 (решает `err=4014`).
4. **`panel_docker_proxy` (`internal: true`):** изолированный канал между `backend` и `tecnativa/docker-socket-proxy` (`CONTAINERS=1`, `POST=1`, `INFO=1`, `NETWORKS=1`).
5. **`huseynovlar_webhooks`:** опциональная общая сеть с `server_telegram_bot` (`huseynovlar-core`).
6. **`panel_edge` (`10.247.30.0/29`)** обслуживает входящее соединение с Caddy через порт Nginx на loopback. Схема и клиентский адрес принимаются Nginx от gateway `10.247.30.1`.
7. **`panel_proxy` (`10.247.30.8/29`, `internal: true`)** соединяет Nginx `10.247.30.10` с Uvicorn `10.247.30.11` через scoped alias `terminal-backend-proxy`. SSR выполняется внутри Frontend через локальный Nitro. [Границы доверия и приёмка](MT5_GATEWAY_BOOTSTRAP_RUNBOOK.md#приёмка-https-reverse-proxy)

---

## 2. Структура монорепозитория и границы подсистем

```text
Huseynovlar/huseynovlar-terminal/
├── frontend/                   # TanStack Start + React 19 + Vite 8 + Nitro SSR + Tailwind v4
│   ├── public/fonts/inter/     # Локальный шрифт Inter (SIL OFL 1.1)
│   └── src/
│       ├── styles/             # tokens.css (SSOT v1.3), motion.css (§31), styles.css, presets/
│       ├── design-system/      # Единый публичный каталог (@/design-system): tokens, primitives, financial, layout, patterns, examples/
│       ├── components/         # core/ (DataTable, PageHeader, SegmentedTabs, DropSelect), terminal/ (AssetTerminalView, KLineChartPro), m5/, pro/, ui/ (untouched shadcn)
│       ├── framework/          # TerminalShellLayout, api-client, use-live-socket, terminal-store, i18n (ru/en/az), sound-engine
│       ├── stores/             # preferences/ (Theme, Density, UI Scale 90-150%, Motion Mode, Quote Flash), market-quotes-store
│       ├── services/           # tauriBridge.ts, desktopTransportCoordinator.ts
│       ├── routes/             # 129 .tsx route-файлов ((main)/_terminal/*, (main)/dashboard/*, auth, pip, popover, download)
│       └── __tests__/          # 14 автоматизированных test suites (node --experimental-strip-types --test)
├── apps/desktop/               # Tauri v2 Desktop App (Rust: lib.rs, menu.rs, biometric.rs, secure_store.rs, keep_awake.rs, vpn_check.rs, diagnostics.rs)
├── backend/                    # FastAPI + Python 3.12 + SQLAlchemy 2 Async + PostgreSQL 16 + Redis 7 + 25 модулей в app/modules/
├── worker/                     # Async background collector (RSS, ForexFactory, Yahoo Treemap, Alerts -> Redis Pub/Sub)
├── mql5/                       # ExnessPanelBridge.mq5 + ExnessPanelHook.mqh (Zero-Latency Dual-EA Workflow)
├── config/                     # YAML seed catalogs (assets, alerts, treemap, news_sources, providers)
├── deploy/                     # Docker Compose, VPS deploy/backup/hardening scripts
└── docs/                       # Нормативная и постоянная документация (см. docs/README.md)
```

---

## 3. Архитектура фронтенда (`frontend/`)

- **Стек:** TanStack Start + TanStack Router + React 19 + TypeScript 6 + Vite 8 + Nitro SSR + Tailwind CSS v4 + `@base-ui/react` (`shadcn base-nova`) + Zustand + KLineChart v10 + Lightweight Charts v5 + Apache ECharts v6 + MapLibre GL v6.
- **Дизайн-система v1.0 (редакция 1.3):**
  - Единый источник визуальной истины: `frontend/src/styles/tokens.css` и `import { ... } from "@/design-system"`.
  - Пресет по умолчанию: `terminal-pro` (Light `#E9EEF5` / Dark `#10151D` / System auto-sync).
  - Размеры контролов: `40 / 36 / 32 / 24 px`; таблицы: `30 px` (Standard) / `24 px` (Compact, глобальная плотность `[data-table-density="compact"]`).
  - Layout Engine: `FixedLayout`, `AnalyticsLayout`, `MultiPaneLayout`, `DashboardLayout` с явным `scroll-owner`, нулевой глобальной прокруткой документа и отсутствием пустых нижних полос.
  - Motion System (MD §31): `tokens.css` (`--motion-*`, `--ease-*`) + `motion.css` + `@/lib/motion` (`Standard`, `Fast`, `Reduced`, `Off` + OS `prefers-reduced-motion`).
- **Сессия, WS и состояние:**
  - `api-client.ts`: WS-RPC с HTTP fallback + single-flight `401 -> /auth/refresh -> retry`.
  - `use-live-socket.ts`: единый `LiveEventBus` с разделением QoS (60fps rAF coalescing для котировок/стакана + lossless FIFO до 2000 для критических событий).
  - `terminal-store.ts` + `preferences-store.ts`: синхронизация с `/profile/preferences`, `BroadcastChannel`, и Tauri Rust state.

---

## 4. Tauri v2 Multi-Window Desktop Architecture (`apps/desktop/`)

- **Общая сессия и Lock/Unlock:** единое состояние `DesktopSessionState` в Rust (`lib.rs`), атомарно синхронизируемое между главным окном, откреплёнными окнами терминала, `/pip` и `/popover`. `LockScreenOverlay` поддерживает мгновенную разблокировку (`0ms`), Touch ID (`biometric.rs`), Passkeys и пароль.
- **Single-Owner Transport (`desktopTransportCoordinator.ts`):** только одно окно-владелец держит открытый WSS-сокет и воспроизводит звуки/OS-уведомления, ретранслируя события без потерь во вторичные окна.
- **Независимые раскладки:** `useWorkspaceLayout` изолирует состояние панелей и пресетов по ключу `(userId, pageKey, windowId)`.
- **Интеграция с ОС:** нативное меню (`menu.rs`), macOS Touch Bar, Keep-Awake (`keep_awake.rs`), NetBird VPN pre-flight (`vpn_check.rs`), защищённое хранилище (`secure_store.rs`).

---

## 5. Бэкенд, секреты хоста и MQL5 Dual-EA Workflow

- **Секреты хоста (`/opt/huseynovlar-terminal/.env`, права `0640`):** `GEMINI_API_KEY`, `TELEGRAM_WEBHOOK_URL`, `TELEGRAM_WEBHOOK_SECRET`, `IP_GEO_API_URL`. Уведомления в Telegram делегированы `server_telegram_bot` (`POST /internal/webhooks/trading` с заголовком `X-Trading-Webhook-Secret`).
- **Схема БД (`backend/app/db/schema_sync.py`):** идемпотентная реконсиляция под `pg_advisory_xact_lock(884210)`.
- **MQL5 Dual-EA:** торговый робот работает на вкладке графика 1 (0 сетевых вызовов), `ExnessPanelBridge.mq5` — на вкладке 2 (`<1ms` HTTP ingest через `ingest.terminal.local` + опциональный `ExnessPanelHook.mqh` через `ep_ipc` за `<0.05ms`). Подробнее: [`MT5_AND_KEYS_GUIDE_RU.md`](./MT5_AND_KEYS_GUIDE_RU.md) и [`DATA_INTEGRATION.md`](./DATA_INTEGRATION.md).

## Stage 6 balance ledger

Backend and worker perform additive legacy initialization. Alembic owns ledger schema and the admin CLI owns legacy maintenance. [Contract and rollout gates](./BALANCE_LEDGER.md)
