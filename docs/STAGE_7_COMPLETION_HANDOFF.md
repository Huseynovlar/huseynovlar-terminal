# Stage 7 — состояние реализации

Финальная программная проверка продолжена от c76c110 на main. Флаг MT5_MONITOR_ENABLED по умолчанию выключен. Production deployment не выполнялся.

| Раздел спецификации | Реализация и проверка |
| --- | --- |
| 1–3. Периметр, архитектура, lifecycle | Изолированный Compose pool, один collector на счёт. Тест supervisor подтверждает три изменившихся LIVE-снимка при заблокированном ACK. Одновременные start/stop проверены на PostgreSQL. |
| 4. Credentials | Отказ verifier, изоляция scope, отзыв lease, offline KEK rotation и запрет запуска после disconnect проверены. Investor Access на настоящем MT5 остаётся BLOCKED_RUNTIME. |
| 5–6. Финансовая модель и доставка | Подписанный manifest, привязка страниц к эпохе и окну, SQLite spool, повтор потерянного ACK, две версии источника, транзакционная публикация и snapshot recovery покрыты тестами. |
| 7–8. История и API | Подтверждённое окно истории отдельно от финансовой сверки. Зарегистрированный Monitoring Only допускается автоматически при включённом Ledger. Для Bridge сохранён allowlist. Проверены canonical account, provenance, повторная доставка и контрольные суммы. |
| 9. Экраны | Accounts, Details, Portfolio, Dashboard, Topbar, Popover, Treasury, Journal, Risk и Chart используют существующие проекции. Общий интеграционный тест проверяет серверные контракты экранов на двух синтетических счетах, включая канонический счёт с двумя источниками. Проверка отрисовки двух окон с настоящим MT5 вынесена в серверную приёмку. |
| 10. Метрики | IPC, очередь, WSS ACK, commit, Redis, UI User Timing и возраст наблюдения. Целевые latency и ёмкость требуют измерений. |
| 11–12. Проверка и поставка | Backend Ruff прошёл. Pytest 389 passed, 4 warnings, включая backup/watchdog и disposable PostgreSQL. Frontend safety lint, typecheck, 132 Node-теста и Vite build прошли. |

Обновление чистой БД через 0010–0014, повторный upgrade и pg_dump/restore проверены с контрольной строкой, epoch 3 и watermark 86400. Деструктивный downgrade отклонён. Операционный rollback сохраняет схемы и отключает gateway.

На восстановленной локальной PostgreSQL применена миграция `0015_historical_usd`. Запрос к information_schema подтвердил nullable-колонки deals.net_profit_usd и balance_operations.amount_usd.

### Финансовые экраны и исторический курс

| Требование | Программное подтверждение |
| --- | --- |
| Один канонический счёт на два источника, счёт без робота | `test_snapshot_reuses_canonical_account_and_preserves_bridge` сравнивает Accounts, Details, Dashboard, Portfolio и общий снимок для Topbar/Popover. В проекции двух счетов сохраняется одна позиция, исходные balance/equity и ноль роботов. |
| Journal, Treasury, Chart и Risk Manager | Этот же сценарий читает позиции, торговые маркеры, операции, сделки и риск по символу. |
| История без подтверждённого FX | Тест записывает через project_history сделку с net 9 EUR и операцию 10 EUR. В БД и API USD отсутствует. Проверяются зависимые исторические итоги и фактическое содержимое CSV/XLSX. Тест Treasury отдельно проверяет эквивалент по курсу операции и USC. |

Сценарий использует тестовую БД и HTTP-клиент приложения. Серверное развёртывание, Exness demo, два окна desktop и нагрузочные замеры остаются отдельным этапом. Условия и свидетельства для записи перечислены в [Runtime Acceptance Checklist](STAGE_7_RUNTIME_ACCEPTANCE_CHECKLIST.md).

Порядок проверки нового образа и регистрации каталога для каждого брокера приведён в [runbook MAIN](MT5_GATEWAY_BOOTSTRAP_RUNBOOK.md). Реальное подключение новой сборки остаётся BLOCKED до стендовой проверки.
