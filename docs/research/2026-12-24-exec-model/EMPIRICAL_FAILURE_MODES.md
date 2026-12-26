# Empirical Failure Modes Taxonomy (Anonymized Distributed I/O & Handshake Traces)

This document summarizes recurring, general failure classes and aggregate empirical numbers extracted from multi-run distributed service, database, and message-broker traces (load bursts up to 1,000 concurrent clients, injected storage/network faults, crash-recovery kills, and protocol concurrency probes). All client identifiers, product names, file paths, table names, and domain labels are stripped; only structural mechanisms and aggregate numbers are recorded.

---

## 1. Connection Pool Saturation & Cascade Timeouts (Dominant High-Load Failure)

Under burst load (`N = 1,000` concurrent requests sharing a small database pool `maxOpen = 10`), database statement execution itself remained fast, while connection acquisition queues caused complete service collapse:

| Phase / Metric | Empirical Value | Mechanism |
| --- | --- | --- |
| Individual SQL query (`SELECT`/`INSERT`/`COMMIT`) | `p50 = 10-16 ms`, `p95 = 35-61 ms` | Storage engine latency is low under normal row operations |
| Message broker publish | `p50 = 8-10 ms`, `p95 = 45-49 ms` | Network emit is negligible compared to DB pool wait |
| Phase 1 burst (`1,000` concurrent, 1 tx/req) | `maxWaiting = 966` (`96.6x` pool slots); `acquire p50 = 9.29 s`, `p95 = 14.77 s`, `max = 15.58 s` | **97.6% of handler wall time** (`9,119 ms` of `9,343 ms`) spent waiting for a pool slot |
| Phase 2 burst (`1,000` concurrent, 5-6 acquires/req) | Handler `p50 = 62.95 s`, `p95 = 70.74 s`; `acquire p95 = 22.10 s`; hot-table read `p95 = 5.86 s`, `max = 24.20 s` | Multi-round-trip workflows multiply pool wait linearly per acquire |
| Phase 3 cascade collapse | Only **9 / 1,000** completed; `acquire p95 = 30.18 s`; **748** `acquire` timeouts, **690** tx-begin failures, **189** transition failures | Timeout avalanche; error-path cleanup (`reset`) re-enters the saturated pool and adds **27.8 s** per failing request (positive feedback loop) |
| Post-consolidation replay (fewer round-trips) | `maxPending = 855` (`85.5x` slots); `acquire p95 = 2.18 s`, `statement p95 = 45.8 ms` | Consolidating DB round-trips cut tail latency **~10x**, yet pool queue depth still dominates tail risk |

**Key empirical rules for static modeling:**
- Every extra DB round-trip on a hot path under a saturated pool (`acquire p95 >= 100 ms` or `maxPending / maxOpen >= 10`) directly compounds worst-case request latency.
- Tight retry loops on write/deadlock conflicts without backoff/jitter amplify pool and lock contention (thundering herd).
- Error/cleanup handlers that acquire new DB pool slots during an outage turn transient slowness into total collapse.
- Holding a DB transaction open across slow remote network I/O pins scarce pool slots (`maxOpen`) for the duration of network jitter.

---

## 2. Disk-vs-Network Split, Atomicity Gaps & Crash Recovery

| Failure Class | Empirical Observation | Structural Cause |
| --- | --- | --- |
| Destructive mutation before durable commit | **0 active records** left on injected write fault while runtime pointer referenced retired record | Retirement/deactivation executed outside the replacement transaction |
| Post-commit encoding or audit failure | Durable record activated on disk while client received `500` and no payload | Response serialization / secondary write ran after primary commit |
| Process crash (`SIGKILL`, exit `137`) between commit and publish | **100% reply loss** (`9 s` client timeout); disk state diverged from client state across restart | Non-atomic dual-write across DB and fire-and-forget broker (`QoS 0`) |
| Cold-start outbox recovery latency | Recovery reply arrived at **15.06-15.12 s** vs **5.0 s** client deadline (**3x** over budget) | Durable outbox prevents data loss but does not guarantee latency SLA across restarts |
| Failed send without claim release | Redelivery took **5.75-5.76 s** before fix vs **1.79-1.90 s** after explicit release on send error | Holding a lease/claim across a known pre-write send failure stalls retry until lease expiry |
| Uncertain commit (`commit-drain`) | Durable write succeeded on disk while confirmation/ACK was lost; caller returned error without reading back | Treating transport error after commit dispatch as definite rollback without reconciliation |

---

## 3. Queue Contention, Lock Ordering & Event-Loop Starvation

| Failure Class | Empirical Observation | Structural Cause |
| --- | --- | --- |
| Head-of-line row lock blocking | Worker B timed out (`lock timeout`) behind locked row A; with `READPAST`/`SKIP LOCKED`, B completed in **5-15 ms** | Unhinted `SELECT` queue scans block on the first locked row |
| Fixed-page busy-row starvation | Queue stalled after **32** concurrently locked rows; reentry duplicated work | Bounded top-N scan without skipping leased/busy rows or guarding reentrant drain |
| Lost timer wakeup | New due item arrived during an active scan and waited until next fallback poll | Scheduler cleared/reset timer unconditionally after scan instead of checking for newly queued items |
| Unsettled callback promise | Delivery promise hung forever on broker socket drop | `new Promise` wrapping callback lacked `close`/`offline`/timeout rejection guards |
| Ignored subscription ACK grants & stale connection flag | Service reported healthy/ready despite denied topic grants or dropped transport | Callback grant array ignored; cached boolean flag trusted instead of live transport state |

---

## 4. Concurrency, Stale Delivery & Ownership Races

| Failure Class | Empirical Observation | Structural Cause |
| --- | --- | --- |
| Delayed message mutating current state | Delivering stale reply A before valid reply B caused **both** requests to fail (`403`) | Lookup keyed by entity rather than active session ID; mismatch branch mutated current record |
| Unconditional stale lock release | Old owner A cleared active owner B's runtime pointer | Ownership check fell back to unscoped entity update when owner did not match |
| Non-idempotent concurrent completion (lost update) | Two concurrent completions on same validated session both succeeded, issuing duplicate records | Missing compare-and-swap (`affectedRows === 1`) guard on terminal state transition |
| Double lookup TOCTOU (`reselect-owner`) | Identity changed between routing lookup and validation lookup | Two independent external lookups of mutable state in one workflow |
| Unserialized concurrent veto/revoke + key alias miss | Revocation raced delivery; alias differences (case/whitespace/delimiters) missed active record | Parallel HTTP/event paths bypassed per-entity queue and relied on unnormalized key equality |
| Duplicate terminal error replies | Single injected fault produced **2 correlated `500` responses** | Inner handler published error and rethrew to outer handler that also published error |
| Unhandled persisted enum state | Valid persisted state fell through `switch`/`match` to default branch | Writer and reader state machines drifted on allowed status values |

---

## 5. Payload Growth, Schema & Operational Boundaries

| Failure Class | Empirical Observation | Structural Cause |
| --- | --- | --- |
| Post-quantum / large handshake payloads | Certificate chains **15.0 KB**, requests **10.0 KB**, replies **21.0 KB** (~10x classical sizes) | Amplifies buffer pressure, fragmentation risk, and `QoS 0` loss sensitivity on unreliable links |
| Config reload probe stall | First probe after broker config reload hit **8 s** timeout | Transient unavailability during hot reload without retry/backoff budget |
| Missing schema indexes & migration hazards | Unindexed FK columns on hot tables; unique key length warning (`> 1,700 bytes`); missing table error before migration | ORM queries on unindexed foreign/composite keys degrade from milliseconds to multi-second scans under load |

---

## 6. Coverage Matrix in Aileron Pure-Graph Model (Zero Code Execution)

| Failure Family | Static `BehaviorIR` / World-Model Detector | Status |
| --- | --- | --- |
| Pool saturation & cascade timeout projection | `projectEditOntoProdModel` (`disk-amplification-regression`, `pool-cascade-timeout-risk`) + `exportEmpiricalProfile` | Implemented (Cycles 12-14) |
| Tight retry loop without backoff / jitter | `simulateChaosMatrix` (`retry-loop-without-backoff` with empirical pool-saturation escalation) | Implemented (Cycle 14) |
| DB transaction held across slow network I/O | `simulateChaosMatrix` (`tx-held-across-slow-network`) | Implemented (Cycle 14) |
| Timeout configured below empirical `p99` | `simulateChaosMatrix` (`timeout-below-prod-p99`) | Implemented (Cycle 14) |
| Duplicate retry replay & crash between I/O | `simulateChaosMatrix` (`non-idempotent-retry-replay`, `crash-between-io-non-atomic`, `unbounded-io-without-timeout`) | Implemented (Cycle 13) |
| Disk schema, missing FK/composite indexes, N+1 loops | `auditDiskAndSchema` (`missing-fk-index`, `missing-composite-index`, `disk-io-in-loop`) | Implemented (Cycle 12) |
| Queue head-of-line lock, uncertain commit, lost update, lost wakeup, key alias, revoke race | `auditIOWorld` (7 deterministic `WorldDB` / `WorldScheduler` / `WorldTransport` invariants) | Implemented (Cycle 11) |
| Destructive-before-commit, enum fallthrough, TOCTOU, mismatch mutation, stale flag, unsettled promise, callback ack | `auditBehaviorProgram` (7 cross-file `IRProgram` invariants) | Implemented (Cycle 10) |
| Error-path pool amplification (cleanup/fallback re-entering saturated pool) | `simulateChaosMatrix` (`error-path-pool-amplification`, Py/Go/TS catch + `if err != nil` CFG analysis) | Implemented (Cycle 15) |
| Large payload / wire-size telemetry indicator | `exportEmpiricalProfile` (`maxPayloadBytes`, `largePayloadRisk >= 8 KB`, strictly numeric) | Implemented (Cycle 15) |
| Cold-start recovery SLA budget modeling | Next candidate: restart/warmup budget parameter in empirical profile | Planned |
