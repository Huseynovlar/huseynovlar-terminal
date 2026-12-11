# Native Account Gateway R4

Защищённая выгрузка сделок, расчёт финансовых полей, повторная регистрация и порядок выкладки совместимых версий описаны в [единой приёмке Native Protocol Core](MT5_NATIVE_PROTOCOL_CORE_COMPLETION.md).

R4 использует существующие Accounts & Brokers, Stage 7 Registry, Credential Vault, WSS и Balance Ledger. PostgreSQL хранит каталог и lease. Redis, Frontend и потребители финансов продолжают работать в контуре Terminal. Native Gateway хранит одну сессию на назначение и использует существующий профиль Compose `native-account`.

## Broker Directory

Миграция `0017_monitor_broker_directory` добавляет каталог. Идентификатор записи состоит из нормализованного имени сервера и среды DEMO или REAL. Запись хранит каноническое имя, компанию, необязательный существующий Exness Profile, aliases, типы счетов, регион, точки доступа и TLS-имена. Она также хранит время одобрения, состояние допуска и ссылку на операторские доказательства. Один сервер может быть одобрен отдельно для двух сред.

| Операция | Контракт |
| --- | --- |
| `GET /api/v1/accounts/monitoring/catalog` | Поиск `q` по имени, alias и компании, фильтр `account_mode`, статус допуска и совместимые поля `servers` и `companies` |
| `POST /api/v1/accounts/monitoring/discover` | HTTPS и администратор. Точное имя или alias и выбранная среда. `404` для неизвестного имени, `409` для недоступного допуска, `422` для формата или несовпадения среды |
| `POST /api/v1/accounts/monitoring/catalog/candidate` | HTTPS и администратор. Возвращает свежие точки доступа по точному имени для проверки перед одобрением |
| `PUT /api/v1/accounts/monitoring/catalog/approval` | Аудируемое одобрение или обновление на основе проверенного источника. Доказательства TLS, принадлежности endpoint и протокола проверяет оператор до одобрения |
| `POST /api/v1/accounts/monitoring/catalog/withdrawal` | Аудируемый отзыв по каноническому имени и среде. Отзыв и смена точек доступа повышают epoch затронутых Native назначений |
| `GET /api/v1/accounts/monitoring?view=native` | Выдаёт только допущенные назначения Native с ожидаемой компанией и одобренными точками доступа |

Каталог читается прямо из PostgreSQL. Изменения видны со следующего опроса с интервалом пять секунд. Redis-кэш и отдельный процесс синхронизации для каталога не требуются. Одобрение действует 30 дней. Повторное одобрение обновляет срок. `availability=UNKNOWN` означает отсутствие проверки доступности этого сервера. Настройки R3 продолжают действовать как `INSTALLATION_CONFIG` со статусом `CONFIGURED`. Имена, для которых конфигурация R3 не описывает среду, доступны в режиме «Настроенные».

Оператор задаёт точные проверенные TLS-имена в `MT5_MONITOR_DIRECTORY_TLS_NAMES` на Backend и `directory_tls_names` в JSON Gateway. После этого можно обновлять записи под этими TLS-именами без перезапуска. Администратор передаёт в одобрение следующие поля.

```json
{
  "server": "Example-MT5",
  "account_mode": "DEMO",
  "company": "Example Broker Company",
  "aliases": ["Example-Alias"],
  "account_types": ["STANDARD"],
  "region": null,
  "endpoints": [{"address": "access.example.invalid:443", "tls_name": "webterminal.example.invalid"}],
  "evidence_ref": "operator-case-identifier"
}
```

Добавьте `profile_id` с UUID существующего подходящего профиля, если серверу нужен профиль компании, отличный от общего `MT5_MONITOR_EXNESS_PROFILE_ID`. Ни ручной ввод, ни список alias не задают URL, IP, порт или SNI. Для нового одобрения Gateway дополнительно проверяет собственный список TLS-имён, публичность всех результатов DNS и сертификат до входа по WSS. Параметр `MT5_MONITOR_NATIVE_REAL_ENABLED=false` оставляют до отдельной runtime-приёмки. Возможность выбрать REAL в интерфейсе доступна во время ожидания допуска.

### Подтверждённые серверы и источники

Exness показывает точный сервер в личном кабинете. Публичная документация не предоставляет проверенный полный машиночитаемый список точек доступа и соответствующих TLS-имён. Операторский DEMO-прогон подтвердил обмен на `Exness-MT5Trial15` и сборку 6230. Отчёт TLS фиксирует успешный Upgrade, а MetaQuotes возвращает четыре неподтверждённые точки доступа. В первом отчёте пары адрес и TLS-имя не привязаны к имени сервера. Проверка сохранённых кандидатов сопоставляет их с DNS утверждённого оператором TLS-имени и портом до Upgrade без credentials. [Доказательства и следующий прогон](MT5_NATIVE_ACCOUNT_R4_RUNTIME.md) · [Серверы Exness](https://get.exness.help/hc/en-us/articles/12232298502684-Available-trading-servers) · [Данные счёта Exness](https://get.exness.help/hc/en-us/articles/360012578619-Trading-account-login-and-server-details)

Gateway каждые 15 минут ищет точные имена Exness у MetaQuotes. Он сопоставляет публичные адреса с DNS доверенных TLS-имён и проверяет WebSocket Upgrade без входа в аккаунт. Кандидаты доступны администратору 30 минут. Поле MetaQuotes `is_demo` было нулевым даже для подтверждённого DEMO-сервера. Сверяйте среду с данными счёта Exness. В Accounts & Brokers выберите ручной ввод и откройте **Проверить точки доступа**. Подтвердите каноническое имя, среду и доступ по независимому источнику и укажите ссылку на доказательство. При отсутствии кандидата можно внести проверенную точку вручную.

## WSS и доказательства полей

Парсер проверяет размеры конверта, направление, тип команды, границы записей и расширения account record. Уведомления 14 и 22 инициируют ограниченную повторную сверку. Сигнал занимает один слот на сессию. Интервал между началами сверки составляет не менее 250 мс при уведомлениях, резервный опрос запускается через две секунды. Содержимое этих уведомлений пока не используется как финансовое событие. Локальная последовательность WSS и отдельный Lane истории сохраняют независимые сроки жизни. Возобновление брокерской последовательности и полнота после разрыва требуют доказательств от брокера.

| Поля | Источник и точность | Подтверждение в R4 |
| --- | --- | --- |
| Login, имя счёта, сервер, компания, build | Login из запроса 28 и ограниченное сравнение ответа. Имя, сервер, компания и build из account 3 | Диагностическая идентичность. Независимая привязка к тому же WSS остаётся `BLOCKED_RUNTIME` |
| DEMO, REAL, тип продукта | Вид `1` наблюдался у DEMO. Другие значения не доказывают REAL. Тип продукта в каталоге — операторские метаданные | Нужны официальные образцы для каждой допущенной среды и типа |
| Валюта, разрядность, плечо, Balance, Credit | Account 3. Валюта, разрядность, целое плечо и конечные IEEE-754 значения в нативных единицах. Поля 16 и 17 — пороги stop-out | Наблюдаются в разборе. Нужна сверка с брокером перед публикацией |
| Investor и торговые права | Account 3, отдельные биты Investor `0x0008`, trade disabled `0x0004`, read-only `0x0200` и password reset `0x0400`. `0x6b` получен в брокерском DEMO WSS на сборке 6230. `0x63` известен из лабораторного наблюдения | Маркер участвует в проверке. Независимая привязка к той же сессии и применимость к REAL требуют приёмки. [Режим инвестора Exness](https://get.exness.help/hc/en-us/articles/360009143992-Why-is-the-New-Order-button-gray-in-my-trading-platform) |
| Equity, Margin, Free Margin, Margin Level, Floating P&L | Подтверждённый источник в нативной Exness-сессии не установлен | Отсутствующие значения остаются пустыми. Не выводятся из Balance, Credit или порогов |
| Статус и время | Состояние Stage 7, локальный UTC capture и брокерские timestamps в записях | Возраст проверяется после подтверждённой публикации |
| Позиции | Позиции 4. Целый ticket, symbol, direction, lots, entry/current price, SL/TP, profit, swap, наблюдаемая commission, open time и comment | Нужна сверка значений. Независимые Position ID, update time и Magic не доказаны |
| Pending Orders | Заявки в 4. Целый ticket, symbol, type, volume, price, SL/TP, состояние, сроки и comment там, где декодированы | Magic отсутствует. Значения и полнота ожидают сверки |
| История, комиссии, swap, fees, позиции и частичные закрытия | Окна 5, исторические заявки и deals. Целые IDs, исходные суммы и время UTC там, где декодированы | Сверка покрытия, времени брокера и связей между событиями остаётся `BLOCKED_RUNTIME`. Транспорт проверен на fixtures |
| Deposits, Withdrawals, Transfers, Bonuses, Corrections, Adjustments | Декодированные типы событий history проходят существующую классификацию Stage 6 и дедупликацию по каноническому счёту и ticket | Классификацию и полноту нужно подтвердить по независимой выписке |
| Realized P&L и Today P&L | Канонические сделки и покрытая UTC-история. Today P&L также требует свежий подтверждённый Floating P&L | Производные показатели Terminal. Валюта сохраняется, деление USC на 100 выполняется один раз в существующем контуре |

Опциональный HTTPS-адаптер реализует `financialSession` на действующей брокерской WSS-сессии и подключается к независимому источнику. По умолчанию настройки отсутствуют. Финансовая публикация требует независимую подпись этой сессии, credential claim, режима, epoch и digest. Источник Exness, способный дать такое доказательство для реального протокола, пока отсутствует. `/readyz` отвечает 200, когда все назначенные счета имеют свежую подтверждённую публикацию и актуальный watermark истории, каталог доступен, а свободных к назначению, заблокированных и завершающихся сессий нет.

### Контракт независимого источника

В репозитории реализован HTTPS-клиент в Gateway. Независимый Financial Verifier и авторитетный источник брокерских наблюдений для него отсутствуют. Для LIVE нужен отдельный проверенный сервис, связывающий наблюдения с той же read-only сессией Exness и владеющий изолированным ключом подписи. Настраивайте адаптер только после проверки этого компонента. В private JSON укажите `verifier_origin`, `verifier_ca_file=/run/native/verifier-ca.pem` и `verifier_public_key_file=/run/native/verifier-public.pem`. Используйте отдельный ключ Ed25519, доверенный также Backend через `MT5_MONITOR_VERIFIER_PUBLIC_KEY`. Параметры Compose для монтирования файлов называются `NATIVE_MT5_VERIFIER_CA_FILE` и `NATIVE_MT5_VERIFIER_PUBLIC_KEY_FILE`. Все ответы ограничены по размеру. TLS обязателен, redirects отклоняются.

| Запрос POST | Данные |
| --- | --- |
| `/v1/mt5-native/account` | Время захвата, случайный challenge сессии, компания и tickets позиций. Ответ включает `equity`, `margin`, `free_margin`, `floating_pnl` в валюте счёта, `margin_level` в процентах и `magic` как массив пар `ticket` и `magic` |
| `/v1/mt5-native/history` | Границы окна, challenge и tickets сделок. Ответ содержит `magic` из наблюдения по каждому запрошенному ticket |
| `/v1/mt5-native/proof` | Challenge, `captured_at_ms`, компания, `capture_scope`, `capture_digest` и границы окна для истории. Ответ содержит `proof`, EdDSA JWT для Stage 7 |

Gateway подписывает запросы к верификатору с отдельным audience `mt5-native-verifier`, scope по имени операции и сроком 30 секунд. Верификатору нужно проверить подпись назначения, срок действия, issuer, scope, назначенный счёт, epoch и credential claim. Пароль, секрет сессии и необработанные кадры в эти запросы не входят. Для выдачи proof верификатор должен независимо установить принадлежность данных той же брокерской сессии и Investor Mode, сверить точные суммы и полноту соответствующего окна, затем сам получить ожидаемый digest. Одного совпадения challenge или заявления Gateway недостаточно для подписи. Fixture для проверки HTTPS-контракта использует синтетический источник.

История автоматически начинается с полуночи UTC 30 дней назад, если операторская конфигурация не задаёт более раннюю дату. Это горизонт начальной загрузки. Проверенные диапазоны отображаются по принятому watermark. Окна до 24 часов, отставание при переподключении, повтор подписанных страниц и обновление Stage 6 обрабатываются существующим каналом истории. Последовательные окна перекрываются на две минуты, если предел начального периода позволяет. Пустой ответ регистрируется как наблюдение. Покрытие закрывает только принятая подписанная история.

## Обновление существующего Terminal

### Подготовка проверенных файлов

Push коммита с префиксом `release(native-account):` запускает **Native Account candidate only**. Этот запуск только собирает AMD64-образ и сохраняет выключенный кандидат через receiver v4. Для обновления приложения предусмотрен отдельный ручной режим того же `deploy-production.yml`. Обычный запуск workflow и `force_full_build` могут задействовать Market Feeder. На время выкладки согласуйте окно без других production-релизов.

На машине с проверенным коммитом получите SHA исходника приёмника и подготовьте два возможных диапазона миграции. Передайте оператору эти три файла через утверждённый канал. Сверьте SHA-256 на сервере со значениями, отдельно полученными с машины сборки.

```bash
set -euo pipefail
umask 077
cd /absolute/path/to/huseynovlar-terminal
r4_sha="$(git rev-parse HEAD)"
transfer="$(mktemp -d)"
git show "$r4_sha:deploy/scripts/deploy.sh" > "$transfer/deploy.sh"
cd backend
export DATABASE_URL=postgresql+asyncpg://127.0.0.1/unused PYTHONPATH=.
alembic upgrade 0016_monitor_gateway_ownership:0018_monitor_native_reports --sql > "$transfer/from-0016.sql"
alembic upgrade 0017_monitor_broker_directory:0018_monitor_native_reports --sql > "$transfer/from-0017.sql"
printf 'R4 commit %s\n' "$r4_sha"
(cd "$transfer" && shasum -a 256 deploy.sh from-0016.sql from-0017.sql)
```

### Серверная подготовка оператором

После одобрения окна работ выполните этот блок на huseynovlar-main. Перед запуском подтвердите, что оператору доступно отдельное закрытое хранилище текущего ключа Credential Vault, конфигурации R3 Gateway и его ключей. Для восстановления нужны прежние значения установки, KEK, key ID, разрешённых точек доступа и spool. Сверьте все три SHA-256 и подставьте их в блок. Команды проверяют наличие прежних образов, сохраняют указатели отката, создают резервную копию PostgreSQL и устанавливают receiver через штатный root-инсталлятор. Миграции применяются до обновления Backend. Схемы 0017/0018 добавляют каталог и таблицы отчётов. Данные счетов, Vault и Ledger сохраняются.

```bash
set -euo pipefail
umask 077
base=/opt/huseynovlar-terminal
transfer=/absolute/private/path/to/reviewed-r4-files
receiver_sha='<SHA-256 deploy.sh с машины сборки>'
sql_0016_sha='<SHA-256 from-0016.sql с машины сборки>'
sql_0017_sha='<SHA-256 from-0017.sql с машины сборки>'
(
  cd "$transfer"
  printf '%s  %s\n' "$receiver_sha" deploy.sh "$sql_0016_sha" from-0016.sql "$sql_0017_sha" from-0017.sql |
    sha256sum -c --strict
)
backup="$(mktemp -d /var/tmp/terminal-r4-backup.XXXXXXXX)"
for state in current_tag previous_tag current_commit_epoch backend_tag frontend_tag market_ingest_tag; do
  test -s "$base/$state"
  cp "$base/$state" "$backup/$state"
done
docker image inspect "huseynovlar-terminal-backend:$(cat "$backup/backend_tag")" >/dev/null
docker image inspect "huseynovlar-terminal-frontend:$(cat "$backup/frontend_tag")" >/dev/null
docker image inspect "huseynovlar-terminal-backend:$(cat "$backup/market_ingest_tag")" >/dev/null
docker exec terminal-postgres sh -ec \
  'PGPASSWORD="$POSTGRES_PASSWORD" pg_dump -Fc -w -U "$POSTGRES_USER" -d "$POSTGRES_DB"' > "$backup/terminal.pg.dump"
test -s "$backup/terminal.pg.dump"
docker exec -i terminal-postgres pg_restore --list < "$backup/terminal.pg.dump" > "$backup/terminal.pg.list"
sha256sum "$backup/terminal.pg.dump" > "$backup/terminal.pg.dump.sha256"
printf 'Backup: %s\n' "$backup"

sudo install -m 0600 /usr/local/bin/huseynovlar-terminal-deploy "$backup/receiver-before-r4.sh"
sudo /usr/local/sbin/huseynovlar-install-deploy-script --from-file "$transfer/deploy.sh" --expected-sha256 "$receiver_sha"
test "$(SSH_ORIGINAL_COMMAND=native-account-capabilities-v4 /usr/local/bin/huseynovlar-terminal-deploy)" = native-account-stage-v4
test "$(SSH_ORIGINAL_COMMAND=r4-application-capabilities /usr/local/bin/huseynovlar-terminal-deploy)" = r4-application-v1

revision() {
  docker exec terminal-postgres sh -ec \
    'PGPASSWORD="$POSTGRES_PASSWORD" psql -XAtw -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -c "SELECT version_num FROM alembic_version"'
}
(
  flock -n 9
  before="$(revision)"
  case "$before" in
    0016_monitor_gateway_ownership) migration=from-0016.sql ;;
    0017_monitor_broker_directory) migration=from-0017.sql ;;
    0018_monitor_native_reports) migration= ;;
    *) printf 'Unexpected Alembic revision: %s\n' "$before" >&2; exit 1 ;;
  esac
  if [ -n "$migration" ]; then
    docker exec -i terminal-postgres sh -ec \
      'PGPASSWORD="$POSTGRES_PASSWORD" psql -Xw -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1' \
      < "$transfer/$migration"
  fi
  test "$(revision)" = 0018_monitor_native_reports
) 9<>"$base/.deploy.lock"
```

Если старые указатели образов отсутствуют или отличаются от запущенных контейнеров, остановите подготовку и сверяйте фактические теги до обновления. Сохраните `MT5_MONITOR_NATIVE_FINANCIAL_ENABLED=false` и `MT5_MONITOR_NATIVE_REAL_ENABLED=false` в эффективной конфигурации Backend. Существующий ключ верификации Stage 7 сохраните для LEGACY. Настройки `verifier_origin` в private JSON Native на этом этапе отсутствуют.

### GitHub Actions и запуск существующего Gateway

1. После отдельного разрешения отправьте проверенный коммит в `main`. Дождитесь квитанции **Native-only receipt** c `enabled=false terminal_services=untouched`, тегом и digest. Проверенный каталог кандидата находится в `/opt/huseynovlar-terminal/native-account-releases/<12 hex SHA>-<run ID>-<run attempt>`. Повтор доставки использует тот же тег и digest. Повторная сборка получает отдельный тег.
2. Убедитесь, что `main` указывает на утверждённый SHA. В **Actions → Deploy production → Run workflow** выберите `main`, введите полный SHA в `r4_application_sha`, оставьте `force_full_build` выключенным. Этот режим использует уже установленный Terminal Compose, проверяет ревизию 0018 и поднимает Backend до прохождения healthcheck, затем Frontend. Квитанция **R4 application receipt** подтверждает область `backend,frontend` и `native=untouched`. Worker, Redis, PostgreSQL и Market Ingest не входят в область применения. Обычный production workflow продолжает брать базу сравнения от последнего полного релиза Terminal.
3. После одобрения запуска используйте Compose из каталога кандидата, подтвердите SHA-256 и `installed-image-id` по инструкции R3. Сохраните существующие имя Compose project и файлы R3 `native_env`, config, токен, ключи и spool. Переключите Compose **в том же проекте** с R3 на R4. Сначала выполните `native_compose stop gateway` с файлами R3 и дождитесь остановки. Затем с файлами кандидата допишите `-p "$native_project"` к вызову Compose в функции `native_compose` и выполните:

   ```bash
   NATIVE_MT5_ACCOUNT_ENABLED=false native_compose config --quiet
   NATIVE_MT5_ACCOUNT_ENABLED=false native_compose run --rm --no-deps gateway validate-config /run/native/config.json
   NATIVE_MT5_ACCOUNT_ENABLED=true native_compose up -d --no-deps --no-build --wait gateway
   native_compose exec -T gateway /native-account-gateway healthcheck
   ```

   Храните значение `NATIVE_MT5_ACCOUNT_ENABLED=false` в файле окружения. Передайте `true` только согласованному запуску. Сохраните режим диагностики. Встроенный healthcheck подтверждает работу процесса. Финансовый `/readyz` возвращает 503 до появления подтверждённых данных. Существующее NATIVE-назначение восстанавливается через Registry и прежний Credential Vault. Если у R3 был явный список `connection_ids`, при первом запуске сохраните его. Для автоматического назначения других одобренных счетов после проверки освободите этот фильтр установки. Счёт LEGACY сохраняет владельца при обновлении. [Проверка образа и параметры существующего Compose](MT5_NATIVE_ACCOUNT_DEPLOYMENT_R3.md#4-настройка-и-первый-запуск)

### Откат

Если healthcheck при выкладке падает, R4 receiver возвращает прежние образы Backend и Frontend. При откате после приёмки остановите только R4 Gateway и используйте прежние файлы R3, тег образа, проект, spool и конфигурацию. Оставьте R4 выключенным. Остановите счета, для которых используются только записи нового каталога. Для существующих R3 точек доступа действует статическая конфигурация. Прежний Gateway запускайте только после подтверждения остановки R4. Для отдельной смены владельца действуют требования Stage 7 к дренированию и epoch. [Процедура передачи владельца](MT5_NATIVE_ACCOUNT_DEPLOYMENT_R3.md#6-передача-существующего-назначения-и-rollback)

Если после успешной выкладки нужно вручную вернуть Backend и Frontend, используйте сохранённые указатели из той же резервной копии. Откройте согласованное окно без параллельного релиза. Миграции 0017 и 0018, Credential Vault и Balance Ledger при откате образов сохраняются.

```bash
set -euo pipefail
base=/opt/huseynovlar-terminal
backup=/var/tmp/terminal-r4-backup.REPLACE
(
  flock -n 9
  export IMAGE_TAG="$(cat "$backup/backend_tag")"
  export BACKEND_IMAGE_TAG="$IMAGE_TAG"
  export FRONTEND_IMAGE_TAG="$(cat "$backup/frontend_tag")"
  export MARKET_INGEST_IMAGE_TAG="$(cat "$backup/market_ingest_tag")"
  test "$(cat "$base/market_ingest_tag")" = "$MARKET_INGEST_IMAGE_TAG"
  compose=(-p huseynovlar-terminal --env-file "$base/.env" -f "$base/docker-compose.yml")
  if [ -f "$base/docker-compose.override.yml" ]; then
    compose+=(-f "$base/docker-compose.override.yml")
  fi
  docker image inspect "huseynovlar-terminal-backend:$BACKEND_IMAGE_TAG" >/dev/null
  docker image inspect "huseynovlar-terminal-frontend:$FRONTEND_IMAGE_TAG" >/dev/null
  for service in backend frontend; do
    docker compose "${compose[@]}" up -d --no-deps --no-build --wait --wait-timeout 150 "$service"
  done
  for state in current_tag previous_tag current_commit_epoch backend_tag frontend_tag; do
    cp "$backup/$state" "$base/$state"
  done
) 9<>"$base/.deploy.lock"
```

### Единая приёмка в Accounts & Brokers

1. Откройте существующий зарегистрированный DEMO-счёт. Сверьте UUID, режим, точное имя сервера и возобновление WSS. Investor Password остаётся в Credential Vault. Повторный ввод требуется только при отдельной подтверждённой необходимости сменить пароль. Проверьте выбор DEMO / REAL, каталог и ручной ввод точного имени. Неизвестный endpoint ожидает подтверждения, а REAL остаётся закрытым. Для второго одобренного DEMO после регистрации проверьте автоматическое назначение в том же Gateway.
2. Откройте **Connection diagnostics → Gateway report**. Проверьте broker build, среду, совпадение записи, наблюдаемый маркер Investor, команды WSS, структуру расширения, аренду и счётчики переподключений. Проверьте попытки синхронизации истории и состояние подтверждённого покрытия. Из интерфейса можно выгрузить защищённый JSON с метаданными, счётчиками, валютой и временем. Исходные кадры, идентификаторы счёта, суммы и credentials в экспорт не входят.
3. После подключения независимого источника и отдельного согласования откройте Native-публикацию для контролируемого DEMO через `MT5_MONITOR_NATIVE_FINANCIAL_ENABLED`. Сверьте Investor Mode и привязку сессии в официальном WebTerminal, два разнесённых снимка с изменившимся floating P&L и два пересекающихся окна истории с реальными исполнениями и балансными операциями. Сверьте суммы, валюту, tickets, комиссии, swaps, fees и временные метки. Проверьте переход `SYNCING_HISTORY` → `LIVE` только после свежей аттестации и подтверждённого покрытия, затем переподключение без дублей. Сверьте результат в Balance Ledger и финансовых модулях текущего Terminal. [Матрица протокольных доказательств](MT5_NATIVE_ACCOUNT_R4_RUNTIME.md)
4. Оставьте REAL admission выключенным до отдельных проверок REAL USD и REAL USC. Сверьте режим, валюту, комиссии и однократное приведение USC к USD. Для неподтверждённых данных ожидайте блокировку финансового допуска, даже если WSS соединён.

## Локальные измерения

На Apple M1 три прогона `-benchmem` дали 1,81–2,07 мкс на чтение агрегированного статуса 50 счетов, 256 B и 2 выделения памяти на операцию. Подписание одного permit заняло 29,53–34,17 мкс, около 4,35 kB и 21 выделение памяти. Тестовый процесс с 50 синтетическими сессиями, локальным TLS Backend и ротацией одного назначения показал пик RSS 21,62 MiB и 0,61 с CPU за 9,58 с. RSS включает тестовый процесс и TLS Backend. Для оценки production нужны отдельные замеры запущенного контейнера на брокерском трафике.

В локальной двухсчётной приёмке Stage 7 операция commit PostgreSQL для `live` заняла 0,714 мс p50 и 2,916 мс p95 (12 операций). Для `backfill` получено 0,477 и 0,669 мс соответственно (4 операции). Повтор окна после потери ACK занял 6,502 мс (один commit). Измерение охватывает только commit, а нагрузка и источник финансов синтетические.

```bash
cd mt5_native
go vet ./...
go test -race ./...
go test ./internal/gateway -run '^$' -bench 'Benchmark(PoolStatus|SignAssignmentPermit)$' -benchmem -count 3
```

## Состояние приёмки

- Go unit, race, vet и fuzz финансовых записей, каталога символов и свечей прошли. Собран статический бинарник Linux/AMD64.
- Backend с локальным PostgreSQL прошёл 470 тестов. Тест цепочки Caddy/Nginx пропущен из-за отсутствия исполняемых файлов. Миграции проверены с чистой схемы и с 0016, включая откат 0018 и повторное применение. Сквозной Stage 7 fixture подтвердил TLS/WSS, ротацию credentials, fencing, изоляцию DEMO/REAL, денежное преобразование USC, повтор окна после потерянного ACK и дедупликацию Ledger. Этот прогон также проверил отображение состояний по данным Backend в Accounts & Brokers.
- Frontend: lint, typecheck и Vite прошли, 142 standalone-теста прошли. Тест, пропущенный при запуске без Stage 7 fixture, прошёл со сквозным fixture.
- Локальные проверки selective deploy включали receiver v4 с имитацией Docker. Проверены classic и containerd digest, отказ при повреждении архива, отдельные теги повторных сборок, доставка без запуска сервисов и последовательный rollout Backend и Frontend с откатом. Пройдены проверки отказа ручного режима для другого SHA, схемы 0017 и включённых Native-финансов или REAL. Docker build и запуск GitHub Actions остаются `BLOCKED_RUNTIME` для этой локальной проверки.
- Сверка нативных финансов с Exness, независимая аттестация Investor, покрытие истории, отдельные DEMO и REAL USD/USC, полный проверенный каталог и браузерная проверка финансовых страниц остаются `BLOCKED_RUNTIME`.

## Объём изменений

Пути указаны относительно корня Terminal.

| Область | Файлы |
| --- | --- |
| Workflow и deployment receiver | `.github/workflows/deploy-production.yml`, `deploy/scripts/deploy.sh`, `deploy/mt5-native-account/compose.yml`, `deploy/mt5-native-account/compose.existing-terminal.yml`, `deploy/mt5-native-account/collect-r4-evidence.sh`, `deploy/mt5-native-account/collect-r4-differential.sh` |
| Backend и миграция | `backend/app/core/config.py`, `backend/alembic/versions/0017_monitor_broker_directory.py`, `backend/alembic/versions/0018_monitor_native_reports.py`, `backend/app/modules/mt5_monitor/broker_directory.py`, `backend/app/modules/mt5_monitor/ingress.py`, `backend/app/modules/mt5_monitor/router.py`, `backend/app/modules/mt5_monitor/schema_v1.py` |
| Backend tests | `backend/tests/test_mt5_monitor.py`, `backend/tests/test_native_stage7.py`, `backend/tests/test_selective_deploy.py` |
| Frontend | `frontend/src/routes/(main)/dashboard/accounts/index.tsx`, `frontend/src/routes/(main)/dashboard/accounts/-components/MonitorConnections.tsx`, `frontend/src/routes/(main)/dashboard/accounts/-components/monitor-directory.ts`, `frontend/src/framework/i18n/az.ts`, `frontend/src/framework/i18n/en.ts`, `frontend/src/framework/i18n/ru.ts`, `frontend/src/__tests__/native-stage7-ui.test.ts` |
| Go protocol | `mt5_native/account.go`, `mt5_native/account_diagnostics.go`, `mt5_native/account_diagnostics_test.go`, `mt5_native/client.go`, `mt5_native/endpoint.go`, `mt5_native/internal/wire/account_extension.go`, `mt5_native/monitoring_validation.go`, `mt5_native/monitoring_validation_test.go`, `mt5_native/types.go` |
| Локальная сверка | `mt5_native/cmd/account-probe/compare.go`, `mt5_native/cmd/account-probe/compare_test.go`, `mt5_native/cmd/discover/main_test.go` |
| Go Gateway | `mt5_native/cmd/account-gateway/main.go`, `mt5_native/cmd/account-probe/main.go`, `mt5_native/cmd/discover/main.go`, `mt5_native/internal/gateway/assignment.go`, `mt5_native/internal/gateway/backend.go`, `mt5_native/internal/gateway/capture.go`, `mt5_native/internal/gateway/config.go`, `mt5_native/internal/gateway/directory_discovery.go`, `mt5_native/internal/gateway/directory_discovery_test.go`, `mt5_native/internal/gateway/diagnostics.go`, `mt5_native/internal/gateway/diagnostics_test.go`, `mt5_native/internal/gateway/financial_supervisor.go`, `mt5_native/internal/gateway/financial_test.go`, `mt5_native/internal/gateway/pool.go`, `mt5_native/internal/gateway/session_report.go`, `mt5_native/internal/gateway/supervisor.go`, `mt5_native/internal/gateway/supervisor_test.go`, `mt5_native/internal/gateway/verification.go`, `mt5_native/internal/gateway/verified_source.go` |
| Документация | `docs/DATA_INTEGRATION.md`, `docs/MT5_NATIVE_ACCOUNT_DEPLOYMENT_R3.md`, `docs/MT5_NATIVE_ACCOUNT_R4.md`, `docs/MT5_NATIVE_ACCOUNT_R4_RUNTIME.md`, `docs/PAGE_REGISTRY.md`, `docs/TERMINAL_MASTER_DEVELOPMENT_GUIDE.md`, `docs/UI_COMPONENTS.md` |
