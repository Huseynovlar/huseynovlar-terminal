# Huseynovlar Terminal — Каталог документации (`docs/`)

Единый реестр актуальной нормативной, архитектурной, эксплуатационной и проектной документации репозитория `Huseynovlar/huseynovlar-terminal`.

---

## 1. Главный вход для будущих чатов и разработки

| Документ | Назначение | Статус |
|---|---|---|
| [`TERMINAL_MASTER_DEVELOPMENT_GUIDE.md`](./TERMINAL_MASTER_DEVELOPMENT_GUIDE.md) | **Единый самодостаточный мастер-гайд** для новых чатов и разработчиков: архитектура, дизайн-система v1.3, реальные компоненты/импорты, 8 эталонных шаблонов, API/WSS, Motion System, тестирование и чек-листы | **Главный (Stage 3)** |
| [`TERMINAL_DEVELOPMENT_STANDARD.md`](./TERMINAL_DEVELOPMENT_STANDARD.md) | Пошаговый стандарт создания новых страниц, выбора layout/CRUD, маршрутизации, состояния, i18n, provenance и review gates | **Нормативный (Stage 3)** |

---

## 2. Дизайн-система, UI-стандарты и миграция

| Документ | Назначение | Статус |
|---|---|---|
| [`TERMINAL_DESIGN_SYSTEM.md`](./TERMINAL_DESIGN_SYSTEM.md) | Единый нормативный стандарт UI/UX **v1.0 (редакция 1.3)**: палитра Light/Dark, геометрия, размеры `40/36/32/24 px`, таблицы `30/24 px`, Layout Engine, Motion System (§31), Monitoring & Analytics First | **Нормативный (v1.3)** |
| [`UI_COPY_STANDARD.md`](./UI_COPY_STANDARD.md) | Обязательный стандарт текстов интерфейса (RU/EN): исключение маркетинговой «воды» и шаблонных описаний, сохранение финансовой точности и предупреждений о рисках | **Нормативный** |
| [`UI_COMPONENTS.md`](./UI_COMPONENTS.md) | Каталог общих компонентов `@/design-system`, реальные props, токены, `isLiveDataFresh`, эталонные шаблоны и статус очистки legacy-алиасов | **Актуальный (Stage 3)** |
| [`MOTION_SYSTEM.md`](./MOTION_SYSTEM.md) | Спецификация Motion System (MD §31): токены, режимы, инвентаризация, baseline Stage 3 и план аппаратного профилирования Stage 4 | **Предварительный (финализация в Stage 4)** |
| [`PAGE_REGISTRY.md`](./PAGE_REGISTRY.md) | Полный реестр маршрутов, вкладок, окон Tauri, layout/scroll owners, RBAC и ссылок на реализацию | **Актуальный (Stage 3)** |
| [`DESIGN_MIGRATION_PROGRESS.md`](./DESIGN_MIGRATION_PROGRESS.md) | Журнал прогресса и handoff между этапами модернизации UI (Stage 1 → Stage 2 → Stage 3 → Stage 4) | **Активный (Stage 3 → Stage 4)** |
| [`ROUTE_COVERAGE_REGISTRY.md`](./ROUTE_COVERAGE_REGISTRY.md) | Детальное покрытие маршрутов по этапам, UI Copy Audit и инвентаризация mutating actions (MD §0.2) | **Актуальный (Stage 3)** |
| [`REQUIREMENTS_TRACEABILITY_MATRIX.md`](./REQUIREMENTS_TRACEABILITY_MATRIX.md) | Матрица трассируемости требований `TERMINAL_DESIGN_SYSTEM.md` v1.3 → код → тесты → статус приёмки (`PASS`/`FAIL`/`BLOCKED`/`NOT APPLICABLE`) | **Актуальный (Stage 3)** |

---

## 3. Архитектура, интеграции, тестирование и эксплуатация

| Документ | Назначение | Статус |
|---|---|---|
| [`ARCHITECTURE.md`](./ARCHITECTURE.md) | Актуальная архитектура терминала: Frontend (v1.3), Tauri v2 Multi-Window, FastAPI (25 модулей), PostgreSQL/Redis/Worker, NetBird VPN, Docker-сети, MT5 Bridge (`ingest.terminal.local`) | **Актуальный (Stage 3)** |
| [`DATA_INTEGRATION.md`](./DATA_INTEGRATION.md) | Реальные REST/WS-RPC/WSS контракты, QoS `LiveEventBus`, Desktop single-owner relay, свежесть `LIVE`, точность и безопасность | **Актуальный (Stage 3)** |
| [`TESTING_STANDARD.md`](./TESTING_STANDARD.md) | Фактические команды проверок, 14 test suites, CI gates, QA-матрица Browser vs Tauri и методика снятия `BLOCKED` | **Актуальный (Stage 3)** |
| [`MT5_AND_KEYS_GUIDE_RU.md`](./MT5_AND_KEYS_GUIDE_RU.md) | Подробное руководство по подключению MetaTrader 5, ключам моста (`htk_...`), `ExnessPanelBridge.mq5` и настройке окружения | **Актуальный** |
| [`market-data-engine-v2-runbook.md`](./market-data-engine-v2-runbook.md) | Эксплуатационный runbook движка рыночных данных v2 (потоки, диагностика, восстановление) | **Актуальный** |

---

## 4. Спецификации развития и будущие проекты (Сохранено)

| Документ | Назначение | Статус |
|---|---|---|
| [`ROADMAP_TODO.md`](./ROADMAP_TODO.md) | Реестр реализованных этапов и актуальный бэклог v3.0 (Balance Ledger, Exness Monitoring Only, Broker Gateway, правило «29 000», `ExnessPanelHook.mqh` v2, Gemini budget, Stream Deck) | **Активный бэклог** |
| [`market-data-v2/MARKET_DATA_V211_ULTRA_LOW_LATENCY.md`](./market-data-v2/MARKET_DATA_V211_ULTRA_LOW_LATENCY.md) | Архитектурная спецификация ультра-низколатентного конвейера рыночных данных v2.11 (LIVE/Recovery/RTX lanes) | **Актуальная спецификация** |

---

## 5. Связанные документы вне `docs/`

- [`AGENTS.md`](../AGENTS.md) — корневая входная инструкция для ИИ-агентов и разработчиков.
- [`frontend/AGENTS.md`](../frontend/AGENTS.md) — правила разработки фронтенда (TanStack Start, React 19, Tailwind v4, Design System v1.3).
- [`README.md`](../README.md) — обзор репозитория и быстрый старт.
- [`deploy/security/MAIN-HARDENING-RUNBOOK.md`](../deploy/security/MAIN-HARDENING-RUNBOOK.md) — runbook безопасности и hardening VPS.
