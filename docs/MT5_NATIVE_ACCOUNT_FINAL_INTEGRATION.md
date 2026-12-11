# Native Account Gateway · поставка и приёмка REAL Standard Cent USC

Применяйте один отдельно утверждённый SHA из `main`. Кандидат использует Receiver v4, миграцию 0019 и действующий Compose project Native Gateway. Финансовый допуск действует для конкретного назначения. Каталог сервера открывает путь к наблюдению.

## 1. Доказательства сервера до push

1. В личном кабинете Exness откройте данные счёта Standard Cent. Зафиксируйте точное имя `Exness-MT5Real50`, тип REAL, валюту USC и юридическое лицо. Для `Exness-MT5Trial15` используйте подтверждённый DEMO-маршрут действующего Gateway.
2. Откройте официальный WebTerminal из карточки соответствующего счёта. Проверьте, что конфигурация WebTerminal связывает такое имя с конкретными TLS-именами и точками доступа. Если интерфейс использует общий вход и привязку установить невозможно, запросите её у Exness. В закрытом журнале сохраните источник, время UTC, каноническое имя, среду, компанию и точные пары адрес/SNI. В общий отчёт передавайте только эти метаданные. [Данные счёта Exness](https://get.exness.help/hc/en-us/articles/360012578619-Trading-account-login-and-server-details)
3. Из действующего контура Gateway выполните проверку DNS и транспортную проверку для каждой пары. Используйте существующий `account-probe-linux-amd64` из комплекта R4 и фактическое имя контейнера. Пробник использует общий Go transport, системный trust store и проверенный публичный IP с сохранением SNI. Проверка заканчивается после Upgrade `/terminal`. Выполните команды на хосте Gateway с доступом к его network namespace.

   ```bash
   set -euo pipefail
   gateway='<действующий контейнер Native Gateway>'
   probe='<проверенный абсолютный путь к account-probe-linux-amd64>'
   tls_name='<точное SNI из официальной привязки>'
   access_point='<подтверждённое имя:443 или публичный IP:443>'
   pid="$(docker inspect --format '{{.State.Pid}}' "$gateway")"
   test "$pid" -gt 0
   sudo nsenter --target "$pid" --net -- getent ahosts "$tls_name"
   sudo nsenter --target "$pid" --net -- "$probe" -check-endpoint -address "$access_point" -tls-name "$tls_name"
   ```

   Проверьте все A/AAAA с resolver, который использует Gateway. Если resolver хоста недоступен в его namespace, используйте существующий DNS действующего контура. Зафиксируйте успешный `tls_webterminal_upgrade` для проверенных точек. MetaQuotes служит подсказкой для адресов. Его флаг `is_demo` не используется для допуска.
4. Остановите поставку, если хотя бы для REAL отсутствует официальная привязка или проверка из действующего контура. Адреса и SNI не добавляются в исходники. Перенос записи из статической конфигурации проходит проверку точного канонического имени, компании, режима и профиля.

## 2. Сохранение текущего состояния

В согласованное окно выполните [резервное копирование и проверку Receiver v4 и 0019](MT5_NATIVE_ACCOUNT_R4.md#серверная-подготовка-оператором). При уже установленном Receiver v4 и ревизии `0019_monitor_native_wss` файл receiver и БД оставьте на текущей версии. При 0018 применяйте штатный проверенный переход из того же runbook. Сохраните прежние env и JSON Gateway, текущий Compose project, пути spool, образы и указатели Backend, Frontend и Gateway в закрытой резервной копии. Поставку останавливают несовпадение ревизии или возможностей receiver, недоступный неизменяемый образ и невалидный архив БД.

Снимите инвентаризацию всех контейнеров до поставки. Повторите после application, после Gateway и после вывода старых monitoring workers. Сопоставьте ID, image ID, `StartedAt` и статус. Изменения разрешены только для Backend и Frontend на application-этапе, для Gateway на этапе переключения и для перечисленных в акте вывода старых monitoring workers при их остановке.

```bash
umask 077
inventory() {
  docker ps -aq | xargs -r docker inspect \
    --format '{{.Name}} {{.Id}} {{.Image}} {{.State.StartedAt}} {{.State.Status}} {{index .Config.Labels "com.docker.compose.project"}} {{index .Config.Labels "com.docker.compose.service"}}' |
    LC_ALL=C sort
}
inventory > "$backup/containers.before"
# После каждого этапа используйте своё имя файла вместо after.
inventory > "$backup/containers.after"
diff -u "$backup/containers.before" "$backup/containers.after"
```

Market Feeder, Market Ingest, Trading Bridge, торговые контейнеры, Wine prefixes, задействованные сети и Stage 6 Balance Ledger входят в защищённый контур. При неожиданной разнице остановите следующие этапы.

## 3. Один SHA и переключение

1. После проверки доказательств и отдельного разрешения используйте [команды выкладки WSS-only, шаги 2–5](MT5_NATIVE_ACCOUNT_R4.md#поставка-wss-only-на-установленный-r4). Проверьте fast-forward и SHA на `main`. Push коммита `release(native-account):` запускает только Native-only. Квитанция должна содержать `enabled=false terminal_services=untouched`, точный digest и путь.
2. Перед ручным R4 application задайте точный allowlist Backend `MT5_MONITOR_DIRECTORY_TLS_NAMES` на основании шага 1. Сохраните отдельный WSS-ключ и выключенный внешний финансовый путь. Запустите application для того же SHA. Проверьте `scope=backend,frontend native=untouched`, ревизию API и неизменность защищённого контура. Пока работает старый Gateway, его статические назначения действуют, а отчёт без подписи содержимого служит подсказкой discovery.
3. Укажите те же проверенные TLS-имена в `directory_tls_names` Gateway. Сохраните старые разрешённые точки DEMO. В JSON Gateway оставьте `connection_ids: []` и достаточный `max_sessions`. Переключите только `gateway` штатными командами старого Compose project.
4. Через защищённый администраторский API одобрите `Exness-MT5Trial15` для DEMO и `Exness-MT5Real50` для REAL. Используйте `PUT /api/v1/accounts/monitoring/catalog/approval` с каноническим именем, компанией, режимом, проверенными `endpoints` и `evidence_ref`. Для USC укажите `account_types: ["STANDARD_CENT"]`, если это подтверждено для данного сервера. Повторная проверка `POST /discover` должна вернуть `admitted: true` для точного режима. Подтвердите сохранность DEMO UUID, учётных данных и назначений. При смене политики старая сессия закрывается и создаётся новая. [Поля API и правила отзыва](MT5_NATIVE_ACCOUNT_R4.md#broker-directory)

## 4. Две существующие регистрации

1. Для REAL `0aa2ce1f-5f9e-4181-a4af-16dcf2a9cc89` выполните **Stop** в Inspector. Дождитесь подтверждения остановки старой сессии и её задачи истории из действующего manager/slot. Запишите это подтверждение и его UUID в журнал поставки. Сверьте в `GET /api/v1/accounts/monitoring/<UUID>/status` остановленное состояние, владельца и актуальный epoch. Если владелец уже Native REAL, проверьте сведения о назначении через Inspector и пропустите смену владельца.

   ```bash
   real_id=0aa2ce1f-5f9e-4181-a4af-16dcf2a9cc89
   epoch='<epoch из status после Stop>'
   release_record='<UUID подтверждения завершения старого назначения>'
   transfer=(docker exec terminal-backend python -m app.modules.mt5_monitor.transfer_gateway
     --connection-id "$real_id" --from-owner LEGACY --to-owner NATIVE
     --account-mode REAL --expected-epoch "$epoch")
   "${transfer[@]}"
   "${transfer[@]}" --release-record "$release_record" --apply
   ```

   Сверьте тот же UUID, новый epoch и `STOPPED`. При `replacement_required: true` введите Investor Password только через защищённый **Replace Investor Password** в Inspector. Затем нажмите **Start** и дождитесь диагностического наблюдения без финансовой публикации.
2. Для DEMO `b25f032e-2380-4c6f-95d3-57e689a865d3` выполните **Disconnect**. Проверьте `DISCONNECTED`, отсутствие сохранённого пароля и завершение задачи истории в действующем Gateway. После освобождения слота подтвердите **Delete**. Регистрация удаляется только без канонического счёта и финансовых зависимостей. Иначе Inspector показывает архивирование, а идентификатор, аудит и история сохраняются.
3. Инвентаризируйте старые monitoring manager и slot по labels Compose и списку `GET /api/v1/accounts/monitoring?view=legacy`. Убедитесь, что ни одной записи больше не нужен старый владелец и у workers нет действующих lease, сессий или задач истории. Сохраните Compose config и образы. Если сохранилась зависимость, оставьте эти сервисы запущенными. После проверки заполните массив точными именами сервисов, зафиксированными в акте вывода.

   ```bash
   (
     set -euo pipefail
     legacy_project='<существующий monitoring Compose project>'
     legacy_compose='<путь к его действующему Compose файлу>'
     reviewed_monitor_services=() # Только проверенные monitoring manager/slot.
     test "${#reviewed_monitor_services[@]}" -gt 0
     docker compose -p "$legacy_project" -f "$legacy_compose" stop "${reviewed_monitor_services[@]}"
   )
   ```

## 5. Приёмка одного счёта

Откройте указанный REAL Standard Cent в Accounts & Brokers. Сверьте **Broker Connected**, **Investor Mode** и **Diagnostic Observation**. Проверьте, что у счёта нет финансового снимка и публикаций до `APPROVED`. Выберите UTC-диапазон с историей и используйте оригинальный HTML MT5 и разовый JSON из read-only экспортёра. В том же Inspector завершите сопоставление тикетов, денежных полей, полноты окна и живых данных. При расхождении, невозможности проверить Fee, изменении привязки или устаревших данных остановите допуск. Неизвестный Magic отображается как недоступный. [Формат, MQL5 и шаги сверки](MT5_NATIVE_PROTOCOL_CORE_COMPLETION.md#единая-приёмка-в-terminal)

После допуска проверьте **History Sync → Financial LIVE**, точность `USC ÷ 100 → USD` и обновления через действующий WSS Terminal. Выполните **Reconnect** и проверьте автоматическое восстановление с тем же UUID без повторного HTML или MQL5. Не открывайте сделки для приёмки. Реальный счёт USD получает свой допуск. Изоляция подтверждается одновременной работой двух допущенных счетов на одном сервере с разными сверенными наборами записей.

## 6. Откат

При отказе переключения используйте автоматический откат Gateway из [шага 5 поставки](MT5_NATIVE_ACCOUNT_R4.md#поставка-wss-only-на-установленный-r4). Если сбой выявлен после переключения, выполните `native_compose "$candidate" stop gateway` под тем же deployment lock с параметрами нового образа из шага 5, а затем восстановите `gateway` на прежнем образе в том же Compose project. Если миграция серверов в PostgreSQL уже проведена, прежний Gateway должен использовать подтверждённые TLS-имена активных строк каталога. Проверьте конфигурацию перед запуском и сохраните прежний env отдельно. Для приложения используйте [ограниченный откат Backend и Frontend](MT5_NATIVE_ACCOUNT_R4.md#откат) к сохранённым образам, совместимым с 0019. Повторите инвентаризацию. Схема 0019, принятая история, Vault и аудит сохраняются. При необходимости оставьте перенесённый REAL остановленным до устранения причины.
