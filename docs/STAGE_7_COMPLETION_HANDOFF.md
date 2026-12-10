# Stage 7 — состояние реализации

Продолжение от e962a86 на main. Флаг MT5_MONITOR_ENABLED по умолчанию выключен. Production deployment не выполнялся.

| Раздел спецификации | Реализация и проверка |
| --- | --- |
| 1–3. Периметр, архитектура, lifecycle | Изолированный Compose pool, один collector на счёт. Тест supervisor подтверждает три изменившихся LIVE-снимка при заблокированном ACK. Одновременные start/stop проверены на PostgreSQL. |
| 4. Credentials | Отказ verifier, изоляция scope, отзыв lease, offline KEK rotation и запрет запуска после disconnect проверены. Investor Access на настоящем MT5 остаётся BLOCKED_RUNTIME. |
| 5–6. Финансовая модель и доставка | Подписанный manifest, привязка страниц к эпохе и окну, SQLite spool, повтор потерянного ACK, две версии источника, транзакционная публикация и snapshot recovery покрыты тестами. |
| 7–8. История и API | Подтверждённое окно истории отдельно от финансовой сверки. Зарегистрированный Monitoring Only допускается автоматически при включённом Ledger. Для Bridge сохранён allowlist. Проверены canonical account, provenance, повторная доставка и контрольные суммы. |
| 9. Экраны | Accounts, Details, Portfolio, Dashboard, Topbar, Popover, Treasury, Journal, Risk и Chart используют существующие проекции. Сквозная приёмка каждого экрана на одном наборе данных с двумя источниками и без робота — IMPLEMENTED_UNVERIFIED. |
| 10. Метрики | IPC, очередь, WSS ACK, commit, Redis, UI User Timing и возраст наблюдения. Целевые latency и ёмкость требуют измерений. |
| 11–12. Проверка и поставка | Backend Ruff прошёл. Pytest 388 passed, 4 warnings, включая backup/watchdog и disposable PostgreSQL. Frontend safety lint, typecheck, Node tests и Vite build прошли. |

Обновление чистой БД через 0010–0014, повторный upgrade и pg_dump/restore проверены с контрольной строкой, epoch 3 и watermark 86400. Деструктивный downgrade отклонён. Операционный rollback сохраняет схемы и отключает gateway.

Продолжить с программной проверки всех финансовых экранов на общем сценарии и поведения валют за пределами USD/USC при отсутствии исторического курса. Затем выполнить двухоконную приёмку, investor/master на двух демосчетах, проверку Docker/Wine и измерения 1/5/10/20/50. Реальные счета и production требуют отдельного решения. Процедура приведена в [runbook](MT5_MONITORING_AND_BROKER_ACCOUNT_GATEWAY.md).
