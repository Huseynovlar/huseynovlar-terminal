# Stage 6 balance ledger

Local implementation. Production rollout and broker reconciliation are pending.

## Startup and migration ownership

Backend and worker serialize initialization on PostgreSQL advisory lock 884210. Initialization fills absent legacy tables, columns and indexes. The standalone market ingest lifespan starts its own transport and does not initialize the database. Neither deploy.sh nor ordinary app startup invokes the ledger migrations or importer.

Revision 0007 inspects account history foreign keys and nullability. It preserves compatible constraints and adds the robot validity check as NOT VALID when absent. Revision 0008 owns the ledger metadata. Application rollback disables the feature and retains evidence. Before approving migration, verify backup restoration, current Alembic revision, account FK definitions, disk budget and DDL lock duration on a representative isolated database.

Legacy cleanup is an OS administrator procedure. Running python -m app.db.maintenance previews matching robot and RSS counts. Applying requires --confirm apply-legacy-cleanup. Each apply transaction records the operator and affected counts in audit_logs. Review dependent records before approving deletion.

## Capture, evidence and projection

BALANCE_LEDGER_ENABLED and BALANCE_LEDGER_READS default to false. BALANCE_LEDGER_ACCOUNTS defaults to an empty comma-separated UUID list. Capture requires the first flag and a listed account. Reading additionally requires the reads flag. Configure these independently in each authorized process. Keep all gates closed in production.

| Table | Contents |
|---|---|
| ledger_accounts | Immutable source account UUID, original broker identity and currency, nullable current account FK, revision |
| ledger_events | Unique source-domain ticket per ledger account, native components, nullable before/delta/after, conflict and segment |
| ledger_evidence | Source row or adapter reference, preserved payload, checksum |
| ledger_anchors | Native broker reading, effective time, statement boundary or unbounded snapshot |
| ledger_coverage, ledger_reconciliations | Statement manifest, interval, ticket count, digest, expected/reported difference and revision |
| ledger_transfer_legs | Statement-linked counterparties, native fee and FX evidence |
| ledger_outbox, ledger_import_checkpoints | Transactional notifications and resumable per-source import position |

MT5 buy/sell entries use signed profit, swap, commission and fee. Missing components leave the posting unresolved. A balance operation with explicit zero ancillary components can use its native profit field. Credit, bonus, commission variants, cancellations and unknown postings require independent evidence for cash impact. Manual entries use a separate source domain. Imported binary floats carry a legacy precision label. Exact wire values and authoritative amounts use decimal text, native storage NUMERIC(38,12). USC 4305.99 translates to USD 43.0599 before presentation. Other currencies require historical rate evidence.

## Administrative use after approval

From backend, python -m app.modules.balance_ledger.admin import --account UUID previews source counts and unassigned rows. After approval, --confirm apply processes batches of 250, committing the checkpoint with evidence. Null-account history stays unassigned. Review epoch changes manually. For reconciliation use the reconcile operation with --statement FILE. The manifest includes account_uuid, currency, authority, start_utc_msc, end_utc_msc, complete, ticket strings, postings keyed by ticket with confirmed utc_msc, and opening/closing native decimal strings or null. Maximum segment size is 5000. Supply statement balance_delta for legacy floats. Confirmed transfer statements use the transfer operation, broker_reference and one or two legs with account_uuid, ticket, currency and signed amount.

Legacy import selects source rows without account-scoped evidence on each batch. The UUID checkpoint records the last processed row but is not a completeness boundary: newly inserted UUIDs can sort before it. Evidence and checkpoint commit together, so a rolled-back batch is eligible for retry.

## Read contracts

Authenticated GET /api/v1/accounts/{id}/balance-ledger returns a revision-fenced cursor, native amount strings and nullable boundaries. The /history and /summary subresources expose chronological observations and broker-versus-ledger status. GET /api/v1/balance-ledger/events/{event_id} returns evidence references. GET /api/v1/balance-ledger/portfolio/summary uses the approved account perimeter. Filtered results retain account-wide boundaries. Journal roundtrips reference the closing execution. Existing /ws/live carries ledger.updated with account_id, event_id, revision, affected time and status. Consumers refetch after reconnect or cursor conflict.

## Outstanding acceptance

Production activation requires isolated PostgreSQL migration, locking and load measurements, broker statement comparison, MQL compilation and owner-approved physical QA. Check light/dark mode, privacy, account switching, history gaps, reconnect and desktop relay. Stage 5.3 physical QA and DX versus Wilder ADX remain open. Stage 7 may reuse stable UUIDs and evidence arbitration after these gates.

## Stage 6D.1 — Bridge history delivery v1

Under the existing account-key ingest prefix, POST /history-sync/handshake with available_from_msc (inclusive) and available_until_msc (exclusive). Use one consistent broker-history time basis for both bounds and event time_msc. Persist the returned lease privately and send it on renewal. A fresh owner may acquire the account after two minutes without a renewal or committed batch. GET /history-sync/state returns the durable delivery cursor without the lease credential. All three operations require capture for the authenticated account independently of user-facing reads.

POST /history-sync/batch with lease, stable batch_id, start, end, after_msc, after_ticket, complete and events. Echo the exact server window and predecessor cursor (both predecessor fields null initially). Within a window send at most 5000 events per request in strictly increasing (time_msc, numeric mt5_deal_ticket) order. Include deal_type, entry_type, order_ticket, position_id, magic_number, symbol and ledger_components containing native profit, commission, swap and fee as decimal strings or null. Set complete only after enumerating the entire remainder of the window, including an empty remainder. Server windows span at most 31 days. The next handshake can extend the upper limit for incremental capture or report newly available older history for re-enumeration.

The server serializes mutations on the authenticated account and commits canonical events, evidence, cursor and batch receipt together. Retry an unacknowledged request with the original batch ID and identical content. A matching receipt returns the original ACK, even after lease expiry. A changed payload, stale lease or predecessor returns HTTP 409. Re-handshake to learn the current cursor after losing a lease. The ACK digest identifies normalized request content excluding batch ID and lease. SYNCED means delivery through the broker-declared range; successful delivery alone cannot establish financial verification or prove that the broker supplied the full lifetime history.

### Bridge automatic capture and recovery

Compile ExnessPanelBridge.mq5 together with LedgerHistoryWorker.mqh in the same directory. Enable LedgerHistoryRepair on the dedicated Bridge chart. The Bridge opens a worker chart using a terminal-local temporary template containing the ingest settings. The worker deletes the template on initialization. Keep the MT5 data directory private. Only the worker runs historical selection and synchronous history HTTP. Server dates are broker-history milliseconds; zero input dates select the earliest visible deal and current broker time. With no visible deals and no explicit starting boundary the worker waits for broker evidence.

The worker keeps one unacknowledged request in a terminal-local journal keyed by server, login and ingest URL. It saves the request before transmission, retries the same body after restart, and obtains a fresh server checkpoint after a conflict. The worker selects up to 64 ordered events per page and caps the payload by text length. Successful batches extend the lease. Failed requests back off to five-minute probes. After completing a pass it periodically re-enumerates delivered history for late events and repeats ordinary incremental capture between reviews. Broker retention limits apply. Partial or empty broker history does not establish opening balance or financial verification.

## Stage 6D.4–6 — reconciliation, account status and acceptance

Migration `0010_ledger_observation_clock` extends the existing ledger. It adds a nullable broker-second timestamp to anchors, a pass marker to events and durable ranges, diagnostics and counters to the account delivery row. Existing 0009 receipts seed the counters. An existing cursor supplies the initial contiguous prefix. Old anchors retain their UTC observation time and an unknown broker clock. Apply migrations before starting the new binaries.

The worker schedules reconciliation every 60 seconds for capture-enabled, allowlisted accounts, including with reads off. It skips busy accounts and compares the newest pair of eligible observations in the latest contiguous delivered range, preferring an opening sample at least five minutes earlier. Each cycle also checks up to four outstanding adjacent historical anchor pairs, including pairs affected by a late posting. An observation includes native balance, credit and equity. Its UTC and broker clocks must agree on elapsed time within two seconds. Deals in either sampled second make the boundary ambiguous. The worker examines at most 5,001 postings, and leaves intervals over 5,000 unresolved. A nonzero difference is reported as observed closing balance minus expected closing balance. A change in equity includes floating P&L. Its recorded change is observational evidence and cannot independently certify a cash posting.

`ledger_coverage` records the interval, reason, anchor references and posting revision digest. `ledger_reconciliations` records the comparison and native difference. Exact agreement between snapshots is reported as `OBSERVATIONS_MATCH / UNVERIFIED`. A complete independent statement with matching native deltas and boundaries can verify its own interval. The worker rechecks stored statements affected by newly recorded evidence. An absent statement, unresolved credit or bonus, cancellation, ambiguous timestamp, legacy float or unknown financial posting must not silently acquire a zero delta. Review runs are idempotent for the same evidence and revision. The operator view gives precedence to an outstanding discrepancy in a covered interval until its inputs change or a later comparison supersedes it. A single interval result cannot certify lifetime history.

Each review gets a fresh lease and enumeration pass. The pass survives lease takeover. Canonical events retain a lightweight pass marker. Closing a window compares the enumerated tickets against known broker events in that interval. An omission or a retention jump leaves a durable coverage gap. A complete redelivery clears the corresponding gap. Numeric ticket spacing has no coverage meaning. Direct history requests are limited per process and peer to 20/s, burst 40, and 4 MiB per body. HTTP 429 affects recovery traffic only. Bridge v1 handshakes, batches and receipts remain compatible. On a legacy backend returning 404 the worker probes periodically and uses the existing journal replay within the legacy lookback.

Authenticated `GET /api/v1/accounts/{id_or_login}/ledger-sync` serves the selected account in Accounts & Brokers. It returns the delivery phase, reported and delivered half-open broker ranges, gaps, last committed cursor, ACK and complete-pass times, accepted item count including re-enumerations, unique MT5 event count, VERIFIED event count, reconciliation time, interval, financial status and reason. Statement and observation assessment intervals have inclusive bounds. Monetary differences are exact strings, gated by `BALANCE_LEDGER_READS`. The panel uses the existing account socket and bounded fallback refresh, and masks amounts and ticket identifiers in privacy mode. RECONCILING reflects an active worker transaction on PostgreSQL. An expired lease is reported as DEGRADED. An optional account-key `POST /api/v1/ingest/history-sync/diagnostic` accepts an enumerated phase and reason for the active lease. It cannot advance or renew the checkpoint. The existing Bridge state resource and the operator resource never return the lease token.

### Production rollout and rollback (operator procedure)

Use the approved release images built from the same commit. Run Compose from the terminal checkout with the production project name, Compose file and environment file already used by that installation. Examples below use the shell function:

```sh
dc() { docker compose -p huseynovlar-terminal --env-file "${TERMINAL_DIR}/.env" -f deploy/docker-compose.yml "$@"; }
```

1. Record current release SHA, backend/worker/frontend image digests, Bridge binary and input settings. Run `dc ps` and `dc exec -T backend alembic current`. Inventory the allowlist and record per-account event, evidence, conflict, anchor and reconciliation counts. Compare with the supplied 0008 baseline (20 events, 20 evidence rows, no anchors) and investigate unexpected drift. Capture normal LIVE ping, heartbeat, position updates, WSS reconnects, throughput and database lock waits.
2. Back up PostgreSQL with the installation's backup role into protected storage. Verify the archive using `pg_restore --list` and rehearse restoration in an isolated database. Keep a copy of the deployed Bridge, its .set, release configuration and image digests.
3. With reads off, select the new backend image for one-off migration commands. From 0008 inspect `dc run --rm --no-deps backend alembic upgrade 0008_balance_ledger:0010_ledger_observation_clock --sql`, then run `dc run --rm --no-deps backend alembic upgrade 0010_ledger_observation_clock`. Verify `alembic current` in the migration image and original event/evidence counts. For a 0009 installation preview from 0009. Quiesce active 0009 recovery writers during the counter migration. A different revision requires checking the actual upgrade path first.
4. Select the matching worker and frontend release. Recreate backend, worker and frontend using the approved release procedure. Keep `BALANCE_LEDGER_ENABLED=true`, the intended UUID allowlist and `BALANCE_LEDGER_READS=false` on backend and worker. Check readiness, worker logs, Redis fan-out and continuing telemetry.
5. Compile ExnessPanelBridge.mq5 with LedgerHistoryWorker.mqh from that same release in MetaEditor. Record compiler build, warnings, errors and binary digest. Resolve compiler errors before installation.
6. Install the compiled Bridge on one dedicated Bridge chart per pilot account. Preserve the previous binary and .set, the existing ingest URL and account identity. Confirm the WebRequest allowlist and terminal data directory permissions. Check that the worker chart initializes and removes its temporary template.
7. Set `LedgerHistoryRepair=true`; leave From/Until at zero for automatic discovery. Keep the existing trading EA settings. Check that only one worker holds the account lease.
8. Follow BACKFILL through all broker-declared windows and incremental delivery. Compare source counts and sample equal timestamps against broker history. Inspect unresolved ranges and exercise a bounded Force Repair only when needed.
9. In an isolated acceptance account, drop an ACK after commit and restart Bridge/backend. Confirm identical receipt replay, stable event/evidence counts, restored cursor, lease fencing and takeover. Re-enumerate a known interval with a late ticket and a deliberately omitted known ticket. Check the gap appears and clears when the ticket returns.
10. Wait for worker reconciliation. Inspect ledger_reconciliations joined to ledger_coverage and referenced anchors. Check exact native balance and credit differences, observed equity changes, USC conversion and independent statement results. Missing evidence must remain UNVERIFIED. Check for repeated identical runs and unresolved discrepancies.
11. During sustained backfill compare LIVE latency, ping, missed heartbeats, positions, trade events and SQL lock waits against step 1. Exercise reconnect, multi-account delivery and parallel Bridge startup. Accept only within the installation's existing operational limits.
12. In Accounts & Brokers select each test account. Check checkpoint and timestamps against receipts, coverage against broker range, status and reason against reconciliation records. Exercise read-off behavior, both themes, privacy, window switching, reconnect and legacy Bridge/backend combinations.
13. After operational and financial acceptance, enable `BALANCE_LEDGER_READS=true` for the approved perimeter on backend and worker. Check exact display values, outbox delivery, authorization and privacy. Expand to additional accounts only after the pilot passes.
14. For rollback disable reads and Bridge repair first. Stop new worker reconciliation by disabling capture on backend and worker. Restore prior compatible application image digests and Bridge/settings, then verify LIVE and the old read policy. Leave 0009/0010, receipts, checkpoints, evidence and anchors intact. Destructive downgrades are refused. Use an isolated backup restore for forensic comparison. A production database restore requires a separate recovery decision accounting for transactions since the backup.
