# MT5 Native Protocol Core и Account Gateway

Рабочая ветка `main`. В составе R4 доступны расчёт на подтверждённых компонентах и защищённая историческая сверка в Terminal. Каноническая финансовая поставка имеет статус **BLOCKED_RUNTIME** до допуска брокерских источников для DEMO, REAL USD и REAL USC.

## Расчёт и сверка в Terminal

Accounts & Brokers теперь позволяет администратору запросить **сделки за завершённый день UTC**. Gateway читает день из действующей read-only сессии. Запрос и выдача привязаны к каноническому соединению, epoch, Vault claim, lease и администратору. Приватный результат шифруется в существующем Redis и выдаётся по HTTPS без кеширования. Запрос живёт три минуты, результат доступен в пределах того же срока. Лимиты — один запрос на счёт, 16000 сделок, 2 MiB. Файл содержит поля сделки с целочисленными ticket в строках, UTC timestamp, исходную валюту и десятичные суммы. Комментарии, credentials и кадры исключены. Эта выгрузка не производит запись в Stage 6 и не подтверждает watermark.

### Одна операторская сверка за 8 декабря

1. В Accounts & Brokers открыть нужное Native-соединение и в поле «Дата истории (UTC)» выбрать **2026-12-08**. Запросить сделки и дождаться кнопки скачивания. Запрос покрывает **[2026-12-08 00:00:00, 2026-12-09 00:00:00) UTC**, секунды Unix **1796688000–1796774400**. Из выписки с серверным временем сначала перевести границы и время сделок в UTC.
2. Из официальной выписки того же счёта подготовить **один JSON UTF-8**. Скопировать из выгрузки только структуру полей, а из выписки взять реквизиты и все сделки за указанный день, включая денежные операции. Использовать строковые tickets и десятичные строки в исходной валюте. Пример формы с вымышленными значениями:

   ```json
   {
     "server": "Exness-MT5Trial15",
     "login": "123456",
     "day_utc": "2026-12-08",
     "from": 1796688000,
     "until": 1796774400,
     "currency": "USD",
     "deals": [
       {"ticket": "9007199254740993", "profit": "12.34", "commission": "-0.20", "swap": "0", "fee": "0"}
     ]
   }
   ```

3. В «Сверить выписку (JSON)» выбрать этот файл. Терминал сравнивает его локально. Совпадение login, server, валюты и границ обязательно. В отчёте показываются совпавшие сделки, отсутствующие, лишние и расхождения по profit/commission/swap/fee. Точный ноль следует указывать только для подтверждённого нуля в выписке. Один успешный интервал является доказательством для этого окна и счёта.

История, которую оператор уже наблюдал на production R4, содержит 31 успешную страницу, 2551 запись и ноль ошибок по накопленным счётчикам. Для получения состава выбранного дня используется тот же CMD5 и действующая сессия. Ранее отмеченное пустое окно из другого дня не используется для приёмки 8 декабря.

### Расчётные поля

Go-код принимает в существующем ответе `/v1/mt5-native/account` либо готовые totals, либо объект `calculation`. Для расчёта требуются та же native currency, явные массивы `floating`, `equity_adjustments`, `margin_exposures`, `free_margin_adjustments` и `free_margin_base` (`equity` / `balance`). Пустые массивы явно задают отсутствие составляющих. Опциональные `price_exposures` рассчитывают стоимость позиции из lot volume, стороны, цен открытия и закрытия, размера контракта или tick size/value и эффективного курса в валюту счёта. `floating` содержит только подтверждённые денежные составляющие, которые ещё не учтены в `price_exposures`, например storage по принятому правилу.

| Результат | Расчёт и обязательные данные |
| --- | --- |
| Position P&L | Разница подтверждённых open/close с учётом стороны × лоты × contract size либо разница / tick size × лоты × tick value. Используется подтверждённая цена закрытия и направленный курс конверсии. |
| Floating P&L | Сумма оценок позиций и отдельных денежных составляющих, предоставленных источником. |
| Margin | Сумма посчитанных по активным правилам legs. Поддерживаются `forex` (лоты × контракт / leverage), `contract_price` и `contract_price_leveraged` (лоты × контракт × цена, в последнем случае / leverage), `fixed_per_lot` (лоты × подтверждённая ставка на лот). В каждом leg применяются margin rate и FX. |
| Equity | Баланс и кредит CMD3 плюс Floating P&L и явные broker adjustments. |
| Free Margin | Выбранная база Equity или Balance плюс подтверждённые корректировки режима минус Margin. |
| Margin Level | Equity / Margin × 100 в поддержанной модели. Ноль при подтверждённом нулевом Margin. |

Используется точная рациональная арифметика. Денежные итоги округляются до native currency digits, отношение Margin Level до 12 десятичных знаков. На половине шага округление идёт от нуля. Финансовый digest включает рассчитанные значения. Конверсия USC выполняется в Stage 7. Действующие risk tiers, пересчёт hedge exposure, группы перекрытия pending orders, collateral и порядок округления зависят от режима брокера. Источник должен дать конечные применимые legs и сверить вычисленный снимок. Движок поддерживает перечисленные профили входов. Для иных режимов существующий контракт принимает независимые готовые totals. [MetaTrader, retail margin](https://www.metatrader5.com/en/terminal/help/trading_advanced/margin_forex) · [MetaTrader, exchange margin](https://www.metatrader5.com/en/terminal/help/trading_advanced/margin_exchange)

### Причина блокировки и модель доверия

Для работающего подключения с активным lease, согласованным server/company и установленным Investor bit блокировку создаёт ветка `Supervisor.observe`, когда финансовый `verifiedSource` отсутствует. Она сообщает `INVESTOR_ACCESS_UNVERIFIED` после первого успешного чтения. Если `verifiedSource` настроен, этот же статус возможен при отказе `/account` или `/proof`. Отсутствие Investor bit — самостоятельная ошибка, у которой существующий код может отозвать credential. Поля Magic обязательны для существующих моделей записи и не заменяются нулём. Для `open_positions_live.magic_number` действует SQL NOT NULL.

Ни один из изученных прямых клиентов не использует внешний сервис для чтения WSS и расчёта собственной сводки. Stage 7 требует независимый ключ и подпись для **канонической записи**, потому что backend не наблюдает broker TLS-сессию Gateway. У одного Gateway есть доступ к обоим входам — credentials и декодированному снимку. Его собственная подпись не защищает финансовую базу при компрометации этого процесса или ошибке декодера. Investor bit, точный сервер и company, режим, подтверждённый broker TLS и scope команды решают задачу безопасного получения. Lease и claim подтверждают право Gateway на назначение. Они не доказывают корректность финансовой интерпретации, принадлежность к broker login по независимому ответу или полноту CMD5.

Для повседневной работы с историей теперь применяется отдельная разрешённая операция с теми же ограждениями сессии. Для автоматической финансовой записи технически применим существующий контракт с подтверждёнными компонентами расчёта и подписью над итогом. В качестве источника требуется предоставленный оператором авторитетный канал Exness, который независимо подтверждает account identity, входы и broker permissions в той же сессии и сверяет итоговый digest. Одноразовая выписка годится для приёмки окна, но не для подписи будущих снимков. Переход на модель доверия к Gateway как единственному финансовому источнику потребует отдельной приёмки протокольных полей, источника доказательства login и явного принятия изменившейся границы доверия. Текущая операция выгрузки и двигатель расчёта не меняют границу публикации.

### Сопоставление исходников и fixtures

| Проект | Что декодирует и вычисляет | Роль, identity и история | Применение |
| --- | --- | --- | --- |
| mt5direct | CMD3 читает Balance, Credit, Currency, leverage и метаданные сервера. Из CMD4 берёт прибыль позиций и оценивает Margin через lot × contract × current price / leverage. Equity складывает с Balance и Credit, Free Margin вычитает Margin, Margin Level делит на Margin. | В `parse_account` нет валидации Investor bit. Login задаёт пользователь, независимого login proof в account result нет. `get_history` шлёт CMD5 с парой LE uint32 и разбирает сделки/ордера. | Сохранена структура окна и перенесены проверенные поля порядка исполнения ордера. Упрощённые оценки не включены в публикацию. [Python source](https://github.com/rhamaxv/mt5direct/tree/3fc6703d5e7410ac930a8cf810a30512c1ec9118/src/mt5direct) |
| pymt5 | CMD3/14 дают базовую схему и tail с настройками leverage/commission. `_parse_account_response` вычисляет Equity из Balance, Credit и предполагаемого `acc_profit`. `get_account_summary` читает Margin/Free Margin/Margin Level по ключам с default zero. Fallback суммирует profit, commission и storage. | Rights & 8 наблюдает Investor, login находится в контексте авторизации. CMD4 snapshot, CMD5 deals/orders. Нет отдельной подписи account identity. | Учтены account kind, rights и проверяемые поля структуры. Дальнейший перенос — layout правил и комиссия только после сверки на 6230. [Account parser](https://github.com/cloudquant/pymt5/blob/d82fc012e364f412b11ce6908ff8e4456d861cd7/pymt5/_parsers.py) |
| metatrader5-go | `newAccount` читает CMD3 Balance/Credit/Currency/digits/Leverage и метаданные. Финансовые totals в Account отсутствуют. `newDeal` и `parseHistory` декодируют обе секции CMD5. | `flags & flagInvestor` и `flagTradeDisabled` разделены. Login передаётся из Client. Тесты constructing account, бинарный open positions fixture и тесты History/SLTP проверяют структуры и границы. | Используем подтверждённые чтение bit, UTC tickets и общую форму order. При наличии broker fixtures можно проверить позиционные и исторические идентификаторы, а также SLTP. [Go source and fixtures](https://github.com/n0wsh/metatrader5-go/tree/4136708482a1126781a327f49e0a084dbb074c69/webterm) |
| voorz/mtapi | `account.go` использует поля 4, 16 и 17 как Equity, Profit и Margin. При нулевой Equity пересчитывает Balance + Credit + Profit/Swap/Commission позиций CMD4. Free Margin отсутствует. Проверенное поле leverage 7. | Комментарий Account подтверждает отсутствие login в ответах. Используется login из cfg. Базовый Account upstream не проверяет условие Investor для публикации. CMD5 с UTC-границами и tests для wire history. | Общие протокол и transport уже являются основой. В Terminal поле 4 читается как Credit, 16/17 как пороги. HEAD upstream повторно проверен и совпадает с закреплённой ревизией. [Upstream account.go](https://github.com/voorz/mtapi/blob/5fa9cb411aadaeac2e5d049c11291dd76518e762/account.go) |
| broker-wire | `parse_account` читает CMD3, использует offset 17 для предполагаемой Equity и Balance как fallback. В исходнике отмечено, что две константы не описывают Margin/Profit. Browser book/history декодируют позиции и окна. | `parse_account` пропускает rights и использует login из вызывающего кода. Нет независимого доказательства account identity для записи в Terminal. | Дополнительные Magic offsets требуют broker evidence. Оценки Equity и нулевые fallback значения исключены из публикационного контракта. [Rust parser](https://github.com/Jordan-Hall/broker-wire/blob/2fba380c98c97f308e33bb31bb23dbdb991ad881/wire-webterm/src/parse.rs) |

Все пять прямых реализаций имеют MIT-лицензию. Head, точные ревизии, ограничения отдельных провайдеров и исходные структуры указаны ниже. У MT5WebAPIGO отдельный привилегированный Manager-протокол и proprietary-лицензия. MetaApi и MTsocketAPI работают через прикладные интерфейсы поставщиков. Их возможности получения финансов представляют другой источник и требуют отдельного соглашения об уровне доступа.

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

Владелец счёта может сопоставить ожидаемые окна и через существующий локальный `account-probe -compare-capture PRIVATE_CAPTURE -reference PRIVATE_REFERENCE`. Его `statement_windows[].deal_amounts` принимает целый `ticket` и опциональные строки `profit`, `commission`, `swap`, `fee`. Сравнение требует совпадающие native currency и UTC-окно. Оно сравнивает точное десятичное значение короткого round-trip представления binary64 с записью выписки без округления и конверсии. Неоднозначные и незнакомые строки видны в отдельных счётчиках. Вывод для разработчика содержит только агрегаты. Приватные файлы ограничены 4 MiB каждый, требуют закрытых прав, хранятся отдельно у владельца и удаляются владельцем после сверки.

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

1. Открыть действующее Exness Native-соединение в Accounts & Brokers. Скачать сделки и сопоставить один statement JSON за **2026-12-08 UTC** по процедуре выше. В отчёт приёмки записать server build, режим, native currency и четыре счётчика сверки. Нулевые значения missing, extra и mismatches подтверждают только выбранный день.
2. В той же операторской сессии при наличии авторитетного источника получить синхронный снимок официальных Balance, Credit, Floating P&L, Equity, Margin, Free Margin, Margin Level, позиций и ордеров. Источник должен доказать identity, Investor Mode и совпадение digest того же Gateway capture. Для расчётного пути дополнительно сверить применённые margin legs и цены. Повторить этот набор на разрешённых REAL USD и REAL USC до допуска соответствующего режима.
3. После принятого снимка сверить Today P&L на полностью покрытом UTC-дне. Выполнить один Reconnect и один Resync из Inspector. Зафиксировать тот же canonical account, отсутствие дублей, движение подтверждённого cursor и согласованность финансовых данных в двух окнах Terminal. [Stage 7 runtime checklist](STAGE_7_RUNTIME_ACCEPTANCE_CHECKLIST.md#native-account-gateway-r3)

## Локальная проверка

- Go unit, race detector и vet прошли. Четыре бинарника `cmd/...` собраны и проверены как статические Linux/AMD64 ELF. Fixture пула с 2 и 50 сессиями проверяет ограничение параллелизма, ротацию, reconnect и завершение.
- Fuzz прошёл по 10 секунд с двумя workers для финансовых записей, сжатого каталога символов и свечей.
- Backend Ruff прошёл. Полный pytest c локальным PostgreSQL дал 470 успешных тестов и один пропуск из-за отсутствия Caddy и Nginx. Stage 7 fixture подтвердил TLS/WSS, Ledger, ротацию и повторный Add.
- Frontend lint:safety, typecheck и Vite прошли. Node standalone дал 142 успешных теста и один fixture-зависимый пропуск. Тест с подготовленными данными выполнен в Stage 7 fixture.
- Дополнительная HTTPS-проверка нового экспорта в Stage 7 fixture с PostgreSQL и Redis double подтвердила administrator/scope и claim checks, повтор запроса, правую UTC-границу, шифрование результата и неизменный ticket больше `2^53`. Отдельный прогон рационального расчёта подтвердил USC-снимок, USD с нулевой маржой и отказ при отсутствии подтверждённых компонентов.
- Demo acceptance tooling прошёл 14 тестов. Проверены Bash-синтаксис скриптов, YAML и зависимости jobs существующего GitHub Actions, Receiver v4 и локальный rollback с имитацией Docker. Исполнение GitHub Actions, Docker build и фактические выкладка/откат требуют внешней среды.
- Проверенный отчёт Exness подтверждает достижимость брокера в приложенном наблюдении. Полноценная финансовая публикация, сверка Margin/Equity и broker-backed UX/REAL остаются открыты.

## Изменения выгрузки и расчёта

- Новый Go расчёт в `mt5_native/internal/gateway/valuation.go` и отдельный fetch CMD5 в `history_export.go`. Назначение передаёт признак запроса, а существующий финансовый тракт принимает рассчитанные поля.
- `backend/app/modules/mt5_monitor/{history_export,ingress,router}.py` обслуживают короткоживущие запросы, проверяют полномочия и выдают закрытую выгрузку.
- `frontend/src/routes/(main)/dashboard/accounts/-components/{MonitorConnections,MonitorHistoryExport}.tsx` и `frontend/src/framework/i18n/{az,en,ru}.ts` добавляют выгрузку и локальное сравнение в Inspector.
- Настоящий документ, `DATA_INTEGRATION.md`, `PAGE_REGISTRY.md`, `UI_COMPONENTS.md`, `TERMINAL_MASTER_DEVELOPMENT_GUIDE.md` и `MT5_NATIVE_ACCOUNT_R4.md`.
