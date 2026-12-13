# Transparent wallet synchronization

Android and iOS use the same [Electrum client](../src/network/electrum.ts)
and [HD scanner](../src/wallet/transparentScan.ts). Grouping is automatic.
It changes how the wallet establishes watches, not which scripts it checks.

## Connection and protocol

After `server.version`, each WSS connection (including reconnects and failover)
reads `server.features` and checks `genesis_hash` against Nito Mainnet **before
sending any wallet script hashes**. Missing or invalid network identification
fails the connection. A custom endpoint must also pass this check; the wallet
does not send its traffic to an official server as a fallback.

- Only the numeric feature `nito_scripthash_subscribe_many: 20` enables
  `blockchain.nito.scripthash.subscribe_many`. The client sends one positional
  argument, an array of up to 20 distinct lowercase 64-digit hexadecimal
  script hashes, with at most two grouped requests in flight.
- The result must have one row per input, in the same order. Each
  `scripthash` must match its input exactly. Each `status` must be a
  64-digit hexadecimal history digest or explicit JSON `null`. Partial,
  duplicated, reordered or invalid results and network errors are **not**
  evidence of an unused address.
- A missing or incompatible grouping feature, a single watch, or a
  method-not-found error (`-32601`) uses standard
  `blockchain.scripthash.subscribe` calls. Method-not-found disables grouping
  for that connection. A malformed grouped reply is not a compatibility signal.

Derivation stays on the device. Discovery sends script hashes, never a seed,
private key or extended public key. An Electrum server can correlate scripts
on the same connection; grouping makes their association explicit. Network
identification does not prove that a server reports every transaction.

## Discovery and recovery

The scanner checks the external and internal branches of Legacy, P2SH,
Bech32 and Taproot separately. Each starts at index 0 with a gap limit of
20 consecutive unused addresses. An empty wallet therefore has 160 watches.

1. Subscribe before requesting history. Only a valid initial `null` for a
   previously unused address allows discovery to skip history and UTXO reads.
   The watch remains live, including for the first incoming payment.
2. Reconcile previously used addresses on full scans even if the status has
   become `null`. For active addresses, read and validate history and unspent
   outputs, including the existing maturity and legacy transaction checks.
   Balances come from outputs, not the status digest.
3. When a payment uses part of the gap, extend that branch to restore coverage.
   For example, a first payment to index 19 requires checking indices 20–39.
   Local highest-issued indices force discovery through known issued addresses,
   even across a gap. A previously recovered address at index 40 remains
   watched and does not stand in for missing indices 0–19. Evidence of activity
   at index 40 also requires checking the intervening range and at least
   through index 60, even if a reorg has just removed the payment. A seed alone
   cannot reveal an arbitrary issued index beyond an unused gap.

## Notifications and mobile lifecycle

The [subscription pool](../src/services/transparentSubscriptions.ts)
registers listeners before requests. The server still sends individual
`blockchain.scripthash.subscribe` notifications. A newer notification takes
precedence over a delayed batch response. Changes received before the
[React hook](../src/hooks/useWalletSubscriptions.ts) attaches are buffered.
The hook observes the scan's watches without subscribing again.
An explicit balance refresh or history rescan renews the watches to recover
from silently missed events. A live null notification also renews the affected
watch, unlike an initial null or an unchanged null on reconnect.

During a healthy session the [controller](../src/services/walletNetworkController.ts)
coalesces changed addresses and refreshes their histories, including replacements
and dropped transactions. A forward block refreshes pending work when needed.
A changed header at the same height, a rollback or a reconnect triggers wider
reconciliation. Old socket requests cannot occupy the new socket's batch slots.

Live watches and statuses are not stored in the wallet cache. Background
locking closes the client and clears watches; unlocking establishes a fresh
session. Changing servers also invalidates the old session. Cached history and
snapshots do not establish that a watch is live on a new connection.

## Cold discovery benchmark

Three independent connections per server and implementation, one at a time,
using Node.js 24.14 and the same 160 prederived, unused synthetic addresses.
Times are medians, in milliseconds. **Ready** means discovery and all watches
are established, including observer attachment. The first pair excludes
connection setup; the second includes the WSS and Electrum handshake.

| Mainnet WSS host (port 50005) | Ready before | Ready after | With connection before | With connection after |
| --- | ---: | ---: | ---: | ---: |
| `electrum1.nito.network` | 10,555 | 248 | 10,878 | 648 |
| `electrum1.nitopool.online` | 10,323 | 248 | 10,622 | 602 |

Per-session address traffic was identical on both servers:

| Metric | Before | After |
| --- | ---: | ---: |
| Addresses watched | 160 | 160 |
| Individual / grouped subscriptions | 160 / 0 | 0 / 8 |
| History / balance / UTXO requests | 160 / 0 / 0 | 0 / 0 / 0 |
| Total address requests | 320 | 8 |
| JSON bytes sent | 47,256 | 11,442 |
| JSON bytes received | 12,376 | 15,642 |
| JSON bytes exchanged | 59,632 | 27,084 |

Requests fell by 97.5% and total JSON traffic by 54.6%. **Downloaded JSON
increased by 26.4%** because each result row echoes its script hash. These
are UTF-8 message sizes for address RPCs, not packet captures: they exclude
handshake and header messages, unsolicited notifications, transport framing,
TLS and any compression. Timings exclude key derivation, persistent storage
and rendering. They measure network sync, not device startup or a funded
wallet. Latency and server load vary.

### Reproduce

After [developer setup](DEVELOPMENT.md), opt in from the repository root:

```bash
NITO_LIVE_TRANSPARENT_SYNC=1 npx vitest run src/network/transparentSync.live.test.ts --reporter=dot
```

The [live test](../src/network/transparentSync.live.test.ts) connects to each
official server separately, without failover. It uses only a public test
fixture; never substitute a real wallet. Run three times sequentially and
compare the median `syncMs` and `totalMs` from the `NITO_TRANSPARENT_SYNC`
lines per host. The test is skipped by default.

The baseline used the scanner at `5e16fc7` with the same fixture and traffic
counter. To repeat that comparison in a separate checkout, replace the new
observer attachment with the old hook's sequential
`await client.subscribeAddressStatus(address, listener)` for every scanned
address before stopping the timer. Omit the new pool import and cleanup and
use the **Before** counts above (no `server.features`, up to six concurrent
reads). Timing only the old history scan would omit the cost of making the
wallet ready to receive notifications.
