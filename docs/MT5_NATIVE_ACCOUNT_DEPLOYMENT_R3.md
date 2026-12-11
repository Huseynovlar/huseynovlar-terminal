# Native Account Gateway R3 для действующего Terminal

Для ветки R4 действуют каталог 0017, receiver v4 и уникальные теги сборок. [Обновление и диагностика R4](MT5_NATIVE_ACCOUNT_R4.md)

Пакет готовит отдельный Go-контейнер для существующих Backend, Frontend, PostgreSQL, Redis, Stage 7 Registry, Credential Vault и Balance Ledger. Gateway не получает доступ к базе, Redis или Docker socket. Доступ к торговым операциям отсутствует. Релиз доставляет отключённый образ. Подтверждение финансов Exness остаётся `BLOCKED_RUNTIME` для DEMO и REAL. У текущего образа `/readyz` возвращает 503. Его можно использовать для контролируемой диагностики.

## 1. Перенос и проверка пакета

Перенесите ZIP и его файл `.sha256` на `huseynovlar-main` своим утверждённым способом. Выполняйте команды на целевом хосте от имени оператора. Держите архив и файлы проверки вне каталога установленного Terminal.

```bash
sha256sum -c Native-Account-Gateway-R3.zip.sha256
unzip -tq Native-Account-Gateway-R3.zip
transfer="$(mktemp -d /var/tmp/native-account-r3.XXXXXXXX)"
unzip -q Native-Account-Gateway-R3.zip -d "$transfer"
bundle="$transfer/Native-Account-Gateway-R3"
(cd "$bundle" && sha256sum -c SHA256SUMS)
terminal_source=/absolute/path/to/existing/git/repository
bash "$bundle/apply-package.sh" --verify "$terminal_source"
```

`REVISION` содержит базовый Git SHA и ожидаемое итоговое дерево. `MANIFEST.json` и `FILES.tsv` описывают путь, статус, режим Git, blob и SHA-256 каждого файла поставки. Папка `changes/` позволяет просмотреть исходники без применения патча. Для подготовленного чистого `main` с точным базовым SHA используйте `bash "$bundle/apply-package.sh" --apply "$terminal_source"`. Скрипт применяет патч в существующее рабочее дерево и проверяет его во временном индексе. Если на хосте есть только установленный Terminal в `/opt/huseynovlar-terminal`, примените исходники в существующем репозитории подготовки релизов. Для развёртывания на хосте используются доставленные контейнерные образы и Compose.

## 2. Маршрут HTTPS и сеть

| Участок | Проверяемая конфигурация |
| --- | --- |
| Native → TLS ingress | Gateway использует полное имя `https://terminal.huseynovlar.org` из конфигурации. Подключите контейнер к существующей внешней сети, указанной в `NATIVE_MT5_TERMINAL_NETWORK`. Ожидаемое имя по конфигурации Terminal — `huseynovlar-terminal_panel_egress`. |
| Caddy → Frontend | TLS SNI и имя хоста совпадают. Проверяемый маршрут Caddy проксирует в `127.0.0.1:18443`, то есть в существующий Nginx Frontend на 8080. |
| Frontend → Backend | Nginx передаёт REST и WebSocket Upgrade к `terminal-backend-proxy:8000` в `panel_proxy`. Backend доверяет только адресу Frontend в `panel_proxy`. |
| Локальная диагностика Gateway | Приватный HTTP на `127.0.0.1:8091` внутри контейнера. Порты на хосте не публикуются. |
| Gateway → брокер | TLS-верифицируемый WSS `/terminal`, точные endpoint и SNI из утверждённого списка для каждого брокерского сервера. |

Сверьте фактическую сеть с `docker network inspect huseynovlar-terminal_panel_egress --format '{{.Name}} {{.Driver}}'` и проверенной конфигурацией Terminal. Разрешите DNS, HTTPS к разрешённому ingress Terminal и брокерские WSS endpoints. В репозиторном Caddy для Terminal есть фильтр источника NetBird. Оператор должен проверить маршрут и разрешённый адрес источника из сетевого пространства Gateway. Если ingress отвечает 404 или 403, остановите приёмку на этапе маршрута. Используйте уже разрешённый частный HTTPS ingress или отдельно согласованный маршрут через действующий Caddy. Сохраните фильтр доступа, проверку сертификата и Stage 7 авторизацию. Прямой `backend:8000` использует HTTP и не подходит для учётных данных. Актуальное прохождение маршрута на хосте требует операторской проверки.

## 3. Отключённый кандидат, backup и миграция

Для доставки только Gateway отправьте в `main` согласованный релизный commit с префиксом сообщения `release(native-account):`. GitHub Actions покажет запуск `Native Account candidate only`. Workflow собирает Linux/AMD64, записывает 12-символьный тег, неизменяемый Docker image ID (`sha256:…`) и SHA-256 архива `docker save`. Артефакт `release-bundle-<tag>` с манифестом и контрольной суммой всего пакета доступен семь дней. Сборки Backend и Frontend пропускаются. Передача через существующий deployment receiver содержит только образ, два файла Compose, манифест и контрольные суммы. Ручной запуск `deploy-production.yml` использует штатный маршрут релиза Terminal.

Для передачи требуется установленный приёмник, который на `native-account-capabilities-v3` отвечает `native-account-stage-v3`. Для установки оператор берёт `deploy/scripts/deploy.sh` из проверенного релизного коммита и сверяет его SHA-256 по независимо проверенным данным релиза. Штатный root-инсталлятор сохраняет ограничения deploy-bot и обновляет приёмник под существующим deployment lock.

```bash
receiver_source=/absolute/path/to/reviewed/deploy.sh
receiver_sha='<проверенный SHA-256 deploy.sh релизного коммита>'
sudo /usr/local/sbin/huseynovlar-install-deploy-script \
  --from-file "$receiver_source" --expected-sha256 "$receiver_sha"
```

Команда приёмника `stage-native-account <tag>` проверяет архив, связывает digest OCI-индекса с конфигурацией Linux/AMD64, загружает образ и атомарно сохраняет отключённого кандидата в `/opt/huseynovlar-terminal/native-account-releases/<tag>`. Она завершается до операций с основным Compose, PostgreSQL и Market Feeder. Приёмка доставки требует записи `Native-only receipt` с digest из манифеста, `enabled=false`, `terminal_services=untouched` и путём кандидата. Для последующей сверки приёмник сохраняет подтверждённый локальный Docker image ID в `installed-image-id` и включает этот файл в `SHA256SUMS`. Приёмник без v3 блокирует передачу до отправки архива. После согласованного обновления приёмника повторите неудавшийся job на том же запуске GitHub Actions, пока доступен его артефакт. Для проверки другого целевого CPU используйте ручной запуск `native-mt5-account.yml`.

До запуска нового Backend проверьте штатный резервный снимок PostgreSQL и отдельно сохранённый ключ Credential Vault. Подтвердите текущую ревизию миграций. Файл `0016_monitor_gateway_ownership.sql` сгенерирован из Alembic и проверяет исходную ревизию 0015 внутри транзакции. Он добавляет четыре поля и ограничение для владельца. Все существующие назначения получают `LEGACY`. Канонические ID, epoch, Vault и Ledger сохраняются.

```bash
docker exec terminal-postgres sh -ec \
  'PGPASSWORD="$POSTGRES_PASSWORD" psql -XAtw --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" -c "SELECT version_num FROM alembic_version"'
# После отдельного одобрения изменения схемы и проверки backup.
docker exec -i terminal-postgres sh -ec \
  'PGPASSWORD="$POSTGRES_PASSWORD" psql -Xw --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" -v ON_ERROR_STOP=1' \
  < "$bundle/0016_monitor_gateway_ownership.sql"
```

После применения повторите запрос версии. При исходной ревизии ниже 0015 сначала используйте согласованную миграционную последовательность существующего Terminal. После применения 0016 не удаляйте её при откате образа или владельца.

## 4. Настройка и первый запуск

1. В конфигурации существующего Backend сохраните установку `MT5_MONITOR_INSTALLATION`, KEK, key ID, профиль, старые ключи и Stage 6 Ledger. Разместите отдельный Native Ed25519 public key в `MT5_MONITOR_NATIVE_ASSIGNMENT_PUBLIC_KEY`. Для регистрации DEMO добавляйте только утверждённые имена в `MT5_MONITOR_SERVERS`, JSON `MONITOR_SERVER_COMPANIES` и JSON `MT5_MONITOR_NATIVE_SERVER_MODES`. `MT5_MONITOR_NATIVE_REAL_ENABLED=false` действует до отдельной приёмки REAL. Не направляйте действующие назначения через изменение каталога. Для них используется отдельная передача владельца.
2. Для private key используйте Ed25519 PEM PKCS#8. Храните его и installation-scoped read token за пределами checkout и пакета. Монтируйте конфигурацию, токен и private key файлами доступа 0600 для UID 10001. Для spool создайте отдельный закрытый каталог доступа 0700 для UID 10001 и установите квоту. Для доверенного частного CA смонтируйте CA PEM и задайте `backend_ca_file` как `/run/native/backend-ca.pem`. Используйте `config.example.json` как схему. Для существующего Terminal задайте рабочий origin и `history_spool_dir=/var/lib/native-account/history` в JSON.
3. Для проверки маршрута без назначения используйте в `connection_ids` один заранее выбранный UUID, которого нет в реестре, и `max_sessions=parallel_dials=parallel_history=1`. Пустое `connection_ids` разрешает все подходящие назначения. Держите список непустым до завершения приёмки. Investor Password вводится только через **Accounts & Brokers → Add Account → Exness → Monitoring Only**.

Создайте приватный Compose env-файл с `NATIVE_MT5_IMAGE` из манифеста и абсолютными путями `NATIVE_MT5_CONFIG_FILE`, `NATIVE_MT5_READER_FILE`, `NATIVE_MT5_SIGNER_FILE`, `NATIVE_MT5_SPOOL_DIR` и при необходимости `NATIVE_MT5_BACKEND_CA_FILE`. Добавьте проверенное имя в `NATIVE_MT5_TERMINAL_NETWORK`. Отключённое значение `NATIVE_MT5_ACCOUNT_ENABLED=false` храните по умолчанию. Проверяйте Compose с `config --quiet`, чтобы в результат не попали параметры окружения.

```bash
tag='<утверждённый release tag>'
candidate="/opt/huseynovlar-terminal/native-account-releases/$tag"
native_env=/absolute/private/path/native-account.env
(cd "$candidate" && sha256sum -c SHA256SUMS)
image="$(jq -er '.components.native_account.image' "$candidate/release-manifest.json")"
digest="$(cat "$candidate/installed-image-id")"
test "$(docker image inspect --format '{{.Id}}' "$image")" = "$digest"
export NATIVE_MT5_IMAGE="$image"
native_compose() {
  docker compose --env-file "$native_env" \
    -f "$candidate/compose.yml" -f "$candidate/compose.existing-terminal.yml" \
    --profile native-account "$@"
}
NATIVE_MT5_ACCOUNT_ENABLED=false native_compose config --quiet
NATIVE_MT5_ACCOUNT_ENABLED=false native_compose run --rm --no-deps gateway \
  validate-config /run/native/config.json
# После согласования диагностического запуска с непроизводственным UUID.
NATIVE_MT5_ACCOUNT_ENABLED=true native_compose up --no-deps --no-build --wait gateway
```

Используйте Compose 2.24.4 или новее. После запуска соберите отчёт в приватный каталог вне рабочего дерева.

```bash
umask 077
report_dir="$(mktemp -d /var/tmp/native-account-report.XXXXXXXX)"
native_compose ps gateway
native_compose exec -T gateway /native-account-gateway healthcheck
native_compose exec -T gateway /native-account-gateway diagnostic-report \
  > "$report_dir/gateway.json"
jq '{version, recorded_at_utc, health_http_status, financial_readiness_http_status, pool}' \
  "$report_dir/gateway.json"
```

Для проверки маршрута ожидайте `health_http_status=200`, `pool.directory_available=true` и ноль активных счётов при UUID, которого нет в реестре. Отчёт содержит агрегаты без login, паролей, токенов и денежных значений. Значение `financial_readiness_http_status=503` отделяет диагностику процесса от готовности финансовой публикации.

## 5. DEMO и отдельная REAL-приёмка

Проверьте отдельное подключение двух разрешённых DEMO аккаунтов через существующий Terminal. Сопоставьте идентичность, тип и Investor Password с независимо доказанной ролью **в той же брокерской сессии**. В двух пересекающихся закрытых UTC-окнах сверяйте официальный баланс, credit, Equity, margin, free margin, margin level, floating P&L, открытые позиции, заявки, завершённые ордера, сделки и операции. Запишите ссылку на закрытые доказательства и общее состояние в обезличенный отчёт. Проверьте восстановление после разрыва, повтор ACK, дедупликацию Ledger, изоляцию аккаунтов, отсутствие записей при отказе и актуальность после восстановления. Worker не получает торговые полномочия.

После DEMO проверьте Dashboard, Portfolio, Treasury, Journal, Asset Terminal, Ledger, Risk, Execution Quality, отчёты, статистику, Topbar, Profile Popover и уведомления в двух окнах. Сверяйте один канонический аккаунт и один финансовый результат, задержку данных, UTC и правила валют. Вторую, отдельно утверждённую приёмку REAL выполните с отдельной записью решения. Полная матрица в [Stage 7 Runtime Acceptance](STAGE_7_RUNTIME_ACCEPTANCE_CHECKLIST.md#native-account-gateway-r3).

Текущий Go-адаптер может сформировать диагностический ответ с сервером, компанией, типом и битом Investor Mode. Для финансовых значений и истории он требует источник, который независимо подтверждает личность и разрешение в той же WSS-сессии и точные данные каждого снимка. Согласованный брокерский источник Exness для этого подтверждения пока отсутствует в сборке. До его подключения штатный отказ сохраняет финансовую readiness закрытой.

## 6. Передача существующего назначения и rollback

Начинайте передачу только после успешной подтверждённой приёмки соответствующего режима и разрешения владельца. Получите `connection_id` и актуальный `epoch` из `GET /api/v1/accounts/monitoring/<connection_id>/status` для администратора. Выберите **Stop** для нужного счёта в Accounts & Brokers и получите новый epoch. Stop отнимает действующую аренду и оставляет investor credential. Disconnect удаляет его.

Для `LEGACY → NATIVE` проверьте конкретный Slot по его привязке к UUID. Файл `/run/monitor-assignment/desired.json` должен показывать `STOPPED` для ожидаемых UUID и epoch. Не выводите весь JSON. После времени Stop дождитесь свежих `wine_wait: ok` и `session_group: cleaned` в журнале этого Slot. Если он уже был без worker, проверьте отсутствие monitor session, Windows Python и терминала в контейнере. Оставьте manager и Slot включёнными, а закреплённый пустой Slot и профиль сохраните для отката. Зафиксируйте успешное подтверждение освобождения worker в операторской записи с UUID. Для rollback аналогично остановите целевой Native счёт и подтвердите закрытие его сессии. Для пилота с одним счётом отчёт Gateway должен показать `directory_available=true`, `active=0` и `draining=0`. При согласованной остановке всего Native Gateway завершение контейнера подтверждает дренирование всех его worker.

```bash
connection='<UUID из Stage 7>'
epoch='<epoch после Stop>'
release_record='<UUID операторской записи о завершении предыдущей сессии>'
transfer_owner() {
  docker exec terminal-backend python -m app.modules.mt5_monitor.transfer_gateway \
    --connection-id "$connection" --from-owner "$1" --to-owner "$2" \
    --expected-epoch "$epoch" "${@:3}"
}
transfer_owner LEGACY NATIVE
# После подтверждения освобождения предыдущего владельца.
transfer_owner LEGACY NATIVE --release-record "$release_record" --apply
```

Смена владельца оставляет регистрацию остановленной, повышает epoch на один и сохраняет прежние идентификаторы, Vault, Ledger и историю. Она атомарна с записью аудита. После проверки единственного владельца в реестре отдельно запустите разрешённый счёт через **Start**. Старые permits больше не принимаются.

Для отката владельца снова остановите счёт, перепроверьте его текущий epoch и подтвердите закрытие предыдущего Native worker. Запишите новое значение `epoch` и новый `release_record`, затем выполните те же команды с `NATIVE LEGACY`. До **Start** убедитесь, что старый Slot связан с тем же UUID и готов принять назначение. Для отката самого образа используйте проверенный предыдущий каталог релиза и его image ID после дренирования Native сессий. Для полного отключения кандидата выполните `native_compose stop gateway`, верните `NATIVE_MT5_ACCOUNT_ENABLED=false` и оставьте private spool, миграцию и Ledger на месте. Состояние старого Manager, Slot, Market Feeder и торговых контейнеров определяется их действующими процедурами.
