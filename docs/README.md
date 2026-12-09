# Huseynovlar Terminal — Каталог документации (`docs/`)

Единый реестр актуальной нормативной, архитектурной, эксплуатационной и проектной документации репозитория `Huseynovlar/huseynovlar-terminal`.

---

## 1. Дизайн-система, UI-стандарты и миграция (Актуально)

| Документ | Назначение | Статус |
|---|---|---|
| [`TERMINAL_DESIGN_SYSTEM.md`](./TERMINAL_DESIGN_SYSTEM.md) | Единый нормативный стандарт UI/UX **v1.0 (редакция 1.3)**: палитра Light/Dark, геометрия, размеры `40/36/32/24 px`, таблицы `30/24 px`, Layout Engine, Motion System (§31), Monitoring & Analytics First | **Нормативный (v1.3)** |
| [`UI_COPY_STANDARD.md`](./UI_COPY_STANDARD.md) | Обязательный стандарт текстов интерфейса (RU/EN): исключение маркетинговой «воды» и шаблонных описаний, сохранение финансовой точности и предупреждений о рисках | **Нормативный (Stage 2)** |
| [`UI_COMPONENTS.md`](./UI_COMPONENTS.md) | Каталог общих компонентов `@/design-system`, токенов, layout-шаблонов, CRUD-паттернов и legacy-адаптеров | **Актуальный (v1.3)** |
| [`DESIGN_MIGRATION_PROGRESS.md`](./DESIGN_MIGRATION_PROGRESS.md) | Журнал прогресса и handoff между этапами модернизации UI (Stage 1 → Stage 2 → Stage 3 → Stage 4), motion inventory и итоги очистки документации | **Активный (Stage 2)** |
| [`ROUTE_COVERAGE_REGISTRY.md`](./ROUTE_COVERAGE_REGISTRY.md) | Полный реестр всех маршрутов, внутренних вкладок, окон, layout/scroll owners, UI Copy Audit и инвентаризация mutating actions (MD §0.2) | **Актуальный (Stage 2)** |
| [`REQUIREMENTS_TRACEABILITY_MATRIX.md`](./REQUIREMENTS_TRACEABILITY_MATRIX.md) | Матрица трассируемости требований `TERMINAL_DESIGN_SYSTEM.md` v1.3 → код → тесты → статус приёмки | **Актуальный (Stage 2)** |

---

## 2. Архитектура, инфраструктура и эксплуатация (Актуально)

| Документ | Назначение | Статус |
|---|---|---|
| [`ARCHITECTURE.md`](./ARCHITECTURE.md) | Мастер-архитектура терминала: NetBird VPN, Docker-сети, FastAPI/PostgreSQL/Redis/Worker, MT5 Bridge (`ingest.terminal.local`), Webhook-контракт Telegram | **Актуальный** |
| [`MT5_AND_KEYS_GUIDE_RU.md`](./MT5_AND_KEYS_GUIDE_RU.md) | Подробное руководство по подключению MetaTrader 5, ключам моста (`htk_...`), `ExnessPanelBridge.mq5` и настройке окружения | **Актуальный** |
| [`market-data-engine-v2-runbook.md`](./market-data-engine-v2-runbook.md) | Эксплуатационный runbook движка рыночных данных v2 (потоки, диагностика, восстановление) | **Актуальный** |

---

## 3. Спецификации развития и будущие проекты (Сохранено)

| Документ | Назначение | Статус |
|---|---|---|
| [`ROADMAP_TODO.md`](./ROADMAP_TODO.md) | Реестр реализованных этапов M1–M6 (`F01`–`F36`) и актуальный бэклог v3.0 (мульти-брокер, правило «29 000», `ExnessPanelHook.mqh` v2, Gemini budget, Stream Deck) | **Активный бэклог** |
| [`market-data-v2/MARKET_DATA_V211_ULTRA_LOW_LATENCY.md`](./market-data-v2/MARKET_DATA_V211_ULTRA_LOW_LATENCY.md) | Архитектурная спецификация ультра-низколатентного конвейера рыночных данных v2.11 (LIVE/Recovery/RTX lanes) | **Актуальная спецификация** |

---

## 4. Связанные документы вне `docs/`

- [`README.md`](../README.md) — обзор репозитория и быстрый старт.
- [`PROJECT.md`](../PROJECT.md) — сводная проектная документация.
- [`TEST_INFRA.md`](../TEST_INFRA.md) — инфраструктура и стандарты тестирования.
- [`frontend/AGENTS.md`](../frontend/AGENTS.md) — правила разработки фронтенда и ссылки на дизайн-систему v1.3.
- [`deploy/security/MAIN-HARDENING-RUNBOOK.md`](../deploy/security/MAIN-HARDENING-RUNBOOK.md) — runbook безопасности и hardening VPS.
