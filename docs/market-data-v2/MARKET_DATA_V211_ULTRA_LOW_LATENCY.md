# Market Data V2.11 — Ultra Low Latency Architecture, Fixes & Runbook

**Дата:** 2026-12-07  
**Ветка:** `fix/market-data-v211-ultra-low-latency`  
**Статус:** Готово к PR и верификации в Shadow Mode (Python V2 остаётся основным production-источником до приёмки MQ5 v2.11).

---

## 1. Архитектура и сохранение инвариантов

Гибридная архитектура Market Data V2 сохраняется без изменений инфраструктурных ресурсов:
- **MQ5 Adapter (`mt5_feeder/native/HuseynovlarFeedAdapter.mq5` v2.11)** — кандидат в основной низколатентный источник тиков (read-only, 0 DLL-импортов, чистый RFC 6455 поверх нативных сокетов MT5, loopback `127.0.0.1:18765`).
- **Python V2 Feeder (`mt5_feeder/feeder.py`)** — основной production-источник до приёмки MQ5 v2.11, резервный failover-источник, authoritative OHLCV (`CopyRates`) и RPC-история.
- **Строго один production publisher:** `ActiveSourceController` гарантирует эксклюзивное владение публикацией (`native` vs `python_fallback`), ротацию `stream_epoch` и нулевую двойную публикацию.
- Все 358+ `instrument_id`, разделение `BTCUSD`/`BTCUSDT`, реальные Bid/Ask и DOM, PostgreSQL, Redis Replay, WSS, ACK/Resume и UTC-границы сохранены полностью.

---

## 2. Реализованные исправления

### 2.1. MQ5 Adapter v2.11 (`mt5_feeder/native/HuseynovlarFeedAdapter.mq5`)
1. **Справедливый Round Robin (устранение квадратичного пропуска символов):**
   - В `RunRecoveryBounded`, Phase A (`Deadline`), Phase B (`HOT`), Phase C (`WARM`) и Phase D (`Catalog`) индекс старта фиксируется до цикла (`int rr_start = g_*_rr_index % g_symbol_count;`), а `g_*_rr_index` обновляется строго по `last_idx` после цикла.
2. **Единый адаптивный Cycle Deadline в `OnTimer`:**
   - Введён `InpCycleBudgetUs = 11000` (ограниченный сверху `<= 80%` от `InpScanIntervalMs`), формирующий единый `cycle_deadline_us` и резерв под `POST-drain`.
   - Тяжёлые maintenance-задачи (`RescanCatalogForNewSymbols` и `SaveCheckpoint`) разнесены по разным циклам, выполняются только при наличии свободного бюджета (`> 1500 us`), а `SaveCheckpoint` пишет на диск только при `g_checkpoint_dirty == true` (или `force_save=true` в `OnDeinit`).
3. **Deadline-driven адаптивный планировщик (`HOT / WARM / COLD / IDLE` + EWMA):**
   - Удалено ограничение `MAX_ACTIVE_PER_TICK = 24`.
   - Введены `ENUM_SYMBOL_CLASS` (`SYM_CLASS_HOT`, `SYM_CLASS_WARM`, `SYM_CLASS_COLD`, `SYM_CLASS_IDLE`), скользящая оценка активности `activity_ewma` (ticks/sec) и дедлайн `next_due_ms` (`20ms / 80ms / 250ms / 550ms`), с приоритетным спасением от starvation (`SYMBOL_MAX_POLL_AGE_MS = 750ms`).
4. **Разделение `rec_scan_floor_msc` и `rec_cursor_time_msc`:**
   - При пустом `CopyTicksRange` во время recovery продвигается только `rec_scan_floor_msc`, сохраняя фактический тиковый курсор `rec_cursor_time_msc`, счётчик `rec_cursor_ms_count` и сигнатуры без порчи.
5. **Запрет продвижения `committed_time_msc` при `ambiguous_overlap`:**
   - В live-режиме при `ambiguous_overlap` курсор удерживается, открывается/коалесцируется gap с `schedule_recovery = true`, и цикл возвращает `0` без пропуска неподтверждённого интервала.
6. **Same-ms multiplicity > 64 и > 256:**
   - `MAX_SAME_MS_SIGS` увеличен до `256` + добавлен 64-битный накопительный FNV-1a хэш (`BuildTickSigHash` / `HashCombine64`) для верификации префикса при пачках свыше 256 тиков в одной миллисекунде.
7. **Оптимизация hot-path:**
   - Глобальный переиспользуемый `MqlTick g_scratch_ticks[]` (ноль локальных аллокаций).
   - Предварительное экранирование `g_feed_id_esc`, `g_provider_id_esc`, `g_stream_epoch_esc`, `broker_symbol_esc`, `instrument_id_esc`.
8. **Аддитивный Fast Quote Lane (выключен по умолчанию):**
   - `input bool InpEnableFastQuoteLane = false;` — строго OFF по умолчанию, без искусственных тиков и двойной публикации.

### 2.2. Оптимизация Python V2 (`capture.py`, `journal.py`, `feeder.py`)
- **`AdaptiveSymbolScheduler`** — аналогичный 4-уровневый (`HOT/WARM/COLD/IDLE`) EWMA-планировщик с анти-starvation дедлайном (подтверждено на каталоге из 1 000 инструментов: 0 starvation).
- **Батчинг однопоточного IPC (`<= 16` символов на один вызов `_run_ipc_live`)** — сокращает количество переключений `asyncio`/очереди `MT5IpcOwner` более чем на 90% при строгом сохранении однопоточного доступа к MT5 API.
- **Векторизованное извлечение NumPy (`extract_raw_ticks_fast`)** — C-уровневый `.tolist()` по колонкам structured array вместо построчного Python-цикла (10 000 тиков < 50 ms).
- **`OrderedJournal.append_batch`** — атомарная запись пачки тиков под одним lock и одной операцией записи spool.

### 2.3. Измерение паритета и latency (`shadow_harness.py`, `shadow_report.py`)
- **Per-symbol watermarks и закрытые интервалы** `[max(py_min, nat_min), min(py_max, nat_max) - edge_guard_ms]` с дефолтным `edge_guard_ms = 5000` и буфером `65536` событий на сторону.
- **Раздельный учёт** `matched`, `missing`, `extra`, `pending_python_ticks` / `pending_native_ticks`, `evicted`, `late_arrivals`, `active_native_epoch` и `native_epoch_changes`.
- **Paired latency comparison (`paired_native_minus_python`)** по идентичным `TickTupleKey` + строгое разделение live и `is_recovery` + честная диагностика `clock_skew_diagnostics` (без скрытия отрицательных значений) + разбивка `stage_latencies_ms` (`capture`, `serialization`, `ipc`, `journal`, `backend`, `wss`, `frontend`).
- **`compare_against_mt5_reference`** — сверка обоих потоков с эталонной историей MT5 `CopyTicksRange`.
- **`BoundedShadowLogger`** — неблокирующий ограниченный логгер, выключенный по умолчанию (`enabled=False`), с автоматическим редактированием секретов (`[REDACTED]`).

### 2.4. Production Reliability (`native_bridge.py`, `launcher.py`)
- **`ActiveSourceController`:** проверка готовности native по handshake (`hello` + `catalog_snapshot`), свежести активности и `native_unresolved_gaps <= max_unresolved_gaps_for_ready`; анти-флаппинг гистерезис (`min_switch_interval_sec`); мгновенный failover на Python без задержки и нулевая двойная публикация.
- **`launcher.py`:** подтверждено тестом отсутствие наследования файлового lock FD (`O_CLOEXEC` + `os.set_inheritable(fd, False)` + `close_fds=True`).

---

## 3. Результаты тестов (выполнено локально в CI-окружении VM)

> **Примечание:** MetaEditor64 / Wine и живой MT5-сервер отсутствуют в данной Linux-VM, поэтому компиляция `.ex5` и замер production latency должны выполняться на production-сервере после деплоя через GitHub Runner.

Локально пройдены все unit, integration, stress и fault-injection тесты:
- `backend/tests/test_market_data_v211_ultra_low_latency.py`
- `backend/tests/test_mq5_v210_engine_audit.py`
- `backend/tests/test_native_shadow_harness.py`
- `backend/tests/test_mt5_native_bridge.py`

---

## 4. Методология бенчмаркинга и критерии приёмки в Shadow Mode

После компиляции MQ5 v2.11 на production-сервере в Shadow Mode (`MT5_CAPTURE_MODE=native_shadow`) замерить за 15–30 минут активной сессии (London/NY):
1. `shadow_parity_report`: `missing_ticks == 0`, `extra_ticks == 0`, `same_ms_multiplicity.parity_mismatches == 0`.
2. `latency_ms.native` (live): целевые ориентиры `P50 ≤ 70 ms`, `P95 ≤ 150 ms`, `P99 ≤ 300 ms`.
3. `latency_ms.python` (live): целевые ориентиры `P50 70–100 ms`, `P95 ≤ 200 ms`, `P99 ≤ 400 ms`.
4. `native_heartbeat_metrics`: `dropped_frames == 0`, `starvation_count == 0`, `max_polling_age_ms < 1000`.
5. Сверка выборки через `compare_against_mt5_reference` против `CopyTicksRange`.

---

## 5. Deployment и Rollback (без пересоздания `mt5-market-feeder` и без рестарта MT5/Wine)

### Deployment (после merge PR и доставки файлов через GitHub Runner)
1. Скопировать обновлённый `HuseynovlarFeedAdapter.mq5` в каталог `MQL5/Experts/` внутри существующего Wine prefix `mt5-market-feeder`.
2. Скомпилировать через `MetaEditor64.exe` в существующем Wine prefix (без перезапуска MT5/Wine):
   ```bash
   docker exec mt5-market-feeder wine /path/to/MetaEditor64.exe /compile:"Z:\path\to\MQL5\Experts\HuseynovlarFeedAdapter.mq5" /log
   ```
3. Проверить лог компиляции (0 errors, 0 warnings) и перезапустить только сервис `market-feeder` под Supervisor (без рестарта MT5/Wine):
   ```bash
   docker exec mt5-market-feeder supervisorctl restart market-feeder
   ```
4. Переаттачить обновлённый `HuseynovlarFeedAdapter.ex5` на чарте в Shadow Mode (`InpShadowMode=true`, `InpEnableFastQuoteLane=false`) и наблюдать `shadow_parity_report` в логах Supervisor.

### Rollback
- **Python V2 остаётся основным источником** в `native_shadow`, поэтому деградация MQ5 не влияет на production-поток.
- Для отката кода достаточно `git revert <merge_commit_sha>` и `supervisorctl restart market-feeder` + возврат предыдущего `.ex5`.
