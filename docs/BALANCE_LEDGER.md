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
