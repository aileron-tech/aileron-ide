# Cycle 5 Pre-Release Audit Cross-Check: Static (`BehaviorIR + WorldDB`) vs. Blind Dynamic (`Zero-Adapter Auto-Proxy + Auto-Chaos + Mutation Twin`)

**Target Repository:** `ext-iot-service ($EXTERNAL_BENCH_TARGET_DIR)` (100% read-only during dynamic audit)
**Static Artifact:** `$EXTERNAL_STATIC_AUDIT_JSON`
**Dynamic Artifacts:**
- `cycle5-live-comparison/runs/dynamic_audit.json` (`#25`, `exp-z2-chaos`, 100% blind to static audit)
- `cycle5-live-comparison/runs/dynamic_mutations.json` (`#33`, `exp-z1-mutations`, 100% blind to static audit)
**Independent Auditor:** `@verifier` (re-ran both dynamic scripts and verified every static and dynamic finding directly against live `pki-service` source lines)

---

## 1. Executive Summary & Head-to-Head Scorecard

Both verification layers were audited against the live `pki-service` codebase (`ext-iot-service-branch`). Importantly, during Cycle 5 an external pre-release commit (`baseline-rev`, implementing `REQ-EXT-117`) landed in `ext-iot-service` fixing the 4 MQTT `auditFindings` originally reported in `prerelease_audit.json`. The blind dynamic audit ran against `baseline-rev` HEAD, independently confirming those 4 fixes pass cleanly (`CTRL-003..005`, 0 FP) while uncovering **4 adjacent hanging promises** and **10 additional runtime/security/data-corruption defects** that neither the static audit nor `REQ-EXT-117` caught.

| Dimension | Static Layer (`BehaviorIR + WorldDB`) | Dynamic Layer A (`Z2 Auto-Proxy + Auto-Chaos`) | Dynamic Layer B (`Z1 Mutation + 5-Channel Coverage`) |
|---|---|---|---|
| **Codebase Coverage** | **36 files**, 48 modules, 57 linked edges, 167 I/O calls (including untested code paths) | **14 targeted runtime probes** + **7 clean controls** across 10 production classes/modules | **21/21 real Jest `.spec.ts` suites** (594/615 passing tests, 404/670 production branches, 286 mechanical mutants) |
| **Wall-Clock Latency** | **237.1 ms** (`191.9 ms` extract + `45.2 ms` eval) | **920.7 ms** (includes 4x 180 ms hang timeouts) | **~147 s** (`2m27s` independent rerun across 286 isolated worker mutants + 78 control refactors) |
| **Setup Friction** | **Zero** (point at `modules/pki-service`, no test runner or mocks needed) | **Moderate** (generic `Proxy` + `ChaosMqttClient` + `raceWithTimeout` harness, ~350 LOC; required crafting per-probe entry triggers) | **Low-to-Moderate** (0 per-module adapters; required generic Jest/Inversify/fake-timer shim + 2-run `VolatilityMask`) |
| **True Positives Verified Against Source** | **11 / 16** (4 `auditFindings` [fixed in `baseline-rev`] + 6 `ioWorldFindings` + 1 `cfFinding`) | **14 / 14** dynamically reproduced live defects (1 critical, 10 high, 3 medium; incl. 4 hanging promises) | **28** escaped branch mutants (+9.79 pp mutation score: `77.97% -> 87.76%`, `44.44%` all-survivor reduction) + **4 mock-only specs** (137 tests with 0% production execution) |
| **False Positives (Verified)** | **5 / 16 (31.25%)** -- specifically **5 / 6 `cfFindings`** misclassified in-memory/teardown calls (`Set.add`, `EventEmitter.on`, `AbortController.abort`, `Promise.allSettled`, graceful `isShuttingDown`) as fallible I/O rollbacks | **0 / 7 (0.00%)** on clean controls (`CTRL-001..007`, including freshly fixed `REQ-EXT-117` paths) | Worker run: **0 / 78 (0.00%)**; Independent verifier rerun: **1 / 78 (1.28%)** transient wall-clock flake on `device-registry-service` (all 286 mutant counts & 28 blind spots 100% deterministic) |
| **Typing & Boundary Audit** | Read-only static scan | 0 TS `any`, 0 edits to `ext-iot-service` or `research/*`, 100% deterministic rerun | 0 TS `any`, 0 edits to `ext-iot-service` or `research/*`, 286/286 mutants & 28/28 blind spots deterministic |

**Bottom Line:** Static `BehaviorIR + WorldDB` and Dynamic `Zero-Adapter Twin` are **strongly complementary**, not redundant. Static analysis excels at sub-second whole-repo sweeps over **untested DB/protocol error paths** (uncertain-commit reconciliation, key-alias canonicalization, callback-promise linting) at the cost of a 31% FP rate on counterfactual state-rollback rules (`cfFindings`). Dynamic Auto-Proxy + Auto-Chaos + Mutation testing delivers **~0% FP** and catches **runtime/data/logic/security/teardown bugs and mock-only test blind spots** that static IR cannot see, at the cost of higher runtime latency and requiring executable entry points or unit specs.

---

## 2. Three-Bucket Cross-Check Matrix (All Verified Findings)

### Bucket 1: BOTH CAUGHT (Intersection -- Highest-Confidence Pre-Release Blockers)

These defects or risk hotspots were flagged independently by BOTH static `BehaviorIR + WorldDB` AND blind dynamic verification (exact overlap or co-located root cause in the same production component/method):

| # | Component & File:Line | Static Finding (`prerelease_audit.json`) | Blind Dynamic Finding (`Z2` / `Z1`) | Live Verification Verdict (`baseline-rev`) |
|---|---|---|---|---|
| **B1** | `RevocationListRepository` (`src/repos/revocation-list.repo.ts:L74-99,L161-215`) | `cfFinding`: `initializeCache()` wipes `cache`, `cacheBySerial`, `cacheByFingerprint` to empty `new Map()` before `prisma.revocationList.findMany()` throws (fail-open on refresh failure). | **Z2 `DYN-001` [CRITICAL]**: When `REVOCATION_CACHE_ENABLED=true`, constructor creates empty `Map`s ("lazy load instead"), and read methods return directly from empty `Map`s without ever calling `initializeCache()` (`isRevoked=false`, `dbQueries=0`!). **Z1**: `revocation-list-repository.spec.ts` reaches only `3/24 (12.5%)` branches. | **CONFIRMED CRITICAL BLOCKER.** Both layers independently flagged fail-open revocation cache bugs in the same class, and Z1 explained why unit tests missed them. |
| **B2** | `ChallengeService.validateResponse` (`src/services/challenge.service.ts:L80-136`) | `ioWorldFinding`: `uncertain-commit-no-reconcile` at `challengeRepository.save` (never reconciles durable state on ACK drop). | **Z2 `DYN-013` [MEDIUM]**: Dynamically proved via `inputMutations` + `boundaryCalls` that transient DB error in `validateResponse()` mutates caller's `challenge` in-place (`issued -> failed`) and triggers a second failing `save()` in `catch`. **Z1**: `challenge.service.ts:132` (`error instanceof Error`) survived Jest tests (`boundaryCalls`). | **CONFIRMED REAL BUG.** Directly overlapping fault-path flaw in `validateResponse()`. |
| **B3** | `MQTTAdapter` & `PKIService` MQTT callback promises (`mqtt.adapter.ts`, `pki.service.ts`) | 4 `auditFindings`: `MQTTAdapter.publish`, `MQTTAdapter.subscribe` (`callback-ack-ignored`), `PKIService.sendRevocationList`, `PKIService.broadcastRevocationList`. | **Z2 `CTRL-003..005`** verified all 4 `REQ-EXT-117` fixes in `baseline-rev` now settle cleanly (0 FP), while **Z2 `DYN-002..004`** caught the 3 remaining unguarded MQTT callback promises (`MQTTAdapter.unsubscribe`, `MQTTAdapter.disconnect`, `PKIService.stop/drainAndStop`). | **PARTIALLY FIXED / 3 REMAINING HANGS.** Static triggered `REQ-EXT-117` on 4 sites; dynamic verified those 4 fixes AND caught 3 missed sibling sites. |
| **B4** | `ProvisioningService` session persistence & recovery (`src/services/provisioning.service.ts:L282,L366,L469`) | 2 `ioWorldFindings`: `uncertain-commit-no-reconcile` in `initiateProvisioning` (`sessionRepository.save`) and `initiateProvisioningWithChallenge` (`saveEnrollmentWithChallenge`). | **Z1**: Escaped branch mutants in `initiateProvisioning` (L282 `broker` audit) and `commitChallengeTransition` (L469 `!written` uncertain-commit recovery guard -- tests fail to assert the reconciliation call path!). | **CONFIRMED GAP.** Static caught missing reconciliation on `initiateProvisioning*`; Z1 proved tests under-assert the existing reconciliation guard in `commitChallengeTransition`. |
| **B5** | `DeviceRuntimeRepository` (`src/repos/device-runtime.repo.ts:L113-122,L414-436`) | 2 `ioWorldFindings`: `key-alias-lookup-miss` in `findBySerialNumber` (no canonical normalization) and `uncertain-commit-no-reconcile` in `safeUpsert`. | **Z1 (Systemic Mock-Only Blind Spot)**: `device-runtime-repository.spec.ts` runs 31 unit tests importing **ONLY** `MockDeviceRuntimeRepository` (**0% execution** of real `device-runtime.repo.ts`!). | **CONFIRMED GAP + EXPLANATION.** Static flagged the real SQL/lookup defects; Z1 uncovered why the unit suite provides zero protection. |

---

### Bucket 2: STATIC ONLY (`BehaviorIR + WorldDB`)

#### 2A. Verified True Positives Caught ONLY by Static Analysis (5 distinct defects)
These are real architectural/DB-boundary defects that dynamic testing did not independently trigger (either because unit tests are mock-only or because simulating post-commit SQL ACK drops requires dedicated DB-fault harnesses):

| # | File & Method | Static Kind | Source Verification | Why Dynamic Missed It |
|---|---|---|---|---|
| **S1** | `src/repos/cert.repo.ts:L126-132` `CertificateRepository.findByFingerprint` | `key-alias-lookup-miss` | Verified: queries `prisma.certificate.findUnique({ where: { fingerprint } })` raw without stripping colons or normalizing hex case (`AA:BB:CC` vs `aabbcc`). | Existing tests pass identical literal strings; Z2 did not probe fingerprint aliasing. |
| **S2** | `src/repos/device-runtime.repo.ts:L113-122` `DeviceRuntimeRepository.findBySerialNumber` | `key-alias-lookup-miss` | Verified: queries raw `deviceSerialNumber` without canonical `.trimEnd().toUpperCase()` (inconsistent with `PKIService.deviceQueueKey()`). | Unit spec (`device-runtime-repository.spec.ts`) tests only a mock class (0% production execution). |
| **S3** | `src/repos/device-runtime.repo.ts:L414-436` `DeviceRuntimeRepository.safeUpsert` | `uncertain-commit-no-reconcile` | Verified: catches only Prisma `P2002`/`P2025`; network drop after SQL commit propagates error without re-reading persisted row. | Requires ACK-drop-after-commit WorldDB fault model; unit spec is mock-only. |
| **S4** | `src/services/provisioning.service.ts:L226-256` `ProvisioningService.initiateProvisioningWithChallenge` | `uncertain-commit-no-reconcile` | Verified: `saveEnrollmentWithChallenge` runs a single SQL batch and retries deadlock/conflict, but does not reconcile on post-commit ACK drop (unlike `commitChallengeTransition` in `issueChallenge`). | Unit spec mocks `sessionRepository` without post-commit ACK-drop injection. |
| **S5** | `src/services/provisioning.service.ts:L366-380` `ProvisioningService.initiateProvisioning` | `uncertain-commit-no-reconcile` | Verified: `sessionRepository.save()` does not re-read/reconcile on post-commit ACK loss. | Same as S4. |

*(Note: The 4 `auditFindings` in `mqtt.adapter.ts` and `pki.service.ts` were also genuine Static True Positives prior to commit `baseline-rev` and are now fixed in live HEAD.)*

#### 2B. Verified Static False Positives (5 / 16 = 31.25% overall; 5 / 6 `cfFindings`)
Manual source inspection confirmed **5 of the 6 `cfFindings`** in `prerelease_audit.json` are static false positives caused by classifying infallible in-memory calls or intentional shutdown flags as fallible I/O boundaries requiring state rollback:

| # | File & Method | Static `cfFinding` | Why It Is a False Positive (Verified in Source) |
|---|---|---|---|
| **FP-S1** | `health-server.ts:L75-79` `HealthServer.stop` | `premature-state-commit-on-failure` (`isShuttingDown` before `server.close`) | Setting `this.isShuttingDown = true` before `server.close()` is intentional graceful shutdown so Kubernetes `/health` immediately flips to 503 while draining. |
| **FP-S2** | `src/repos/provisioning-session.repo.ts:L135-143` `resetDisconnected` | `premature-state-commit-on-failure` (`disconnectBatch` before `disconnectBatch.ids.add`) | `Set.prototype.add()` is an infallible in-memory JS operation, not an I/O boundary. |
| **FP-S3** | `src/services/pki.service.ts:L164-295` `PKIService.start` | `silent-success-on-boundary-error` (`stopping, startedAt` on `mqttClient.on`) | `EventEmitter.on()` is synchronous listener registration, not a fallible network boundary. |
| **FP-S4** | `src/services/pki.service.ts:L346-353` `PKIService.interruptEnrollment` | `premature-state-commit-on-failure` (`linkLost`, etc. before `request.abort`) | `AbortController.abort()` is intentional cancellation during link-loss teardown; resetting connection state is the intended effect. |
| **FP-S5** | `src/services/pki.service.ts:L1394-1413` `PKIService.drainAndStop` | `premature-state-commit-on-failure` (`subscribedClient`, `expiryTimer` before `Promise.allSettled`) | `Promise.allSettled()` never rejects, and clearing state before draining is intentional shutdown. *(Ironically, Z2 `DYN-004` found a real hanging promise 5 lines below at `client.end(...)` that static analysis missed!)* |

---

### Bucket 3: DYNAMIC ONLY (`Zero-Adapter Auto-Proxy + Auto-Chaos + Mutation Twin`)

Every item below was independently reproduced by `@verifier` and verified directly against live `pki-service` source lines. **None of these were detected by `prerelease_audit.json`.**

#### 3A. Live Runtime Defects & Hanging Promises (`Z2 Auto-Chaos`, 12 strictly dynamic-only findings + 2 co-located in Bucket 1)

| ID | Severity | File & Lines | Verified Defect (Missed by Static Audit) | Why Static Analysis Missed It |
|---|---|---|---|---|
| **DYN-002** | HIGH | `src/infrastructure/adapters/mqtt.adapter.ts:L392-415` | **Hanging promise:** `MQTTAdapter.unsubscribe()` hangs indefinitely on broker close without callback (also missed by `REQ-EXT-117`). | Static rule checked `publish`/`subscribe` callbacks but missed `unsubscribe`. |
| **DYN-003** | HIGH | `src/infrastructure/adapters/mqtt.adapter.ts:L251-285` | **Hanging promise:** `MQTTAdapter.disconnect()` hangs indefinitely if `client.end(true, cb)` callback never fires. | Static rule did not check `client.end()` callback promises. |
| **DYN-004** | HIGH | `src/services/pki.service.ts:L1394-1413` | **Hanging promise:** `PKIService.stop()` (`drainAndStop`) hangs indefinitely if `mqttClient.end()` callback never fires (blocks SIGTERM). | Static flagged `Promise.allSettled` (FP-S5) and missed `client.end()` 5 lines below. |
| **DYN-005** | HIGH | `health-server.ts:L221-225` | **Hanging promise:** `HealthServer.handleRevocation()` awaits only `req.on("end", resolve)` with no `aborted`/`close`/`error` handler or size limit; mid-body client abort hangs forever. | Static `unsettled-callback-promise` only matched MQTT callbacks, not Node HTTP stream `req.on("end")` promises. |
| **DYN-006** | HIGH | `health-server.ts:L91-148` | Hardcodes `const mqttConnected = true` (commenting out `connectionChecker()`), returning 503 `unhealthy` with `checks.mqtt=true`; `isHealthy()` ignores `checkCertificates()` and `checkEnvironment()`, returning HTTP `200 healthy` when both are `false`. | Pure business/telemetry logic bug with no I/O error-handling signature. |
| **DYN-007** | HIGH | `src/services/device-registry.service.ts:L48-75; pki.service.ts:L867-878` | `getDevice()` & `validateDeviceIdentity()` catch all external-device-api 500/DB outages and return `null`/`false`, cascading into false client `404 Device not found` / `403 Auth Failure`. | Cross-service semantic error misclassification (`catch -> return null` -> `404`). |
| **DYN-008** | HIGH | `src/services/device-registry.service.ts:L175-209` | `validateIdentityFields()` guards checks with truthiness (`if (identity.imei && ...)`), so empty strings `""` for `imei`, `cellModuleNumber`, and `tailNumber` bypass validation and return `true`. | Data-value edge case (`""` falsiness) outside static I/O IR scope. |
| **DYN-009** | HIGH | `src/services/pki.service.ts:L1213-1244; certificate-validation.service.ts:L173-180` | `PKIService.handleRevocation()` constructs an incomplete object cast `as any` omitting `certificateSerialNumber`, passing `undefined` as `certificateSerial` into `revocationListRepository.addRevocation()`. | Masked by `as any` cast; surfaced immediately via dynamic `boundaryCalls` arg inspection. |
| **DYN-010** | HIGH | `src/infrastructure/adapters/mqtt.adapter.ts:L405-409,L511-524` | `unsubscribe("lru/pki")` wipes unrelated active handler `"lru/pki/DEV-1/request"` via `key.includes(topic)` (`handlerCount: 2 -> 0`); `topicMatchesPattern()` leaves `.` unescaped (`v1.0` matches `v1X0`) and `pki/#` fails to match parent `pki`. | String/regex runtime semantics outside static I/O graph. |
| **DYN-011** | HIGH | `src/infrastructure/cache/cache.service.ts:L134-161` | `CacheService.deepClone()` corrupts `Buffer` into a plain object (`Buffer.isBuffer=false`) and wipes `Map`/`Set` entries to `{}`. | Runtime JS serialization/prototype semantics invisible to static I/O analysis. |
| **DYN-012** | MEDIUM | `src/services/pki.service.ts:L1434-1458` | `PKIService.clearSession()` marks DB session `failed` without evicting the stale entry from in-memory `this.sessions` Map. | Cross-layer DB-vs-in-memory state desynchronization. |
| **DYN-014** | MEDIUM | `devices-api.adapter.ts:L100-128,L378; tenant.service.ts:L114-165; mssql-adapter.ts:L60` | 4 auxiliary boundary bugs: (a) cache outage aborts `ExternalDevicesApiAdapter.getDevice()` before API call; (b) `null` rejection crashes `getErrorMessage()` with `TypeError`; (c) `TenantIsolationService.getTenantCA()` re-runs `createTenantCA()` + DB update on every read due to shared-CA `tenantId` mismatch; (d) non-numeric SQL port parses to `NaN`. | Runtime fault/data/loop semantics outside static rules. |

#### 3B. Systemic Test-Suite Blind Spots (`Z1 Zero-Adapter Mutation + 5-Channel Observer`)
- **4 Mock-Only Unit Specs (137 unit tests executing 0% of production code!):**
  - `infrastructure/devices-api-adapter.spec.ts` (35 tests -> 0 imports of `devices-api.adapter.ts`)
  - `repos/device-runtime-repository.spec.ts` (31 tests -> 0 imports of `device-runtime.repo.ts`)
  - `repos/tenant-repository.spec.ts` (34 tests -> 0 imports of `tenant.repo.ts`)
  - `repos/audit-log-repository.spec.ts` (37 tests -> `0/5` branches hit in `audit-log.repo.ts`)
  - Plus severely under-tested `repos/revocation-list-repository.spec.ts` (`3/24 = 12.5%` branches hit in `revocation-list.repo.ts`, directly explaining why `DYN-001` slipped through CI!).
- **28 Escaped Mechanical AST Branch Mutants** (across 286 tested mutants in 20 targets; original Jest score `77.97%` [223/286] vs Zero-Adapter Twin `87.76%` [251/286]; **`44.44%` all-survivor reduction**; channels: `exportReturns=19`, `postStates=12`, `boundaryCalls=10`, `inputMutations=1`). Highest-risk pre-release blind spots:
  - `src/infrastructure/adapters/openssl-crypto.adapter.ts:L344-348` (`formatSubject`: 5 X.509 DN fields corrupt to `ST=undefined`, `L=undefined`, `O=undefined`, `OU=undefined` or drop `/C=US`, passing all 24 tests; caught by `exportReturns`).
  - `src/services/certificate-validation.service.ts:L91` (`checkRevocationStatus` revocation-by-ID short-circuit; caught by `boundaryCalls`).
  - `src/services/ca.service.ts:L437` (`getCACertificatePem` unsupported role guard; caught by `boundaryCalls`).
  - `src/services/pki.service.ts:L296,L300,L416` (`start` subscribe/suback readiness tracking & `handleMessage` retained/online link-status guard; caught by `postStates` + `exportReturns`).
  - `src/repos/cert.repo.ts:L488` (`mapToCertificate` `revokedAt` mapping both `false` & `true`), `src/repos/device.repo.ts:L54,L121,L142` (in-flight `pendingRequest` dedup, `invalidateCache`, `refreshCache`), `src/repos/provisioning-session.repo.ts:L136,L150` (`disconnectBatch`, `retireLogons`), `src/common/pki-fsm.ts:L184,L325`, `src/infrastructure/cache/cache.service.ts:L33`, `src/infrastructure/adapters/mssql-adapter.ts:L63`.

---

## 3. Honest Negatives, Friction, and Architectural Recommendations

1. **Static `cfFindings` precision gap (5/6 = 83% FP):** `BehaviorIR` currently treats in-memory mutations/registrations (`Set.add`, `EventEmitter.on`, `AbortController.abort`, `Promise.allSettled`) as fallible I/O boundaries and flags intentional graceful-shutdown flags (`isShuttingDown`) as uncommitted rollbacks. Adding an infallible-builtin allowlist and teardown-method awareness will cut static FPs from `31.3%` to near `0%`.
2. **Static `unsettled-callback-promise` coverage gap:** Static caught `publish`/`subscribe` but missed `unsubscribe`, `client.end()`, and Node `IncomingMessage` stream `req.on("end")` promises (`DYN-002..005`). Generalizing the static rule to any `new Promise(...)` resolved only inside a callback/event listener without timeout/abort/close listeners will catch all 4 statically in <250 ms.
3. **Dynamic Z1 runtime & clock-volatility friction:** Running 286 isolated worker mutants took `2m27s` (vs `237 ms` static and `921 ms` Z2 Auto-Chaos). Moreover, while `exp-z1-mutations` got `0/78` FP via 2-run `VolatilityMask` (25 ms sleep), independent re-execution by `@verifier` hit **`1/78 (1.28%)`** transient FP on `device-registry-service` (all 286 mutant counts and 28 blind spots remained 100% deterministic). Replacing wall-clock 2-run masking with deterministic virtual clock injection (`fixedNowMs`, as proven in Cycle 4 Z2) eliminates this flake completely.
4. **Dynamic Z2 entry-point setup cost:** Unlike static scanning (which sweeps all 36 files automatically with zero setup), `exp_c5_z2_dynamic_audit.ts` required wiring service constructors and chaos triggers for each targeted component. Combining static `BehaviorIR` hotspot discovery (237 ms) to auto-target dynamic Auto-Chaos + bounded timeout probes (921 ms) gives the best of both worlds: whole-repo recall, sub-second verification, and ~0% FP.
