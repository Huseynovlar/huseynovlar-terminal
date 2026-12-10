# Приёмка Broker Bootstrap на MAIN

Команды ниже предназначены для Bash на huseynovlar-main. Запуск разрешён только на согласованном изолированном стенде. Для production требуется отдельное разрешение владельца. Используйте каталог checkout проверяемого коммита, отдельный Compose project, тестовый backend с актуальным кодом, отдельное хранилище и тестовые учётные данные.

## Происхождение конфигурации

Публичный справочник Python MT5 описывает подключение к терминалу и вход на сервер. В нём отсутствует метод поиска компаний. Exness документирует выбор сервера в личном кабинете и поиск компании в первом диалоге MT5. Штатный параметр Server в стартовом INI принимает адрес и порт. Имя access point MT5R50AP03 само по себе не определяет адрес и порт. [Python API](https://www.mql5.com/en/docs/python_metatrader5) · [Параметры запуска MetaQuotes](https://www.metatrader5.com/en/terminal/help/start_advanced/start) · [Дистрибутив Exness](https://www.exness.com/metatrader-5/) · [Инструкция Exness](https://get.exness.help/hc/en-us/articles/360011514572-MT5-Trading-guide-Desktop)

Оператор наблюдал успешный вход и IPC на Exness-MT5Real50, компания Exness Technologies Ltd, терминал 6380, сервер 6230. Чтобы определить endpoint на момент измерения, сопоставьте PID terminal64.exe и его установленное TCP-соединение в namespace диагностического контейнера. У терминала могут быть и другие соединения. Сопоставьте время и access point с Journal в приватном сеансе. Адрес в реестре не закрепляется.

```bash
set -euo pipefail
umask 077
cd "$(git rev-parse --show-toplevel)/deploy/mt5-monitoring-gateway"
builder=mt5-monitor-template-builder
prefix=/opt/template/prefix
terminal="$prefix/drive_c/Program Files/MetaTrader 5"
docker top "$builder" -eo pid,comm
pid=$(docker inspect --format '{{.State.Pid}}' "$builder")
sudo nsenter --target "$pid" --net ss -tnp state established
docker exec "$builder" find "$prefix/drive_c" -type f -iname servers.dat
```

Для выбора файла установите точный каталог данных **того экземпляра**, в котором был успешный поиск. Для portable его показывает terminal_info().data_path. При нескольких кандидатах одного имени остановитесь до сопоставления каталога данных и времени получения. Из работающего экземпляра извлекается только лично проверенный servers.dat. Архивирование prefix, экспорт контейнера, docker commit и копирование config целиком перенесут пользовательские данные.

```bash
: "${DISCOVERED_CATALOG:?Полный путь внутри builder к проверенному servers.dat}"
case "$DISCOVERED_CATALOG" in "$prefix"/drive_c/*) ;; *) exit 1 ;; esac
test "$(basename "$DISCOVERED_CATALOG" | tr '[:upper:]' '[:lower:]')" = servers.dat
work=$(mktemp -d)
docker exec "$builder" test -f "$DISCOVERED_CATALOG"
docker exec "$builder" test ! -L "$DISCOVERED_CATALOG"
docker cp "$builder:$DISCOVERED_CATALOG" "$work/servers.dat"
terminal_digest=$(docker exec "$builder" sha256sum "$terminal/terminal64.exe" | cut -d' ' -f1)
test "$(sha256sum "$work/servers.dat" | cut -d' ' -f1)" = \
     "$(docker exec "$builder" sha256sum "$DISCOVERED_CATALOG" | cut -d' ' -f1)"
export MONITOR_BROKER_REGISTRY=/srv/mt5-bootstrap-accept/brokers
sudo install -d -o root -g root -m 0755 "$MONITOR_BROKER_REGISTRY"
sudo python3 register_catalog.py --registry "$MONITOR_BROKER_REGISTRY" \
  --catalog "$work/servers.dat" --company 'Exness Technologies Ltd' \
  --server Exness-MT5Real50 --terminal-sha256 "$terminal_digest" \
  --source https://www.exness.com/metatrader-5/
```

Владелец реестра проверяет происхождение и содержимое до публикации. Утилита проверяет имя и размер, сохраняет файл без разбора его формата и публикует SHA-256, версию, компанию, сервер, источник и отпечаток терминала. Повторная публикация тех же данных сохраняет версию. Новая версия устанавливается при следующем подключении. Предыдущий blob сохраняется. Для нового брокера повторите процедуру с его официальным дистрибутивом и отдельно проверенными сервером, компанией, журналом авторизации и demo-счётом. Совместимость Pepperstone и IC Markets ещё требует проверки.

## Чистый образ и два слота

Нужен подготовленный **из чистых установочных файлов** базовый образ с Wine, wineboot, Xvfb, xauth, timeout, Linux Python 3.11+ и библиотеками, перечисленными в спецификации Gateway, Windows Python с модулем MetaTrader5 под /opt/template/prefix/drive_c/monitor-python, терминалом под /opt/template/terminal. Проверьте происхождение и слои базового образа. Dockerfile наследует эти слои. Образ из авторизованного builder непригоден даже после удаления файлов в верхнем слое. На каждом новом диске слота wineboot создаёт свой prefix. Слот копирует runtime Python, terminal64.exe и DLL верхнего уровня. На уже привязанном диске сохраняются checkpoint и spool.

Для тестового backend задайте MT5_MONITOR_ENABLED, MT5_MONITOR_SERVERS, MONITOR_SERVER_COMPANIES, MT5_MONITOR_PROFILE_BY_SERVER (JSON server → UUID соответствующего профиля), существующие KEK и публичные ключи установки. Manager получает тот же mapping компаний. Для verifier используйте существующую процедуру независимой приёмки Journal. Для нескольких принятых серверов файл runtime approval может содержать объект servers, ключами которого служат точные имена серверов. Каждый элемент содержит отдельную полную политику. [Процедура выдачи approval](MT5_MONITORING_AND_BROKER_ACCOUNT_GATEWAY.md)

```bash
: "${MONITOR_BASE_IMAGE:?Требуется чистый проверенный образ по digest}"
[[ "$MONITOR_BASE_IMAGE" =~ @sha256:[0-9a-f]{64}$ ]]
: "${MONITOR_BACKEND_ORIGIN:?HTTPS тестового backend}"
: "${MONITOR_READER_TOKEN_FILE:?Путь к viewer token}"
: "${MONITOR_SIGNER_FILE:?Путь к ключу назначения слотов}"
: "${MT5_MONITOR_INSTALLATION:?ID тестовой установки}"
export MONITOR_SERVER_COMPANIES='{"Exness-MT5Real50":"Exness Technologies Ltd"}'
export MONITOR_IMAGE="mt5-monitor-bootstrap:$(git rev-parse --short HEAD)"
state=/srv/mt5-bootstrap-accept/slots
test ! -e "$state"
sudo install -d -o 10001 -g 10001 -m 0700 "$state"
pool=$(mktemp "$PWD/pool-accept.XXXXXX")
sudo --preserve-env=MONITOR_RUNTIME_APPROVAL_FILE -u '#10001' python3 render_pool.py \
  --slots 2 --prepare --state-root "$state" --bridge-prefix mbtest > "$pool"
gateway=(docker compose -p mt5-bootstrap-accept -f "$pool")
"${gateway[@]}" config --quiet
"${gateway[@]}" build --no-cache slot-01
docker run --rm --network none --entrypoint sha256sum "$MONITOR_IMAGE" \
  /opt/template/terminal/terminal64.exe | awk -v expected="$terminal_digest" '$1!=expected {exit 1}'
"${gateway[@]}" up -d --no-build
"${gateway[@]}" ps
```

Перед стартом проверьте выделенные дисковые квоты и существующую политику egress тестовых сетей. Для первичной диагностики без принятой политики оставьте MONITOR_RUNTIME_APPROVAL_FILE пустым. Правильный пароль с investor marker в этом режиме должен завершиться INVESTOR_ACCESS_UNVERIFIED. Для подтверждённого сеанса потребуются отдельные MONITOR_RUNTIME_APPROVAL_FILE и MONITOR_FINANCIAL_SIGNER_FILE. После получения свидетельств на demo повторно сгенерируйте manifest с тем же state и выполните up для этого проекта. Ключ финансовой подписи монтируется только в verify-slot-NN.

## Проверка и завершение диагностики

1. В Accounts & Brokers выберите брокера и сервер, введите Login и Investor Password, нажмите «Подключить для мониторинга». Зафиксируйте UTC, build, revision, connection_id и epoch. Слоты работают с приватным виртуальным дисплеем. Для первого диалога адаптер распознаёт английский заголовок Open an Account, PID терминала, стандартный класс диалога и кнопку Cancel. Неподдерживаемый интерфейс требует отдельной приёмки.
2. Сверьте стадии с backend и состояние счёта, время последнего финансового снимка, затем первую подтверждённую страницу истории. При MASTER, AUTH_FAILED и неподтверждённом доступе проверьте отсутствие новых финансовых снимков и receipts этой попытки. Повторите для неверного сервера, недоступного брокера, пропавшего verifier и неисправного каталога. Пароли вводятся только в форму.
3. Введите второй **отдельный** demo-счёт. Проверьте назначение и разные PID, namespace IPC, mounts и каталоги. Проверка установки сервера и отсутствия открытых портов выполняется на MAIN следующими командами.

```bash
for slot in slot-01 slot-02; do
  id=$("${gateway[@]}" ps -q "$slot")
  docker inspect --format '{{.Name}} {{.HostConfig.IpcMode}} {{json .HostConfig.PortBindings}}' "$id"
  docker inspect --format '{{range .Mounts}}{{println .Destination .Source .RW}}{{end}}' "$id"
  docker top "$id" -eo pid,comm
  "${gateway[@]}" exec -T "$slot" find /state/prefix/drive_c/monitor-terminal \
    -iname servers.dat -type f -exec sha256sum '{}' ';'
done
"${gateway[@]}" restart slot-01
"${gateway[@]}" logs --since 5m manager
```

4. Проверьте свежий investor Journal и восстановление первого слота без остановки второго. Verifier на Linux учитывает регистр каталога Logs, включая его появление после начала проверки. Оборванная запись Journal отклоняется. После MASTER или AUTH_FAILED проверьте через docker top, что terminal64.exe этого слота завершён. На тестовой копии воспроизведите IPC timeout. Проверьте ограниченные повторы и явную причину последнего отказа. При исчерпании пяти попыток действие «Переподключить» создаёт новую эпоху. Сопоставьте receipts, ticket и Ledger до и после рестарта. Повторная доставка должна сохранить количество финансовых событий. [Матрица приёмки](STAGE_7_RUNTIME_ACCEPTANCE_CHECKLIST.md)
5. Согласуйте завершение работы отдельного builder после извлечения bootstrap-файла. Для доступа, обслуживаемого внутри builder, остановка и отключение его политики рестарта закрывают опубликованные RDP/VNC-порты и сохраняют контейнер. Если диагностику обслуживает отдельный temporary proxy, установите его владельца по опубликованным портам и остановите только подтверждённый диагностический сервис.

```bash
docker port "$builder"
docker update --restart=no "$builder"
docker stop "$builder"
docker inspect --format '{{.State.Running}} {{.HostConfig.RestartPolicy.Name}}' "$builder"
docker ps --format '{{.Names}} {{.Ports}}'
sudo ss -ltnp
```

Для остановки тестового Gateway выполните `"${gateway[@]}" stop`. Сохраните оба state, registry, manifest и журналы приёмки. Повторное использование spool требует прежней привязки к счёту.

**BLOCKED на момент реализации.** На MAIN не подтверждены текущий путь и digest исходного файла, TCP endpoint, установка на пустой prefix, фактическое закрытие диалога, оба вида паролей, неверные реквизиты, сбой сети и IPC, рестарт двух слотов и отсутствие утечки в файлах MT5. Второй брокер требует отдельного demo-счёта. Данные от ранее авторизованного терминала подтверждают существование пары компания/сервер. Приёмка нового образа и выпуск финансовой политики требуют нового наблюдения.

## Диагностика запуска под Wine 11.10

В Wine 11.10 `WaitForInputIdle` ждёт дескриптор процесса и событие idle. Завершение процесса по первому дескриптору возвращает `0`. Win32 также допускает возврат после перехода **любого** потока в idle. Поэтому код `0` не устанавливает готовность к авторизации или IPC. Старый Collector объединял оба отказа ожидания и выход процесса в один статус. Когда Wine ещё не создал idle event, GetLastError может остаться нулём. В опубликованном наборе патчей Staging v11.10 нет прямых изменений WaitForInputIdle или get_process_idle_event. Фактический результат того запуска на Exness-MT5Real50 из имеющихся журналов восстановить нельзя. [Wine 11.10, NtUserWaitForInputIdle](https://github.com/wine-mirror/wine/blob/wine-11.10/dlls/win32u/message.c#L3330-L3374) · [Microsoft, WaitForInputIdle](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-waitforinputidle) · [Wine Staging v11.10](https://github.com/wine-staging/wine-staging/tree/v11.10/patches)

Collector регистрирует `wait_result` и немедленно читает `win32_error` при `WAIT_FAILED`. Результат ожидания служит диагностикой. До истечения общего бюджета 13 с проверяется живой PID запущенного терминала и одно видимое отзывчивое окно класса `MetaQuotes::MetaTrader::5.00` этого PID. Сохраняется минимум 3 с наблюдения за wizard. Для известного английского диалога подтверждается исчезновение после Cancel. Чужие, неизвестные и зависшие окна не закрываются. Перед запуском проверяется отсутствие другого терминала. По обе стороны вызова MT5 SDK проверяется, что в приватном Wine prefix существует ровно один `terminal64.exe` с исходным PID. Успешная готовность окна предшествует авторизации, IPC и проверке Investor Access. [Класс главного окна MT5](https://www.mql5.com/en/book/advanced/libraries/libraries_dll)

Логи контейнера показывают `stage`, `result`, длительность и применимые числовые коды Win32, MT5 SDK, процесса или ОС. Маркеры `display.ready`, `windows_python.entered` и `sdk_load` разделяют Xvfb, запуск Windows Python и импорт SDK. Windows stderr пропускает только известные события. Строки Wine SDK, текст исключений и Journal в Docker logs не передаются. Stdout Windows Collector остаётся JSON IPC, а не журналом.

Supervisor держит блокировку слота, завершает оставшуюся группу процессов и ждёт остановки wineserver этого prefix перед повтором. Для повторного запуска нужен обновлённый credential permit от Manager. Бюджет составляет пять запусков на эпоху за один жизненный цикл Supervisor. Краткий разрыв lease в той же эпохе бюджет не сбрасывает. После `session_retry.exhausted` оператор может создать новую эпоху через Reconnect после устранения причины. Ошибки каталога, идентичности, пароля или verifier ожидают смены назначения. При `session_group.failed` или ошибке остановки Wine попытка не запускается поверх старой. Проверяйте повторные перезапуски контейнера в дополнение к статусу Backend.

### Offline probe без счёта

Запустите образ с тем же базовым Wine и MT5, что и кандидат на обновление. Тест выполняется с временным prefix и без сети, внешних mounts, секретов и вызовов MT5 SDK. Он ничего не отправляет в Backend, не регистрирует счёт и не читает финансовые данные.

```bash
: "${candidate:?Установите локальный тег проверяемого образа}"
docker run --rm --init --network none --read-only --ipc private \
  --user 10001:10001 --security-opt no-new-privileges --cap-drop ALL \
  --pids-limit 256 --cpus 2 --memory 3g --memory-swap 3g \
  --tmpfs /tmp:rw,nosuid,nodev,size=128m,mode=1777 \
  --tmpfs /state:rw,nosuid,nodev,size=1g,uid=10001,gid=10001,mode=0700 \
  -e HOME=/state/home -e WINEPREFIX=/state/prefix "$candidate" --bootstrap-probe
```

Ожидаются код выхода `0`, согласованные маркеры `terminal_readiness.ready`, `runtime.probe_ready`, `terminal_cleanup.exited` и `wine_wait.ok`. Сохраните digest образа и числовые события. Приватный demo-стенд с двумя слотами по-прежнему нужен для проверки реальной авторизации, Investor Access и повторных попыток.

### Независимая приёмка Investor Verifier

Процесс verifier должен запускаться отдельно для каждого слота, без сети, с read-only доступом к prefix и assignment, и с собственным Unix socket. Его ключ финансовой подписи доступен только ему. Сначала на demo выполните вход без принятой политики. Даже если Collector видит свежий investor marker, Backend должен показать `INVESTOR_ACCESS_UNVERIFIED` без нового snapshot, истории, receipt или финансового permit.

В приватной сессии зафиксируйте хеш `terminal64.exe`, версию Wine, build терминала и точный порядок **всех** записей `Network` после начала challenge. Текущий verifier принимает только точную последовательность из подтверждения авторизации и investor marker нужного логина. Проверьте форму строк, пунктуацию, UTF-16 и завершение записи, задержку сброса буфера и время между challenge и проверкой. Первая проверка должна уложиться в 60 с от `begin`, включая запуск Xvfb, инициализацию SDK и появление Journal. Старый журнал, ротация журнала, дополнительная запись Network, неверная эпоха и неподходящий хеш должны приводить к отказу. Сравните investor и master с Algo Trading в обоих положениях. Флаг `trade_allowed=false` не является доказательством investor access. Файл approval оформляется только по фактическим наблюдениям для конкретной пары server/company и хеша. Этот выпуск не содержит такой политики и не меняет verifier. [Контракт verifier](MT5_MONITORING_AND_BROKER_ACCOUNT_GATEWAY.md) · [Runtime checklist](STAGE_7_RUNTIME_ACCEPTANCE_CHECKLIST.md)

### Подготовка адресного обновления Gateway

Выполняйте команды на Docker-хосте только после отдельного разрешения на обновление. Возьмите существующие Compose project, manifest и env-file, из которых запущен Gateway. Используйте новый checkout с исправлением только как контекст сборки. Сохраните исходные параметры и путь mounts. Список `collectors` включает только слоты, которые разрешено обновить. Сначала повторите весь цикл на demo.

```bash
set -euo pipefail
umask 077
: "${gateway_project:?Существующее имя проекта Gateway}"
: "${gateway_manifest:?Абсолютный путь к действующему Compose manifest}"
: "${gateway_env:?Абсолютный путь к действующему env-file}"
: "${MONITOR_BASE_IMAGE:?Проверенный базовый образ по digest}"
[[ "$MONITOR_BASE_IMAGE" =~ @sha256:[0-9a-f]{64}$ ]]
export MONITOR_BASE_IMAGE
cd "$(git rev-parse --show-toplevel)"
candidate="mt5-monitor-gateway:$(git rev-parse --short=12 HEAD)"
docker build --build-arg "MONITOR_BASE_IMAGE=$MONITOR_BASE_IMAGE" \
  -f deploy/mt5-monitoring-gateway/Dockerfile -t "$candidate" .
docker image inspect --format '{{.Id}}' "$candidate"

gateway=(docker compose --env-file "$gateway_env" -p "$gateway_project" -f "$gateway_manifest")
collectors=(slot-01) # Укажите точные имена согласованных слотов.
"${gateway[@]}" config --quiet
manager_id=$("${gateway[@]}" ps -q manager)
test -n "$manager_id"
previous_image=$(docker inspect --format '{{.Image}}' "$manager_id")
rollback_image="mt5-monitor-gateway:rollback-${previous_image:7:12}"
docker image tag "$previous_image" "$rollback_image"
printf 'Rollback image %s (%s)\n' "$rollback_image" "$previous_image"
for slot in "${collectors[@]}"; do
  id=$("${gateway[@]}" ps -q "$slot")
  test -n "$id"
  test "$(docker inspect --format '{{.Image}}' "$id")" = "$previous_image"
  docker inspect --format '{{.Name}} {{range .Mounts}}{{if eq .Destination "/state"}}{{.Source}} {{.Destination}}{{end}}{{end}}' "$id"
done
```

Запишите идентификаторы образов и источники mount `/state` из вывода. Если старые образы Manager и Collector различаются, остановитесь и зафиксируйте rollback по каждому сервису. Перед обновлением сделайте согласованный защищённый снимок хранилища слотов в покое, включая prefix, checkpoints и spool, и директорий назначений. Не меняйте catalog, backend, signer, verifier, Feeder, EA или торговые терминалы в рамках этой операции.

```bash
"${gateway[@]}" stop -t 90 manager "${collectors[@]}"
# Сохраните защищённый снимок на уровне хранилища перед следующим шагом.
MONITOR_IMAGE="$candidate" "${gateway[@]}" up -d --no-deps --no-build manager
MONITOR_IMAGE="$candidate" "${gateway[@]}" up -d --no-deps --no-build "${collectors[@]}"
MONITOR_IMAGE="$candidate" "${gateway[@]}" ps manager "${collectors[@]}"
for service in manager "${collectors[@]}"; do
  id=$("${gateway[@]}" ps -q "$service")
  test "$(docker inspect --format '{{.Image}}' "$id")" = "$(docker image inspect --format '{{.Id}}' "$candidate")"
  docker inspect --format '{{.Name}} {{range .Mounts}}{{if eq .Destination "/state"}}{{.Source}} {{.Destination}}{{end}}{{end}}' "$id"
done
"${gateway[@]}" logs --since 5m "${collectors[@]}"
```

Сверьте источники mounts с исходными. Переиспользуются тот же `/state/prefix`, привязка connection, checkpoints и spool. После приёмки зафиксируйте новый `MONITOR_IMAGE` в конфигурации оператора для следующих **адресных** запусков. Compose использует общий image для Manager, Collector и verifier. Полный `up` при сменившемся теге пересоздаст также verifier.

### Rollback Gateway

Используйте сохранённый `rollback_image`, тот же проект, manifest, env-file и список слотов. Откат возвращает образ поверх текущего persistent state. Старый образ восстановит собственные Windows-скрипты при старте. Если хранилище повреждено, сохраняйте его для разбора и согласуйте восстановление отдельно. Не откатывайте Ledger по снимку prefix.

```bash
docker image inspect --format '{{.Id}}' "$rollback_image"
"${gateway[@]}" stop -t 90 manager "${collectors[@]}"
MONITOR_IMAGE="$rollback_image" "${gateway[@]}" up -d --no-deps --no-build manager
MONITOR_IMAGE="$rollback_image" "${gateway[@]}" up -d --no-deps --no-build "${collectors[@]}"
for service in manager "${collectors[@]}"; do
  id=$("${gateway[@]}" ps -q "$service")
  test "$(docker inspect --format '{{.Image}}' "$id")" = "$(docker image inspect --format '{{.Id}}' "$rollback_image")"
done
"${gateway[@]}" ps manager "${collectors[@]}"
```

Сверьте прежние привязки и mounts, lease Manager и отсутствие дублей. Если ранее наблюдался bootstrap failure, он может вернуться на прежнем образе. При фиксации прежнего тега сохраните остальные настройки. `down`, снятие volumes и массовый restart для этой процедуры не нужны.

## Приёмка HTTPS reverse proxy

Caddy завершает TLS для NetBird и выставляет исходную схему и адрес клиента из соединения. ACL по `remote_ip` сохраняется. Caddy обращается через `127.0.0.1:18443`. Nginx доверяет forwarded-заголовкам от `10.247.30.1`, шлюза `panel_edge` (`10.247.30.0/29`). С других адресов Nginx использует фактическую схему и адрес peer. Uvicorn принимает proxy headers от Nginx `10.247.30.10` во внутренней `panel_proxy` (`10.247.30.8/29`). В этой же сети alias `terminal-backend-proxy` ведёт на Backend `10.247.30.11`. SSR остаётся на `127.0.0.1:3000` внутри контейнера Frontend. Аудит и сессии используют проверенный ASGI client. Основной egress Backend, MT5 Bridge и Market Feeder используют свои существующие сети.

### Проверки стенда

1. Выполните обязательный preflight ниже. Зафиксируйте `docker version --format '{{.Server.Version}}'` и `docker compose version`. Проверьте с другого хоста в том же L2-сегменте и через NetBird, что соединение по адресу Docker-хоста на TCP 18443 закрыто, а private HTTPS через Caddy работает. Для Docker Engine ниже 28.0.0 до rollout подтвердите изоляцию в firewall. Доступность по прямому маршруту к контейнеру также проверьте, если в окружении разрешена такая маршрутизация. [Docker port publishing](https://docs.docker.com/engine/network/port-publishing/#publishing-ports)
2. На изолированном Linux с Caddy и Nginx выполните тест ниже. Он поднимает реальные прокси на loopback, использует правила из репозитория и тестовый TLS CA. Прогон должен включать тест `test_caddy_nginx_uvicorn_over_real_connections`. Исключённый по отсутствию исполняемых файлов тест не подтверждает runtime.
3. На Docker-стенде повторите запросы через NetBird и проверьте фактическую привязку портов. HTTPS-запрос с корректным Origin без сессии должен вернуть `401 Authentication required`. ADMIN-запрос с тестовым счётом должен вернуть 202. Plain HTTP до Caddy отклоняется или перенаправляется на HTTPS. Прямой HTTP до API с подставленной схемой должен вернуть `403 TLS required`. Для проверок plain HTTP используйте только тестовые значения.
4. Через Browser с Secure cookie и через Desktop с Bearer выполните регистрацию, stop, start, reconnect, rotate и disconnect в изолированном demo-слоте. Resync без LIVE возвращает 409, а после подтверждённого LIVE возвращает 202. Проверьте неверный Origin в cookie-ветке и отсутствие ADMIN у авторизованного оператора. Сравните живые Financial WSS, MT5 Bridge, прямой Market Feeder и Balance Ledger на тестовом контуре.
5. На Docker-стенде проверьте, что у Frontend ровно две сети, `panel_edge` и `panel_proxy`, а Backend делит с ним только `panel_proxy`. Проверьте единственный A-адрес alias (`10.247.30.11`), источник соединения Nginx → Backend (`10.247.30.10`) и ответ SSR на оба запроса ниже.

```bash
cd backend
PYTHONPATH=.:.. pytest -q -rs tests/test_monitoring_reverse_proxy.py tests/test_selective_deploy.py
```

```bash
docker port terminal-frontend 8080/tcp
docker inspect --format '{{json .NetworkSettings.Networks}}' terminal-frontend terminal-backend
docker exec terminal-frontend nslookup terminal-backend-proxy 127.0.0.11
docker exec terminal-frontend ip route get 10.247.30.11
docker exec terminal-frontend curl -fsS -o /dev/null http://127.0.0.1:3000/auth/v2/login
docker exec terminal-frontend curl -fsS -o /dev/null http://127.0.0.1:8080/auth/v2/login
```

### Сверка image и release bundle

На изолированном Docker-стенде используйте frontend image из проверяемого release bundle и checkout того же SHA. Workflow включает обе Nginx-конфигурации через frontend image и отдельно пакует Compose. Caddyfile относится к конфигурации хоста, поэтому сверяется отдельно перед разрешённым обновлением.

```bash
set -euo pipefail
: "${frontend_image:?Тег frontend image из проверяемого bundle}"
: "${release_bundle:?Путь к release.tgz}"
cd "$(git rev-parse --show-toplevel)"
for file in terminal.conf terminal-proxy-headers.conf; do
  actual=$(docker run --rm --network none --entrypoint sha256sum "$frontend_image" "/etc/nginx/$file" | awk '{print $1}')
  expected=$(sha256sum "deploy/nginx/$file" | awk '{print $1}')
  test "$actual" = "$expected"
done
tar -xOzf "$release_bundle" ./docker-compose.yml | cmp - deploy/docker-compose.yml
```

### Согласованное обновление

1. Подготовьте проверенный `release.tgz` с рабочего SHA и полную кандидатную конфигурацию Caddy с production imports и текущим ACL. В `release-manifest.json` проверьте `components.frontend.built=true` и `components.mt5_feeder.included=false` для этого сетевого релиза. Сохраните действующий Caddyfile, Compose, override при наличии, теги Backend, Frontend и market-ingest, текущий release tag и epoch. Сверьте оба файла Nginx из образа и Compose из архива по процедуре выше.
2. До запуска production job сохраните артефакт `release-bundle-<tag>` и выполните `sha256sum -c release.tgz.sha256` в каталоге артефакта. На Docker-хосте проверьте кандидат из этого же bundle без изменения сервисов. `staged_release` должен указывать на каталог с проверенными `SHA256SUMS`, `release-manifest.json`, `docker-compose.yml` и `deploy.sh`.

   ```bash
   sudo env IMAGE_TAG="$backend_image_tag" \
     bash "$staged_release/deploy.sh" --check-proxy-networks "$staged_release/docker-compose.yml"
   sudo caddy validate --config "$candidate_caddyfile" --adapter caddyfile
   ```

   Для ручной проверки `backend_image_tag` — тег нового Backend из manifest или текущий тег Backend, если его образ переиспользуется. Установленный SSH entrypoint вычисляет и передаёт все теги образов автоматически. Проверьте Caddy с теми же imports, модулями и окружением, с которыми он запущен как сервис. Preflight использует production `.env` и override, проверяет Docker IPAM-диапазоны и IPv4-маршруты хоста. Повторное применение допускает совпадение с одноимённым bridge этого же Compose-проекта при совпадающей конфигурации. При конфликте или ошибке инвентаризации остановите rollout.
3. Перед первым применением релиза администратор устанавливает проверенный `deploy.sh` через штатный `huseynovlar-install-deploy-script --from-file … --expected-sha256 …`, сверив хеш с доверенным checkout release SHA. Действующий SSH entrypoint запускает установленный скрипт. Скрипт из bundle сам по себе только стадируется для будущего обновления. [Установка deploy entrypoint](../deploy/security/MAIN-HARDENING-RUNBOOK.md)
4. После согласования примените проверенный Caddyfile и перезагрузите конфигурацию Caddy штатным `systemctl reload caddy`. Сверьте listener и ACL. Затем разрешите production job для этого артефакта. Workflow передаст `release.tgz` по stdin штатному deploy entrypoint с тегом релиза в SSH-команде. Установленный скрипт повторит preflight под deploy lock до загрузки образов и изменения Compose или сервисов. Одним релизом примените новый Compose и Frontend image. Backend может использовать текущий совместимый image при selective deploy. Обновлённый аргумент доверия Uvicorn задаёт Compose.
5. Дождитесь успешного healthcheck и выполните проверки DNS, SSR, loopback и HTTPS из этого раздела. Проверьте, что Market Feeder продолжает работать, а Gateway slot сохраняет свою прежнюю сеть.

### Откат

При отказе до изменения сервисов верните сохранённый Caddyfile, если он уже применён, валидируйте и перезагрузите Caddy. При отказе deployment-скрипта после изменения сервисов подтвердите его автоматический rollback Compose и image tags, затем восстановите сохранённый Caddyfile. Для ручного отката после успешного deployment восстановите сохранённый Compose и override под deploy lock, задайте прежние теги образов через `BACKEND_IMAGE_TAG`, `FRONTEND_IMAGE_TAG` и `MARKET_INGEST_IMAGE_TAG` и запустите `docker compose -p huseynovlar-terminal --env-file /opt/huseynovlar-terminal/.env up -d --no-build --wait --wait-timeout 150 frontend backend` из `/opt/huseynovlar-terminal`. При отличии версий других компонентов используйте полный ранее проверенный комплект и его штатную процедуру восстановления. Сверьте действующие теги и соответствующие release state files перед следующим rollout. Оставьте Docker Networks, volumes и persistent state на месте. Откат на прежний release может вернуть HTTP 403 `TLS required` для Monitoring Only.
