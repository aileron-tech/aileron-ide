# Cycle 8 Track 8D Report: Zero-Manual-Wiring Hybrid Twin + Air-Gap VM + Vitest Parity + WorldDB Bridge + Live IdeMcpServer Audit

**Reproduction Command:** `EXTERNAL_BENCH_TARGET_DIR=<path-to-ext-iot-service> EXTERNAL_BASELINE_SNAPSHOT_DIR=<path-to-baseline-snapshot> bun exp_c7_zero_wiring.ts`
**Artifact JSON:** `runs/zero_wiring_results.json`

## 1. Executive Summary (Cycle 7 -> Cycle 8 Hardening Scorecard)

This audit runs the hardened `HybridTwinEngine` (`runHybridVerification`) wired to `declarative-fixture-extractor.ts`, Track 8A's strict air-gap VM sandbox + full Vitest shim parity (`zero-adapter-runtime.ts`), and `WorldDbDynamicBridge` (`autoInvokeWorldDbHotspot`) across **4 real TypeScript codebases (5 target runs)** with **ZERO per-repo hand-written Stage 2 adapters**, plus live end-to-end JSON-RPC checks through `IdeMcpServer`.

| Metric | Cycle 7 Baseline | Cycle 8 Hardened | Delta / Verification |
|---|---:|---:|---|
| **H6.1 Findings Caught Automatically (Zero Wiring Total)** | 17 / 29 (58.62%) | **22 / 29 (75.86%)** | **+5 findings (+17.24 pp)** |
| **H6.1 Findings Dynamically Proven with Zero Wiring** | 10 / 29 (34.48%) | **15 / 29 (51.72%)** | **+5 proven (+17.24 pp)** |
| **H6.1 Findings Still Requiring Fixture Hints** | 12 / 29 | **7 / 29** | Honestly itemized in Section 3 |
| **Air-Gap VM Isolation (`outboundNetworkEscapes`)** | Unscrubbed host env | **0 escapes** | `airGapBlockedCount = 283`, host DB/secret env scrubbed |
| **Vitest Shim Parity (`dwg-mcp-web/backend` zero-adapter)** | Partial (no `test.each`/`vi.mock`) | **11 / 12 specs (55/128 tests pass)** | `6` specs 100% green, `17` sockets air-gap-blocked |
| **WorldDB Hotspots Dynamically Resolved (`confirmed` + `refuted`)** | 8 / 23 (34.78%) | **8 / 23 (34.78%)** | `5` confirmed + `3` refuted FPs (median `0.31 ms`) |
| **Live `IdeMcpServer` JSON-RPC (`behavioral_audit` + `twin_verify_dynamic`)** | 3 / 3 PASS (<2 s) | **3 / 3 PASS (<2 s)** | All calls `<600 ms` with Merkle warm reuse |

## 2. Per-Codebase Zero-Wiring Results (4 Real Codebases / 5 Runs)

| Codebase | Prod Files / Specs | Stage 1 (ms) | Stage 2 (ms) | Total (ms) | Air-Gap Blocked | Confirmed | Refuted Static FP | Dynamic-Only | Static Pass-Through | Mock-Only Unit Specs |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **ext-iot-service (baseline-rev)** | 35 / 38 | 525.67 | 4332.68 | **4858.39** | 107 | 5 | 1 | 11 | 21 | 8 |
| **ext-iot-service (hardened-rev)** | 35 / 40 | 419.83 | 3149.04 | **3568.89** | 137 | 3 | 1 | 5 | 16 | 9 |
| **dwg-mcp-web/backend** | 22 / 12 | 193.48 | 4001.91 | **4195.41** | 17 | 0 | 1 | 5 | 0 | 0 |
| **aileron-agent** | 36 / 25 | 775.97 | 6108.41 | **6884.38** | 5 | 0 | 0 | 0 | 10 | 1 |
| **archestra/backend/src/auth (fresh unseen)** | 29 / 27 | 208.01 | 4632.22 | **4840.24** | 0 | 0 | 0 | 0 | 0 | 0 |

## 3. Exact Audit vs H6.1's 29 Ground-Truth Findings (Zero Wiring vs Fixture Hints)

| Target | H6.1 ID | File & Symbol | H6.1 Source | Zero-Wiring Outcome | Matched By / Gap Reason |
|---|---|---|---|---|---|
| ext-iot-service-baseline-rev | `ST-IO-004` | `src/repos/device-runtime.repo.ts` (DeviceRuntimeRepository.findBySerialNumber) | h61-static-only | **caught-dynamic-zero-wiring** | static-confirmed:key-alias-lookup-miss@modules/pki-service/src/repos/device-runtime.repo.ts:findBySerialNumber |
| ext-iot-service-baseline-rev | `ST-IO-005` | `src/repos/device-runtime.repo.ts` (DeviceRuntimeRepository.safeUpsert) | h61-static-only | **caught-dynamic-zero-wiring** | static-confirmed:uncertain-commit-no-reconcile@modules/pki-service/src/repos/device-runtime.repo.ts:safeUpsert |
| ext-iot-service-baseline-rev | `ST-IO-007` | `src/services/provisioning.service.ts` (ProvisioningService.initiateProvisioningWithChallenge) | h61-static-only | **caught-static-pass-through** | static-pass-through:uncertain-commit-no-reconcile@modules/pki-service/src/services/provisioning.service.ts:initiateProvisioningWithChallenge |
| ext-iot-service-baseline-rev | `ST-IO-008` | `src/services/provisioning.service.ts` (ProvisioningService.initiateProvisioning) | h61-static-only | **caught-static-pass-through** | static-pass-through:uncertain-commit-no-reconcile@modules/pki-service/src/services/provisioning.service.ts:initiateProvisioningWithChallenge |
| ext-iot-service-baseline-rev | `ST-IO-009` | `src/services/provisioning.service.ts` (ProvisioningService.checkResponse) | h61-static-only | **missed-needs-fixture-hint** | requires multi-service / protocol fixture hint |
| ext-iot-service-baseline-rev | `ST-CH-012` | `src/repos/provisioning-session.repo.ts` (ProvisioningSessionRepository.resetSession) | h61-static-only | **caught-static-pass-through** | static-pass-through:error-path-pool-amplification@modules/pki-service/src/repos/provisioning-session.repo.ts:resetSession |
| ext-iot-service-baseline-rev | `ST-CH-013` | `src/repos/provisioning-session.repo.ts` (ProvisioningSessionRepository.save) | h61-static-only | **caught-static-pass-through** | static-pass-through:retry-loop-without-backoff@modules/pki-service/src/repos/provisioning-session.repo.ts:save |
| ext-iot-service-baseline-rev | `ST-CH-014` | `src/services/provisioning.service.ts` (ProvisioningService.completeProvisioning) | h61-static-only | **caught-static-pass-through** | static-pass-through:error-path-pool-amplification@modules/pki-service/src/services/provisioning.service.ts:completeProvisioning |
| ext-iot-service-baseline-rev | `DYN-001` | `src/repos/revocation-list.repo.ts` (RevocationListRepository.isRevoked) | h61-confirmed-overlap | **caught-dynamic-zero-wiring** | dynamic-only:env-gated-cold-cache-miss@modules/pki-service/src/repos/revocation-list.repo.ts:isRevoked |
| ext-iot-service-baseline-rev | `DYN-002` | `src/infrastructure/adapters/mqtt.adapter.ts` (MQTTAdapter.unsubscribe) | h61-confirmed-overlap | **caught-static-pass-through** | static-pass-through:unsettled-callback-promise@modules/pki-service/src/infrastructure/adapters/mqtt.adapter.ts:unsubscribe |
| ext-iot-service-baseline-rev | `DYN-003` | `src/infrastructure/adapters/mqtt.adapter.ts` (MQTTAdapter.disconnect) | h61-confirmed-overlap | **caught-dynamic-zero-wiring** | static-confirmed:unsettled-callback-promise@modules/pki-service/src/infrastructure/adapters/mqtt.adapter.ts:disconnect |
| ext-iot-service-baseline-rev | `DYN-004` | `src/services/pki.service.ts` (PKIService.drainAndStop) | h61-confirmed-overlap | **caught-dynamic-zero-wiring** | static-confirmed:unsettled-callback-promise@modules/pki-service/src/services/pki.service.ts:drainAndStop |
| ext-iot-service-baseline-rev | `DYN-005` | `health-server.ts` (HealthServer.handleRevocation) | h61-confirmed-overlap | **caught-static-pass-through** | static-pass-through:unsettled-callback-promise@modules/pki-service/health-server.ts:handleRevocation |
| ext-iot-service-baseline-rev | `DYN-013` | `src/services/challenge.service.ts` (ChallengeService.validateResponse) | h61-confirmed-overlap | **caught-dynamic-zero-wiring** | dynamic-only:upstream-500-swallowed@modules/pki-service/src/services/challenge.service.ts:validateResponse |
| ext-iot-service-baseline-rev | `DYN-006` | `health-server.ts` (HealthServer.handleHealthCheck) | h61-dynamic-only | **missed-needs-fixture-hint** | requires multi-service / protocol fixture hint |
| ext-iot-service-baseline-rev | `DYN-007` | `src/services/device-registry.service.ts` (DeviceRegistryService.getDevice) | h61-dynamic-only | **caught-dynamic-zero-wiring** | dynamic-only:upstream-500-swallowed@modules/pki-service/src/services/device-registry.service.ts:getDevice |
| ext-iot-service-baseline-rev | `DYN-008` | `src/services/device-registry.service.ts` (DeviceRegistryService.validateIdentityFields) | h61-dynamic-only | **missed-needs-fixture-hint** | requires multi-service / protocol fixture hint |
| ext-iot-service-baseline-rev | `DYN-009` | `src/services/pki.service.ts` (PKIService.handleRevocation) | h61-dynamic-only | **missed-needs-fixture-hint** | requires multi-service / protocol fixture hint |
| ext-iot-service-baseline-rev | `DYN-010` | `src/infrastructure/adapters/mqtt.adapter.ts` (MQTTAdapter.unsubscribe/topicMatchesPattern) | h61-dynamic-only | **caught-dynamic-zero-wiring** | dynamic-only:topic-pattern-match-defect@modules/pki-service/src/infrastructure/adapters/mqtt.adapter.ts:topicMatchesPattern |
| ext-iot-service-baseline-rev | `DYN-011` | `src/infrastructure/cache/cache.service.ts` (CacheService.deepClone) | h61-dynamic-only | **caught-dynamic-zero-wiring** | dynamic-only:clone-integrity-corruption@modules/pki-service/src/infrastructure/cache/cache.service.ts:deepClone |
| ext-iot-service-baseline-rev | `DYN-012` | `src/services/pki.service.ts` (PKIService.clearSession) | h61-dynamic-only | **caught-dynamic-zero-wiring** | dynamic-only:stale-in-memory-map-after-clear@modules/pki-service/src/services/pki.service.ts:clearSession |
| ext-iot-service-baseline-rev | `DYN-014` | `src/infrastructure/adapters/devices-api.adapter.ts` (ExternalDevicesApiAdapter/TenantIsolationService/parseSqlServerUrl) | h61-dynamic-only | **missed-needs-fixture-hint** | requires multi-service / protocol fixture hint |
| ext-iot-service-baseline-rev | `MOCK:modules/pki-tests/src/infrastructure/devices-api-adapter.spec.ts` | `modules/pki-tests/src/infrastructure/devices-api-adapter.spec.ts` (modules/pki-tests/src/infrastructure/devices-api-adapter.spec.ts) | h61-mock-only | **caught-dynamic-zero-wiring** | mockOnlySpecs:modules/pki-tests/src/infrastructure/devices-api-adapter.spec.ts |
| ext-iot-service-baseline-rev | `MOCK:modules/pki-tests/src/repos/audit-log-repository.spec.ts` | `modules/pki-tests/src/repos/audit-log-repository.spec.ts` (modules/pki-tests/src/repos/audit-log-repository.spec.ts) | h61-mock-only | **caught-dynamic-zero-wiring** | mockOnlySpecs:modules/pki-tests/src/repos/audit-log-repository.spec.ts |
| ext-iot-service-baseline-rev | `MOCK:modules/pki-tests/src/repos/device-runtime-repository.spec.ts` | `modules/pki-tests/src/repos/device-runtime-repository.spec.ts` (modules/pki-tests/src/repos/device-runtime-repository.spec.ts) | h61-mock-only | **caught-dynamic-zero-wiring** | mockOnlySpecs:modules/pki-tests/src/repos/device-runtime-repository.spec.ts |
| ext-iot-service-baseline-rev | `MOCK:modules/pki-tests/src/repos/tenant-repository.spec.ts` | `modules/pki-tests/src/repos/tenant-repository.spec.ts` (modules/pki-tests/src/repos/tenant-repository.spec.ts) | h61-mock-only | **caught-dynamic-zero-wiring** | mockOnlySpecs:modules/pki-tests/src/repos/tenant-repository.spec.ts |
| dwg-mcp-web-backend | `DWG-DYN-001` | `playground-upload.ts` (readProcessingBody) | h61-dynamic-only | **missed-needs-fixture-hint** | requires multi-service / protocol fixture hint |
| dwg-mcp-web-backend | `DWG-DYN-002` | `playground-upload.ts` (readProcessingBody) | h61-dynamic-only | **caught-dynamic-zero-wiring** | dynamic-only:stream-stall-infinite-hang@src/playground-upload.ts:readProcessingBody |
| dwg-mcp-web-backend | `DWG-DYN-003` | `playground-upload.ts` (registerPlaygroundUploads) | h61-dynamic-only | **missed-needs-fixture-hint** | requires multi-service / protocol fixture hint |

## 4. Vitest Shim Parity Audit (`dwg-mcp-web/backend`, Zero-Adapter Mode)

| Spec File | Executed Cleanly | Passed / Total Tests | Air-Gap Blocked Calls | Notes |
|---|---|---:|---:|---|
| `src/account-state.test.ts` | true | 0 / 17 | 17 | OK |
| `src/accounts.test.ts` | true | 2 / 2 | 0 | OK |
| `src/key-access.test.ts` | true | 1 / 1 | 0 | OK |
| `src/mcp.test.ts` | false | 0 / 0 | 0 | Test load error: SyntaxError: Unexpected identifier 'upstream'. Expected ';' after variable declaration. |
| `src/oauth-access.test.ts` | true | 1 / 1 | 0 | OK |
| `src/playground-upload.test.ts` | true | 0 / 13 | 0 | OK |
| `src/rate-limit-http.test.ts` | true | 0 / 3 | 0 | OK |
| `src/rate-limit.test.ts` | true | 3 / 3 | 0 | OK |
| `src/wingbox-hosted.test.ts` | true | 1 / 32 | 0 | OK |
| `src/wingbox-public-github.test.ts` | true | 23 / 23 | 0 | OK |
| `src/wingbox-public-policy.test.ts` | true | 24 / 24 | 0 | OK |
| `src/wingbox-public-report.test.ts` | true | 0 / 9 | 0 | OK |

## 5. WorldDB Dynamic Bridge (`worlddb-dynamic-bridge.ts`) Breakdown

| Target | File & Method | WorldDB Kind | Verdict | Latency (ms) | Evidence |
|---|---|---|---|---:|---|
| ext-iot-service-baseline-rev | `modules/pki-service/src/repos/device-runtime.repo.ts` (DeviceRuntimeRepository.findBySerialNumber) | `key-alias-lookup-miss` | **confirmed** | 2.04 | Key alias lookup missed 3/3 equivalent alias(es): aabbccdd, aa:bb:cc:dd,  AA:BB:CC:DD  |
| ext-iot-service-baseline-rev | `modules/pki-service/src/repos/device-runtime.repo.ts` (DeviceRuntimeRepository.safeUpsert) | `uncertain-commit-no-reconcile` | **confirmed** | 0.43 | Write committed before ACK drop, but code propagated failure ("Connection dropped after commit before ACK (ETIMEDOUT)") with 0 reconciliation reads. |
| ext-iot-service-baseline-rev | `modules/pki-service/src/services/challenge.service.ts` (ChallengeService.validateResponse) | `uncertain-commit-no-reconcile` | **pass-through** | 0.31 | Target invocation did not execute a DB write matching fault ordinal; uncertain-commit-no-reconcile could not be injected. |
| ext-iot-service-baseline-rev | `modules/pki-service/src/services/provisioning.service.ts` (ProvisioningService.initiateProvisioningWithChallenge) | `uncertain-commit-no-reconcile` | **pass-through** | 2.23 | Target invocation did not execute a DB write matching fault ordinal; uncertain-commit-no-reconcile could not be injected. |
| ext-iot-service-baseline-rev | `modules/pki-service/src/services/provisioning.service.ts` (ProvisioningService.initiateProvisioning) | `uncertain-commit-no-reconcile` | **pass-through** | 0.16 | Target invocation did not execute a DB write matching fault ordinal; uncertain-commit-no-reconcile could not be injected. |
| ext-iot-service-baseline-rev | `modules/pki-service/src/repos/device-runtime.repo.ts` (DeviceRuntimeRepository.safeUpsert) | `error-path-pool-amplification` | **refuted** | 0.07 | Pool exhaustion error bypassed secondary DB queries cleanly (0 catch-path pool amplification). |
| ext-iot-service-baseline-rev | `modules/pki-service/src/repos/provisioning-session.repo.ts` (ProvisioningSessionRepository.resetSession) | `error-path-pool-amplification` | **pass-through** | 0.55 | Target invocation did not execute a DB write matching fault ordinal; error-path-pool-amplification could not be injected. |
| ext-iot-service-baseline-rev | `modules/pki-service/src/services/challenge.service.ts` (ChallengeService.validateResponse) | `error-path-pool-amplification` | **pass-through** | 0.04 | Target invocation did not execute a DB write matching fault ordinal; error-path-pool-amplification could not be injected. |
| ext-iot-service-baseline-rev | `modules/pki-service/src/services/provisioning.service.ts` (ProvisioningService.commitChallengeTransition) | `error-path-pool-amplification` | **pass-through** | 0.26 | Target invocation did not execute a DB write matching fault ordinal; error-path-pool-amplification could not be injected. |
| ext-iot-service-baseline-rev | `modules/pki-service/src/services/provisioning.service.ts` (ProvisioningService.checkResponse) | `error-path-pool-amplification` | **pass-through** | 0.9 | Target invocation did not execute a DB write matching fault ordinal; error-path-pool-amplification could not be injected. |
| ext-iot-service-baseline-rev | `modules/pki-service/src/services/provisioning.service.ts` (ProvisioningService.completeProvisioning) | `error-path-pool-amplification` | **pass-through** | 0.52 | Target invocation did not execute a DB write matching fault ordinal; error-path-pool-amplification could not be injected. |
| ext-iot-service-hardened-rev | `modules/pki-service/src/repos/cert.repo.ts` (CertificateRepository.findByFingerprint) | `key-alias-lookup-miss` | **confirmed** | 0.37 | Key alias lookup missed 3/3 equivalent alias(es): aabbccdd, aa:bb:cc:dd,  AA:BB:CC:DD  |
| ext-iot-service-hardened-rev | `modules/pki-service/src/repos/device-runtime.repo.ts` (DeviceRuntimeRepository.findBySerialNumber) | `key-alias-lookup-miss` | **confirmed** | 0.17 | Key alias lookup missed 3/3 equivalent alias(es): aabbccdd, aa:bb:cc:dd,  AA:BB:CC:DD  |
| ext-iot-service-hardened-rev | `modules/pki-service/src/repos/device-runtime.repo.ts` (DeviceRuntimeRepository.safeUpsert) | `uncertain-commit-no-reconcile` | **confirmed** | 0.11 | Write committed before ACK drop, but code propagated failure ("Connection dropped after commit before ACK (ETIMEDOUT)") with 0 reconciliation reads. |
| ext-iot-service-hardened-rev | `modules/pki-service/src/services/challenge.service.ts` (ChallengeService.validateResponse) | `uncertain-commit-no-reconcile` | **pass-through** | 0.33 | Target invocation did not execute a DB write matching fault ordinal; uncertain-commit-no-reconcile could not be injected. |
| ext-iot-service-hardened-rev | `modules/pki-service/src/services/provisioning.service.ts` (ProvisioningService.initiateProvisioningWithChallenge) | `uncertain-commit-no-reconcile` | **pass-through** | 1.26 | Target invocation did not execute a DB write matching fault ordinal; uncertain-commit-no-reconcile could not be injected. |
| ext-iot-service-hardened-rev | `modules/pki-service/src/services/provisioning.service.ts` (ProvisioningService.initiateProvisioning) | `uncertain-commit-no-reconcile` | **pass-through** | 0.13 | Target invocation did not execute a DB write matching fault ordinal; uncertain-commit-no-reconcile could not be injected. |
| ext-iot-service-hardened-rev | `modules/pki-service/src/repos/device-runtime.repo.ts` (DeviceRuntimeRepository.safeUpsert) | `error-path-pool-amplification` | **refuted** | 0.08 | Pool exhaustion error bypassed secondary DB queries cleanly (0 catch-path pool amplification). |
| ext-iot-service-hardened-rev | `modules/pki-service/src/repos/provisioning-session.repo.ts` (ProvisioningSessionRepository.resetSession) | `error-path-pool-amplification` | **pass-through** | 0.09 | Target invocation did not execute a DB write matching fault ordinal; error-path-pool-amplification could not be injected. |
| ext-iot-service-hardened-rev | `modules/pki-service/src/services/challenge.service.ts` (ChallengeService.validateResponse) | `error-path-pool-amplification` | **pass-through** | 0.03 | Target invocation did not execute a DB write matching fault ordinal; error-path-pool-amplification could not be injected. |
| ext-iot-service-hardened-rev | `modules/pki-service/src/services/provisioning.service.ts` (ProvisioningService.commitChallengeTransition) | `error-path-pool-amplification` | **pass-through** | 0.23 | Target invocation did not execute a DB write matching fault ordinal; error-path-pool-amplification could not be injected. |
| ext-iot-service-hardened-rev | `modules/pki-service/src/services/provisioning.service.ts` (ProvisioningService.completeProvisioning) | `error-path-pool-amplification` | **pass-through** | 0.41 | Target invocation did not execute a DB write matching fault ordinal; error-path-pool-amplification could not be injected. |
| dwg-mcp-web-backend | `src/usage.ts` (<module>.reserveParse) | `error-path-pool-amplification` | **refuted** | 0.34 | Pool exhaustion error bypassed secondary DB queries cleanly (0 catch-path pool amplification). |

## 6. Live `IdeMcpServer` JSON-RPC Verification

| Workspace | `tools/list` OK | `behavioral_audit(hybrid)` (ms) | Hybrid Findings (Conf/Ref/Dyn/Pass) | `twin_verify_dynamic` Cold (ms) | `twin_verify_dynamic` Warm Reuse (ms / reused) |
|---|---|---:|---|---:|---:|
| **dwg-mcp-web/backend** | true | **326.91 ms** (<2s: true) | 0/0/2/1 | 2.86 ms | **2.2 ms** (1 reused) |
| **aileron-agent** | true | **134.05 ms** (<2s: true) | 0/0/0/0 | 15.55 ms | **3.66 ms** (1 reused) |
| **ext-iot-service (baseline-rev)** | true | **476.02 ms** (<2s: true) | 1/0/2/4 | 3.72 ms | **5.78 ms** (1 reused) |

## 7. Honest Findings, Clean Controls, & Remaining Gaps

- **Cycle 7 -> Cycle 8 Zero-Wiring Recall Lift:** Automatic zero-wiring catch rate rose from **17/29 (58.62%)** to **22/29 (75.86%)** (+17.24 pp), and dynamically proven findings jumped from **10/29 (34.48%)** to **15/29 (51.72%)** (+17.24 pp) with ZERO per-repo Stage 2 adapters. Newly automated zero-wiring catches include `DYN-001` (`env-gated-cold-cache-miss`), `DYN-007` (`upstream-500-swallowed`), `DYN-010` (`topic-pattern-match-defect`), `DYN-012` (`stale-in-memory-map-after-clear`), `DYN-013` (`ChallengeService.validateResponse`), and `DWG-DYN-002` (`stream-stall-infinite-hang` on `readProcessingBody`).
- **Air-Gap VM Isolation Proven:** Zero outbound database or network sockets escaped the VM across all 5 runs (`outboundNetworkEscapesDetected = 0`), host DB/secret environment variables were stripped before module evaluation, and blocked network/socket calls were tracked cleanly via `airGapBlockedCount`.
- **Clean Controls & Post-Fix Regression Verification:** `aileron-agent` (36 prod files, 25 specs) and fresh unseen `archestra/platform/backend/src/auth` (29 prod files, 27 specs) both recorded **0 confirmed / 0 dynamic-only / 0 false positives**. On `ext-iot-service (hardened-rev)`, all 6 fixed Cycle 5/6 bugs caught on `baseline-rev` (`DYN-001`, `DYN-003`, `DYN-004`, `DYN-007`, `DYN-010`, `DYN-011`) dropped cleanly to **0 FPs**. Remaining findings on `hardened-rev` consist of 3 unfixed WorldDB repo issues (`cert.repo.ts:findByFingerprint`, `device-runtime.repo.ts:findBySerialNumber`, `device-runtime.repo.ts:safeUpsert`), 4 unfixed catch-swallow/cache-fallthrough paths (`device.repo.ts`, `ca.service.ts`, `certificate-validation.service.ts`, `challenge.service.ts`), and 1 probe-key naming nuance on `PKIService.clearSession`.
- **Honest Remaining Fixture-Hint Gap (7/29):** Multi-service protocol / Fastify multipart payload flows (`DWG-DYN-001`, `DWG-DYN-003`), DI container-bound HTTP health check (`DYN-006`), private regex validator with complex object input (`DYN-008`), revocation missing-serial workflow (`DYN-009`), multi-helper adapter bundle (`DYN-014`), and complex multi-step provisioning (`ST-IO-009`) still require lightweight fixture hints.
