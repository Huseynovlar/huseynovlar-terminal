# Native Account Gateway R4

Защищённая выгрузка сделок, расчёт финансовых полей, повторная регистрация и порядок выкладки совместимых версий описаны в [единой приёмке Native Protocol Core](MT5_NATIVE_PROTOCOL_CORE_COMPLETION.md).

Релиз с реализацией каталога и жизненного цикла REAL Standard Cent USC использует [единый порядок поставки, переноса и приёмки](MT5_NATIVE_ACCOUNT_FINAL_INTEGRATION.md).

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

Каталог читается прямо из PostgreSQL. Изменения видны со следующего опроса с интервалом пять секунд. Одобрение действует 30 дней и продлевается подписанной проверкой под тем же набором TLS-имён. Краткий сбой discovery сохраняет последнюю действующую запись до истечения срока. `availability=UNKNOWN` означает отсутствие отдельной проверки текущей доступности. Явно типизированная статическая запись действует до переноса в PostgreSQL. С этого момента строка каталога имеет приоритет и при истечении срока или отзыве. Статические записи без среды не используются для новой регистрации.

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

Добавьте `profile_id` с UUID существующего подходящего профиля, если серверу нужен профиль компании, отличный от общего `MT5_MONITOR_EXNESS_PROFILE_ID`. В форме регистрации доступны только точное имя и утверждённый alias. Gateway проверяет собственный список TLS-имён, публичность всех результатов DNS и сертификат до входа по WSS. В режиме WSS-only ключ Gateway позволяет защищённое наблюдение REAL с обоими флагами внешнего финансового режима в состоянии `false`. Для финансовой публикации требуется индивидуальный допуск.

### Подтверждённые серверы и источники

Exness показывает точный сервер в личном кабинете. Публичная документация не предоставляет проверенный полный машиночитаемый список точек доступа и соответствующих TLS-имён. Операторский DEMO-прогон подтвердил обмен на `Exness-MT5Trial15` и сборку 6230. Отчёт TLS фиксирует успешный Upgrade, а MetaQuotes возвращает четыре неподтверждённые точки доступа. В первом отчёте пары адрес и TLS-имя не привязаны к имени сервера. Проверка сохранённых кандидатов сопоставляет их с DNS утверждённого оператором TLS-имени и портом до Upgrade без credentials. [Доказательства и следующий прогон](MT5_NATIVE_ACCOUNT_R4_RUNTIME.md) · [Серверы Exness](https://get.exness.help/hc/en-us/articles/12232298502684-Available-trading-servers) · [Данные счёта Exness](https://get.exness.help/hc/en-us/articles/360012578619-Trading-account-login-and-server-details)

Gateway каждые 15 минут ищет точные имена Exness у MetaQuotes. Он сопоставляет публичные адреса с DNS доверенных TLS-имён и проверяет WebSocket Upgrade без входа в аккаунт. Кандидаты доступны администратору через защищённый API 30 минут. Поле MetaQuotes `is_demo` было нулевым даже для подтверждённого DEMO-сервера. Сверяйте среду с данными счёта Exness. В Accounts & Brokers выбор среды и точное имя запускают автоматическую проверку допуска. Одобрение проводит администратор через `catalog/approval` по официальному источнику и с проверенным `evidence_ref`.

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

### Опциональный независимый источник

Репозиторий сохраняет HTTPS-клиент для установок с проверенным Financial Verifier. Этот режим требует отдельный авторитетный источник, который связывает данные с той же read-only сессией и владеет своим ключом подписи. Режим WSS-only использует индивидуальный финансовый допуск и отдельный ключ Gateway. Для установки с верификатором укажите в private JSON `verifier_origin`, `verifier_ca_file=/run/native/verifier-ca.pem` и `verifier_public_key_file=/run/native/verifier-public.pem`. Отдельный ключ Ed25519 настраивается в Backend через `MT5_MONITOR_VERIFIER_PUBLIC_KEY`. Параметры Compose для монтирования файлов называются `NATIVE_MT5_VERIFIER_CA_FILE` и `NATIVE_MT5_VERIFIER_PUBLIC_KEY_FILE`. Все ответы ограничены по размеру. TLS обязателен, redirects отклоняются.

| Запрос POST | Данные |
| --- | --- |
| `/v1/mt5-native/account` | Время захвата, случайный challenge сессии, компания и tickets позиций. Ответ включает `equity`, `margin`, `free_margin`, `floating_pnl` в валюте счёта, `margin_level` в процентах и `magic` как массив пар `ticket` и `magic` |
| `/v1/mt5-native/history` | Границы окна, challenge и tickets сделок. Ответ содержит `magic` из наблюдения по каждому запрошенному ticket |
| `/v1/mt5-native/proof` | Challenge, `captured_at_ms`, компания, `capture_scope`, `capture_digest` и границы окна для истории. Ответ содержит `proof`, EdDSA JWT для Stage 7 |

Gateway подписывает запросы к верификатору с отдельным audience `mt5-native-verifier`, scope по имени операции и сроком 30 секунд. Верификатору нужно проверить подпись назначения, срок действия, issuer, scope, назначенный счёт, epoch и credential claim. Пароль, секрет сессии и необработанные кадры в эти запросы не входят. Для выдачи proof верификатор должен независимо установить принадлежность данных той же брокерской сессии и Investor Mode, сверить точные суммы и полноту соответствующего окна, затем сам получить ожидаемый digest. Одного совпадения challenge или заявления Gateway недостаточно для подписи. Fixture для проверки HTTPS-контракта использует синтетический источник.

История автоматически начинается с полуночи UTC 30 дней назад, если операторская конфигурация не задаёт более раннюю дату. Это горизонт начальной загрузки. Проверенные диапазоны отображаются по принятому watermark. Окна до 24 часов, отставание при переподключении, повтор подписанных страниц и обновление Stage 6 обрабатываются существующим каналом истории. Последовательные окна перекрываются на две минуты, если предел начального периода позволяет. Пустой ответ регистрируется как наблюдение. Покрытие закрывает только принятая подписанная история.

## Обновление существующего Terminal

### Поставка WSS-only на установленный R4

Поставка использует существующий Terminal Compose, GitHub Actions и Receiver v4. На сервере требуется ревизия `0019_monitor_native_wss`. Сначала выполните приведённую ниже серверную подготовку. Затем применяйте эту последовательность для единственного утверждённого SHA из `main`. На время работ согласуйте окно без других релизов.

1. Оператор фиксирует текущий релиз Gateway, его project, файлы Compose и образ, а также `backend_tag`, `frontend_tag`, `market_ingest_tag`, `current_tag`, `previous_tag` и `current_commit_epoch` в закрытом каталоге отката. Для защищённых сервисов сохраните идентификаторы контейнеров, образов и время запуска. В действующей конфигурации проверьте отключение финансовой публикации Native и допуска REAL. Проверку возможностей Receiver и точной версии схемы также выполняет сам workflow.
2. После одобрения отправки с машины сборки проверить fast-forward и отправить точный коммит. Обычный production run и `force_full_build` не используются.

   ```bash
   set -euo pipefail
   r4_sha='<полный утверждённый SHA релиза WSS-only>'
   test "$(git branch --show-current)" = main
   git fetch origin main
   git merge-base --is-ancestor origin/main "$r4_sha"
   git merge-base --is-ancestor "$r4_sha" HEAD
   case "$(git show -s --format=%s "$r4_sha")" in release\(native-account\):*) ;; *) exit 1 ;; esac
   git push origin "$r4_sha:refs/heads/main"
   gh run list --workflow deploy-production.yml --branch main --commit "$r4_sha" --event push
   ```

3. Из списка взять `native_run`, проверить run name **Native Account candidate only** и дождаться `gh run watch "$native_run" --exit-status`. Получить `gh run view "$native_run" --log` и точную строку **Native-only receipt** с `enabled=false terminal_services=untouched`, digest и каталогом. Перед ручным применением сверить указатель `main`. Шаг application ограничен Backend и Frontend и проверяет состояние Market Ingest по текущему тегу.

   ```bash
   test "$(git ls-remote origin refs/heads/main | cut -f1)" = "$r4_sha"
   gh workflow run deploy-production.yml --ref main \
     --raw-field "r4_application_sha=$r4_sha" --raw-field force_full_build=false
   gh run list --workflow deploy-production.yml --branch main --commit "$r4_sha" --event workflow_dispatch
   ```

4. Из списка взять `application_run`, проверить run name **R4 Backend and Frontend only**, дождаться `gh run watch "$application_run" --exit-status` и строки **R4 application receipt** с `scope=backend,frontend native=untouched` в `gh run view "$application_run" --log`. Убедиться, что Terminal доступен и что идентификаторы защищённых контейнеров, образы и время запуска прежние.
5. В согласованное окно на сервере подставить точный тег из Native-only receipt и существующие пути `old_release`, `native_env`, `native_project`. Выполнить команды в пределах действующего deployment lock. Проверка нового Compose выполняется перед остановкой старого Gateway. Точка переключения — один `gateway` в прежнем project.

   ```bash
   set -euo pipefail
   base=/opt/huseynovlar-terminal
   r4_sha='<полный утверждённый SHA релиза WSS-only>'
   tag='<тег из Native-only receipt>'
   receipt_digest='<digest из Native-only receipt>'
   candidate="$base/native-account-releases/$tag"
   old_release='<каталог действующего Gateway>'
   native_env='<приватный Compose env кандидата>'
   native_project='<действующее имя Compose project>'
   old_native_env='<сохранённый Compose env прежнего Gateway>'
   native_compose() {
     local release="$1"; shift
     local env_file="$native_env"
     if [ "$release" = "$old_release" ]; then env_file="$old_native_env"; fi
     docker compose -p "$native_project" --env-file "$env_file" \
       -f "$release/compose.yml" -f "$release/compose.existing-terminal.yml" \
       --profile native-account "$@"
   }
   (
     flock -n 9
     (cd "$candidate" && sha256sum -c SHA256SUMS)
     test "$(jq -er '.commit_sha' "$candidate/release-manifest.json")" = "$r4_sha"
     test "$(jq -er '.components.native_account.digest' "$candidate/release-manifest.json")" = "$receipt_digest"
     new_image="$(jq -er '.components.native_account.image' "$candidate/release-manifest.json")"
     old_image="$(jq -er '.components.native_account.image' "$old_release/release-manifest.json")"
     test "$(docker image inspect --format '{{.Id}}' "$new_image")" = "$(cat "$candidate/installed-image-id")"
     old_container="$(NATIVE_MT5_IMAGE="$old_image" native_compose "$old_release" ps -q gateway)"
     test "$(docker inspect --format '{{.Image}} {{.State.Running}}' "$old_container")" = \
       "$(docker image inspect --format '{{.Id}}' "$old_image") true"
     NATIVE_MT5_IMAGE="$new_image" NATIVE_MT5_ACCOUNT_ENABLED=false native_compose "$candidate" config --quiet
     NATIVE_MT5_IMAGE="$new_image" NATIVE_MT5_ACCOUNT_ENABLED=false native_compose "$candidate" \
       run --rm --no-deps gateway validate-config /run/native/config.json
     NATIVE_MT5_IMAGE="$old_image" NATIVE_MT5_ACCOUNT_ENABLED=true native_compose "$old_release" stop gateway
     if ! (NATIVE_MT5_IMAGE="$new_image" NATIVE_MT5_ACCOUNT_ENABLED=true native_compose "$candidate" \
       up -d --no-deps --no-build --wait --wait-timeout 45 gateway && \
       NATIVE_MT5_IMAGE="$new_image" NATIVE_MT5_ACCOUNT_ENABLED=true native_compose "$candidate" \
       exec -T gateway /native-account-gateway healthcheck); then
       NATIVE_MT5_IMAGE="$new_image" NATIVE_MT5_ACCOUNT_ENABLED=true native_compose "$candidate" stop gateway
       NATIVE_MT5_IMAGE="$old_image" NATIVE_MT5_ACCOUNT_ENABLED=true native_compose "$old_release" \
         up -d --no-deps --no-build --wait --wait-timeout 45 gateway
       exit 1
     fi
   ) 9<>"$base/.deploy.lock"
   ```

6. Перейдите к приёмке Standard Cent USC в Accounts & Brokers. Для REAL USD повторите процедуру с отдельным допуском. При проблеме после переключения остановите новый `gateway` и запустите сохранённый образ с прежними файлами и тем же project. Для отката приложения используйте указатели, сохранённые на шаге 1, по процедуре ниже. [Единая финансовая приёмка](MT5_NATIVE_PROTOCOL_CORE_COMPLETION.md#единая-приёмка-в-terminal) · [Откат приложения](#откат)

### Подготовка проверенных файлов

Push коммита с префиксом `release(native-account):` запускает **Native Account candidate only**. Этот запуск только собирает AMD64-образ и сохраняет выключенный кандидат через receiver v4. Для обновления приложения предусмотрен отдельный ручной режим того же `deploy-production.yml`. Обычный запуск workflow и `force_full_build` могут задействовать Market Feeder. На время выкладки согласуйте окно без других production-релизов.

На машине с проверенным коммитом получите SHA исходника приёмника и подготовьте SQL перехода с рабочей ревизии 0018. Передайте оператору оба файла через утверждённый канал. Сверьте SHA-256 на сервере со значениями, отдельно полученными с машины сборки.

```bash
set -euo pipefail
umask 077
cd /absolute/path/to/huseynovlar-terminal
r4_sha="$(git rev-parse HEAD)"
transfer="$(mktemp -d)"
git show "$r4_sha:deploy/scripts/deploy.sh" > "$transfer/deploy.sh"
cd backend
export DATABASE_URL=postgresql+asyncpg://127.0.0.1/unused PYTHONPATH=.
alembic upgrade 0018_monitor_native_reports:0019_monitor_native_wss --sql > "$transfer/from-0018.sql"
printf 'R4 commit %s\n' "$r4_sha"
(cd "$transfer" && shasum -a 256 deploy.sh from-0018.sql)
```

### Серверная подготовка оператором

После одобрения окна работ выполните этот блок на huseynovlar-main. Перед запуском подтвердите, что оператору доступно отдельное закрытое хранилище текущего ключа Credential Vault, конфигурации R3 Gateway и его ключей. Для восстановления нужны прежние значения установки, KEK, key ID, разрешённых точек доступа и spool. Сверьте оба SHA-256 и подставьте их в блок. Команды проверяют наличие прежних образов, сохраняют указатели отката, создают резервную копию PostgreSQL и устанавливают receiver через штатный root-инсталлятор. Миграции применяются до обновления Backend. Миграция 0019 добавляет таблицы допуска Stage 7 и разрешает SQL NULL для неизвестного Magic.

```bash
set -euo pipefail
umask 077
base=/opt/huseynovlar-terminal
transfer=/absolute/private/path/to/reviewed-r4-files
receiver_sha='<SHA-256 deploy.sh с машины сборки>'
sql_0018_sha='<SHA-256 from-0018.sql с машины сборки>'
(
  cd "$transfer"
  printf '%s  %s\n' "$receiver_sha" deploy.sh "$sql_0018_sha" from-0018.sql |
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

receiver_ready() {
  local native_cap app_cap
  native_cap="$(SSH_ORIGINAL_COMMAND=native-account-capabilities-v4 /usr/local/bin/huseynovlar-terminal-deploy)" &&
    app_cap="$(SSH_ORIGINAL_COMMAND=r4-application-capabilities /usr/local/bin/huseynovlar-terminal-deploy)" &&
    test "$native_cap" = native-account-stage-v4 &&
    test "$app_cap" = r4-application-v1
}
revision() {
  docker exec terminal-postgres sh -ec \
    'PGPASSWORD="$POSTGRES_PASSWORD" psql -XAtw -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -c "SELECT version_num FROM alembic_version"'
}
(
  flock -n 9
  before="$(revision)"
  case "$before" in
    0018_monitor_native_reports) migration=from-0018.sql ;;
    0019_monitor_native_wss) migration= ;;
    *) printf 'Unexpected Alembic revision: %s\n' "$before" >&2; exit 1 ;;
  esac
  if ! receiver_ready; then
    sudo install -m 0600 /usr/local/bin/huseynovlar-terminal-deploy "$backup/receiver-before-r4.sh"
    sudo /usr/local/sbin/huseynovlar-install-deploy-script --from-file "$transfer/deploy.sh" --expected-sha256 "$receiver_sha"
    receiver_ready
  fi
  if [ -n "$migration" ]; then
    docker exec -i terminal-postgres sh -ec \
      'PGPASSWORD="$POSTGRES_PASSWORD" psql -Xw -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1' \
      < "$transfer/$migration"
  fi
  test "$(revision)" = 0019_monitor_native_wss
) 9<>"$base/.deploy.lock"
```

Если старые указатели образов отсутствуют или отличаются от запущенных контейнеров, остановите подготовку и сверяйте фактические теги до обновления. Сохраните `MT5_MONITOR_NATIVE_FINANCIAL_ENABLED=false` и `MT5_MONITOR_NATIVE_REAL_ENABLED=false` в эффективной конфигурации Backend. Существующий ключ верификации Stage 7 сохраните для LEGACY. Настройки `verifier_origin` в private JSON Native на этом этапе отсутствуют.

### Ключ WSS Gateway

Сохраните действующие значения Credential Vault, установки и ключей assignment. Сгенерируйте отдельный Ed25519 в закрытом каталоге с режимом 0700.

```bash
umask 077
openssl genpkey -algorithm ED25519 -out monitor-wss-key.pem
openssl pkey -in monitor-wss-key.pem -pubout -out monitor-wss-public.pem
```

Загрузите открытый PEM как многострочное значение `MT5_MONITOR_NATIVE_WSS_PUBLIC_KEY` в существующее эффективное окружение Backend перед ручным запуском R4 application. Оставьте `MT5_MONITOR_NATIVE_FINANCIAL_ENABLED=false` и `MT5_MONITOR_NATIVE_REAL_ENABLED=false`. Эти два флага относятся к прежнему внешнему пути. Для WSS ключ разрешает защищённое наблюдение REAL и проверку индивидуальных допусков. Секрет Gateway монтируется только для чтения из `NATIVE_MT5_WSS_SIGNER_FILE`. Файл должен быть доступен контейнерному UID 10001 и закрыт для остальных пользователей.

В приватной конфигурации кандидата установите `"wss_signer_file": "/run/secrets/monitor_wss_signer"`, `"history_spool_dir": "/var/lib/native-account/history"` и `"connection_ids": []`. Сохраните проверенные TLS-имена и явные ограничения вместимости. Реестр выдаёт назначения по свободным слотам. Сохраните прежний env и конфигурацию для отката. Порядок обновления образов и проверки квитанций приведён выше.

## Откат

Если healthcheck при выкладке падает, R4 receiver возвращает прежние образы Backend и Frontend. При откате после приёмки остановите только R4 Gateway и используйте прежние файлы R3, тег образа, проект, spool и конфигурацию. Оставьте R4 выключенным. Остановите счета, для которых используются только записи нового каталога. Для существующих R3 точек доступа действует статическая конфигурация. Прежний Gateway запускайте только после подтверждения остановки R4. Для отдельной смены владельца действуют требования Stage 7 к дренированию и epoch. [Процедура передачи владельца](MT5_NATIVE_ACCOUNT_DEPLOYMENT_R3.md#6-передача-существующего-назначения-и-rollback)

Используйте следующий откат Backend и Frontend до первой публикации WSS-only. Миграции 0017, 0018 и 0019, Credential Vault и Balance Ledger сохраняются. После публикации прежние образы могут обрабатывать отсутствующий Magic как число и возвращать ошибку. В этом случае приостановите Native Gateway и исправьте проблему выпуском, совместимым с 0019. Сохраняйте значения NULL и принятую историю. Откат схемы 0019 запрещён после записи строк с неизвестным Magic.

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

1. Начните с REAL Standard Cent USC. Сверьте UUID, режим и точное имя сервера. При настроенном WSS-ключе каталог может разрешить запуск REAL в режиме наблюдения. Investor Password хранится в Credential Vault. Для второго счёта проверьте автоматическое назначение в том же Gateway.
2. Откройте **Connection diagnostics → Gateway report**. Проверьте broker build, среду, совпадение записи, наблюдаемый маркер Investor, команды WSS, структуру расширения, аренду и счётчики переподключений. Проверьте попытки синхронизации истории и состояние подтверждённого покрытия. Из интерфейса можно выгрузить защищённый JSON с метаданными, счётчиками, валютой и временем. Исходные кадры, идентификаторы счёта, суммы и credentials в экспорт не входят.
3. Для WSS-only используйте индивидуальную сверку с официальным MT5, допуск и проверку автономного восстановления через Accounts & Brokers. [Единая финансовая приёмка](MT5_NATIVE_PROTOCOL_CORE_COMPLETION.md#единая-приёмка-в-terminal)
4. Допустите REAL USD и DEMO отдельно после сверки каждого счёта. Сверьте валюту, комиссии и однократное приведение USC к USD. При неподтверждённых данных Inspector показывает причину блокировки финансового допуска.

## Локальные измерения

На Apple M1 три прогона `-benchmem` дали 1,81–2,07 мкс на чтение агрегированного статуса 50 счетов, 256 B и 2 выделения памяти на операцию. Подписание одного permit заняло 29,53–34,17 мкс, около 4,35 kB и 21 выделение памяти. Тестовый процесс с 50 синтетическими сессиями, локальным TLS Backend и ротацией одного назначения показал пик RSS 21,62 MiB и 0,61 с CPU за 9,58 с. RSS включает тестовый процесс и TLS Backend. Для оценки production нужны отдельные замеры запущенного контейнера на брокерском трафике.

В локальной двухсчётной приёмке Stage 7 операция commit PostgreSQL для `live` заняла 0,714 мс p50 и 2,916 мс p95 (12 операций). Для `backfill` получено 0,477 и 0,669 мс соответственно (4 операции). Повтор окна после потери ACK занял 6,502 мс (один commit). Измерение охватывает только commit, а нагрузка и источник финансов синтетические.

```bash
cd mt5_native
go vet ./...
go test -race ./...
go test ./internal/gateway -run '^$' -bench 'Benchmark(PoolStatus|SignAssignmentPermit)$' -benchmem -count 3
```

## Результаты предыдущих локальных проверок R4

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
