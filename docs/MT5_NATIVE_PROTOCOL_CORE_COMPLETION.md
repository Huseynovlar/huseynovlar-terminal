# MT5 Native Protocol Core и Account Gateway

Локальный кандидат для диагностики Exness и восстановления регистраций. Рабочая ветка `main`, исходная ревизия `a46f23da494ec44cfc2dab3312e97ff03b243f9e`. Статус финансовой поставки — **BLOCKED_RUNTIME**. Отдельные доказательства для DEMO, REAL USD и REAL USC ещё предстоит получить.

## Наблюдения Exness

Приложенный `native-gateway-report.json` содержит снимок от **11 декабря 2026, 11:38:29 UTC**. Для Exness-MT5Trial15 в нём зафиксированы успешный вход в WSS, активный lease, согласованность ожидаемых server/company и маркер Investor Mode. Сборка сервера 6230 вернула 168 байт на login и 6496 байт на CMD3, включая базовые 816 байт и расширение 5680 байт с девятью группами. CMD3 содержит `kind=1` (DEMO), флаги `0x6b` и валюту USD с двумя знаками. Независимое подтверждение отсутствует, свежего опубликованного финансового снимка и watermark в отчёте нет. Последнее слово ответа login отличается от запрошенного логина. Поле логина в модели клиента связано с исходным запросом, а согласованность server/company подтверждает проверку назначения внутри Gateway.

Сохранённое CMD5-окно `1794528000..1794614400` соответствует 13–14 ноября 2026 UTC. Оно содержит явно пустые секции сделок и ордеров. Приведённые в задании 2551 декодированная сделка за 31 ответ относятся к накопленным счётчикам другого наблюдения. Они могут включать повторы и пересечения окон. Для сверки нужна существующая история от 8 декабря с точными UTC-границами и независимой выпиской того же счёта.

## Внешние реализации и применимость

| Источник и лицензия | Проверенные участки | Результат для Gateway |
| --- | --- | --- |
| [voorz/mtapi](https://github.com/voorz/mtapi/tree/5fa9cb411aadaeac2e5d049c11291dd76518e762), MIT, закреплённый SHA совпал с прочитанным upstream HEAD | Сессия, `BuildCommand`, `ParseSeries`, базовые account/history/quote layouts и каталог | Сохранено существующее ядро. Локальные строгие проверки, изоляция поколений и разрешённые команды применяются поверх закреплённой основы. |
| [mt5direct](https://github.com/rhamaxv/mt5direct/tree/3fc6703d5e7410ac930a8cf810a30512c1ec9118), MIT | `src/mt5direct/services/account.py:get_account_summary`, `parsers/{account,history,positions,orders}.py`, `discovery.py` | Сводка складывает booked balance, credit и прибыль позиций. Оценка позиции и margin через объём, контракт, цену и leverage пригодна лишь как частная гипотеза. Механизм `__terminal_params` даёт кандидатов. Разметка ордера подтверждает fill policy. |
| [pymt5](https://github.com/cloudquant/pymt5/tree/d82fc012e364f412b11ce6908ff8e4456d861cd7), MIT, [mt5-web-client 1.1.0](https://pypi.org/project/mt5-web-client/1.1.0/), [protocol reference](https://pymt5.readthedocs.io/en/stable/protocol_reference.html), [API](https://pymt5.readthedocs.io/en/stable/api.html) | `pymt5/_parsers.py:_parse_account_response`, `_account.py:get_account_summary`, `schemas.py:ACCOUNT_WEB_MAIN_SCHEMA`, `docs/command_coverage.rst` | Подтверждает kind, базовую разметку CMD3, кандидатов для уровней margin и поля ордера. Свойства `acc_profit` и Magic требуют независимой сверки на Exness 6230. Значения нулевого Margin при отсутствии источника для Terminal неприменимы. Нумерацию отдельных событий для 6320 нужно проверять на целевом build. |
| [metatrader5-go](https://github.com/n0wsh/metatrader5-go/tree/4136708482a1126781a327f49e0a084dbb074c69), MIT, [pkg.go.dev](https://pkg.go.dev/github.com/n0wsh/metatrader5-go/webterm) | `webterm/account.go`, `types.go:newAccount`, `schemas.go`, `history.go`, `closed_positions.go`, `sltp.go` | Login заполняется из запроса. Независимая сверка структуры 356-байтового ордера подтверждает индексы 7–9. История и SL/TP имеют fixtures. |
| [broker-wire](https://github.com/Jordan-Hall/broker-wire/tree/2fba380c98c97f308e33bb31bb23dbdb991ad881), Rust, MIT | `wire-webterm/src/{parse,browser_book,browser_history}.rs`, `parse_account` | Содержит гипотезы Magic position/order/deal по смещениям 172/224/240. Парсер account интерпретирует credit на offset 17 как Equity и при необходимости подставляет Balance. Для доказательной финансовой публикации такой источник недостаточен. |
| [MT5WebAPIGO](https://github.com/iamocap/MT5WebAPIGO/tree/e7768e353e8a94cd71230f046dceb5a6524f920d), proprietary, коммерческое использование требует разрешения | `MT5WebAPI/{account,history_handler}.go` | Отдельный Manager/Web API требует серверного доступа. Совместимость с розничным Investor Password не установлена. |
| [MetaApi Python SDK](https://github.com/metaapi/metaapi-python-sdk/tree/38252d95f130fc63cc3562cf04d311ee24091bb7), условия сервиса и [MTsocketAPI SDK](https://www.mtsocketapi.com/sdk/) | Облачная регистрация аккаунта MetaApi и SDK для прикладного API. MTsocketAPI документирует клиентские интерфейсы, в том числе C++ | Публичного независимого аттестатора retail Exness для сессии Terminal не установлено. Передачи credentials дополнительно требуют отдельного решения владельца. Исследованные прикладные API не дают двоичных fixtures целевого WSS. |
| [vdemydiuk/mtapi](https://github.com/vdemydiuk/mtapi), [Vario23/Mt-connector](https://github.com/Vario23/Mt-connector), [mobjoy0/mt5-bridge](https://github.com/mobjoy0/mt5-bridge) | Предварительная проверка архитектуры C#/MQL, Java/TypeScript и JS/EA | Нативный retail WSS и достаточные финансовые fixtures в этой проверке не установлены. Код этих проектов не использован. |

В Go добавлена интерпретация уже присутствовавших `OrderSchema` полей 7, 8 и 9 по смещениям 152, 156 и 160. Используются локальные `ParseSeries` и модель Order. Совпадение схем проверено по трём внешним реализациям и локальным fixture. Внешний код и браузерные ресурсы в репозиторий не переносились.

## Публичный клиент MetaQuotes и расчёты

Проверены публичные HTML и JS `/terminal`, включая `__terminal_params` и бинарный обработчик. Активы `5S496y-p.js` и `DJbql8MH.js` совпали с SHA-256 в действующем runbook. Первый — `a12dc1a075722f2af2f54e96392d9d02a20fed17b8ec68fe46c0176f3f93c6f1`, второй — `2e3dfd9c325a37362704dd2380db59cb4a301277df62df1cc54ac8296b56f715`. Функции и имена ниже относятся только к этому артефакту. Выполнение под авторизованным аккаунтом в рамках этой проверки не проводилось. [MetaQuotes WebTerminal](https://web.metatrader.app/terminal) · [Exness WebTerminal](https://www.exness.com/webterminal/) · [сохранённое описание протокольных доказательств](MT5_NATIVE_ACCOUNT_GATEWAY_RUNBOOK.md#protocol-evidence-and-independent-verification)

- Инициализация CMD3 заполняет `kind`, flags, Balance, Credit, Currency и Currency Digits. Getter account берёт login из состояния запроса. Getter различает REAL (0), DEMO (1), contest (2) и preliminary (3). В Gateway ожидаемый REAL теперь принимает только kind 0, сохраняя независимый допуск.
- DTO `getAccount()` содержит Equity, Margin, Free Margin, Initial/Maintenance Margin, Profit, Commission, Storage, Assets, Liabilities и Collateral. В исследованном клиенте они формируются отдельными вычислителями. Наличие свойства в DTO не определяет смещение в CMD3.
- Одна ветвь Equity (`Bo`) последовательно нормализует объединение Balance, результата позиций, Credit и дополнительных балансовых компонентов. Варианты Free Margin включают Equity минус Margin и расчёт от Balance с поправками режима. Функции Margin Level используют Equity/Margin или Equity с дополнительной поправкой. Локальный ноль при отсутствии margin создаётся конкретной ветвью UI. Floating учитывает storage вместе с прибылью позиций.
- Для переноса точного расчёта нужны одновременно зафиксированные account/position/order, все активные правила и тира extension, спецификации символов, направление цен, курсы конверсии, точность и порядок нормализации. Для Margin нужно покрыть режимы инструмента, dynamic leverage, netting/hedging, hedge/maintenance, pending orders и blocked funds. Для P&L нужны commission, swap, fees, правила конверсии и раздельные начисления. Привязка этих входов и паритет выходов для каждого режима остаются открыты. Универсальный расчёт в публикационный тракт не добавлен. [MetaTrader Margin Calculation](https://www.metatrader5.com/en/terminal/help/trading_advanced/margin_forex) · [MetaTrader Trading](https://www.metatrader5.com/en/terminal/help/trading/performing_deals)

## Матрица протокола

`Tx` / `Rx` обозначают направления относительно клиента. Общий wire слой валидирует границы кадра и ответа, раскладывает LE поля и строки UTF-16LE. Прикладные структуры используются после HTTPS/WSS TLS и собственного бинарного handshake. Build в CMD3 сохраняется в диагностике. Валидаторы распознают формы структур, а полный реестр совместимости сборок требует дополнительных broker fixtures.

| CMD | Направление и структура | Покрытие |
| --- | --- | --- |
| 0 | Tx/Rx, этап установления сессионного ключа | Используется в read-only сессии. |
| 2 | Tx, завершение | Поддерживается существующим клиентом. |
| 3 | Tx/Rx, базовый record 816 и опциональное вложенное extension | Exness 6230 наблюдался. Account record сам по себе не подтверждает login и вычисленные суммы. |
| 4 | Tx/Rx, `u32` counts, 344-байтовые позиции, 356-байтовые ордера | Валидируемая совместная выборка в собственном ответе. |
| 5 | Tx/Rx, две LE `u32` UNIX UTC seconds. Ответ содержит сделки по 356 байт, опциональная секция ордеров по 356 байт | Исторические ответы наблюдались. Неизвестное покрытие архива сохраняется. |
| 6 | Tx запрос списка символов по данным pymt5 | В allowlist отсутствует, форма на 6230 не подтверждена. |
| 7 / 8 | Tx subscription / Rx quote, schema 50 байт | Декодируется Bid/Ask и локальное время приёма. Broker tick timestamp, Last и объёмы не приняты. |
| 9 / 10 | Tx запрос групп символов и Rx торговая транзакция по данным pymt5 и mt5direct | Параметры и доступность на целевой сборке не подтверждены. |
| 11 | Tx/Rx bars, `rates` в `market.go` с контрольными размерами | Офлайн fixtures OHLC/TickVolume/Spread, брокерский паритет и полная история отдельно. |
| 13 | Rx обновление символа по данным pymt5 | Значение и структура на 6230 неизвестны. |
| 14 / 22 | Rx сигналы обновления account/position в текущем wire-слое | Сигнал перечитать снапшот. Внешние источники присваивают 22 иное назначение. Tx исключён из allowlist. |
| 15 | Rx короткий system notice при login. Зафиксирован класс участка из четырёх байт | Обработчик пропускает ограниченное число валидных notice. Значение ненулевого payload не принято. |
| 17 / 18 | Rx спецификация символа, record 1696 байт / Tx запрос spec | Частичное декодирование поддержано, финансовая применимость всех параметров открыта. |
| 19 | Rx кандидат trade event в исходном wire | Исходящая торговая команда 12 заблокирована read-only allowlist. Публикация полей события не добавлена. |
| 20 / 23 | Tx запрос spread и Rx book push по данным pymt5 | Номер, направление и контракт на 6230 требуют доказательств. |
| 28 | Tx/Rx login в текущем поколении WSS | На 6230 ответ 168 байт. Хвост диагностируется без раскрытия значения. |
| 29 | Tx/Rx инициализация сессии по данным pymt5 | Назначение для 6230 неизвестно. |
| 34 | Tx/Rx сжатый каталог, запись 526 байт | Декодер с проверкой размера и fixtures. Состав конкретного каталога следует сверить в отдельной рыночной сессии. |
| 41 / 42 / 44 | 42 — notification в локальной схеме. Pymt5 описывает запросы параметров трейдера (41) и ссылок компании (44) | Payload и публикация 41/42/44 требуют доказательств. |
| 51 | Tx/Rx heartbeat с пустым успешным echo | Отдельный счётчик, свежесть финансов проверяется отдельно. |

## Матрица происхождения финансовых полей

Индексы приведены с нуля по `mt5_native/internal/wire/wire.go`. `B` означает broker-reported наблюдение в сессии. `L` означает локально производное значение. `V` требуется для финансовой публикации через текущий независимый контракт. `U` означает unavailable или неподтверждённое назначение. Цены и суммы на wire представлены finite binary64. Точность цены следует спецификации инструмента, суммы относятся к native currency счёта. Исходные числа сохраняют знак. Декодер не вводит дополнительного округления результатов сверки. Signed tickets сохраняются как int64. JS-потребители имеют строковый идентификатор там, где он предусмотрен существующим контрактом. Объём в лотах равен wire `u64 / 100000000`. Время UTC собирается из секунд и миллисекунд при допустимом timestamp. Протокольные флаги и категории передаются как raw enums, без принятия непроверенных бизнес-значений.

| Поля | Источник и состояние |
| --- | --- |
| Account Login, Server, Broker, Account Name | Login из запроса `L`. CMD3 server 10, company 11, name 8 — `B`. Настоящий login и полномочия той же сессии требуют `V`. |
| Account type и permissions | CMD3 kind 0, flags 1 — `B`. Investor bit `0x0008`, отдельно прочитаны trade disabled, read-only и password reset. Kind DEMO/REAL проверяется при сопоставлении назначения. Contest и preliminary отклоняются. Финансовая публикация требует `V`. |
| Balance, Credit, Currency, Currency Digits, Leverage | CMD3 3, 4, 5, 6, 7 — `B`. Currency — native ISO/код брокера, digits — число знаков, leverage — целое отношение. Для канонического снимка требуется `V`. |
| Margin Call / Stop Out | CMD3 16/17 — наблюдаемые пороги `B` без перевода в проценты или деньги. Режим порога, единицы и значение каждого в исполняемом профиле сверяются отдельно. |
| Equity, Margin, Free Margin, Margin Level, Floating P&L | Клиентские вычисления `L` в официальном WebTerminal, текущие суммы Gateway требуют `V`. Диагностические скаляры CMD3 и extension остаются кандидатами `U`. |
| Realized P&L и Today P&L | Канонические расчёты Terminal `L` из верифицированной истории и свежего снимка. Today требует также committed coverage UTC-дня. Валюты приводятся по существующему правилу Ledger. |
| Position ticket, symbol, direction, volume, open/current price, SL/TP | CMD4 0/4/5/10/6/7/8/9 — `B`. Direction применяется к допустимым buy/sell. SL/TP числовые, значение отсутствия трактует потребитель. |
| Position time, profit, swap, commission, reason, comment | CMD4 2+24, 11, 15, 14, 22, 18 — `B`. Неатомарный с CMD3 снимок. |
| Position identifier, Fee, Magic, status | Отдельный проверенный identifier, Fee и Magic — `U`. Принадлежность к текущему множеству открытых позиций исходит из CMD4, update hint — из RX 14/22. |
| Order ticket, symbol, type/state, initial/remaining volume, price, SL/TP, comment | CMD4/5 order 0/2/6/17/15/16/10/13/14/20 — `B`. |
| Order fill, time, origin, execution policies | CMD4/5 order 7/8/9 — `B` как raw enums fill, validity, origin. Режим исполнения инструмента требует сверки спецификации. Order Magic и семантика broker execution policy — `U`. |
| Order time, expiration, done time | CMD4/5 order 3+28, 4, 5+29 — UTC `B`. Модель допускает null. |
| Deal ticket, order ticket, position ID, symbol, type, entry, reason | CMD5 0/2/19/5/6/7/24 — `B`. Entry кодируется 0–3. Magic — `U`, отдельная сверка кандидатов нужна для отчётности по стратегиям. |
| Deal volume, price, profit, commission, swap, fee, comment, timestamp | CMD5 12/8/13/16/17/27/20/3+25 — `B`. Перед принятием `V` нужны точные выписка и coverage. |
| Deposits, withdrawals, transfers, corrections, credit, bonuses, остальные операции | CMD5 raw deal type и native components — `B`. В Ledger классификация cash impact, обе стороны перевода, отмены, бонусы и неизвестные операции требуют выписку. Успешный счётчик по типам не классифицирует направление денежного потока. |

## Доверие, публикация и история

Общая библиотека `mt5_native` применяет TLS к одобренным endpoint, привязку server/company, изоляцию поколения WSS, investor marker, строгие декодеры, read-only allowlist и ограниченную диагностику. Gateway дополнительно привязывает каждое назначение к connection UUID, owner, mode, epoch, credential claim и lease. Устаревшие ответы и повторное назначение с отличающимися полномочиями не могут продлить текущую сессию или опубликовать данные. Одна подпись транспортной стороны подтверждает доставку в Terminal, а источник финансов подтверждается отдельным proof с ограниченным scope и digest.

Для перехода на WSS-only нужны независимая первоначальная приёмка разметки, проверяемая привязка к broker login в текущей сессии, паритет повторяемых финансовых вычислений и проверяемое полное историческое окно. Приёмка одноразовой выписки не обеспечивает постоянную аттестацию. Изученная публичная Exness API исключает стандартные MT accounts. У действующего HTTPS verifier-контракта `/account` и `/proof` пока отсутствует авторитетный источник для retail Exness. Сохраняются fail-closed, независимая проверка, существующие флаги и запрет REAL admission. Ошибка `INDEPENDENT_SOURCE_UNCONFIGURED` в отчёте различает отсутствующую конфигурацию и остальные причины `INVESTOR_ACCESS_UNVERIFIED`. Значение `INDEPENDENT_SOURCE_CONFIGURED` обозначает наличие настроек, факт приёмки проверяется по состоянию и времени публикации. [Exness API](https://get.exness.help/hc/en-us/articles/27866287512476-Exness-API) · [контракт доказательств](MT5_NATIVE_ACCOUNT_GATEWAY_RUNBOOK.md#production-verifier-trust-model)

Диагностический CMD5 запрашивает сначала недавние сутки и затем проходит более ранние окна в пределах настроенного горизонта. Окна перекрываются на две минуты, а горячий хвост обновляется по собственному таймеру. Ошибка старого окна оставляет свежий хвост доступным. В отчёте хранятся последний запрос и самое свежее по границе непустое окно текущей сессии. Для обоих доступны границы, счётчики и распределение сделок по raw type 0–31 с отдельным счётчиком остальных кодов. Явно пустая секция и недоступная секция различаются. Сводка не хранит суммы, тикеты, сырые кадры или комментарии. Backend валидирует схемы, границы и сумму счётчиков, принимает до 16 KiB, хранит одну актуальную запись на соединение и выдаёт её администратору в течение действующего lease и срока свежести. Отдельное накопление на диске не добавлено. Процессные CPU/RSS и детальные причины ошибок декодера в UI остаются вне этого изменения.

Финансовая история использует существующее упорядоченное перечисление подтверждённых страниц. Gateway повторяет идентичную страницу до durable ACK, а смена epoch возобновляет её от committed backend watermark. Stage 7 проверяет manifest, курсор и идемпотентность, Ledger дедуплицирует по каноническому счёту и ticket и ставит непринятую оценку в состояние unavailable. Непустой ответ и пересекающиеся окна помогают исследованию, но полноту архива или отсутствие дыр доказывает сверка границ и точных ticket с выпиской. Диагностическое расписание не продвигает финансовый watermark. [Stage 7 transport](DATA_INTEGRATION.md#stage-7-mt5-monitoring-gateway) · [Balance Ledger](BALANCE_LEDGER.md)

Для владельца счёта существующий account-probe сохраняет приватное свидетельство по локальному пути. Офлайн `account-probe -compare-capture PRIVATE_CAPTURE -reference PRIVATE_REFERENCE` сопоставляет ожидаемые окна. Теперь `statement_windows[].deal_amounts` дополнительно принимает целый `ticket` и опциональные строки `profit`, `commission`, `swap`, `fee`. Сравнение требует совпадающие native currency и UTC-окно. Оно сравнивает точное десятичное значение короткого round-trip представления binary64 с записью выписки без округления и конверсии. Неоднозначные и незнакомые строки видны в отдельных счётчиках. Вывод для разработчика содержит только агрегаты. Приватные файлы ограничены 4 MiB каждый, требуют закрытые права, хранятся отдельно у владельца и удаляются владельцем после сверки. Веб-экспорт точных сумм и автоматическая очистка файлов локального probe в эту сборку не входят.

## Accounts & Brokers, каталог и владение

| Действие | Контракт |
| --- | --- |
| Add и Restore | Повторное Add после Disconnect восстанавливает существующий UUID, если точные server/login, owner и mode совпадают, статус desired STOPPED и credential отсутствует. Транзакция повышает epoch/version, очищает сессионные связи и сохраняет проверенные финансовые данные и историю. Уже активная или остановленная с сохранённым credential регистрация возвращает 409. |
| Replace Investor Password, Start, Stop, Reconnect, Resync History | Действующие команды и audit Stage 7, через HTTPS и существующий Inspector. Финансовый Resync зависит от LIVE и verified history. |
| Disconnect, Delete, Edit и Archive | Disconnect отзывает credential и сохраняет регистрацию. Существующий Delete канонического счёта по умолчанию отсоединяет исторические проводки и сохраняет Ledger. Edit и Archive канонического счёта остаются в меню Accounts & Brokers. Отдельные Edit, Delete и Archive регистрации до канонической привязки требуют дальнейшей реализации. |
| Diagnostics и Gateway Report | Поддержаны новые необязательные поля и старый R4 отчёт. Последнее наблюдение и самое свежее непустое окно отображаются отдельно при наличии отличий. Для ответа видны время захвата и распределение по raw codes. Строки RU/EN/AZ. |
| Server Selection, Manual Server Entry, REAL/DEMO | Используют существующий каталог, поиск точного имени и Admin approval. Форма сохраняет fencing и известность режима. |

Registry уже публикует eligible NATIVE assignments. Если `connection_ids` пуст, Pool принимает разрешённые назначения автоматически в рамках `max_sessions` от 1 до 50. Одна сессия и credential claim на каноническое назначение, отдельные reconnect/backoff, общая ограниченная history lane. Установка с `max_sessions=1` и явным фильтром требует согласованной настройки ёмкости. Справедливость подключения и per-broker limits на сыром трафике требуют измерений.

MetaQuotes discovery и официальный список Exness служат исходными подсказками. Действующий каталог проверяет имя и company, сопоставляет access point с DNS разрешённых TLS имён, проверяет сертификат и WSS upgrade без credentials, затем требует approval по точным server/mode/TLS policy. Указанные в задании 192 результата с `is_demo=0` не классифицируют режим. Failover возможен только в рамках разрешённых endpoint назначения. Смена host, alias, company и режима требует повторной проверки политики и фактической identity. Полный каталог Exness требует дальнейшей приёмки. [Официальный список Exness](https://get.exness.help/hc/en-us/articles/12232298502684-Available-trading-servers) · [операции Broker Directory](MT5_NATIVE_ACCOUNT_R4.md#broker-directory)

## REAL USD / USC и Terminal

REAL USD и USC проходят собственные этапы допуска. Для Standard, Standard Cent, Raw Spread, Zero и Pro нужны примеры соответствующих server, currency digits, leverage, расчётных режимов и history coverage. USD сохраняется в исходном масштабе. USC конвертируется в USD один раз на существующей границе Stage 7/Ledger, например 4305.99 USC → 43.0599 USD до отображения. Для иных валют Ledger требует подтверждённую котировку нужной даты. Journal и Treasury сохраняют native currency. Отсутствующие USD-оценки и непроверенные показатели отображаются как недоступные.

Accounts & Brokers, Dashboard, Portfolio, Topbar и Profile Popover должны показывать один канонический снимок. Treasury, Balance Ledger, Journal, Asset Terminal, Risk Manager, Execution Quality, Analytics, Reports, Trading Statistics и Notifications используют действующие финансовые проекции, признанный history cursor, флаг fresh и инвалидацию `ledger.updated` там, где она предусмотрена текущими потребителями. Новых источников данных для этих страниц нет. Сквозной synthetic fixture упражняет действующий ingress и Ledger, а финансовое отображение каждой поверхности по реальному счёту входит в приёмку.

## Основа Native Market Feeder

Переиспользуемые модули transport, authentication, `Symbols`, `Subscribe`, `Quote`, `Candles`, spec и reconnect уже находятся в `mt5_native`. Текущие модели и fuzz покрывают каталог, Bid/Ask, OHLC, spread свечи, tick volume свечи и частичные contract/tick параметры. Timeframe API содержит выбранные коды M1, M5, M15, M30, H1, H4, D1, W1 и MN1. Сверки требуют отсутствие/наличие Last, broker timestamps, real volume, history ticks, полный набор периодов, DOM/market depth, торговые сессии и праздники, полнота категорий и symbol mappings на Exness.

Будущий отдельный Go контейнер использует выделенные credentials и сессии, собственную подписку, ограниченные очереди и batching. Он публикует через существующий Market Ingest `/ws/mt5-feed`, соблюдая Market Data V2 для instrument identity, source, sequence, freshness, deduplication и gap recovery. Действующий Ingest проверяет отдельный feeder key и `stream_epoch`, сохраняет непрерывность данных через Redis Pub/Sub. Приоритет активных символов меняет расписание внутри feeder. Ingestion остальных продолжается независимо от страниц Terminal. Replay и гистерезис выбора источника остаются под действующими правилами Market Data V2. Exness и возможный Capital.com имеют разные source identities и декодеры. Рыночная приёмка начинается в shadow с проверкой паритета, дыр, задержки, памяти и отката, отдельно от допуска аккаунтов. [Сервис Market Ingest](../backend/app/ingest_service.py) · [Market Data V2.11](market-data-v2/MARKET_DATA_V211_ULTRA_LOW_LATENCY.md) · [машиночитаемая схема V2](../schemas/market-data-v2/protocol-v2.schema.json)

## Нагрузочные измерения

Два локальных запуска Go 1.27.5 на Apple M1, `go test ./internal/gateway -run '^$' -bench '^BenchmarkPoolStatus$' -benchmem -cpu 1`. Одна операция опрашивает агрегированное состояние синтетических supervisors.

| Сессии | Диапазон ns/op | B/op | allocs/op |
| ---: | ---: | ---: | ---: |
| 1 | 130.0–211.3 | 256 | 2 |
| 10 | 477.2–564.4 | 256 | 2 |
| 25 | 1004–1455 | 256 | 2 |
| 50 | 1821–2926 | 256 | 2 |
| 100 | 3416–3764 | 256 | 2 |

Эти измерения охватывают агрегацию статуса в одном процессе без сетевых сессий. Лимит Gateway остаётся 50. Брокерский WSS RTT, CPU/RSS, dequeue latency и справедливость при нагрузке следует снять отдельно при согласованном расширении ёмкости.

## Поставка и откат

1. После отдельного одобрения отправки и выкладки использовать действующий GitHub Actions. Проверить точный SHA, здоровье Terminal, receiver capability `native-account-stage-v4`, установленные образы, приватные config/keys/spool и ревизию базы 0018. Изменения используют существующую схему.
2. Доставить disabled Native candidate по существующему workflow с digest и квитанцией `enabled=false terminal_services=untouched`. Сначала применить Backend и Frontend через явно подтверждённый `r4_application_sha` и получить application receipt. Новый Backend принимает прежний R4 JSON. Строгий старый Backend отвергнет расширенные поля нового Gateway.
3. В согласованном окне остановить только предыдущий Gateway и запустить проверенный candidate с тем же Compose project и существующими приватными путями. Проверить конфигурацию в disabled режиме до запуска. Сохранить диагностический режим, конфигурацию разрешённых назначений и закрытые финансовые/REAL флаги. Здоровье процесса и готовность финансов проверяются раздельно.
4. При откате сначала прекратить отправку расширенных отчётов, остановив candidate и вернув прежний Gateway после проверки владельца/lease. Затем при необходимости вернуть Backend и Frontend в том же проекте, под существующей блокировкой релиза. Сохранить Ledger, credentials, миграции, даты доставки и spool. Receiver v4, flow выкладки и команды остановки/возврата описаны в существующих процедурах. [R4 поставка и откат](MT5_NATIVE_ACCOUNT_R4.md#обновление-существующего-terminal) · [R3 deployment](MT5_NATIVE_ACCOUNT_DEPLOYMENT_R3.md)

### Единая приёмка в Terminal

- В Accounts & Brokers оператор подтверждает два разрешённых DEMO назначения, по возможности на разных серверах. Проверяет точное имя каталога и отказ для неподтверждённого endpoint, Start/Stop/Reconnect, ротацию Investor Password, Disconnect и повторное Add с тем же UUID. Проверяет раздельную ёмкость и отсутствие двух владельцев. Проверяет отказ при invalid credentials, действующем trading password без Investor Mode и неправильном broker kind, используя только разрешённые тестовые учётные записи и read-only команды.
- Ведёт один журнал сессии с версиями и UTC окнами. В Inspector проверяет active lease, строение CMD3, investor flags, классы ответа login, недавний и непустой CMD5, командные счётчики, реакцию на reconnect и source status. Берёт существующие сделки за 8 декабря и независимую выписку с теми же UTC границами. Сверяет точные tickets, native currency, digits, все денежные компоненты, credited/adjusted balance operations, архивную границу, пустой промежуток и overlap после resync. Для входа в финансовый режим сначала утверждается модель независимого доказательства и доступный авторитетный источник либо отдельно утверждённый контракт WSS-only.
- Для финансовой приёмки сверяет одновременно зафиксированные Balance/Credit, Equity, Margin, Free Margin, Margin Level и позиции/ордера с официальной поверхностью. Проверяет Today P&L после полного UTC-дня, устаревание, восстановление ACK, отсутствие дублей и согласованность страниц Terminal в двух окнах. Отдельные допуски REAL USD и Standard Cent USC требуют собственных свидетельств и проверки единичной нормализации. Формулировка результата должна указывать режим, server build и принятые окна истории. [Stage 7 runtime checklist](STAGE_7_RUNTIME_ACCEPTANCE_CHECKLIST.md#native-account-gateway-r3)

## Локальная проверка

- Go unit, race detector и vet прошли. Четыре бинарника `cmd/...` собраны и проверены как статические Linux/AMD64 ELF. Fixture пула с 2 и 50 сессиями проверяет ограничение параллелизма, ротацию, reconnect и завершение.
- Fuzz прошёл по 10 секунд с двумя workers для финансовых записей, сжатого каталога символов и свечей.
- Backend Ruff прошёл. Полный pytest c локальным PostgreSQL дал 470 успешных тестов и один пропуск из-за отсутствия Caddy и Nginx. Stage 7 fixture подтвердил TLS/WSS, Ledger, ротацию и повторный Add.
- Frontend lint:safety, typecheck и Vite прошли. Node standalone дал 142 успешных теста и один fixture-зависимый пропуск. Тест с подготовленными данными выполнен в Stage 7 fixture.
- Demo acceptance tooling прошёл 14 тестов. Проверены Bash-синтаксис скриптов, YAML и зависимости jobs существующего GitHub Actions, Receiver v4 и локальный rollback с имитацией Docker. Исполнение GitHub Actions, Docker build и фактические выкладка/откат требуют внешней среды.
- Проверенный отчёт Exness подтверждает достижимость брокера в приложенном наблюдении. Полноценная финансовая публикация, сверка Margin/Equity и broker-backed UX/REAL остаются открыты.

## Изменённые части

- `mt5_native/{history.go,history_test.go,types.go}`, `internal/gateway/{capture,diagnostics_test,financial_supervisor,financial_test,session_report,supervisor,verified_source}.go`, `cmd/account-probe/{compare,compare_test}.go`.
- `backend/app/modules/mt5_monitor/{ingress,router}.py`, `backend/tests/test_native_stage7.py`.
- `frontend/src/routes/(main)/dashboard/accounts/-components/MonitorConnections.tsx`, `frontend/src/framework/i18n/{az,en,ru}.ts`.
- Настоящий документ, `DATA_INTEGRATION.md`, `PAGE_REGISTRY.md`, `UI_COMPONENTS.md`, `TERMINAL_MASTER_DEVELOPMENT_GUIDE.md` и `MT5_NATIVE_ACCOUNT_R4.md`.
