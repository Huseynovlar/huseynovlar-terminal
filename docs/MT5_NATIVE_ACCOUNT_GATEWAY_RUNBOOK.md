# Native MT5 Account Gateway

A single Go service runs the account control loop and independent MT5 WebTerminal WSS sessions for DEMO and REAL. The service polls the existing Stage 7 directory and uses the existing HTTPS credential and diagnostic endpoints. Accounts & Brokers, Credential Vault, PostgreSQL, Redis, WSS and Balance Ledger share the existing installation. The Market Feeder has its own lifecycle.

## Configuration and limits

- `max_sessions` sets capacity from 1 to 50. A running account uses one session and at most one history lane. An account entering a new epoch closes its old session before opening the new one. Stopping or removing an account releases capacity after shutdown. Backend ordering governs which eligible waiting account is admitted next.
- `parallel_dials` bounds concurrent credential retrieval, TLS handshakes and broker authentication. `parallel_history` bounds concurrent history reads. Per-session deadlines, frame and record limits, bounded backend responses, endpoint failover and jittered retries apply. A terminal authentication failure is fenced for its epoch. Once Stage 7 records it, the gateway releases capacity and waits for an operator to open a new epoch. When the directory becomes unavailable, the gateway withdraws active assignments and stops their sessions. The process and container are the restart boundary. A restart joins active sessions on graceful shutdown and the new process reclaims assignments through existing Stage 7 leases.
- `connection_ids` selects exact Stage 7 records for a canary. An empty list consumes the installation's eligible Native queue. Online capacity is shared by DEMO and REAL. Use one active Native Gateway per installation and adjust resource limits after measurement.
- Stage 7 uses `MT5_MONITOR_NATIVE_ASSIGNMENT_PUBLIC_KEY` for the Native Ed25519 key and `MT5_MONITOR_NATIVE_SERVER_MODES` for a JSON mapping of exact server names to `DEMO` or `REAL`. Each routed server must also appear in the existing catalog with an exact configured company in `MONITOR_SERVER_COMPANIES`. REAL admission is disabled by default and requires `MT5_MONITOR_NATIVE_REAL_ENABLED=true` after separate owner authorization. Registration on a mapped server with a disabled policy fails closed. The configured mode is an expected value until it matches independent evidence.
- Mount the existing installation-scoped read token and the Native Ed25519 PKCS#8 signer as owner-only files readable by UID 10001. The Native key must differ from the existing legacy assignment and financial verifier keys. For a private backend CA, mount its PEM bundle with `NATIVE_MT5_BACKEND_CA_FILE` and set `backend_ca_file` to `/run/native/backend-ca.pem`. Both backend and broker connections verify the TLS name. Keep the verifier's private key and the vault key in their existing trust boundaries.
- If financial evidence is available, configure `history_spool_dir` as `/var/lib/native-account/history` and mount a persistent owner-only directory for UID 10001. A missing or unreadable spool closes history delivery. Use private storage and retain it during gateway restarts.

## Status and release gates

| Gate | Evidence or required verification |
| --- | --- |
| 1–5 · Accounts & Brokers, Vault and assignment | Software verified via the real Stage 7 HTTPS API, a disposable PostgreSQL database, the Go gateway and the Accounts & Brokers directory consumer. Duplicate registration and cross-owner credential access are rejected. Interactive registration with Exness is **BLOCKED_RUNTIME**. |
| 6 · Direct broker authentication and Investor Access | Historical TLS demo diagnostics observed the Investor marker `0x0008`. Current-build broker evidence for the authenticated login, server, company, mode and role in the same WSS session is **BLOCKED_RUNTIME**. |
| 7 · Financial state and history | Authoritative Equity, Margin, Free Margin, Margin Level, Floating P&L, validated record mappings and complete history coverage for Exness are **BLOCKED_RUNTIME**. |
| 8–9, 11 · Financial ingress, Ledger and replay | Stage 7 WSS, PostgreSQL commit, Ledger deduplication, lost ACK and epoch fencing exercise an independently signed synthetic source. On Exness these checks are **BLOCKED_RUNTIME**. The shipped broker adapter exposes diagnostics and returns HTTP 503 on `/readyz`. |
| 10 · Existing financial pages | Source and cursor handling use the existing financial projections. Two-window rendering against broker-backed data is **BLOCKED_RUNTIME**. |
| 12, 14 · Isolation and type | Synthetic isolation covers up to 50 sessions. DEMO and REAL use distinct verified type values and account histories. Two real Exness DEMO sessions with reconciled financial data are **BLOCKED_RUNTIME**. |
| 13 · REAL acceptance | REAL uses the same software path and requires separate controlled acceptance after DEMO, with Investor Password and independent evidence. Broker-backed REAL acceptance is **BLOCKED_RUNTIME**. |
| Docker, capacity and portability | Linux binaries target amd64 and arm64. Image runtime, installed egress and TLS route, 1/5/10/20/50 connected sessions, fault injection and the 24-hour demo soak are **BLOCKED_RUNTIME**. Record CPU, RSS, descriptors, and p50/p95/p99 for authentication, snapshots, reconnect, and history. |

The Windows collector's exact Journal policy and existing acceptance controls continue to apply to that collector. [Stage 7 runtime checklist](STAGE_7_RUNTIME_ACCEPTANCE_CHECKLIST.md) · [Stage 7 gateway contracts](MT5_MONITORING_AND_BROKER_ACCOUNT_GATEWAY.md) · [Balance Ledger](BALANCE_LEDGER.md)

## Native financial transport and synthetic acceptance

The Go supervisor requires a source tied to one authenticated broker session and a separate Ed25519 verifier. A proof covers the installation, worker, connection, epoch, login, server, company, mode, current credential claim, session challenge, role, scope, capture digest and time. Every live snapshot carries a fresh proof. History uses signed manifests over bounded half-open UTC windows and a separate short-lived replay permit based on a recently committed live snapshot under the current claim and challenge.

The gateway spools at most one signed window per connection and 50 windows total. An oversized window is split before signing. The spool persists exact serialized pages, the first sequence before transmission, and cursor progress after each committed ACK. After reconnect in the same epoch, it resumes at the persisted sequence and event ID with a fresh replay permit. A new epoch discards the old local window and resumes from Stage 7's committed watermark. Ledger deduplicates by canonical account and ticket. The Go gateway delivers native amounts as decimal strings. Stage 7 and Ledger own USC conversion and event-specific FX valuation.

The native broker adapter still needs independent identity evidence for the same WSS session and a verified source for Equity, Margin, Free Margin, Margin Level, Floating P&L and required position and deal fields. The diagnostic decoder continues to expose verified wire mappings separately. The synthetic source and private verifier are compiled only into the Go test executable.

The native workflow runs the Go race suite and the shared Stage 7 and Ledger ingress suites. To repeat the full synthetic test locally, run the command from `backend/` with Go and Node in PATH, the frontend dependencies available, and `LEDGER_DISPOSABLE_TEST_DSN` pointing to a disposable PostgreSQL database whose name starts with `test_ledger_`.

```sh
PYTHONPATH=.:.. python -m pytest -q tests/test_native_stage7.py
```

## Protocol evidence and independent verification

The public HTTPS broker directory returns server names, access points and server category. It has no per-account financial authority. The production Gateway uses approved endpoints from its configuration and establishes TLS-verified WSS at `/terminal`. It negotiates a fresh broker session after reconnect. The received generation on a response must match the active connection. Commands 14, 15 and 22 can arrive unsolicited. Native financial delivery requires independently attested captures and uses Stage 7's own committed receipts for resumption.

The controlled Exness handoff recorded response direction 0 with consistent ciphertext lengths. Successful bodies measured 98 bytes for handshake 0, 168 for login 28, 4 for notification 15, 6496 for account 3, and 8 each for empty positions/orders 4 and history 5. The public client writes request direction 1. Responses with the wrong direction, inconsistent length, invalid CBC padding or unsupported command envelope fail the session. A login reply with command 28 and status 3 is the explicit credential rejection. Transport faults and other login statuses retain their own classes. The 4-byte notification is counted without interpreting its content.

The account decoder validates the 816-byte base record and the supported MetaQuotes extension with bounded group settings and optional feature, margin-rule and commission-rule sections. It checks lengths, array counts and finite typed values. A synthetic 6496-byte fixture exercises the public layout with nine groups. The live group count and optional flags await observation using this build. The extension supplies no authoritative equity, used margin, free margin, margin level, floating P&L or independent identity.

The controlled binary comparison recorded flags 107 for Investor, 99 for Master and 107 for Investor reconnect, each across four consecutive Account responses. Only the least-significant flag byte differed between the distinct passwords. The earlier equal JSON flags give an inconclusive result. The updated probe records same-generation initial and current wire flags and decoded role together. Private evidence contains diagnostic readings, with raw broker packet capture outside the shipped probe. The observed role bit and the initial request's login provide no independent same-session attestation.

The public MetaQuotes build routes command 3 through the account decoder and emits the Investor Mode Journal event when field 1 has bit `0x0008` set. Field 1 is a 32-bit little-endian mask at byte offset 1. The same word has separate `0x0004` trade-disabled, `0x0200` read-only and `0x0400` password-reset bits. Field 0 is the account kind. The official client takes the account number from the login request. The account record has server and company names, balance in field 3, credit in field 4, and stop-out thresholds in fields 16 and 17. The official client calculates the floating account state separately. Exness documents the same Investor Mode Journal marker for its MetaQuotes terminal. [Public MetaQuotes protocol bundle](https://web.metatrader.app/terminal/DJbql8MH.js) · [Journal client bundle](https://web.metatrader.app/terminal/5S496y-p.js) · [Exness WebTerminal guide](https://get.exness.help/hc/en-us/articles/360017440812-WebTerminal-Trading-guide) · [Exness Investor Mode verification](https://get.exness.help/hc/en-us/articles/360009143992-Why-is-the-New-Order-button-gray-in-my-trading-platform)

The two public bundles retrieved over HTTPS in this review matched the archived hashes. The protocol bundle has SHA-256 `2e3dfd9c325a37362704dd2380db59cb4a301277df62df1cc54ac8296b56f715`. The Journal bundle has SHA-256 `a12dc1a075722f2af2f54e96392d9d02a20fed17b8ec68fe46c0176f3f93c6f1`. Command 0 establishes the protocol's connection key before the account number is sent. Command 28 accepts sign-in for the caller-supplied account. The probe records only reply length and a classification of the final eight bytes as zero, equal to the requested login or different. The meaning of those bytes is unverified. The other 160 bytes are opaque and stay out of evidence files.

| Field | Native source and verification required |
| --- | --- |
| Login and session | Sign-in request and diagnostic command 28 response. Require an independent broker assertion of the authenticated login bound to this session. |
| Server, company and mode | Account command 3 fields 10, 11 and 0 and the installation catalog. Wire kind `1` is the observed demo marker. Other kinds require authoritative mode confirmation before Stage 7 can classify them as REAL. |
| Read-only Investor Access | The command 3 Investor Mode marker is required. A missing marker closes the session and revokes the unverified Vault credential. Financial delivery additionally requires independent same-session role evidence. |
| Balance, credit, currency and leverage | Account command 3 decodes fields 3, 4, 5 and 7 from the fixed record and bounds the optional extension. Balance and credit are in deposit units. Authentication, unit and capture parity are required before publishing the signed snapshot. |
| Equity, margin, free margin, margin level and floating P&L | Require authoritative broker values or a reviewed calculation with complete independent inputs and same-time parity. Stop-out thresholds are available as separate fields. |
| Positions and pending orders | Bounded command 4 decodes candidates. Reconcile full sets, exact tickets, currency, P&L, commission, swap, broker symbols, price, timestamps and order state. |
| Historical deals and orders | Bounded command 5 decodes candidate records. Reconcile authoritative UTC coverage and all posting types against two overlapping windows with broker evidence. |

Command 3 refreshes the account record. Compare command 4 snapshots against the same broker session generation and the capture clock. Command 5 uses bounded UTC windows and preserves broker event times. References and push messages alone carry no verified publication freshness. Stage 7 accepts a native capture only with an independent proof of its clock, current lease, claim and digest. Historical coverage advances only after the final page's committed receipt. Empty, missing or stale data remains unavailable where the relevant evidence is missing.

The public command 5 layout identifies deal type at field 6, entry at 7, reason at 24, milliseconds at 25 and fee at 27. Field 22 of positions is the position reason. The Exness parity experiment must include a non-trade deal and a trade whose type differs from its entry enum, since those distinguish the public layout from the original import. Magic remains unavailable pending independent reconciliation. A historical order section can be omitted. The probe records `null` on omission and `[]` on a present empty section. An empty result or a successful read establishes no coverage.

Compare monetary amounts in the account's deposit currency. Balance is the booked amount and credit is a separate broker amount. Equity is the current account value. Margin is the amount in use and free margin is the available amount. Floating P&L is the current account profit, separate from realized deals and from stop-out thresholds. Margin level is a percentage and has no mathematical value when used margin is zero. Obtain the platform's reported zero-margin convention for Stage 7 and reconcile the whole observation at the same timestamp. Preserve native USC amounts for the existing Ledger boundary. [MetaTrader account properties](https://www.mql5.com/en/docs/constants/environment_state/accountinformation) · [Exness formulas and units](https://www.exness-api.com/documentation/formulas-calculations)

Exness explicitly excludes standard MetaTrader accounts from the Exness API. The Trading Read-only key, account ID, snapshot and history refer to Exness-platform accounts. An API key for that platform cannot establish the identity of an MT5 WebTerminal session. [Exness API eligibility](https://get.exness.help/hc/en-us/articles/27866287512476-Exness-API) · [Exness platform accounts](https://get.exness.help/hc/en-us/articles/18022583206940-Exness-platform-based-trading-accounts) · [Exness API snapshot](https://www.exness-api.com/reference/trading/get-trading-state-snapshot)

Official account properties and broker statements define the values to reconcile. Archived desktop evidence describes the authenticated session in which it was captured. Native verification needs broker evidence tied to the Gateway's own session. [MetaTrader authorization](https://www.metatrader5.com/en/terminal/help/startworking/authorization) · [MetaTrader account properties](https://www.mql5.com/en/docs/constants/environment_state/accountinformation)

MetaQuotes lists Manager, Web and Report APIs in its broker products. The published material establishes no retail Exness grant with an immutable WebTerminal-session correlation. Activating native financial delivery requires a broker-controlled claim or challenge response for that connection and authoritative evidence for its captures. Native readiness stays at HTTP 503 while these conditions are unmet. [MetaTrader 5 for Brokers](https://www.metatrader5.com/en/brokers)

## Production verifier trust model

The release has no broker-backed verifier installed. The financial path accepts independent Ed25519 evidence in the synthetic test executable. The released native adapter lacks the authenticated same-session identity and the verified totals required to activate that path. Investor Mode diagnostics and a fresh official Journal are useful evidence for the credential comparison.

Use a broker-supported attestation or broker-controlled session endpoint that independently identifies the exact authenticated WebTerminal session. It must establish the broker’s account number, server, company, account mode, effective read-only investor permission, and an unforgeable session binding. The verifier needs a broker-trusted means to corroborate the captured fields and history completeness that it signs. A permissioned read-only broker API can supply reference balances and history if its account mapping is documented. Its account identifier and permission concern its own session. A direct link from that evidence to the same WebTerminal session, or a separately reviewed broker read-only integration, is required.

| Component | Responsibility |
| --- | --- |
| Broker evidence source | Establish account identity, server, company, investor permission and session binding independently. Provide verified observations or an authenticated digest for snapshots and ordered history windows. |
| Independent verifier | Run under a distinct service identity and security boundary. Authenticate the caller and current Stage 7 assignment. Verify broker evidence, role, same-session challenge and exact capture or manifest digest. Use a dedicated Ed25519 private key in an approved protected key store. Sign the minimum eligible scope and retain non-secret decision metadata. |
| Native Gateway | Hold an assignment key for the existing control path and only the financial verifier public key. Require an independently valid signature and broker Investor Mode, match binding and epoch, and send the attested data. |
| Stage 7 ingress | Trust the verifier public key in `MT5_MONITOR_VERIFIER_PUBLIC_KEY`. Validate scope and expiry and bind writes to the current lease and epoch. Preserve immutable replay receipts and apply existing Ledger rules. |

Stage 7 binds native permits to the credential claim and broker mode as well as the account and epoch. Live proof, history manifest and replay permit have distinct scopes. Keep the verifier's private key outside the Gateway container and Stage 7. Validate key substitution, forged identity, changed digest, cross-account and cross-session replay, expired grants and old epochs during acceptance.

## Broker-backed acceptance

Use the [Native acceptance checklist](STAGE_7_RUNTIME_ACCEPTANCE_CHECKLIST.md#native-account-gateway-r3) for two separately authorized Exness DEMO accounts in the existing Terminal. An administrator submits Investor Password through Accounts & Brokers. Automatic assignment, verified financial publication, independent Ledger reconciliation, durable replay and both desktop windows must all pass. Then conduct a separately authorized REAL acceptance with its own restricted record. Keep a redacted report with build ID, UTC windows and broker evidence references for each mode. The archived standalone package describes historical diagnostics only.

## Existing Terminal integration and rollback

Use the [deployment and rollback procedure for the existing Terminal](MT5_NATIVE_ACCOUNT_DEPLOYMENT_R3.md) and the transfer bundle manifest. It covers migration, release delivery, HTTPS, operator evidence for ownership transfer and rollback.

Apply migration `0016_monitor_gateway_ownership` through the existing backend release path after approval. It preserves all existing connection owners and epochs as legacy. New registrations use the configured route. The legacy manager's default directory lists LEGACY rows. The Native directory lists eligible NATIVE rows. Stage 7 checks ownership and the active epoch again before allowing Vault or financial access.

The checked-in backend service joins `panel_egress`, and the Native overlay attaches its single service to the installed instance of that network. On the approved host, read the network from the existing installer configuration and Docker network metadata. Set `NATIVE_MT5_TERMINAL_NETWORK` to the confirmed installed name. Use the existing Terminal HTTPS origin as `backend_origin` and verify that the Gateway reaches its TLS ingress and existing WSS endpoints on that network. The direct backend alias behind `panel_proxy` uses plain HTTP and is reserved for the existing server-side proxy route.

With Compose 2.24.4 or later and `NATIVE_MT5_IMAGE` set to a reviewed manifest digest, render the disabled release configuration for review. Set `NATIVE_MT5_SPOOL_DIR` to the approved private directory. This configuration uses only the existing network and the single Gateway service.

```sh
NATIVE_MT5_ACCOUNT_ENABLED=false docker compose \
  -f deploy/mt5-native-account/compose.yml \
  -f deploy/mt5-native-account/compose.existing-terminal.yml \
  --profile native-account config --quiet
```

The audited ownership command starts in preview. Apply requires a stopped connection, the current owner and epoch, cleared server leases, and an operator release record for the drained worker. The transaction increments the existing epoch and leaves the connection stopped. It retains the canonical account, Vault credential, Ledger, projections and history checkpoints. The reverse command uses the same protocol.

## Verification commands

Run from `mt5_native` with the pinned CI SDK. The pool test uses a local TLS backend and simulated broker sessions. The benchmark measures assignment signing time.

```sh
GOTOOLCHAIN=local GOPROXY=off GOSUMDB=off go test -race -count=1 ./...
go test -race -run '^TestPool' -count=1 -v ./internal/gateway
GOTOOLCHAIN=local GOPROXY=off GOSUMDB=off go vet ./...
GOTOOLCHAIN=local GOPROXY=off GOSUMDB=off go build ./...
for fuzz in FuzzFinancialRecords FuzzCompressedSymbolDirectory FuzzCandles; do
  GOTOOLCHAIN=local GOPROXY=off GOSUMDB=off go test -run '^$' -fuzz "^$fuzz$" -fuzztime 10s -parallel 2 .
done
go test -run '^$' -bench BenchmarkSignAssignmentPermit -benchmem ./internal/gateway
```

The separate Native MT5 account workflow validates Compose, builds each target architecture and tests network-isolated container health and closed readiness in CI. Image publication and deployment follow the repository's existing release process.
