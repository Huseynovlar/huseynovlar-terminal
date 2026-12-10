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
