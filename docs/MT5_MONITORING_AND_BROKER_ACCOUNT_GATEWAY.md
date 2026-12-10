# Stage 7 — Exness MT5 monitoring

## Current implementation

Baseline `2be55b752ad5f23d2c87d04ea2512bd7ab9b240c`. Each tenant owns a separate installation, database, KEK and worker trust root. The signed Exness API client and the MT5 terminal use different authentication methods.

The Bridge snapshot handler commits the account projection and consumes pending commands before publishing snapshot, account_update and positions_update. The monitor must never invoke this handler. Portfolio totals are computed from TradingAccount rows. The frontend receives the aggregate through use-live-socket and shares it through livePortfolio with Dashboard and the header. Bridge history commits a durable batch receipt with its postings. Ledger identity is account + source MT5 + ticket, and evidence carries origin and digest. Deal history can be account scoped without creating a robot. [Snapshot handler](../backend/app/modules/ingest/router.py#L593) · [History delivery](../backend/app/modules/balance_ledger/history_sync.py#L272) · [Ledger mutation](../backend/app/modules/balance_ledger/service.py#L207) · [Frontend subscription](../frontend/src/framework/use-live-socket.ts#L387)

## Control plane

Apply migrations 0011 through 0014 explicitly on the disposable database after 0010. MT5_MONITOR_ENABLED defaults to false. Configure a unique MT5_MONITOR_INSTALLATION, an explicit MT5_MONITOR_SERVERS list, MT5_MONITOR_KEY_ID and MT5_MONITOR_KEK_FILE. The KEK file holds 32 raw bytes, readable only by its owner. Back up this key separately from the database. Loss of the key requires a replacement credential. Rotation of an investor password increments the credential version and fences prior worker sessions. Stop all connections, disable the gateway and back up the database and old KEK separately. Run python -m app.modules.mt5_monitor.rotate_key --new-key-file PATH --new-key-id ID in the backend environment. After commit configure the new KEK and key ID together. Keep the prior key with the recovery material for older backups.

Under /api/v1/accounts/monitoring, GET catalog lists allowed servers and GET on the collection lists connections. POST on the collection accepts name, login, server and investor_password over HTTPS with an administrator session and UUID Idempotency-Key. The 202 receipt identifies the operation and connection. GET /{id}/status reports desired and actual state. POST /{id}/{action} supports start, stop, reconnect, resync, rotate and disconnect. Disconnect erases the active envelope. Stop retains it. Credentials stay out of the UI WebSocket RPC transport.

## History delivery

Each capture signs the digest of a versioned manifest containing capture time and ordered page hashes. Each hash covers raw deals, orders, the UTC window and the final-page flag. Ingress verifies the signature and worker, login, server, connection and epoch, then validates the page against the manifest before opening the financial transaction. Page N requires the committed receipt for N−1. Durable replay can use the original evidence after its transport permit expires only through a currently authorized socket of the same identity and epoch. A new epoch reacquires the unconfirmed interval. The supervisor serializes all MT5 calls on one persistent authenticated terminal. Live capture continues while replay waits for backend ACK. A blocked IPC read ages the last capture to STALE and the collector times out for recovery.


A separate verifier must attest the worker identity, tenant, login, server, epoch and investor session before issuing a short-lived EdDSA permit. Only its public key belongs in the backend. Credential retrieval requires a separate single-use permit over HTTPS. The financial socket /api/v1/ws/account-monitor supports resume and deals.batch. Each accepted batch commits ledger evidence and its sequential receipt together. The worker SQLite spool replays pending events and deletes them after matching acknowledgements. The current history route requires an existing canonical account in the configured Exness profile with Stage 6 capture enabled. Registered monitor-only accounts are admitted automatically. Bridge accounts require the Stage 6 allowlist.

## Isolated acceptance and rollback

Use two disposable Exness MT5 demo accounts, one non-root worker per account with private portable terminal, Wine prefix, IPC, data directory and spool. Run worker/mt5_monitor/probe.py with Windows Python, the private terminal executable, --login, --server and --company. Enter a disposable password at the console. Repeat for investor and master login with Algo Trading both off and on, after reconnect and after restarting one terminal. Check the fresh terminal Journal entry for the exact account and login session. A false trade_allowed flag alone leaves READ_ONLY_UNVERIFIED. Verify that credentials and files are inaccessible across workers. [Exness investor-mode evidence](https://get.exness.help/hc/en-us/articles/360009143992-Why-is-the-New-Order-button-gray-in-my-trading-platform) · [MetaQuotes connection parameters](https://www.mql5.com/en/docs/python_metatrader5/mt5initialize_py)

Runtime acceptance is open for investor attestation, supervisor provisioning, snapshot arbitration, live positions/orders, full incremental backfill, dual-window updates, and latency/resource measurements at 1/5/10/20/50 accounts. Do not enable production collection on the strength of component tests. Roll back by stopping monitor workers, disabling the flag and retaining spool, ledger, receipts and additive schema.

## huseynovlar-main demo topology

The separate Compose project under deploy/mt5-monitoring-gateway defines two private PID/IPC/network domains and bind mounts. Supply a reviewed, digest-pinned Wine image containing xvfb-run, xauth, Windows Python with MetaTrader5, an inactive clean prefix under /opt/template/prefix, and an Exness portable installation under /opt/template/terminal. Scan the template for saved logins and terminal sessions. Create two distinct empty directories on quota-backed storage owned by uid 10001. Quota each directory separately. Compose CPU and memory limits apply per instance. The demo profile has two slots. The slot entry point initializes an independent prefix with wineboot and restarts an exited terminal via Compose. The rendered pool adds the assignment manager.

Before bringing up the isolated project, restrict each bridge network's egress on the host to the approved broker endpoints, DNS and the backend TLS listener. Docker bridge networks alone allow outbound traffic. Render with docker compose -f deploy/mt5-monitoring-gateway/compose.yaml --profile demo config. Operator acceptance requires checking host firewall policy, volume quotas, target identity and isolation before starting the two demo services. Stop or recreate one service by name in this project. Preserve the slot directories and the pending spool on rollback.

To define a production-sized pool on the same host, render its manifest next to compose.yaml so relative build paths resolve. Run python render_pool.py --slots N --state-root /srv/mt5-monitor --bridge-prefix htmon from deploy/mt5-monitoring-gateway and redirect stdout to a private local manifest. Each slot has a distinct named bridge for firewall rules and a pre-existing directory. The explicit slot count bounds concurrent terminals. Set the count from measured host capacity. Use a distinct Compose project name for demo and production when both run at once.

Each slot mounts a private read-only assignment directory. The Linux base image also needs python3. The supervisor watches desired.json containing connection_id (UUID), epoch (positive integer) state (RUNNING or STOPPED) and expires_at (UTC Unix seconds, within 60 seconds). Replace the file atomically. Missing or invalid assignments stop the child. A slot binds its persistent profile to the first connection UUID and refuses another identity. Reassigning storage requires a fresh volume. The supervisor restarts exited children with jitter and restarts its own terminal on epoch change. The rendered pool includes an assignment manager. Mount an installation-scoped viewer token, configure the backend HTTPS origin and pre-create assignments/slot-NN directories. It reads desired state every five seconds, persists slot ownership and stops assigned slots when it loses API access. Assignments expire in 20 seconds if the manager exits. The two-service demo manifest can use manually supplied assignments to exercise isolation independently.

### Worker protocol examples

An investor-history permit is signed by the isolated verifier with EdDSA. Required claims include iss (installation), aud (mt5-monitor-worker), sub (slot UUID), jti (single-use UUID), connection_id, epoch, verified login/server, scope, iat and exp. Lifetime is at most 120 seconds. Revocation changes the connection epoch. Keep the signer independent from UI credentials. Do not issue a history permit based on a requested mode, disabled Algo Trading, an old Journal line or an unverified session.

The server replies to an authenticated socket with a resume frame containing epoch and seq. A deals.batch frame supplies schema_version 1, connection_id, epoch, seq, event_id and an events array conforming to Stage 6 HistoryEvent. Each event carries broker ticket, order/position IDs, broker symbol, time_msc, entry/deal types, magic and exact decimal component text or null. Worker history reads bounded half-open UTC intervals, preserves ticket ordering, and treats an IPC failure as an error. The SQLite replay client retransmits its oldest pending page and requires an exact receipt before pruning. The server enforces the same account, lease owner and session on every accepted batch. A successful acknowledgement includes type ack, connection_id, epoch, seq and event_id. Historic replay does not set LIVE.

### Remaining acceptance

Verify the full supervisor-to-terminal-to-signer handoff in an isolated demo deployment. One Windows collector per epoch serializes MT5 IPC. Independent tasks deliver current snapshots and durable history. A blocked IPC read ages the current snapshot to STALE. A delayed history ACK leaves snapshot publication running. An existing account's history consumer requires explicit Stage 6 capture. Snapshot arbitration gives a Bridge-key account precedence. An administrator requests controlled failover with prefer-monitor or prefer-bridge. The pending source becomes primary when its full snapshot commits. Bridge ticks respect the same ownership lock. The collector persists a history checkpoint and preserves currently pending orders in the snapshot. Completed historical orders are captured by completion time in the same UTC windows and stored by account and broker ticket in the receipt transaction. No throughput, available demo-history depth or latency bound has been measured. The current code and migrations must remain disabled in production.

### Market feeder infrastructure reference

The tracked feeder Compose manifest references a prebuilt image. Its Dockerfile and exact supervisor image configuration are unavailable in this checkout. The tracked optimization script identifies supervisord-managed Xvfb, XFCE, MT5 and the feeder process. The Python adapter initializes MetaTrader5 and the market feed uses its dedicated ingest network. The gateway adopts the independent Compose deployment, durable memory/swap limits, persistent private Wine state, Xvfb and restartable terminal processes. Each account has a private terminal and IPC namespace. Credential retrieval and financial history use the installation backend over TLS. The market ingest network, feeder storage, XFCE and remote desktop are unnecessary for the gateway. [Feeder Compose](../deploy/mt5-market-feeder/docker-compose.yml) · [Supervisor maintenance script](../deploy/scripts/optimize-mt5-feeder-headless.sh) · [Python adapter](../mt5_feeder/feeder.py#L296)

For expansion, run the renderer as UID 10001 with --prepare against a dedicated, already quota-managed state root, increase --slots and apply the generated manifest in the same Compose project. Existing slot names and mount paths stay stable. Each new terminal is seeded automatically from the clean template on first start. Review docker compose config before applying. Stage 7 commits use [skip ci]; production rollout remains operator-controlled.

The Windows-side diagnostic collector in worker/mt5_monitor/collector.py accepts one bounded JSON request over private stdin. It checks the portable terminal and data directories, exact account identity, terminal safety settings and account trade permissions. It inspects the newly appended journal segment for the account-specific investor-mode Network message, then obtains positions, pending orders and account figures and rechecks identity before emitting a snapshot over private stdout. The terminal log format, buffering, reconnect semantics and the absence of stale evidence still require isolated demo validation (BLOCKED_RUNTIME). This diagnostic does not authorize financial publication.


The rendered pool mounts the assignment signing key only into the manager. Configure MT5_MONITOR_ASSIGNMENT_PUBLIC_KEY in Backend and MONITOR_SIGNER_FILE in Compose. Use a separate key pair for financial attestation. Configure MONITOR_SERVER_COMPANIES as a JSON object mapping exact server names to the expected MT5 company. Linux Python in the manager image requires PyJWT with EdDSA support. The private Wine template requires Windows Python under C:/monitor-python with the MetaTrader5 module. The supervisor launches session.py, which exchanges a short-lived assignment permit over HTTPS, passes the password to Windows Python via stdin and discards the snapshot unless the independent verifier issues a matching financial permit. Financial publication for this diagnostic path remains closed pending runtime acceptance. Each epoch change starts a new authentication attempt. Runtime acceptance of terminal identity, buffered journal writes, reconnect behavior and isolated process termination is BLOCKED_RUNTIME.

An independently signed investor-live permit selects the snapshot lane using X-Monitor-Scope: investor-live. The backend locks the connection and matches the active session, owner and epoch before accepting a strictly newer snapshot captured within 30 seconds. It resolves the profile/login/server identity in PostgreSQL, creates an account from the first accepted snapshot, and updates account balances only while the account has the monitor-only key marker. Stop or credential rotation fences the stream through the epoch. The existing account WSS notification is emitted after commit. The live lane has a separate session ID from the durable history lane. The diagnostic collector does not issue either financial permit. Monitor-owned positions are projected into OpenPositionLive. Portfolio totals and open positions use existing UI WSS events. Cross-window UI runtime acceptance remains open.

## Operator runbook and release gates

1. Work on the isolated demo project on huseynovlar-main. Prepare a reviewed clean portable Windows template, two disposable demo accounts, quota-backed directories and ACLs for the private collector networks. No source account profiles are needed from Market Feeder. Check Linux Python for PyJWT, cryptography and websockets (asyncio API), Wine, Xvfb and Windows Python for MetaTrader5.
2. Generate separate Ed25519 key pairs for assignment and financial permits. Mount the assignment private key only in the manager. Mount the financial private key only in verifier containers. Configure their public halves and the KEK in the isolated backend. Use an existing Exness profile UUID and exact server/company catalog. Apply Alembic through revision 0014 on the isolated database.
3. From deploy/mt5-monitoring-gateway, render with the gateway UID using `python render_pool.py --slots 2 --prepare --state-root /srv/mt5-monitoring-gateway-demo > pool.json`. Set MONITOR_BASE_IMAGE, MONITOR_IMAGE, MONITOR_READER_TOKEN_FILE, MONITOR_SIGNER_FILE, MONITOR_SERVER_COMPANIES, MONITOR_BACKEND_ORIGIN and MT5_MONITOR_INSTALLATION. Check `docker compose -p mt5-monitoring-gateway-demo -f pool.json config` and build/start only the isolated project. Enable MT5_MONITOR_ENABLED only on the demo backend. Add accounts in Accounts & Brokers. Without runtime approval, a successful diagnostic must give INVESTOR_ACCESS_UNVERIFIED.
4. Compare investor and trading logins for both demos, across wrong server/company, disabled Algo Trading, stale log files, interrupted login, rollover, disconnect and restart. Record binary SHA-256, terminal build, actual Network lines and server/company. Inspect both profile persistence and egress isolation. Mark this gate BLOCKED_RUNTIME until these observations exist.
5. After successful independent acceptance only, make an operator-controlled read-only JSON approval with status ACCEPTED, valid_until (UTC epoch seconds), exact server, company, terminal_sha256 and authorization_record. The record template must reproduce the exact accepted Network authorization line with {login} and {server}. The verifier expects precisely that authorization followed by the investor Network record during its fresh challenge. Unknown formats must fail closed. Set MONITOR_RUNTIME_APPROVAL_FILE and MONITOR_FINANCIAL_SIGNER_FILE and re-render. Every slot gets its own verifier socket and an isolated read-only view of its own terminal. A changed binary, expired approval, new epoch, extra Network login or absent verifier denies grants. This boundary assumes integrity of the terminal binary, slot filesystem and journal producer.
6. Confirm one canonical account after a signed snapshot. For history, enable Stage 6 capture and allowlist any dual-source Bridge account on the isolated backend. Check the checkpoint, durable receipts, pending spool, ledger evidence, Treasury and Journal for two sources observing the same ticket. Check USD/USC amounts, stale UI, reconnect and the two-window flow. Benchmark 1/5/10/20/50 slots and record capture-to-UI latency, commit and ACK latency, oldest pending event, CPU/PSS, disk and backfill rate before setting production capacity.
7. For rollback, stop issuing assignments, disable the monitor flag and stop only the named Compose project. Retain private slot volumes, spool, receipts and ledger. Revoke verifier approval and credential leases. Preserve schemas through 0014 for financial evidence. Use an operator-approved credential replacement or KEK recovery if restoring from backup.

### Acceptance status

BLOCKED_RUNTIME covers Docker build, Wine/MT5 logins and independent proof of investor access, restart and filesystem isolation on huseynovlar-main, cross-window UI operation, load and latency. Unit tests use synthetic records and keys. PostgreSQL tests exercise durable commits and deduplication. Hardware capacity and broker history depth have no measured values here. Financial reconciliation remains UNVERIFIED without independent broker evidence.

### Delivery path and recovery

```mermaid
flowchart LR
  UI[Accounts and Brokers] --> API[Accounts API]
  API --> PG[(PostgreSQL)]
  Manager -->|HTTPS desired state| API
  Manager -->|Expiring assignment| Supervisor
  Supervisor --> Collector
  Collector -->|Private stdin| MT5
  MT5 -->|Snapshot and bounded history| Collector
  Verifier -->|Session and capture permit| Collector
  Collector -->|State over WSS| Ingress
  Collector --> Spool[(Private SQLite)]
  Spool -->|Replay over WSS| Ingress
  Ingress -->|Ledger, order history and receipt| PG
  Ingress -->|After commit| UI
```

The backend UTC history watermark is authoritative across supervisor restarts. A resync clears that watermark and increments the epoch. The next assignment starts from MONITOR_HISTORY_START (Unix seconds). Overlap is 120 seconds. Same-epoch replay retains signed page evidence and stable receipt identities. A new epoch starts a private queue and recaptures from committed backend coverage. Old queue files remain available for inspection. A disk-full diagnostic stops acquisition and retains the prior confirmed watermark. After correcting the quota, reconnect the account and check the receipt sequence. Monitor observations use the Stage 6 anchor sampling rules with exact decimal strings. Their reference includes the connection and capture time. The local observation clock cannot establish broker event ordering.

### Two-window acceptance script — BLOCKED_RUNTIME

1. Open Accounts & Brokers in window A and Portfolio in B under the same installation session. Add a demo with an investor password. Refresh and inspect storage, network frames, logs and process arguments for unintended credential retention.
2. Before signed runtime approval, verify the diagnostic status and absence of a financial projection. After approval, check account identity, primary source, capture time and history watermark in A. Compare the first snapshot against the terminal in B. Repeat once with a pre-existing Bridge account. Confirm that its card, positions and totals appear once.
3. Follow the same broker ticket through Account Details, Treasury, Trade Journal, export and Ledger evidence. Compare margin and currency with MT5 in Risk Manager. Check chart SL/TP for an exactly matched symbol and for an ambiguous symbol. Check Dashboard, Topbar and Profile Popover in both windows. Record missing or stale fields and the event timestamps.
4. Disconnect the collector network while both windows are open. Check last known values and stale indicators. Interrupt a delivery after database commit and before ACK. Restore connectivity and compare receipts, totals and evidence without refreshing either window. Rotate credentials and attempt delivery from the old epoch.
5. Stop and disconnect monitoring. Check removal of the active credential, retention of ledger history and independence of the other demo slot. Stop the demo Compose project by its explicit name.

### Threat model and outstanding evidence

| Boundary | Control | Acceptance evidence |
| --- | --- | --- |
| Browser to API | Admin mutations, HTTPS, same-origin cookie requests and scoped idempotency | Registration, rotation and replay tests |
| Collector to verifier | Private socket, fresh challenge, approved executable and exact journal sequence | Synthetic record tests. Real login, cached credentials and reconnect require both demos |
| Financial ingress to ledger | Signed scoped grant, locked current owner and epoch, contiguous receipts | PostgreSQL duplicate-delivery and Bridge provenance test |
| Slot to host and peers | Private prefix, per-slot mounts, restricted UID, dropped capabilities | Host quota, egress and cross-slot access require deployment |
| Financial displays | Canonical account and existing terminal WSS | Two-window script above and independent financial comparison |

The existing account-update channel publishes replaceable UI snapshots after commit. GET /api/v1/accounts/monitoring/financial-snapshot returns a projection and financial_cursor for each linked account from one database query. Account updates replace that account’s balances and positions. The receiver suppresses earlier revisions and retrieves projections on a gap, reconnect or secondary-window startup. Measure live, replay and backfill separately, retaining sample counts and p50/p95/p99 for each pool size. Production capacity and independent reconciliation remain unverified.

### Planning estimates

Indicative engineering time for one engineer reproducing this release on a fresh installation, excluding broker provisioning and approval lead time: architecture and data-flow audit (7.1), 1–2 days; terminal prototype and isolation (7.2), 3–5 days; credential/control plane (7.3), 3–5 days; arbitration and delivery (7.4), 4–7 days; history and financial reconciliation (7.5), 4–6 days; screen integration (7.6), 4–6 days; fault injection (7.7), 3–5 days; capacity measurement (7.8), 2–4 days; deployment and recovery drill (7.9), 1–2 days. These are estimates, not measured durations.

MONITOR_HISTORY_START controls the initial UTC lower bound and MONITOR_SPOOL_BYTES bounds the SQLite page budget in each rendered slot. Set the start from the installation's required history coverage. A completed interval means the broker returned successfully for that request. It does not establish availability before the first broker record.

### Source transfer and screen acceptance

A source request increments the worker epoch and revokes prior permits. The row retains its committed primary and pending replacement separately. The first eligible full snapshot promotes the replacement in the same transaction as the balance, positions and cursor. Failure before commit preserves the previous primary. For a return to Bridge, the snapshot must explicitly include positions and indicate a connected terminal. History remains open to both authenticated sources under Stage 6 ticket identity. On rollback, request prefer-bridge on linked dual-source accounts and verify its first full projection before disabling the feature.

| Consumer | Software path under review | Runtime acceptance |
| --- | --- | --- |
| Accounts and Account Details | Canonical account ID, last observation and source inspector | Compare both windows after rotation |
| Portfolio, Dashboard, Topbar and Profile Popover | Account-update portfolio totals and existing desktop transport | Compare totals across both windows after a source switch |
| Treasury and Trade Journal | Account-filtered balance operations and deals, Ledger revision invalidation | Check export versus the broker statement |
| Margin and exposure | Canonical position set and margin fields on the signed account projection | Compare the observed account's margin to its demo terminal |
| Portfolio chart | Account/magic filters and explicit broker symbol list for open positions and SL/TP | Check exact matches, broker aliases and an unmapped instrument |

The PostgreSQL tests exercise concurrent source transfer, rollback and recovery reads during an uncommitted update. The frontend cursor test covers two accounts, two independent windows and an older recovery reply arriving after a newer update. End-to-end desktop rendering and real account permissions are BLOCKED_RUNTIME.

The pause-history and resume-history actions fence the previous assignment and preserve the confirmed history watermark. While paused the collector skips both history IPC calls and still publishes each independently attested live observation. Resync clears the watermark and enables history again. Check history_paused in the status response. On rollback retain migration 0014 and the private spool.

For each fixed-size capacity trial, collect worker stdout as JSON lines with Compose log prefixes and timestamps disabled. Pass those lines to `python3 deploy/mt5-monitoring-gateway/latency_report.py` on stdin. It reports nearest-rank p50/p95/p99 and sample counts per lane. Live latency covers capture to snapshot acknowledgement. Backfill and replay latency cover send to durable acknowledgement. Queue records report SQLite file bytes, pending depth and oldest unconfirmed age in milliseconds. Age is null for an empty queue or legacy rows with unknown enqueue time. Collect separate host CPU, memory and quota measurements for each trial; baseline numbers require the target host.

When all pinned slots are occupied, the manager reports WAITING_CAPACITY for each unassigned running connection. The assignment signer authorizes this status update using a short-lived, single-use capacity permit. A current lease takes precedence. Add quota-backed slots with the pool renderer, then apply that Compose project; the next successful credential claim moves the account to AUTHENTICATING.

Within an assignment epoch the Linux session retains its live WSS connection across fresh Windows captures. A session.renew frame supplies the next short-lived investor-live permit. Backend checks its signature, owner, connection, epoch and single-use ID before acknowledging renewal. Every subsequent account.state still requires an exact match to the signed capture digest. Socket expiry or renewal failure returns control to the supervisor for fresh authentication.

Windows capture writes the authenticated account observation as its first private IPC frame. History enumeration follows that write, and Linux publishes the live frame without waiting for enumeration to finish. History has its own capture time and repeats the account identity check after reading the interval. Both IPC frames are bound to the same challenge. Empty, oversized, expired or mismatched replies abort processing. Admission of subsequent captures is still bounded by the private terminal's IPC availability.

Automatic source transfer requires a full observation and fences the previous generation. The PostgreSQL delivery worker retries the latest projection after publication failures. Recovery reads the per-account revisions and global portfolio revision together. Configure MONITOR_HISTORY_CONCURRENCY within the prepared slot capacity. Feed structured JSONL to latency_report.py for per-lane distributions and sample counts. Desktop User Timing exposes mt5-monitor:receive-to-header-commit.

## Broker bootstrap on a clean slot

Follow the [MAIN bootstrap runbook](MT5_GATEWAY_BOOTSTRAP_RUNBOOK.md) for the versioned native broker registry, fresh Wine initialization, diagnostic access and runtime acceptance. The worker verifies terminal and catalog hashes for the assigned server before launching MT5. Financial lanes open only after an independent fresh Journal verdict.
