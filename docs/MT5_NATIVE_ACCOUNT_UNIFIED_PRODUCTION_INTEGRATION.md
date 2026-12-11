# Native Account Gateway · единая система счетов

Базовая ревизия аудита `10a961cf753bb2260507a5a6a1f1c6f11bc9437a`. Эта интеграция использует единственную базу PostgreSQL и существующие Stage 6, Stage 7 и Terminal WebSocket. Текущий договор финансового допуска действует до отдельного решения владельца. Материалы передачи описывают прежнее наблюдение production, когда REAL-сессия имела Investor marker, оставалась в `DIAGNOSTIC_OBSERVATION`, не публиковала финансовые снапшоты и возвращала `/readyz` 503. Рабочий лимит в том наблюдении составлял одну сессию. Текущее состояние production требует новой операторской проверки.

## Пути данных

```mermaid
flowchart LR
    M[MT5 и ExnessPanelBridge.mq5] --> B[HTTPS ingest и MT5 stream]
    N[Native Go Gateway] --> I[Stage 7 vault, lease и admission]
    I --> R[Отдельные WSS live и replay]
    R --> A[Canonical TradingAccount]
    B --> A
    B --> T[Robots и Bridge telemetry]
    B --> Q[Существующий market stream]
    A --> E[OpenPositionLive и EquitySnapshot]
    A --> D[Deal, BalanceOperation и Ledger]
    E --> P[Projection и portfolio cursor]
    D --> W[REST и события Terminal]
    P --> W
    W --> U[Accounts, Journal, Treasury, Analytics, charts и topbar]
```

**Bridge.** Accounts & Brokers создаёт `TradingAccount` и account API key. `ExnessPanelBridge.mq5` передаёт bootstrap, snapshots, сделки, Stage 6 history sync, позиции, robot telemetry и market ticks. Backend проверяет ключ активного счёта. Сделки и Ledger имеют независимые проверки идемпотентности. `ep_ipc` поставляет телеметрию EA. Для Market Ingest и Market Feeder действуют их собственные рыночные контракты. [MQ5](../mql5/ExnessPanelBridge.mq5) · [Bridge ingress](../backend/app/modules/ingest/router.py) · [Stage 6](BALANCE_LEDGER.md)

**Native.** Администратор выбирает Broker и Server из каталога и вводит Login и Investor Password. Режим передаётся из выбранной записи каталога. Backend создаёт `monitor_connection` и шифрованный credential. Gateway получает короткий однократный permit, а claim, lease, epoch и session binding ограждают каждую сессию. После финансового допуска Stage 7 принимает snapshot и связывает canonical UUID. Reconnect, rotation, stop/start, transfer с подтверждением освобождения и restore той же регистрации сохраняют связь и историю. Disconnect очищает credential. Delete архивационной регистрации сохраняет финансовую историю. [Control plane](../backend/app/modules/mt5_monitor/router.py) · [Signed ingress](../backend/app/modules/mt5_monitor/ingress.py) · [Native runbook](MT5_NATIVE_ACCOUNT_GATEWAY_RUNBOOK.md)

**Публикация.** После commit Backend выдаёт `account_update`, `positions_update`, `entity.changed` и обновления Ledger через существующий WS hub. `terminal:live` обеспечивает fanout через Redis. Финансовый пропуск восстанавливается через `/accounts/monitoring/financial-snapshot` с общим portfolio cursor и per-account cursor. Frontend применяет режим, account UUID и время наблюдения. Accounts & Brokers объединяет регистрацию и счёт после binding. Journal, Treasury и Analytics обновляют выбор счёта при изменении реестра и reconnect. Asset Terminal получает сделки и позиции через существующие маркеры и подписки. [API и WSS](DATA_INTEGRATION.md) · [Реестр экранов](PAGE_REGISTRY.md)

## Хранилище и идентичность

| Таблицы | Идентификаторы и запись | Чтение и сохранение |
| --- | --- | --- |
| `users`, `exness_profiles`, `trading_accounts` | UUID. Профиль связан FK, уникальная пара `mt5_login, mt5_server`. Администраторы управляют реестром установки. Текущий Backend использует общую авторизацию установки. | Accounts, аналитика, Journal и Treasury. Financial binding проверяет профиль, MT5, нормализованный логин, точное имя или разрешённый alias, валюту и режим. |
| `mt5_monitor_connections`, broker directory | UUID регистрации и уникальная пара `server, login`. Directory PK `server_key, account_mode`. `account_id` указывает на canonical UUID. Source override, pending source, epoch, lease, history interval и cursors хранятся здесь. | Stage 7 и Gateway. Каталожная политика проверяется на назначении и ingress. Историческая связь сохраняется при отключении. |
| `equity_snapshots`, `open_positions_live`, historical orders | Equity UUID, account FK и индекс `(account_id, recorded_at DESC)` на штатной схеме. Позиции уникальны по account и ticket. Historical orders ключуются по account и ticket. | Analytics, Research, Account Details, Journal и Asset Terminal. Открытые позиции заменяются атомарно выбранным источником. `0020` делает margin level nullable. |
| `deals`, `balance_operations`, `robots` | Уникальность account + deal ticket или account + Magic. Deal хранит исходные суммы и валюту. Bridge и Native проецируют сделку только после валидации. Robots остаются под Bridge. | Journal, Treasury, P&L, маркеры. При штатном удалении счёта `preserve_history=true` сохраняет сделки и движения с историческими реквизитами. |
| `ledger_accounts`, `ledger_events`, `ledger_evidence` | Ledger привязан к существующему account UUID. Event уникален по Ledger account, MT5 source и ticket. Evidence версионируется по origin, reference и digest. | Денежные изменения в `NUMERIC(38,12)`, точные компоненты в JSON. Конфликт помечается и отправляется в существующее согласование. Удаление TradingAccount сохраняет Ledger source identity. |
| Ledger anchors, coverage, runs, transfers, checkpoints, outbox | Stage 6 ведёт наблюдения, согласованные участки, переносы и ревизии. | Reconciliation и `ledger.updated`. Stage 7 доставляет наблюдения через общий сервис и сохраняет отдельно интервал полученных страниц. |
| Native reports, WSS admissions, WSS observations, permits, receipts, audit | Scope по регистрации, назначению и epoch. Receipt PK `connection_id, epoch, seq` с уникальным ID страницы внутри epoch. | Техническое состояние. Receipts разрешают безопасно ответить повторно после потери ACK. В журнале и отчётах используются сводки и коды без пароля. |

При первом binding Backend ищет существующий account внутри известных имён сервера и проверяет профиль и режим перед записью. При следующих наблюдениях Backend требует тот же UUID. Старое написание сервера у Bridge сохраняется вместе с отпечатком Ledger. Несколько совпадений требуют ручной сверки. Адресация публичного API по одному неоднозначному логину возвращает 409. Отдельные установки остаются изолированными. Совпадение точных `server, login` с противоречащим режимом блокируется существующей уникальностью.

## Владение финансовыми данными

| Данные | Основной источник | Дополнительный источник |
| --- | --- | --- |
| Balance, Equity, P&L, Margin и позиции | Bridge для существующего Bridge-счёта. Native для monitor-only или после явного перехода и свежего допуска. `source_epoch` ограждает смену, а предыдущее время авторитетного снапшота ограждает запоздалую запись. | Native хранит наблюдение и разрешённые Ledger anchors, пока Bridge владеет проекцией. Свежий Bridge в режиме secondary продолжает telemetry и обработку существующих операционных команд. |
| Deals, cash operations, fee и credit | Общий Ledger с отдельным evidence от каждого разрешённого источника. Deal и BalanceOperation используют один canonical ticket на счёт. | Равная подтверждённая Bridge-сделка может дополнить отсутствующий Magic и execution metrics. Ранее известный Magic открытой позиции сохраняется при совпадении ticket, broker symbol, стороны и времени открытия. |
| Robots, Magic, telemetry, рыночные потоки | Bridge и текущая рыночная инфраструктура. | Native `NULL` означает отсутствие подтверждённого Magic. Read-only Gateway не получает торговую роль. |

Scope Stage 6 включает действующую Bridge allowlist и счета с проверенной Native-привязкой. `0021` сохраняет включение Ledger после выдачи Bridge key и восстанавливает его для уже связанных счетов. Для общей проекции требуются совпадающие профиль, идентичность MT5 и режим. Bridge-first сохраняет авторитет Bridge. Native-first сохраняет авторитет Native при выдаче ключа MQ5, а свежий полный Bridge snapshot атомарно принимает проекцию. Equity история пишется из текущей финансовой проекции. Запись добавляется при изменении Balance, Equity или Floating P&L, при переходе источника или очередном 30-секундном контрольном интервале. При нулевой марже подтверждённого WSS-профиля margin level остаётся пустым.

Суммы Ledger сохраняются в исходной валюте. Например, `601.50 USC / 100 = 6.015 USD` до применения текущих правил вывода. Cуществующая функция сумм счёта применяет 2 знака и `ROUND_DOWN` для USC, позиционный P&L использует до 4 знаков. Исторические денежные поля берут исходную сумму из Ledger и применимый FX quote для других валют. Значение Today P&L относится к UTC-дню и требует актуальной проекции и покрытия истории текущего дня. [Правила точности](../backend/app/core/money.py) · [Правила исторической оценки](BALANCE_LEDGER.md)

## Доказательства и границы WSS-only

MetaQuotes документирует Investor Password как режим просмотра. Exness публикует привязку WebTerminal к точному серверу и признаки Investor Mode. Публичная документация описывает пользовательский процесс и свойства официального MT5. Для заключения о конкретных байтах используются локальные фикстуры, код декодера и данные handoff. [MetaQuotes authorization](https://www.metatrader5.com/en/terminal/help/startworking/authorization) · [Exness WebTerminal](https://get.exness.help/hc/en-us/articles/360017440812-WebTerminal-Trading-guide) · [Exness Investor Mode](https://get.exness.help/hc/en-us/articles/360009143992-Why-is-the-New-Order-button-gray-in-my-trading-platform) · [MQL5 Account Properties](https://www.mql5.com/en/docs/constants/environment_state/accountinformation) · [Матрица команд протокола](MT5_NATIVE_PROTOCOL_CORE_COMPLETION.md#матрица-протокола)

| Наблюдение | Гарантия и предел |
| --- | --- |
| TLS с точным SNI и проверкой сертификата | Подтверждает сетевой endpoint в рамках одобренного профиля. Внутреннее сопоставление брокером login → account остаётся доверенной операцией. |
| CMD28 и Investor marker | CMD28 подтверждает принятие запрошенных реквизитов текущим endpoint. В проверенном DEMO хвост ответа не совпал с логином. `Client.Account()` получает login из конфигурации запроса. Смена generation требует повторной проверки. |
| CMD0, CMD15, CMD28, CMD51 | Начальная авторизация, служебный обмен, вход и heartbeat. Gateway проверяет ожидаемую команду, запрос и поколение соединения. Markers сетевой активности подходят для диагностики транспорта. |
| CMD3, CMD4, CMD5, CMD14, CMD22 | CMD3 сообщает валюту, Balance, Credit, сервер, компанию и признаки роли. CMD4 отдаёт позиции и при наличии раздел активных ордеров. CMD5 возвращает deals и при наличии исторические ордера за окно в UTC. Push команды CMD14 и CMD22 инициируют свежее чтение. |
| CMD7, CMD8, CMD11, CMD17, CMD18, CMD34 | Подписка на котировки, котировки, свечи, чтение данных об инструментах и список символов. Финансовый путь использует проверенные спецификации и свежие котировки. CMD11 может использоваться для рыночных данных вне допуска. |
| Ed25519, lease, claim, digest и replay manifest | Подтверждают доверенный внутренний writer, связь capture с назначением и порядок доставки. Проверка WSS-истории в той же сессии подтверждает стабильность наблюдения. Независимость обеспечивает текущая внешняя сверка. |

### Независимая сверка предоставленных примеров

Для пересечения JSON и двух официальных выписок за 10 декабря 2026 года сопоставлены 276 уникальных сделок и 138 закрытых позиций. По 138 позициям совпали идентификаторы, секунды открытия и закрытия, стороны, символы и объёмы. Цены совпали при точности инструмента в 3 десятичных знака. У 54 ячеек отображения WSS наблюдалась погрешность до одного шага binary64. Прибыль пересечения составила 79.30 USC, наблюдаемые комиссия и swap равны нулю. Во входном WSS отмечен предшествующий депозит 213.00 USC. Первая выписка заканчивается на 292.30 USC. Вторая содержит 227 дополнительных закрытых позиций на 309.20 USC, совокупный закрытый результат 388.50 USC и баланс 601.50 USC. Дополнительные позиции выходят за окно JSON. Реальные идентификаторы и первичные документы сохранены в исходном комплекте.

Покрытие этой независимой сверки ограничено пересечением, валютой USC и указанными показателями. Отдельные брокерские deal tickets, ненулевая маржа, независимый Fee, hedge/netting и полная аттестация той же сессии требуют отдельного доказательства. DEMO из комплекта относится к другой сессии. Материалы поддерживают проверку исторических полей наблюдаемого Standard Cent профиля только в пределах этого окна. Для Standard, Pro, Raw Spread, Zero и отдельных режимов CFD, валютных конверсий и динамических ставок нужен соответствующий профиль допуска и broker-backed контроль.

### Политика Trusted DEMO

Независимая модель сверяет данные конкретного счёта с официальным отчётом и MT5 evidence либо действующим внешним верификатором. `TRUSTED_DEMO` использует другую границу доверия и отдельный ключ Ed25519. Он выключен по умолчанию. Для включения нужен заранее проверенный точный DEMO-профиль, версия политики, одобренный SNI из действующего каталога, build, wire shape, валюта, правила символов и закрытый пакет сверки двух разных DEMO-счетов. Профиль фиксирует доказательства по Profit, Commission, Swap и Fee. У обоих контрольных счетов должны отличаться login, баланс и непустые якоря одного завершённого окна UTC. Значения контрольных балансов описывают момент сверки и могут меняться.

Новый счёт использует четыре поля формы. Gateway открывает отдельный WSS для каждого счёта, проверяет Investor Mode, сборку, Server, Company, валюту и режим, дважды читает якорь и подписывает его с привязкой к assignment, claim, epoch и session generation. Backend сравнивает якорь с контрольными и уже допущенными соседями. Пустой якорь оставляет счёт в диагностике. Изменение идентичности или якоря после reconnect, расхождение повторных чтений и денежный конфликт закрывают финансовый допуск и записывают причину в audit. Выключение флага или отзыв профиля прекращает назначения и публикацию Native. Текущий Native-снимок сразу исключается из чтения, а подтверждённые записи Ledger и данные активного Bridge сохраняются.

После допуска Gateway остаётся доверенной стороной для принадлежности данных логину. Подпись Gateway удостоверяет происхождение внутри Terminal. Согласованная ошибочная маршрутизация у брокера или компрометация Gateway могут пройти повторные проверки. Часть финансового ответа CMD3 может принадлежать другому счёту при правильном историческом якоре CMD5. Пустые и усечённые окна возможны до нижней архивной границы. Поведение после смены серверной сборки требует новой сверки. На REAL сохраняется действующий независимо проверяемый путь. Автоматический допуск REAL требует отдельного решения владельца и нового доказательства идентичности.

| Финансовая возможность | Условие публикации |
| --- | --- |
| Profit, Fee, Commission, Swap, пополнения, выводы и credit postings | Декодирование CMD5 сохраняет исходные компоненты и deal ticket. Ненулевые компоненты и типы cash flow проверяются по официальному MT5 или отчёту для профиля. Данные из handoff подтверждают только наблюдавшиеся значения. |
| Balance и Credit | Суммы CMD3 в валюте счёта. `USC ÷ 100` выполняется действующим Backend при представлении в USD. |
| Floating P&L, Equity, Margin, Free Margin, Margin Level | Согласованный снимок до и после открытых позиций. Используются подтверждённые спецификации и формулы. При нулевой марже Margin Level в API и EquitySnapshot равен `null`. Причина недоступности указывается в диагностике. |
| Instrument specifications, FX, hedge margin | Требуется совпадение спецификации с профилем и свежая подтверждённая котировка для конверсии. Встречные позиции, уровни динамической маржи и открытая комиссия с неизвестной формулой блокируют вычисление. |
| Pending orders и partial closes | Активные ордера сохраняют ticket и оставшийся объём. Частичные закрытия хранятся по deal ticket и position ID. Отсутствие раздела исторических ордеров оставляет окно неподтверждённым. Независимая сверка должна включать ненулевые объёмы и повторное чтение. |

## Каталог, история и контроль при эксплуатации

- Существующий каталог ищет точные имена и подтверждённые aliases, разделяет DEMO и REAL и предоставляет доступные записи без SSH. Для проверенного SNI Native периодически отправляет подписанные наблюдения о публичных endpoints. Backend проверяет точное имя, свежесть и срок доверия, фиксирует rotation в audit и ограждает старый epoch. MetaQuotes hint не назначает режим и не разрешает выдачу пароля. Официальный открытый полный список endpoint и независимое отображение всех Exness серверов не подтверждены. Покрытие ограничено профилями текущего каталога. [Broker directory](MT5_NATIVE_ACCOUNT_R4.md)
- WSS Gateway догоняет хвост от якоря, затем чередует его с соседними окнами назад от сохранённого `history_from`. Окна ограничены 24 часами и дробятся при переполнении. На один сервер в процессе Gateway приходится один активный CMD5 со стартами минимум раз в две секунды. По умолчанию поиск идёт к нижней границе представления Unix timestamp. Переопределение `history_start` задаёт нижнюю цель. Явно пустые окна позволяют продолжить поиск. Отсутствующая секция, неполное окно и ошибка чтения оставляют разрыв и повторный запрос. Inspector показывает диапазон доставленных страниц и отдельно указывает, что начало архива не подтверждено. Ledger хранит результаты финансовой сверки по своему контракту.
- Для операторской выгрузки Inspector предлагает вчерашний день, последние 7 или 30 завершённых UTC-дней и пользовательский диапазон до 31 дня. Выбор ограничен последним завершённым UTC-днём и использует тот же предел, что и API. Этим параметром задаётся только диагностическая выгрузка.
- Два account watermarks, signed pages, spool и durable receipt используются при restart. Data freshness измеряется временами наблюдений, ACK и отчётами Gateway, с отдельными счётчиками публикаций, ошибок, повторов и history windows. Брокерское подключение, Investor marker, финансовый допуск, публикация и завершение догоняющей истории видны как отдельные состояния. Результаты двух и 50 синтетических аккаунтов на одном сервере характеризуют изоляцию и воспроизводимость, а production-лимит зависит от нагрузочной приёмки.

## Локальная проверка

| Область | Команды и результат |
| --- | --- |
| Backend / Stage 6 | `ruff check app tests ../worker` и `PYTHONPATH=.:.. pytest -q -rs -p no:cacheprovider`. 480 тестов прошли, включая Stage 7 с Go SDK. Проверка Caddy → Nginx → Uvicorn пропущена. Ей нужны оба прокси и Linux loopback `127.0.0.2`. |
| Frontend | `npm run lint:safety`, `npm run typecheck`, `node --experimental-strip-types --test src/__tests__/*.test.ts`, `npm run build:vite`. 146 тестов прошли, сценарий с динамической фикстурой проверен отдельно внутри Stage 7 TLS-теста. |
| Go | `go vet ./...`, `go test -race -count=1 ./...`, fuzzing `FuzzFinancialRecords`, `FuzzCompressedSymbolDirectory`, `FuzzCandles` по 5 секунд на цель, сборка с `CGO_ENABLED=0 GOOS=linux GOARCH=amd64` для `./cmd/account-gateway`. |
| Ресурсы | Go lifecycle с 2 и 50 синтетическими сессиями прошёл вместе с `BenchmarkPoolStatus` и `BenchmarkSignAssignmentPermit`. На Apple M1 прогон занял 19,09 с с пиком RSS 26,7 MiB. Сводка состояния для 50 workers заняла 1,61 мкс на вызов. Нагрузку Exness и контейнера измеряет отдельный Linux-прогон. |
| PostgreSQL 16 и Redis 7.4 | Цепочки `0019 → 0020 → 0021` и `0021 → 0019 → 0021`, `pg_dump`/`pg_restore` в отдельную базу, восстановление `NULL` Margin Level и Ledger scope существующих Native и Bridge счетов. Событие `account_update` доставлено между независимыми экземплярами WSS через Redis Pub/Sub. Сервисы использовали локальные Unix-сокеты. |
| Release | `bash -n` и 14 тестов deploy-скриптов, включая rollback. Четыре конфигурации прошли `docker compose config --quiet`. Проверены лимиты ресурсов и монтирование ключа только для чтения в итоговой конфигурации. Запуск контейнеров требует доступного Docker daemon. Приёмка Exness, проверка браузером и multi-window Tauri, и production-нагрузка остаются отдельными проверками. |

Проверен стенд с синтетическим Go Gateway через TLS, PostgreSQL, Ledger, API, WSS и потребителей Frontend. Среди сценариев потеря ACK после commit с повторной доставкой, два счёта REAL и DEMO, повторная авторизация, сохранение UUID и истории, ограждение устаревших назначений, отказ при неверном доступе и отключение. Проверки брокерского допуска в этом прогоне используют синтетические данные.

## Приёмка Trusted DEMO

На изолированном Linux-стенде подготовьте два существующих DEMO-счёта одного Exness-сервера. Сверьте разные логины, пароли, балансы и непустую историю в одном завершённом окне UTC до 24 часов. Привяжите каждый historical posting к ticket, времени, валюте, Profit, Commission, Swap и Fee. Для проверки расчётного профиля зафиксируйте независимые Equity, Margin, Free Margin, Margin Level, Floating P&L, Credit, instrument specifications, pending orders и partial closes. В отчёте отдельно укажите опробованные условия hedge и FX. По возможности используйте существующую историю с ненулевыми значениями. Отмечайте недоказанное поле или режим как `UNVERIFIED` и исключайте его из положительного профиля. [Сбор DEMO evidence](MT5_NATIVE_ACCOUNT_DEMO_ACCEPTANCE.md)

### Подготовка профиля

1. Зафиксируйте SHA проверяемой сборки и хеш закрытого JSON с независимой сверкой. На диагностическом этапе прочитайте `server_build`, `record_bytes`, `extension_bytes` и `extension_shape` в `native-report` для каждого счёта. Требуется одинаковая структура для обоих контролей. Храните отчёты, контрольные идентификаторы и ключи в закрытом каталоге.
2. Вычислите `wire_shape` и якоря по точным данным контрольных выгрузок, после их сверки с независимым источником. Выгрузки должны описывать одинаковый диапазон с исключённой правой границей. Команда выполняется из `backend/` в окружении проекта.

   ```bash
   umask 077
   PYTHONPATH=.:.. python - "$pilot_state/native-report-a.json" "$pilot_state/history-a.json" \
     "$pilot_state/history-b.json" > "$pilot_state/anchors.json" <<'PY'
   import json
   import sys
   from pathlib import Path
   from app.modules.balance_ledger.service import digest

   report = json.loads(Path(sys.argv[1]).read_text())["sample"]
   shape = digest({"body_bytes": report["record_bytes"], "extension_bytes": report["extension_bytes"],
                   "extension_shape": report["extension_shape"]})
   anchors = []
   for filename in sys.argv[2:]:
       sample = json.loads(Path(filename).read_text())
       deals = sorted(sample["deals"], key=lambda row: int(row["ticket"]))
       assert 0 < len(deals) <= 16000
       anchors.append({"from": sample["from"], "until": sample["until"],
                       "count": len(deals), "digest": digest({"deals": deals})})
   a, b = anchors
   assert (a["from"], a["until"]) == (b["from"], b["until"]) and a["digest"] != b["digest"]
   print(json.dumps({"wire_shape": shape, "build": report["server_build"], "anchors": anchors}))
   PY
   sha256sum "$pilot_state/independent-evidence.json"
   ```

3. Сохраните `trusted-demo-profiles.json` с объектом, где ключом служит точное каноническое имя DEMO-сервера. Каждому профилю нужны `revision`, `profile_id` действующего брокерского профиля, `tls_name`, `build`, `wire_shape`, `currency`, `currency_digits` со значением 2, `symbols` по схеме MT5 evidence, `posting_fields` со значениями `["profit","commission","swap","fee"]`, `evidence_sha256` и два `controls`. В каждом контроле укажите `login` строкой, `balance` десятичной строкой и соответствующий `anchor` из предыдущего шага. Проверенный профиль и SNI должны совпасть с записью каталога. Отдельный пилот USD и отдельная сверка USC нужны при различии профилей и формул.
4. Создайте совместимый каталог на изолированной установке. Точный сервер и его публичные endpoints подтверждаются штатным администраторским `PUT /api/v1/accounts/monitoring/catalog/approval`. Тело включает `server`, `account_mode: "DEMO"`, `company`, `profile_id`, `endpoints: [{"address":"<approved IP>:443","tls_name":"<approved SNI>"}]` и `evidence_ref`. Установите `MT5_MONITOR_DIRECTORY_TLS_NAMES` для этого SNI. Уже проверенные адреса могут обновляться подписанной discovery под тем же SNI. [Контракт каталога](MT5_NATIVE_ACCOUNT_R4.md)

### Запуск на изолированном стенде

Для диагностики и пилота используйте отдельные приватные каталоги. На корне проверенного Git checkout задайте `PRIVATE_STAND_JSON` как абсолютный путь к приватному плану по образцу `deploy/mt5-native-account/stand.example.json`. Укажите отдельный loopback-порт и обоих DEMO-клиентов одного сервера. `stand.py` строит отдельные Backend, PostgreSQL, Redis, Caddy и Frontend из проверенного Git tree. Через UI пилотной установки создайте новые назначения после подготовки каталога и включения флага в Backend. [Провижининг и диагностический стенд](MT5_NATIVE_ACCOUNT_DEMO_ACCEPTANCE.md)

```bash
umask 077
pilot_state="$(realpath "$(mktemp -d /var/tmp/stage7-native-demo.XXXXXXXX)")"
install -m 0600 "$PRIVATE_STAND_JSON" "$pilot_state/stand.json"
pack="$PWD/deploy/mt5-native-account"
python3 "$pack/stand.py" "$pilot_state" validate
python3 "$pack/stand.py" "$pilot_state" prepare
pilot_suffix="$(printf %s "$pilot_state" | sha256sum | cut -c1-16)"
stand_project="stage7-native-stand-$pilot_suffix"
export STAGE7_STATE="$pilot_state" STAGE7_REVISION="$pilot_suffix"
export STAGE7_PORT="$(jq -er .port "$pilot_state/stand.json")"
stand_compose() {
  docker compose --env-file /dev/null -p "$stand_project" -f "$pack/stand.compose.yml" "$@"
}
stand_compose config --quiet
stand_compose exec -T backend alembic current
awk -F= '$1 == "MT5_MONITOR_EXNESS_PROFILE_ID" { print $2 }' "$pilot_state/backend.env"
```

Используйте выведенный UUID для `profile_id`. Поместите подготовленный `trusted-demo-profiles.json` в `$pilot_state`. Для запроса approval сохраните в `$pilot_state/catalog-approval.json` тело из шага 4 с тем же сервером, UUID и SNI. Следующие команды отправляют approval с локальным токеном администратора стенда. Ключ и токен остаются в приватном каталоге и памяти процесса.

```bash
openssl genpkey -algorithm ED25519 -out "$pilot_state/trusted-demo-signer.pem"
openssl pkey -in "$pilot_state/trusted-demo-signer.pem" -pubout -out "$pilot_state/trusted-demo-public.pem"
install -d -m 0700 "$pilot_state/history-spool"
sudo chown 10001:10001 "$pilot_state/history-spool" "$pilot_state/trusted-demo-signer.pem"
python3 - "$pilot_state" <<'PY'
import json
import sys
from pathlib import Path

state = Path(sys.argv[1])
profiles = json.loads((state / "trusted-demo-profiles.json").read_text())
settings = {
    "MT5_MONITOR_TRUSTED_DEMO_ENABLED": "true",
    "MT5_MONITOR_TRUSTED_DEMO_PUBLIC_KEY": (state / "trusted-demo-public.pem").read_text(),
    "MT5_MONITOR_TRUSTED_DEMO_PROFILES": json.dumps(profiles),
    "MT5_MONITOR_DIRECTORY_TLS_NAMES": json.dumps(sorted({p["tls_name"] for p in profiles.values()})),
}
with (state / "backend.env").open("a") as stream:
    for key, value in settings.items():
        stream.write(f"{key}={json.dumps(value)}\n")
PY
stand_compose up -d --no-build --pull never --wait backend worker
PYTHONPATH="$pack" python3 - "$pilot_state" <<'PY'
import json
import sys
from pathlib import Path
from stand import Stand

state = Path(sys.argv[1])
stand = Stand(state)
approval = json.loads((state / "catalog-approval.json").read_text())
entry = stand.api("PUT", "/accounts/monitoring/catalog/approval", approval, token=stand.login())
assert entry["admitted"] and entry["account_mode"] == "DEMO"
PY
```

Зарегистрируйте A и B в UI. Порядок A → B и B → A проверяется по отдельным чистым прогонам. В профиле Gateway потребуется persistent spool на приватном диске. Переменная `NATIVE_MT5_TRUSTED_DEMO_SIGNER_FILE` монтирует отдельный ключ пилота.

```bash
python3 "$pack/stand.py" "$pilot_state" bind
jq --slurpfile profiles "$pilot_state/trusted-demo-profiles.json" \
  '.trusted_demo_signer_file = "/run/secrets/monitor_trusted_demo_signer"
  | .directory_tls_names = ($profiles[0] | map(.tls_name) | unique)
  | .history_spool_dir = "/var/lib/native-account/history"
  | .history_start = null
  | .max_sessions = 2 | .parallel_dials = 2 | .parallel_history = 1' \
  "$pilot_state/config.json" > "$pilot_state/config.pilot.json"
chmod 0444 "$pilot_state/config.pilot.json"
cat > "$pilot_state/spool.compose.yml" <<'YAML'
services:
  gateway:
    volumes:
      - type: bind
        source: ${NATIVE_MT5_SPOOL_DIR:?}
        target: /var/lib/native-account/history
        bind:
          create_host_path: false
YAML
export NATIVE_MT5_CONFIG_FILE="$pilot_state/config.pilot.json"
export NATIVE_MT5_READER_FILE="$pilot_state/reader"
export NATIVE_MT5_SIGNER_FILE="$pilot_state/assignment-signer.pem"
export NATIVE_MT5_BACKEND_CA_FILE="$pilot_state/backend-ca.pem"
export NATIVE_MT5_TRUSTED_DEMO_SIGNER_FILE="$pilot_state/trusted-demo-signer.pem"
export NATIVE_MT5_SPOOL_DIR="$pilot_state/history-spool"
export NATIVE_STAGE7_STAND_EDGE="${stand_project}_edge"
export NATIVE_MT5_REVISION="trusted-demo-$pilot_suffix"
native_compose() {
  docker compose --env-file /dev/null -p "stage7-trusted-demo-$pilot_suffix" \
    -f "$pack/compose.yml" -f "$pack/gateway-stand.compose.yml" -f "$pilot_state/spool.compose.yml" \
    --profile native-account "$@"
}
NATIVE_MT5_ACCOUNT_ENABLED=false native_compose config --quiet
native_compose build gateway
NATIVE_MT5_ACCOUNT_ENABLED=false native_compose run --rm --no-deps gateway \
  validate-config /run/native/config.json
NATIVE_MT5_ACCOUNT_ENABLED=true native_compose up -d --no-deps --no-build --wait gateway
native_compose exec -T gateway /native-account-gateway diagnostic-report > "$pilot_state/gateway.json"
gateway_id="$(native_compose ps -q gateway)"
docker inspect --format '{{.HostConfig.Memory}} {{.HostConfig.NanoCpus}} {{.HostConfig.PidsLimit}} {{json .HostConfig.Ulimits}}' "$gateway_id"
docker stats --no-stream "$gateway_id"
```

Проверьте пересечение списка egress с одобренными broker endpoints и доступ к изолированному Backend. Ожидаются текущие ограничения контейнера 512 MiB, 2 CPU, 64 PID, 512 FD. `/healthz` подтверждает работу процесса, `/readyz` выдаёт 200 при LIVE всех назначенных worker и догнавшем хвосте. Для прохода нужны свежие показания обоих счетов, отсутствие смешивания, стабильные canonical account UUID и согласованные Ledger/EquitySnapshot/API/WSS. Догнавший хвост и полнота архива проверяются отдельно. В пробном восстановлении открывайте только свой disposable экземпляр PostgreSQL.

| Проверка | Ожидаемый результат |
| --- | --- |
| Одновременный старт и противоположный порядок подключения | Две leases, два WSS-соединения, два UUID и два разных якоря. Данные A совпадают с независимым A и данные B с независимым B. |
| Reconnect A, затем рестарт Gateway | B сохраняет свой счёт и данные. После рестарта новые session bindings, прежние UUID, история продолжается с сохранённых границ PostgreSQL. `native_compose restart gateway` применяется только к пилотному проекту. |
| Неверный пароль A, затем правильный | Только A получает отказ или пропуск, B остаётся LIVE. После штатной ротации пароля A снова сверяет свой якорь. |
| Подмена identity, повтор фрейма старого epoch, перепутанный ответ A/B | На синтетической фикстуре подписанный старый или чужой claim отклоняется. Неверный anchor блокирует admission. Несовпадение повторного чтения и изменённый anchor при reconnect фиксируют integrity failure. Публикация по этому назначению прекращается. |
| Неполное окно, пустое окно, первоначальное пополнение, повтор ACK | Явно пустое окно не останавливает поиск. Неподтверждённый интервал остаётся виден. Совпадающие ticket учитываются один раз. Отчёт сверяется с официальной историей до первого доступного накопленного движения. |
| Native-first и Bridge-first на выделенных DEMO | Один canonical UUID и один Balance Ledger. В обоих порядках сверяются UUID, источник, Magic/Robot metadata, P&L, EquitySnapshot, Account Details, Journal, Treasury, Analytics и Asset Terminal. |

Проверьте nginx и Caddy на Linux с обоими бинарниками в PATH и доступным loopback `127.0.0.2`. Docker Compose использует `config --quiet`, чтобы исключить печать секретов.

```bash
(cd backend && PYTHONPATH=.:.. pytest -q -rs \
  tests/test_monitoring_reverse_proxy.py::test_caddy_nginx_uvicorn_over_real_connections)
stand_compose exec -T postgres pg_dump -U stage7 -d stage7 -Fc > "$pilot_state/stage7.dump"
stand_compose exec -T postgres createdb -U stage7 stage7_restore
stand_compose exec -T postgres pg_restore -U stage7 --exit-on-error -d stage7_restore < "$pilot_state/stage7.dump"
stand_compose exec -T postgres psql -X -U stage7 -d stage7_restore -c 'SELECT version_num FROM alembic_version;'
```

Для пилотного отката остановите A и B в UI и выполните `native_compose stop gateway`. Установите `MT5_MONITOR_TRUSTED_DEMO_ENABLED=false` в закрытом env, отведите пилотный ключ и перезапустите только изолированный Backend. Проверьте 403 со старым финансовым permit, отсутствие назначений Trusted DEMO и сохранение UUID, receipts, Ledger и истории. Удаление временных контейнеров выполняется в отдельном проекте по `native_compose down`. Историю, резервную копию и spool сохраните в политике хранения пилота.

## Независимая приёмка REAL Standard Cent USC и REAL USD

Проводите при выключенном Trusted DEMO в согласованной изолированной установке с отдельным ключом действующей WSS-модели (`MT5_MONITOR_NATIVE_WSS_PUBLIC_KEY` и `NATIVE_MT5_WSS_SIGNER_FILE`). Возьмите по одному существующему счёту и уже доступные позиции или старую историю для сверки. Используйте действующий per-account путь допуска в Inspector. Для каждого счёта возьмите нефрагментированное окно в UTC из WebTerminal, официальный MT5 HTML и JSON из разового read-only экспортёра. Если доказательства не содержат нужного ненулевого поля, отметьте его как `UNVERIFIED`. При отличии типа либо валюты обеспечьте отдельную привязку и историю каждого счёта. [Конфигурация действующей WSS-модели](MT5_NATIVE_ACCOUNT_R4.md) · [Процедура Inspector](MT5_NATIVE_PROTOCOL_CORE_COMPLETION.md#единая-приёмка-в-terminal) · [ExportTerminalEvidence.mq5](../deploy/mt5-native-account/acceptance/ExportTerminalEvidence.mq5)

Сверьте Broker, Server, Login, Investor Mode, canonical UUID, полные суммы в исходной валюте, денежные движения, Deal/Position/Order ID и pending orders. Для Cent проверьте отображение `USC ÷ 100` во всех финансовых страницах. Для USD проверьте единичный коэффициент. Сверьте Margin Level при нулевой и ненулевой марже, если обе ситуации представлены существующими данными. Повторите reconnect, повторную доставку и восстановление Ledger. Зафиксируйте rollback и режимы, принятые по независимым доказательствам. Операции с ордерами для этой проверки не требуются.

## Trusted REAL Pilot

`TRUSTED_REAL_PILOT` — отдельный метод Stage 7 для одной явно разрешённой регистрации Exness Standard Cent, REAL, USC. `MT5_MONITOR_TRUSTED_REAL_ENABLED` по умолчанию выключен. Поставка проходит с выключенным флагом и без пилотного ключа. Действующий индивидуальный допуск REAL сохраняется. После единовременной независимой сверки пилотного счёта reconnect использует Broker, Server, Login и Investor Password из существующего Vault. Следующий счёт, USD или иной брокер требуют отдельного утверждения.

| Контроль | Контракт |
| --- | --- |
| Идентификация | TLS ≥ 1.2 и проверка сертификата и SNI endpoint из проверенного Broker Directory. Для каждого поколения Gateway открывает отдельную брокерскую сессию и проверяет server, company, REAL, явный Investor marker, USC, точность, build и форму кадра. Команда 3 не возвращает login. Gateway сверяет login из параметров авторизации с назначением. |
| Контрольное окно | Профиль и счёт принимаются по независимо полученным финансовым материалам. Два чтения непустого окна UTC на каждой брокерской сессии должны совпасть по count и SHA256 с принятым профилем. Размер окна до 24 часов. Якорь — канонический digest `{"deals":[…]}` штатного Native export, строки сортируются по числовому ticket. |
| Изоляция | Отдельный Ed25519 signer `native-account-trusted-real`, отличный от assignment, независимых verifier/WSS и Trusted DEMO. Backend проверяет method, canonical UUID, trust ID, worker lease, credential claim, epoch, случайный session binding и digest. Pilot transport permit живёт до 30 секунд. Durable capture для той же эпохи и допуска сохраняет исходную подпись. Для replay нужен действующий заново проверенный транспортный binding. |
| Поля live | Admission status и Native report показывают `GATEWAY_SESSION` и `PROFILE_RECONCILED`, `OBSERVED_ONLY`, `UNVERIFIED` или `NOT_APPLICABLE` по полям. `APPROVED` относится к привязке сессии. Финансовую публикацию показывает `financial_snapshot_current`. Пилот допускает подтверждённое плоское состояние, пустые позиции и ордера, подтверждённую нулевую Margin и `null` Margin Level. Ненулевая маржа, открытый P&L, FX и hedge margin закрыты. Backend проверяет Equity = Balance + Credit, Free Margin = Equity и отсутствие Floating P&L в этом состоянии. USC конвертируется в USD однократно существующим механизмом. |
| Replay и ownership | Replay требует текущую финансовую сессию и подтверждённые Profit, Commission, Swap, Fee и исторические ордера. Отсутствующий компонент блокирует страницу до записи Ledger, Deal, receipt и границ. Ledger-конфликт откатывает страницу и отзывает допуск. Действующее владение Bridge и его телеметрия сохраняются. |
| Отключение | HTTPS-операция admin `revoke` закрывает допуск, повышает epoch и сбрасывает lease, claim, binding. Обновление после commit снимает текущую Native-проекцию новым курсором. Дрейф профиля или ключа, истечение и выключенный флаг сразу блокируют пилотное чтение и запись. Backend фиксирует отзыв в фоновом цикле с интервалом две секунды. Pilot live уходит от Backend через действующий WSS в обход отложенной отправки старым worker. При потере события клиент восстанавливает актуальный курсор из financial snapshot. Отзыв также доставляется штатным outbox. UUID, Vault, Ledger, принятые записи и границы сохраняются. Повторный допуск требует явной операции с новой ревизией. |

Брокерская криптографическая аттестация принадлежности финансовых ответов указанному login отсутствует. `GATEWAY_SESSION` отражает внутреннюю привязку наблюдений к назначению. Сохраняются риски ошибочной маршрутизации ответа у брокера, компрометации Gateway или ключа и неполного архива. Их ограничивают один счёт, самостоятельный ключ, срок до 72 часов, проверка якоря двумя чтениями, контроль версий сессии, независимая сверка и адресный отзыв. Внешние доказательства охватывают фактически сверенные окно и поля. [MetaQuotes](https://www.metatrader5.com/en/terminal/help/startworking/authorization) · [Exness](https://get.exness.help/hc/en-us/articles/360017440812-WebTerminal-Trading-guide)

### Доказательства USC

По 138 закрытым позициям сверены идентификаторы, стороны, объёмы, цены с точностью инструмента и суммарный Profit 79.30 USC в пересечении JSON и выписок. Commission и Swap наблюдались нулевыми на пересечении. Выписки фиксируют балансы своих окон. Материалы не подтверждают весь обязательный live-набор в WSS на едином срезе, полный Fee, исторические ордера, открытый P&L, ненулевую маржу, FX или полноту архива. Пилотный финансовый профиль production из этих материалов пока не принят.

### Операции пилота после отдельного утверждения

Согласовать точную регистрацию, материалы, срок и разрешённые поля. Проверить свободный слот в текущем лимите. Создать отдельный ключ в закрытом каталоге. Сопоставить UUID TradingAccount, UUID регистрации и UUID ExnessProfile из Directory. Если каноническая запись уже существует, взять её UUID. Если новый login/server отсутствует, выделить UUID один раз командой `uuidgen`. Arm создаст по нему мониторинговую карточку в существующем TradingAccount. Финансовые значения появятся только после проверенной сессии и сверки обязательных полей.

```bash
umask 077
openssl genpkey -algorithm ED25519 -out "$pilot_private/trusted-real.pem"
openssl pkey -in "$pilot_private/trusted-real.pem" -pubout -out "$pilot_private/trusted-real.pub"
chmod 0600 "$pilot_private"/trusted-real.{pem,pub}
jq -e --arg cid "$pilot_connection" --arg account "$pilot_account" --arg profile "$pilot_profile_id" '
 .connection_id == $cid and .account_id == $account and .profile_id == $profile and
 .broker_id == "EXNESS" and .account_mode == "REAL" and .account_type == "STANDARD_CENT" and
 .currency == "USC" and .currency_digits == 2 and .revision > 0 and
 .anchor.count > 0 and .expires_at_ms > (now * 1000) and
 .expires_at_ms - .issued_at_ms <= 259200000 and (.evidence_sha256 | test("^[0-9a-f]{64}$"))
' "$pilot_private/profile.json" >/dev/null
```

Закрытый JSON профиля содержит `connection_id`, `account_id`, `profile_id`, `broker_id`, `account_type`, `account_mode`, `company`, `server`, `login` (строка), `tls_names` (точный набор Directory), `currency`, `currency_digits`, `build`, `wire_shape` (SHA256 структуры кадров), `revision`, `evidence_sha256`, `issued_at_ms`, `expires_at_ms`, `anchor` (`from`, `until`, `count`, `digest`), `symbols: []` и `field_assurance`. Проверьте хеш закрытого артефакта независимой сверки. Для текущих материалов публикуемые поля, которым не хватает сверки, держите в `OBSERVED_ONLY` или `UNVERIFIED`. Имена полей приведены в ответе admission status.

Для live проверьте `balance`, `credit`, `profit`, `equity`, `margin`, `margin_free`, `margin_level`, `leverage`, `positions` и `orders`. Для replay — `history_profit`, `history_commission`, `history_swap`, `history_fee` и `history_orders`. Отсутствующее поле считается `UNVERIFIED`. `NOT_APPLICABLE` допускается только для `margin_level` при подтверждённой нулевой Margin. При закрытом допуске legacy-значения карточки Native-счёта не помечаются как текущие.

В отдельное согласованное окно применить приватные настройки Backend `MT5_MONITOR_TRUSTED_REAL_PUBLIC_KEY` с PEM, `MT5_MONITOR_TRUSTED_REAL_PROFILE` с компактным JSON и `MT5_MONITOR_TRUSTED_REAL_ENABLED=true`. Gateway получает ключ через `NATIVE_MT5_TRUSTED_REAL_SIGNER_FILE` с read-only mount и `"trusted_real_signer_file": "/run/secrets/monitor_trusted_real_signer"` в private JSON. Проверить `validate-config` до запуска. Изменение флага в файле конфигурации действует после загрузки этого файла Backend. Для немедленного отключения работающего процесса используйте HTTPS revoke. Ключ, доказательства и конфигурацию держите вне Git и логов. Активация выполняется отдельно от селективной поставки, для которой receiver требует выключенный флаг.

```bash
pilot_route="$api/$pilot_connection/trusted-real-pilot"
arm_key="$(uuidgen)"
curl -fsS --max-time 15 --config "$auth_curl" -X POST -H "Idempotency-Key: $arm_key" "$pilot_route/arm" |
  jq -e --arg cid "$pilot_connection" '.connection_id == $cid'
curl -fsS --max-time 15 --config "$auth_curl" "$api/$pilot_connection/wss-admission" |
  jq -e '.method == "TRUSTED_REAL_PILOT" and .identity_assurance == "GATEWAY_SESSION"'
curl -fsS --max-time 15 --config "$auth_curl" "$api/$pilot_connection/native-report" |
  jq '{state,field_assurance,financial_snapshot_current,investor_mode}'
```

**PASS** · Только утверждённая регистрация имеет пилотный допуск. При новом binding отчёт подтверждает Investor Mode и ожидаемые статусы. Диагностический профиль оставляет `financial_snapshot_current=false`. **FAIL / стоп** · Любое расхождение реквизитов, SNI, якоря, статусов, изменение ownership либо неожиданный LIVE. Отозвать пилот.

```bash
revoke_key="$(uuidgen)"
curl -fsS --max-time 15 --config "$auth_curl" -X POST -H "Idempotency-Key: $revoke_key" "$pilot_route/revoke" |
  jq -e --arg cid "$pilot_connection" '.connection_id == $cid'
curl -fsS --max-time 15 --config "$auth_curl" "$api/$pilot_connection/wss-admission" |
  jq -e '.state == "INTEGRITY_FAILURE" and .reason == "PILOT_OPERATOR_REVOKED"'
curl -fsS --max-time 15 --config "$auth_curl" "$api/$pilot_connection/native-report" |
  jq -e '.financial_snapshot_current == false and .lease_active == false'
```

**PASS** · Без перезапуска live/replay закрыты. Новый курсор снимает текущую Native-проекцию, UUID, Vault, Ledger и history cursors сохранены. Повтор с тем же Idempotency-Key возвращает тот же результат. **FAIL / стоп** · При продолжении публикации или потере состояния оградить пилотный Gateway по процедуре отката и сохранить записи для сверки.


## Runbook для huseynovlar-main

Применяется после отдельных разрешений на push, installer и production deploy. Согласовать окно без параллельных поставок. Использовать один Terminal, действующие PostgreSQL/Redis и прежние сети. Команды Bash выполняются с `set -euo pipefail` и `umask 077`. Подставлять утверждённые значения вместо `<…>`. Сохранять артефакты в закрытом каталоге. Не печатать cookies, пароли, полные Docker inspect или Compose config. На FAIL остановиться до следующего шага.

### 1. SHA, runtime и исходное состояние

На машине сборки подготовить операторские артефакты. Хеши передать оператору по отдельному утверждённому каналу.

```bash
set -euo pipefail
umask 077
stage7_sha='<APPROVED_SHA>'
test "$(git branch --show-current)" = main
git fetch origin main
git merge-base --is-ancestor origin/main "$stage7_sha"
git merge-base --is-ancestor 10a961cf753bb2260507a5a6a1f1c6f11bc9437a "$stage7_sha"
test "$(git rev-parse HEAD)" = "$stage7_sha"
test -z "$(git status --porcelain)"
case "$(git show -s --format=%s "$stage7_sha")" in release\(native-account\):*) ;; *) exit 1 ;; esac
transfer="$(mktemp -d)"
git show "$stage7_sha:deploy/scripts/deploy.sh" > "$transfer/deploy.sh"
(cd backend
 export DATABASE_URL=postgresql+asyncpg://127.0.0.1/unused PYTHONPATH=.
 test "$(python -m alembic heads)" = '0021_native_ledger_enrollment (head)'
 python -m alembic upgrade 0019_monitor_native_wss:0021_native_ledger_enrollment --sql > "$transfer/stage7.sql")
(cd "$transfer" && shasum -a 256 deploy.sh stage7.sql)
```

На сервере получить полный ID Gateway из `docker ps --no-trunc` и REAL registration UUID из штатных Accounts & Brokers. Для REAL только в наблюдении поле `account_id` может быть пустым. Отдельно зафиксировать существующий TradingAccount UUID, если он есть, иначе записать отсутствие binding. Повторно использовать этот shell или сохранить функции в закрытом операторском файле.

```bash
set -euo pipefail
umask 077
test "$(hostname -s)" = huseynovlar-main
base=/opt/huseynovlar-terminal
backup="$(mktemp -d /var/tmp/terminal-stage7.XXXXXXXX)"
cid='<REAL connection UUID>'
gid='<running gateway container ID>'
pg() {
  docker exec -i terminal-postgres sh -ec '
    export PGPASSWORD="$POSTGRES_PASSWORD"
    exec psql -XAtw -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 "$@"
  ' stage7 "$@"
}
revision() { pg -c 'SELECT version_num FROM alembic_version'; }
app_project="$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' terminal-backend)"
native_project="$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' "$gid")"
test -n "$app_project" && test -n "$native_project"
test "$(docker inspect -f '{{index .Config.Labels "com.docker.compose.service"}}' "$gid")" = gateway
gateway_name="$(docker inspect -f '{{.Name}}' "$gid")"
docker inspect -f '{{index .Config.Labels "com.docker.compose.project.config_files"}}' terminal-backend "$gid" > "$backup/compose-files"
docker inspect -f '{{.Id}} {{.Config.Image}} {{.Image}} {{.State.StartedAt}}' terminal-backend terminal-frontend terminal-market-ingest "$gid" > "$backup/images"
for state in current_tag previous_tag current_commit_epoch backend_tag frontend_tag market_ingest_tag; do
  test -s "$base/$state"
  cp -p "$base/$state" "$backup/$state"
done
test "$(docker inspect -f '{{.Config.Image}}' terminal-backend)" = "huseynovlar-terminal-backend:$(cat "$backup/backend_tag")"
test "$(docker inspect -f '{{.Config.Image}}' terminal-frontend)" = "huseynovlar-terminal-frontend:$(cat "$backup/frontend_tag")"
test "$(docker inspect -f '{{.Config.Image}}' terminal-market-ingest)" = "huseynovlar-terminal-backend:$(cat "$backup/market_ingest_tag")"
cfg="$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/run/native/config.json"}}{{.Source}}{{end}}{{end}}' "$gid")"
jq -er '.max_sessions | select(type=="number" and .>=1)' "$cfg" > "$backup/native-capacity"
protected() {
  docker ps -q | while read -r container; do
    data="$(docker inspect -f '{{.Name}} {{.Id}} {{.Image}} {{.State.StartedAt}}' "$container")"
    case "${data%% *}" in /terminal-backend|/terminal-frontend|"$gateway_name") ;; *) printf '%s\n' "$data";; esac
  done | LC_ALL=C sort
}
check_protected() { protected > "$backup/protected.now"; diff -u "$backup/protected.before" "$backup/protected.now"; }
real_state() {
  pg -v cid="$cid" <<'SQL'
SELECT c.id,c.account_id,c.epoch,c.credential_version,c.credential IS NOT NULL,c.desired,c.gateway_owner,
       c.history_from,c.history_until,c.published_cursor,a.currency,a.currency_divisor,l.id,
       (SELECT count(*) FROM ledger_events e WHERE e.ledger_account_id=l.id),
       (SELECT count(*) FROM deals d WHERE d.account_id=a.id)
FROM mt5_monitor_connections c
LEFT JOIN trading_accounts a ON a.id=c.account_id
LEFT JOIN ledger_accounts l ON l.account_id=a.id
WHERE c.id=:'cid';
SQL
}
test "$(revision)" = 0019_monitor_native_wss
protected > "$backup/protected.before"
real_state > "$backup/real.before"
test "$(wc -l < "$backup/real.before")" -eq 1
```

Сохранить прежний manifest, хеши доступных release-артефактов, пути к private JSON, Compose env и spool. Конфигурации сохранить по принятой процедуре резервирования секретов. **PASS** · SHA точный, единственная head `0021`, сервер на `0019`, проекты и теги совпадают, UUID, epoch, Ledger, Vault version и курсоры зафиксированы. **FAIL / стоп** · Неопознанный проект, тег, UUID, schema или активная сторонняя поставка.

### 2. Backup и репетиция на восстановленной копии

```bash
(
  flock -n 9
  test "$(revision)" = 0019_monitor_native_wss
  docker exec terminal-postgres sh -ec '
    export PGPASSWORD="$POSTGRES_PASSWORD"
    exec pg_dump -Fc -w -U "$POSTGRES_USER" -d "$POSTGRES_DB"
  ' > "$backup/terminal.pg.dump"
  test -s "$backup/terminal.pg.dump"
  (cd "$backup" && sha256sum terminal.pg.dump > terminal.pg.dump.sha256)
) 9<>"$base/.deploy.lock"
check_protected

# Только на утверждённом изолированном Linux-стенде, в пустой БД из private service-файла
(cd "$stand_files" && sha256sum -c terminal.pg.dump.sha256)
stand_dsn='service=terminal_stage7_restore'
pg_restore --list "$stand_files/terminal.pg.dump" > "$stand_files/restore.list"
pg_restore -w --exit-on-error --no-owner --no-privileges --dbname "$stand_dsn" "$stand_files/terminal.pg.dump"
test "$(psql "$stand_dsn" -XAtw -c 'SELECT version_num FROM alembic_version')" = 0019_monitor_native_wss
PGOPTIONS='-c lock_timeout=3000 -c statement_timeout=120000' \
  psql "$stand_dsn" -Xw -v ON_ERROR_STOP=1 -f "$stand_files/stage7.sql"
test "$(psql "$stand_dsn" -XAtw -c 'SELECT version_num FROM alembic_version')" = 0021_native_ledger_enrollment
```

На стенде запустить точные старые и новые образы с отключённым внешним трафиком. Прогнать шаги 6–10 на копии. Проверить старый Backend и Frontend на `0021` после фактической записи NULL Margin Level, NULL Magic и enrollment кандидатом. **PASS** · Dump восстановлен, UUID и исходный Ledger совпадают, старые readers/writers проходят тесты после отката, новая схема читается. **FAIL / стоп** · Ошибка backup, DDL или совместимости. Версию совместимого rollback-релиза согласовать и проверить до миграции production.

### 3. Установка receiver

Установщик сам берёт deploy lock. Выполнять вне `flock` оператора, после отдельного разрешения.

```bash
(cd "$transfer" && printf '%s  deploy.sh\n%s  stage7.sql\n' "$receiver_sha" "$sql_sha" | sha256sum -c --strict)
sudo install -m 0600 /usr/local/bin/huseynovlar-terminal-deploy "$backup/receiver-before.sh"
sudo /usr/local/sbin/huseynovlar-install-deploy-script --from-file "$transfer/deploy.sh" --expected-sha256 "$receiver_sha"
test "$(sudo sha256sum /usr/local/bin/huseynovlar-terminal-deploy | cut -d' ' -f1)" = "$receiver_sha"
test "$(SSH_ORIGINAL_COMMAND=native-account-capabilities-v4 /usr/local/bin/huseynovlar-terminal-deploy)" = native-account-stage-v4
test "$(SSH_ORIGINAL_COMMAND=r4-application-capabilities /usr/local/bin/huseynovlar-terminal-deploy)" = r4-application-v1
check_protected
```

**PASS** · Точный SHA256, оба capability и прежний runtime. Receiver допускает пары `0019/0019` и `0021/0021`. **FAIL / стоп** · Ошибка installer, проверок или защищённого runtime. При необходимости вернуть сохранённый receiver тем же installer с хешем сохранённого файла и отдельным разрешением.

После проверки receiver и отдельного разрешения на push подготовить выключенный Native-кандидат до миграции. При этой поставке `MT5_MONITOR_TRUSTED_REAL_ENABLED=false`, Gateway использует конфигурацию без пилотного ключа.

```bash
git fetch origin main
git merge-base --is-ancestor origin/main "$stage7_sha"
git push origin "$stage7_sha:refs/heads/main"
gh run list --workflow deploy-production.yml --branch main --commit "$stage7_sha" --event push
gh run watch "$native_run" --exit-status
gh run view "$native_run" --log | rg 'Native-only receipt'
# На сервере
check_protected
```

**PASS** · Run **Native Account candidate only** имеет точный SHA. Квитанция содержит `enabled=false terminal_services=untouched`, тег и digest. **FAIL / стоп** · Квитанция отсутствует, появился другой workflow или состояние protected изменилось.

### 4. Миграции под штатным lock

```bash
(
  flock -n 9
  (cd "$transfer" && printf '%s  stage7.sql\n' "$sql_sha" | sha256sum -c --strict)
  test "$(revision)" = 0019_monitor_native_wss
  real_state > "$backup/real.pre-migration"
  docker exec -i terminal-postgres sh -ec '
    export PGPASSWORD="$POSTGRES_PASSWORD" PGOPTIONS="-c lock_timeout=3000 -c statement_timeout=120000"
    exec psql -Xw -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1
  ' < "$transfer/stage7.sql"
  test "$(revision)" = 0021_native_ledger_enrollment
  test "$(pg -c "SELECT is_nullable FROM information_schema.columns WHERE table_schema='public' AND table_name='equity_snapshots' AND column_name='margin_level'")" = YES
  test "$(pg -c "SELECT count(*) FROM mt5_monitor_connections c JOIN trading_accounts a ON a.id=c.account_id WHERE (c.gateway_owner='NATIVE' OR a.api_key_prefix='monitor-only') AND NOT c.native_ledger_enrolled")" = 0
  real_state > "$backup/real.post-migration"
  diff -u <(cut -d'|' -f1-7,11-13 "$backup/real.pre-migration") <(cut -d'|' -f1-7,11-13 "$backup/real.post-migration")
) 9<>"$base/.deploy.lock"
check_protected
```

**PASS** · Утверждённый SQL применил обе миграции одной транзакцией, Margin Level nullable, enrollment заполнен, исходные UUID и Vault version прежние. Сопоставить счётчики и курсоры с продолжавшейся записью MQ5. **FAIL / стоп** · Timeout, несовпадение ревизии, UUID или Ledger. При SQL-ошибке повторно прочитать revision и baseline, на `0020` или неизвестной схеме поставку остановить.

### 5. Backend и Frontend

Ручной dispatch проводить после шага 4. Для выкладки оставить эффективные флаги `MT5_MONITOR_NATIVE_REAL_ENABLED`, `MT5_MONITOR_NATIVE_FINANCIAL_ENABLED` и `MT5_MONITOR_TRUSTED_DEMO_ENABLED` выключенными. Включение DEMO требует отдельного согласованного селективного изменения Backend после smoke-проверки. [Команды R4](MT5_NATIVE_ACCOUNT_R4.md#поставка-wss-only-на-установленный-r4) · [Подготовка профиля DEMO](#подготовка-профиля)

```bash
test "$(git ls-remote origin refs/heads/main | cut -f1)" = "$stage7_sha"
gh workflow run deploy-production.yml --ref main --raw-field "r4_application_sha=$stage7_sha" --raw-field force_full_build=false
gh run list --workflow deploy-production.yml --branch main --commit "$stage7_sha" --event workflow_dispatch
gh run watch "$application_run" --exit-status
gh run view "$application_run" --log | rg 'R4 application receipt'
# На сервере
check_protected
```

**PASS** · **R4 Backend and Frontend only** соответствует SHA Native-кандидата, квитанция содержит `scope=backend,frontend native=untouched`. Backend и Frontend healthy. **FAIL / стоп** · Обычный production run, несовпадение digest или schema, healthcheck или изменение protected. Receiver попытается вернуть прежние образы. Сверить по шагу 10.

### 6. Native Gateway в существующем Compose

Подставить `tag` и `receipt_digest` из квитанции. Старые release/env определить по baseline. Для candidates сохранить действующие mounts, TLS/assignment, Vault, spool и `max_sessions`. Проверить `jq -er .max_sessions "$new_config"` против `native-capacity` до переключения. Использовать прежний проект, без создания или правки глобальных сетей.

```bash
candidate="$base/native-account-releases/$tag"
old_release='<действующий release из baseline>'
native_env='<проверенный private env кандидата>'
old_native_env='<сохранённый private env текущего release>'
native_compose() {
  local release="$1" env_file="$2" image="$3" enabled="$4"
  shift 4
  NATIVE_MT5_IMAGE="$image" NATIVE_MT5_ACCOUNT_ENABLED="$enabled" docker compose \
    -p "$native_project" --env-file "$env_file" -f "$release/compose.yml" \
    -f "$release/compose.existing-terminal.yml" --profile native-account "$@"
}
old_image="$(docker inspect -f '{{.Config.Image}}' "$gid")"
new_image="$(jq -er '.components.native_account.image' "$candidate/release-manifest.json")"
(
  flock -n 9
  (cd "$candidate" && sha256sum -c SHA256SUMS)
  test "$(jq -er '.commit_sha' "$candidate/release-manifest.json")" = "$stage7_sha"
  test "$(jq -er '.components.native_account.digest' "$candidate/release-manifest.json")" = "$receipt_digest"
  test "$(docker image inspect -f '{{.Id}}' "$new_image")" = "$(cat "$candidate/installed-image-id")"
  test "$(native_compose "$old_release" "$old_native_env" "$old_image" true ps -q gateway)" = "$gid"
  test "$(native_compose "$candidate" "$native_env" "$new_image" false config --format json |
    jq -er '.services.gateway.volumes[] | select(.target=="/run/native/config.json") | .source')" = "$new_config"
  test "$(jq -er '.max_sessions' "$new_config")" = "$(cat "$backup/native-capacity")"
  native_compose "$candidate" "$native_env" "$new_image" false config --quiet
  native_compose "$candidate" "$native_env" "$new_image" false run --rm --no-deps gateway validate-config /run/native/config.json
  native_compose "$old_release" "$old_native_env" "$old_image" true stop gateway
  if ! native_compose "$candidate" "$native_env" "$new_image" true up -d --no-deps --no-build --wait --wait-timeout 60 gateway; then
    native_compose "$candidate" "$native_env" "$new_image" true stop gateway
    native_compose "$old_release" "$old_native_env" "$old_image" true up -d --no-deps --no-build --wait --wait-timeout 60 gateway
    exit 1
  fi
) 9<>"$base/.deploy.lock"
native_compose "$candidate" "$native_env" "$new_image" true exec -T gateway /native-account-gateway healthcheck
check_protected
```

**PASS** · Ровно один Gateway прежнего проекта, тот же лимит и protected baseline. Проверка `healthcheck` проходит. В диагностическом режиме REAL без финансового допуска `readyz` 503 допускается при совпадении с baseline. **FAIL / стоп** · Ошибка Compose, validate-config, тегов, health или расхождение лимита. При ошибке запуска вернуть прежний Gateway и выполнить проверки шага 10.

### 7. Прокси, Redis, WSS и восстановление

```bash
origin=https://terminal.huseynovlar.org
api="$origin/api/v1/accounts/monitoring"
systemctl is-active caddy
docker exec terminal-frontend nginx -t
docker exec terminal-backend python -c 'import urllib.request; assert urllib.request.urlopen("http://127.0.0.1:8000/healthz", timeout=5).status == 200'
curl -fsS --max-time 10 -o /dev/null "$origin/healthz"
docker exec terminal-redis sh -ec 'export REDISCLI_AUTH="$REDIS_PASSWORD"; redis-cli ping; redis-cli --raw pubsub numsub terminal:live'
curl -fsS --max-time 15 --config "$auth_curl" "$api/financial-snapshot" > "$backup/snapshot.before.json"
check_protected
```

На операторской машине открыть два WSS-клиента перед шагом 8. `auth_curl` — private конфигурация curl с авторизацией. `ws_cookie_file` — private файл со значением cookie `ht_access_token=…`. Секрет не передавать в URL. Команда сначала проверяет отказ без cookie. В разрешённом потоке выводит только тип, account UUID и cursor.

```bash
WS_COOKIE_FILE="$ws_cookie_file" python - <<'PYWS'
import asyncio
import json
import os
from pathlib import Path
from websockets.asyncio.client import connect
from websockets.exceptions import InvalidStatus

url = "wss://terminal.huseynovlar.org/api/v1/ws/live"
async def check():
    try:
        async with connect(url, open_timeout=10):
            raise AssertionError("unauthenticated WSS accepted")
    except InvalidStatus as error:
        assert error.response.status in (401, 403)
    cookie = Path(os.environ["WS_COOKIE_FILE"]).read_text().strip()
    async with connect(url, additional_headers={"Cookie": cookie}, open_timeout=10) as ws:
        assert json.loads(await asyncio.wait_for(ws.recv(), 10))["type"] == "welcome"
        async with asyncio.timeout(120):
            while True:
                frame = json.loads(await ws.recv())
                data = frame.get("data", {})
                if isinstance(data, dict) and frame.get("type") in {
                    "heartbeat", "account_update", "positions_update", "entity.changed",
                }:
                    print(frame["type"], data.get("account_id", ""), data.get("financial_cursor", ""), flush=True)
try:
    asyncio.run(check())
except TimeoutError:
    pass
PYWS
```

**PASS** · Caddy active, Nginx syntax OK, внутренний Uvicorn health 200, внешний HTTPS 200, Redis PONG и хотя бы один подписчик. Авторизованные WSS получают одинаковые финансовые события по ожидаемым UUID, неавторизованный отклонён. После разрыва WSS новый REST snapshot восстанавливает пропуск по account и portfolio cursor. **FAIL / стоп** · TLS/upstream, авторизация, Redis или fanout не проходят. Зафиксировать private диагностику и выяснить слой сбоя без reload защищённых прокси.

### 8. Два DEMO, canonical account и изоляция

```bash
capacity="$(cat "$backup/native-capacity")"
busy="$(pg -c "SELECT count(*) FROM mt5_monitor_connections WHERE gateway_owner='NATIVE' AND (desired='RUNNING' OR lease_expires > extract(epoch FROM now()))")"
free="$((capacity - busy))"
printf 'capacity=%s busy=%s free=%s\n' "$capacity" "$busy" "$free"
real_state > "$backup/real.pre-demo"
```

Сопоставить `free` с Gateway diagnostics. Завершающиеся workers тоже занимают слот. При `free >= 2` зарегистрировать через Accounts & Brokers два контрольных DEMO одного доверенного сервера. Проверить, что неизвестный endpoint отсутствует в доступных для выбора и отклоняется при попытке регистрации. При `free = 1` можно проверить счета последовательно, дождавшись освобождения DEMO-слота после штатного `stop`. При `free <= 0` пропустить production DEMO. При `free < 2` записать `BLOCKED_CAPACITY` для параллельного теста и провести его на согласованном изолированном Linux-стенде. Лимит 1 исключает одновременную проверку двух DEMO. Слот и регистрация REAL сохраняются.

```bash
for demo in "$demo_a" "$demo_b"; do
  for operation in status wss-admission native-report; do
    curl -fsS --max-time 15 --config "$auth_curl" "$api/$demo/$operation" > "$backup/$demo.$operation.json"
  done
done
curl -fsS --max-time 15 --config "$auth_curl" "$api/financial-snapshot" > "$backup/snapshot.demo.json"
pg -v a="$demo_a" -v b="$demo_b" <<'SQL' > "$backup/demo.canonical"
SELECT c.id,c.login,c.server,c.account_id,a.mt5_login,a.mt5_server,a.is_demo,c.source_override,
       c.epoch,c.history_from,c.history_until,l.id
FROM mt5_monitor_connections c
LEFT JOIN trading_accounts a ON a.id=c.account_id
LEFT JOIN ledger_accounts l ON l.account_id=a.id
WHERE c.id IN (:'a',:'b') ORDER BY c.id;
SQL
real_state > "$backup/real.post-demo"
diff -u <(cut -d'|' -f1-7,11-13 "$backup/real.pre-demo") <(cut -d'|' -f1-7,11-13 "$backup/real.post-demo")
check_protected
```

**PASS** · Два login, два непустых разных якоря, один сервер и два разных UUID и Ledger ID. В карточках допуск `APPROVED`, события и snapshots принадлежат только своему UUID. На стенде проверить уже подготовленный MQ5-счёт в обоих порядках присоединения источников. Ожидается один canonical UUID, один Ledger, отсутствие дублей и сохранение Bridge Magic/Robots. Сверить текущие MQ5 UUID, свежесть и Stage 6 с baseline. **FAIL / стоп** · Смешивание, дубль, смена режима/валюты, ложный LIVE, потеря MQ5-метаданных или изменение REAL. Остановить только затронутый DEMO штатной операцией, сохранить evidence.

### 9. Страницы, reconnect, resync и REAL-сверки

| Страницы | PASS для одного UTC-среза и режима |
| --- | --- |
| Accounts, Dashboard, Portfolio, Topbar | Одна каноническая карточка, соответствующие balance/equity, свежесть источника и агрегация по режиму. При отзыве неподтверждённая Native-проекция исчезает. |
| Journal, Treasury, Analytics | DEMO A и B выбираются раздельно. Сделки и движения видны один раз, итог соответствует счёту, выбор восстанавливается через reconnect. |
| Asset Terminal, Risk, Robots | Маркеры и позиции принадлежат нужному UUID. Риск сверяется с принятыми данными. Magic, Robot metadata и существующая Bridge/Stage 6 телеметрия продолжают обновляться. |

Для подготовленного DEMO выполнить reconnect и resync. Каждая команда возвращает 202. Reconnect сохраняет покрытие. Явный resync временно очищает границы в карточке, затем повторно набирает их. Сохранённые Ledger, receipts и сделки остаются в БД. Для resync сверить восстановленное окно с первоначальным; не принимать урезанное покрытие за PASS.

```bash
for action in reconnect resync; do
  curl -fsS --max-time 15 --config "$auth_curl" -X POST \
    -H "Idempotency-Key: $(cat /proc/sys/kernel/random/uuid)" "$api/$demo_a/$action" > "$backup/$demo_a.$action.json"
  for attempt in $(seq 1 30); do
    curl -fsS --max-time 15 --config "$auth_curl" "$api/$demo_a/status" > "$backup/$demo_a.status.json"
    if jq -e '.investor_session_current == true' "$backup/$demo_a.status.json" >/dev/null; then break; fi
    sleep 5
  done
  jq -e '.investor_session_current == true' "$backup/$demo_a.status.json" >/dev/null
  pg -v c="$demo_a" <<'SQL'
SELECT account_id,epoch,history_from,history_until,published_cursor
FROM mt5_monitor_connections WHERE id=:'c';
SQL
  check_protected
done
curl -fsS --max-time 15 --config "$auth_curl" "$api/financial-snapshot" > "$backup/snapshot.after.json"
pg -c 'SELECT 1 FROM ledger_events GROUP BY ledger_account_id,source,ticket HAVING count(*)>1 LIMIT 1' > "$backup/ledger.duplicates"
test ! -s "$backup/ledger.duplicates"
```

Выполнить две отдельные сверки по официальным выпискам и имеющимся read-only JSON. Получить статус и отчёт существующих регистраций `real_cent` и `real_usd`. При отсутствии USD-регистрации зафиксировать `UNVERIFIED` для USD, сохранив текущий REAL. Суммы, наблюдаемые только в WSS, не заменяют выписку. [Инструкция сверки в Inspector](MT5_NATIVE_PROTOCOL_CORE_COMPLETION.md#единая-приёмка-в-terminal)

```bash
for connection in "$real_cent" "$real_usd"; do
  test -n "$connection" || continue
  curl -fsS --max-time 15 --config "$auth_curl" "$api/$connection/native-report" > "$backup/$connection.native-report.json"
  curl -fsS --max-time 15 --config "$auth_curl" "$api/$connection/status" > "$backup/$connection.status.json"
done
real_state > "$backup/real.final"
check_protected
```

**PASS** · Отдельно для USC и USD совпадают принятые границы UTC, Balance, движения, позиции, Deal/Order/Position ID, Profit, Commission, Swap и доступный Fee. Для USC USD-представление равно сумме USC ÷ 100, для USD коэффициент 1. Непредставленное ненулевое поле отметить `UNVERIFIED`. После resync совпадают UUID, Ledger и покрытие. Существующие MQ5 сохраняют историю и продолжают публиковать. **FAIL / стоп** · Расхождение страниц, replay, валюты, Ledger, курсоров или MQ5. Сохранить старую REAL-запись, доказательства и исходную историю. Реальные торговые операции исключены.

### 10. Откат

На изолированной восстановленной копии отрепетировать откат после успешной записи Stage 7 и после имитированного сбоя каждого приложения. На production выполнять по отдельному решению. Если Trusted REAL Pilot был отдельно активирован, сначала отозвать его через HTTPS и проверить закрытие live/replay. Затем штатно остановить добавленные DEMO и дождаться освобождения их workers. Откат оставляет схему `0021`, UUID, Vault, Ledger, историю, spool и receipts.

```bash
(
  flock -n 9
  test "$(revision)" = 0021_native_ledger_enrollment
  native_compose "$candidate" "$native_env" "$new_image" true stop gateway
  export BACKEND_IMAGE_TAG="$(cat "$backup/backend_tag")"
  export FRONTEND_IMAGE_TAG="$(cat "$backup/frontend_tag")"
  export IMAGE_TAG="$BACKEND_IMAGE_TAG"
  export MARKET_INGEST_IMAGE_TAG="$(cat "$backup/market_ingest_tag")"
  test "$(cat "$base/market_ingest_tag")" = "$MARKET_INGEST_IMAGE_TAG"
  compose=(-p "$app_project" --env-file "$base/.env" -f "$base/docker-compose.yml")
  if [ -f "$base/docker-compose.override.yml" ]; then compose+=(-f "$base/docker-compose.override.yml"); fi
  docker image inspect "huseynovlar-terminal-backend:$BACKEND_IMAGE_TAG" >/dev/null
  docker image inspect "huseynovlar-terminal-frontend:$FRONTEND_IMAGE_TAG" >/dev/null
  docker compose "${compose[@]}" config --quiet
  for service in backend frontend; do
    docker compose "${compose[@]}" up -d --no-deps --no-build --wait --wait-timeout 150 "$service"
  done
  for state in current_tag previous_tag current_commit_epoch backend_tag frontend_tag; do
    cp -p "$backup/$state" "$base/$state"
  done
  native_compose "$old_release" "$old_native_env" "$old_image" true up -d --no-deps --no-build --wait --wait-timeout 60 gateway
) 9<>"$base/.deploy.lock"
real_state > "$backup/real.rollback"
check_protected
```

**PASS** · Прежние App/Gateway image IDs, прежние защищённые контейнеры, сохранённые REAL UUID, Vault version, Ledger, отсутствие потери истории и уже принятых границ. Повторить прокси, WSS и MQ5 smoke. **FAIL / стоп** · Старые контейнеры не читают данные или Gateway не восстанавливается. Применить проверенный совместимый rollback-релиз после согласования, ограждая только затронутые Native-сессии. Downgrade `0020` может отвергнуть существующие NULL, а downgrade `0021` удаляет enrollment. Restore поверх production может уничтожить записи после backup и требует отдельного решения.
## Итог финального аудита

Рабочее дерево `main` проверено относительно `10a961cf753bb2260507a5a6a1f1c6f11bc9437a`. Ни push, ни установка receiver, ни обращения к production в этой проверке не выполнялись.

| Найденный дефект | Исправление и проверка |
| --- | --- |
| Обновление связанного счёта допускало смену identity и обход проверки через алиас | Создание, PATCH и первое связывание сериализованы с Broker Directory. PATCH сохраняет spelling в Ledger для эквивалентного алиаса и возвращает 409 для смены связанного профиля, сервера, платформы, валюты и режима. Конкурентные создания с алиасом и ведущими нулями дали 201 и 409. Обе очередности MQ5/Native используют прежний UUID. |
| Replay при конфликте мог записать соседние сделки | Ledger account lock удерживается вокруг savepoint. Страница целиком откатывается, receipt и курсоры остаются на предыдущей странице. Для существующего спорного ticket сохраняется evidence, для любых спорных tickets остаётся запись аудита. Повтор принятой страницы после потери ACK идемпотентен. |
| Receiver допускал старую схему для нового Backend | После проверки digest проверяется единственная Alembic head образа. Допущены точные пары `0019/0019` и `0021/0021`. Проверены отказы на `0020`, неизвестной схеме, несовпадении, нескольких heads и откаты при сбое Backend и Frontend. GitHub workflow не изменён. |
| Ключи ограничителей history могли сохраняться после всех сессий сервера | Gateway освобождает gate после выхода последнего active или draining worker. Одновременные сессии одного сервера сохраняют общий ограничитель на чтение истории. |

Проверены scope Ledger и сохранение enrollment при выдаче Bridge API key, PostgreSQL-ограничения идентичности и ticket, nullable Margin Level, однократная нормализация USC, source ownership, Magic/Robot telemetry, live/replay fencing, spool, cursor recovery, публикация WSS, account selectors и fail-closed поведение каталога. Финансовые проверки с TLS и PostgreSQL используют синтетического брокера. Имеющаяся сверка выписок USC ограничена пересечением окон. Для REAL USD и живых двух DEMO данных приёмки пока нет.

### Результаты общего аудита до Trusted REAL Pilot

| Проверка | Команда или способ | Результат |
| --- | --- | --- |
| Backend | `ruff check app tests ../worker` и `PYTHONPATH=.:.. pytest -q -rs` с disposable PostgreSQL и `NATIVE_STAGE7_GO` | 487 passed, 1 skipped. Сквозной Stage 7 TLS включает Node-проверку Accounts & Brokers. Пропуск относится к живой цепочке Caddy/Nginx. После обновления Go повторно прошли `test_native_signed_delivery_and_lifecycle` и `test_trusted_demo_admission_and_cross_account_fencing`. |
| Frontend | `npm run lint:safety`, `npm run typecheck`, `node --experimental-strip-types --test src/__tests__/*.test.ts`, `npm run build:vite` | Lint, типы и build прошли. Standalone Node 146 passed, 1 skipped. Пропуск требует TLS fixture и прошёл внутри Backend. |
| Go | `go vet ./...`, `go test -race ./...`, три вызова `go test . -run '^$' -fuzz PATTERN -fuzztime 3s -parallel 2`, `GOOS=linux GOARCH=amd64 CGO_ENABLED=0 go build ./cmd/account-gateway` | Вся матрица прошла. Собран статический ELF Linux AMD64. Fuzz охватывает финансовые записи, каталог символов и свечи. |
| Backup и DDL | `pg_dump -Fc`, `shasum -c`, `pg_restore --exit-on-error`, `python -m alembic upgrade 0019_monitor_native_wss:0021_native_ledger_enrollment --sql`, `psql -Xw -v ON_ERROR_STOP=1` | Синтетическая копия `0019` восстановлена. SQL обеих миграций прошёл одной транзакцией. UUID, Ledger и оба курсора сохранились. |
| Обратная совместимость | Код предыдущего SHA, SQLAlchemy и Accounts API на восстановленной БД `0021` | Старый Backend прочитал NULL Margin Level и NULL Magic, выполнил старую запись snapshot и PATCH карточки. Точные Docker-образы release остаются контрольным шагом на стенде. |
| Redis/WSS | Изолированный Redis 7.4, два обработчика `LiveWebSocketHub`, два WebSocket-клиента через Uvicorn | PING, два подписчика и одинаковый `account_update` с тем же UUID/financial cursor прошли. |
| Поставка и Compose | Полный `test_selective_deploy.py`, `bash -n deploy/scripts/deploy.sh`, `docker compose config --quiet` для Terminal и Native overlay | Селективный receiver прошёл с имитацией Docker. Конфигурации Compose валидны. Локальный Docker daemon недоступен. Linux-контейнеры, живой прокси, брокер и rollback точных образов ждут приёмки. |

### Целевые локальные проверки Trusted REAL Pilot

| Проверка | Результат |
| --- | --- |
| Полный Backend | `ruff check app tests ../worker` и `PYTHONPATH=.:.. pytest -q -rs` с изолированным PostgreSQL и Go TLS fixture. 491 passed, 1 skipped. Пропущена проверка живой цепочки Caddy/Nginx из-за отсутствия исполняемых файлов. |
| PostgreSQL и TLS/WSS | В трёх синтетических сценариях проверены диагностический профиль, Native-only и существующий Bridge. Покрыты выключенный флаг, отдельный signer, отказ второй регистрации, UUID и новый binding после ротации пароля, неизвестные Margin и Fee, дедупликация replay, хранение `NULL` Margin Level и однократная конвертация USC. Отзыв без перезапуска закрывает действующий socket и публикует новый курсор. UUID, Vault, Ledger и границы сохраняются. Просроченный профиль закрывает допуск. |
| Go | `go test -race ./...`, `go vet ./...`, три fuzz-прогона по 3 секунды и статическая сборка Linux AMD64 прошли. Целевые тесты проверяют отказ неверному SNI, другому login, DEMO, отсутствующему Investor marker, дрейфу сборки и кадра, несовпадающему якорю и чужому binding. |
| Release | Проверен отказ R4 receiver при включённом `MT5_MONITOR_TRUSTED_REAL_ENABLED`. `bash -n` и Compose config прошли, ключ монтируется read-only. Alembic имеет единственную head `0021_native_ledger_enrollment`. Повторно сгенерирован SQL `0019 → 0020 → 0021`. Дополнительная миграция для пилота не требуется. |
| Frontend | Safety lint, typecheck и Vite build прошли. Node tests · 146 passed, 1 skipped. Сквозной Node fixture выполняется внутри Backend TLS-теста. |

Реальная брокерская сессия, живой Caddy/Nginx, запуск контейнеров и rollback утверждённых release-образов остаются этапами приёмки. Push, установка receiver, production deploy и активация пилота не выполнялись.

### Изменённые файлы относительно исходного SHA

Всего 54 путей относительно исходного SHA.

```text
backend/alembic/versions/0020_equity_snapshot_margin.py
backend/alembic/versions/0021_native_ledger_enrollment.py
backend/app/core/config.py
backend/app/db/models.py
backend/app/main.py
backend/app/modules/accounts/identity.py
backend/app/modules/accounts/robots_extra.py
backend/app/modules/accounts/router.py
backend/app/modules/balance_ledger/flags.py
backend/app/modules/balance_ledger/history_sync.py
backend/app/modules/balance_ledger/service.py
backend/app/modules/ingest/router.py
backend/app/modules/mt5_monitor/broker_directory.py
backend/app/modules/mt5_monitor/ingress.py
backend/app/modules/mt5_monitor/ownership.py
backend/app/modules/mt5_monitor/router.py
backend/app/modules/mt5_monitor/schema_v1.py
backend/app/modules/mt5_monitor/wss_admission.py
backend/tests/test_balance_ledger_postgres.py
backend/tests/test_mt5_monitor.py
backend/tests/test_native_stage7.py
backend/tests/test_native_wss_admission.py
backend/tests/test_selective_deploy.py
deploy/mt5-native-account/compose.yml
deploy/scripts/deploy.sh
docs/BALANCE_LEDGER.md
docs/DATA_INTEGRATION.md
docs/MT5_NATIVE_ACCOUNT_UNIFIED_PRODUCTION_INTEGRATION.md
docs/PAGE_REGISTRY.md
docs/TERMINAL_MASTER_DEVELOPMENT_GUIDE.md
docs/UI_COMPONENTS.md
frontend/src/__tests__/native-stage7-ui.test.ts
frontend/src/framework/i18n/az.ts
frontend/src/framework/i18n/en.ts
frontend/src/framework/i18n/ru.ts
frontend/src/framework/use-trading-account-options.ts
frontend/src/routes/(main)/dashboard/accounts/-components/MonitorConnections.tsx
frontend/src/routes/(main)/dashboard/accounts/-components/MonitorHistoryExport.tsx
frontend/src/routes/(main)/dashboard/accounts/-components/monitor-history-dates.ts
frontend/src/routes/(main)/dashboard/analytics/route.tsx
frontend/src/routes/(main)/dashboard/journal/index.tsx
frontend/src/routes/(main)/dashboard/treasury/index.tsx
mt5_native/internal/gateway/assignment.go
mt5_native/internal/gateway/config.go
mt5_native/internal/gateway/financial_supervisor.go
mt5_native/internal/gateway/financial_test.go
mt5_native/internal/gateway/pool.go
mt5_native/internal/gateway/session_report.go
mt5_native/internal/gateway/supervisor.go
mt5_native/internal/gateway/verification.go
mt5_native/internal/gateway/wss_source.go
mt5_native/internal/gateway/wss_source_test.go
mt5_native/internal/gateway/wss_valuation.go
mt5_native/internal/ws/security_test.go
```
