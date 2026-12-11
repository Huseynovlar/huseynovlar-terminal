# Stage 7 · Runtime acceptance

Выполнять на изолированном demo-стенде. Для каждого пункта записать версию сборки, время UTC, ожидаемый и фактический результат без секретов.

- [ ] Два Exness demo-счёта в разных слотах. Сверить login, server, company, PID, IPC и права каталогов. Проверить независимый рестарт.
- [ ] Сравнить investor и master при включённом и выключенном Algo Trading. Проверить повторный login, старый журнал и смену счёта. До подтверждения оставить verifier закрытым.
- [ ] Проверить создание, backfill, LIVE, stop, reconnect, resync и disconnect из двух окон desktop. При задержанном ACK наблюдать новые снимки, при зависшем IPC — STALE.
- [ ] Сопоставить Ledger, Treasury, Journal, позиции и итог портфеля с независимой брокерской выпиской. Проверить частичное закрытие, комиссии и переводы, USD, USC и валюту без исторического курса.
- [ ] Сравнить нагрузку при 1/5/10/20/50 слотах. Сохранить CPU, PSS, диск, размеры выборки, p50/p95/p99 отдельно для LIVE, replay и backfill.
- [ ] Проверить изолированный rollback с сохранением истории и восстановление DB с отдельно хранящимся KEK.

- [ ] На одной сборке открыть Accounts, Details, Portfolio, Dashboard, Topbar, Popover, Treasury, Journal, Risk и Chart. На одном счёте оставить только Monitoring Only, на втором подключить Bridge и Monitoring Only. Сопоставить UUID, количество позиций и общий итог в обоих окнах до и после reconnect.
- [ ] Для операции без датированного FX сверить исходную валюту и сумму с выпиской. Проверить прочерк в USD на экране и пустую ячейку в выгрузке. Для операции с подтверждённым курсом сверить USD по времени события.

Все пункты ожидают внешней приёмки. Развёртывание production требует отдельного разрешения.

- [ ] На чистых дисках пройти [проверки Broker Bootstrap](MT5_GATEWAY_BOOTSTRAP_RUNBOOK.md) для Exness и второго брокера, включая отказ до финансовой публикации. Состояние до стендовой приёмки — BLOCKED.

## Bootstrap Runtime Fix

Статус до запуска на серверном demo-стенде — **BLOCKED_RUNTIME**.

- [ ] Выполнить offline probe на Wine 11.10 Staging и MT5 x64 6380. Сравнить холодный чистый запуск и запуск с сохранённым prefix в demo-слоте. Сверить коды Win32, exit code, длительности и исчезновение wizard по факту.
- [ ] Смоделировать неотзывчивое окно, отсутствие Xvfb и падение Windows Python или MT5 на изолированных слотах. Различить стадии по безопасным событиям. После каждого отказа проверить отсутствие старого Xvfb, Windows Python, terminal64.exe и wineserver данного слота.
- [ ] Подтвердить отсутствие terminal64.exe перед запуском и ровно один экземпляр до и после инициализации SDK. Проверить отказ, смену эпохи и временный пропуск lease. Убедиться в использовании нового credential permit на каждом повторе, остановке на пятой попытке и независимости соседнего слота.
- [ ] Провести отдельную приёмку Investor Verifier по [runbook](MT5_GATEWAY_BOOTSTRAP_RUNBOOK.md#независимая-приёмка-investor-verifier), включая master, отсутствующую или неприменимую политику, неполный Journal и отключённый verifier. Сверить отсутствие финансовой публикации при отказе.
- [ ] Проверить адресное обновление и rollback только Manager и Collector на demo. Сверить digest образа, сохранённый Wine prefix, checkpoint, spool, verifier и соседние сервисы. Пройти сверку снимков и Ledger на demo после подтверждения Investor Access.

## HTTPS Reverse Proxy

- [ ] Перед применением Caddy и bundle выполнить обязательный preflight обеих подсетей. Подтвердить установку проверенного deploy entrypoint, который повторит проверку перед изменением сервисов. [Порядок обновления и отката](MT5_GATEWAY_BOOTSTRAP_RUNBOOK.md#согласованное-обновление)
- [ ] На Docker-стенде подтвердить alias `terminal-backend-proxy` → `10.247.30.11` только через `panel_proxy`. Проверить SSR через локальный Nitro и Nginx, совместимость версии Docker/Compose и недоступность порта 18443 с соседнего хоста.
- [ ] На Docker-стенде подтвердить схему HTTPS через Caddy, Nginx и Uvicorn и отказ для plain HTTP с поддельным forwarded-протоколом. Сверить ACL, loopback publish, source IP от Docker и содержимое release image. [Процедура проверки](MT5_GATEWAY_BOOTSTRAP_RUNBOOK.md#приёмка-https-reverse-proxy)
- [ ] Повторить Monitoring Only в Browser и Desktop, включая проверку Origin и ADMIN. Сверить WSS, downloads, SSR, MT5 Bridge, Market Feeder и Balance Ledger.

## Native Account Gateway R3

Статус брокерской приёмки DEMO и REAL — **BLOCKED_RUNTIME**. Локальный интеграционный тест проверяет существующие HTTPS, WSS, Stage 7 и PostgreSQL с синтетическими DEMO и REAL и независимым тестовым подписантом. Приёмку с Exness провести в существующем Terminal после отдельной авторизации. [Интеграция и Definition of Done](MT5_NATIVE_ACCOUNT_GATEWAY_RUNBOOK.md#status-and-release-gates)

- [ ] Подтвердить одно подключение Native Gateway к существующей сети Backend и маршрут HTTPS/WSS. Проверить отключённый по умолчанию сервис, закрытый `/readyz`, отдельные ключи назначений и недоступность учётных данных соседнего счёта.
- [ ] Добавить два Exness DEMO через Accounts & Brokers с Investor Password. Проверить Vault, эксклюзивное автоматическое назначение, ошибочный пароль и отказ при отсутствии признака Investor. Независимо подтвердить login, server, company, точный тип, Investor Access и привязку к той же WSS-сессии.
- [ ] Сверить Balance, Equity, Credit, Margin, Free Margin, Margin Level, Floating P&L, позиции, отложенные заявки и полный журнал сделок и ордеров с брокерским источником. Охватить USD, USC и доступные валюты, частичное закрытие, комиссии, swap, денежные операции и два пересекающихся окна UTC. Сопоставить Ledger, историю, тикеты и суммы.
- [ ] Потерять ACK после коммита, перезапустить Native Gateway, подтвердить исходные sequence и event ID в той же эпохе, отсутствие дублей и восстановление с подтверждённого checkpoint после новой эпохи. Проверить изоляцию второго счёта при rotate, stop, reconnect и disconnect.
- [ ] Сверить текущие и просроченные данные в двух окнах на страницах Accounts, Account Details, Portfolio, Dashboard, Treasury, Journal, Asset Terminal, Balance Ledger, Risk, Execution Quality и в отчётах, Topbar, Popover и уведомлениях.
- [ ] Отдельно разрешить и провести контролируемую REAL-приёмку после DEMO. Сверить её собственную брокерскую идентичность, Investor Access, WSS, финансовые значения, портфель, историю, Ledger и изоляцию от DEMO. Оформить отдельный отчёт.
- [ ] Проверить образы на amd64 и arm64, нагрузку 1/5/10/20/50 сессий, отказы DNS/TCP/TLS, перезапуск Backend и 24-часовой DEMO soak. Записать CPU, RSS, дескрипторы и задержки p50/p95/p99.
