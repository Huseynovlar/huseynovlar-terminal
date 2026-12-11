# Huseynovlar Native MT5

Monitoring-only MT5 WebTerminal protocol core and isolated Stage 7 account diagnostic collector. Imported from the locally tested fork of `voorz/mtapi` at upstream commit `5fa9cb411aadaeac2e5d049c11291dd76518e762`. The MIT license and upstream README preserve attribution. The account worker image contains the monitoring executable and TLS root bundle. Upstream trading commands are blocked at the encrypted send boundary and execution APIs and examples were removed from the imported Go package.

Native Account Gateway is one process and one Compose service in the existing Terminal installation. It manages independent DEMO and REAL WSS sessions and uses the existing Stage 7 directory, Vault, financial ingress and Ledger. The assignment policy and credential claim scope every session. Financial delivery requires independently signed account identity, mode, Investor Access and exact capture evidence. Synthetic delivery includes durable replay after a lost ACK. Native broker financial readiness stays closed pending Exness acceptance. [Native integration and runtime gates](../docs/MT5_NATIVE_ACCOUNT_GATEWAY_RUNBOOK.md)

## Isolated probes

Use only authorized disposable demo accounts. Obtain the broker server and access point from a reviewed directory result and the verified WebTerminal TLS name from the broker. `account-probe` and `full-probe` accept the login and password only as two lines from protected stdin. A terminal or a broadly readable input file is rejected. Use a pipe from a protected prompt or secret store. The account probe requires the broker's demo flag and creates a private evidence file at the supplied path. Use a path outside the repository. Set `-history-from` and optionally `-history-until` as RFC3339 timestamps to collect a window up to 24 hours long.

```sh
go run ./cmd/discover -company 'Example Broker'
go run ./cmd/account-probe -server 'Example-MT5Demo' \
  -address 'approved-access.example.invalid:443' -tls-name 'approved-webterminal.example.invalid' \
  -output /path/to/private/new-account-evidence.json < /path/to/protected/demo-input
```

Compare the observed `broker_access.investor_mode`, server build, and masked `login_reply.trailing_u64` across separate investor and master demo sessions. The file can include private financial observations, positions, and trade history. Fields without a verified mapping, including equity and margin, are null. Stage 7 keeps Investor Access unverified until independent same-session proof is available. [Protocol evidence and acceptance gates](../docs/MT5_NATIVE_ACCOUNT_GATEWAY_RUNBOOK.md#protocol-evidence-and-independent-verification)

The original handoff records 468 ms authentication, 277 deals in 220 ms, 56 symbols, 697 quote callbacks in 30 seconds and 20 successful candle requests on December 10, 2026. These results are evidence for the imported laboratory client. [Implementation handoff](IMPLEMENTATION_HANDOFF.md)
