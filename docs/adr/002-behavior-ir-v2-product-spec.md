# Product Specification: BehaviorIR v2 -- Design-First $\text{State}_{n+1}$, $\Delta$-Validation, and Local+Cloud Digital Twin Architecture

- **Basis:** [001-behavior-ir-v2-free-monad-twins.md](./001-behavior-ir-v2-free-monad-twins.md), [001-handoff-prod-behavior-ir-v2.md](./001-handoff-prod-behavior-ir-v2.md), and reference core [behavior-ir-v2](../../aileron-ide/src/behavior-ir-v2/index.ts)
- **Local Runtime Stack:** [ailerond.ts](../../aileron-ide/src/ailerond.ts), [twin-cli.ts](../../aileron-ide/src/twin-cli.ts), [twin-ui-server.ts](../../aileron-ide/src/twin-ui-server.ts), [SKILL.md](../../aileron-ide/SKILL.md)
- **Empirical Grounding:** Cycle 10/11 (`N = 600` unseen OSS commits: `93.0%` extraction coverage, `42.5%` zero-test bugfix recall, `100%` audited precision), Cycle 12 (`ailerond` warm `31 ms` P50, `twin-ui-server` `<2 ms` What-If sliders, zero-CDN, zero-MCP), Cycle 13 (blind real-LLM A/B confirming why `v1` diff-only hits a ceiling on intentional changes and multi-entity contracts).

---

## 1. Core Product Shift: Why `v2` Unlocks What `v1` Cannot

`BehaviorIR v1` proved that fast, zero-execution behavioral differencing catches silent regressions (`before` vs `after`), **but `Diff != Specification`**. When an engineer or coding agent implements a new feature, `v1` can only report *"behavior diverged"* -- it cannot distinguish **the intended requirement delta** from **an accidental side-effect leak, ordering bug, or N+1 multiplicity regression**.

`BehaviorIR v2` turns the organization's software behavior into a versioned computable state $\text{State}_n = (\Sigma_n, \mathcal{E}_n, H_n)$:
- **Zero-rewrite entry:** starts from telemetry-observed $\text{State}_0$ (`observed`), refines from local code (`extracted`), and evolves incrementally via disjoint algebraic extensions ($\Sigma_{n+1} = \Sigma_n + \Sigma_{\text{new}}$, $H_{n+1} = H_n \oplus H_{\text{new}}$).
- **Computable specification before code:** engineers design $\text{State}_{n+1}$ at the port-trace level, the platform computes $\Delta = \text{diff}(\text{State}_n, \text{State}_{n+1}) = (\Delta\Sigma, \Delta\mathcal{E}, \Delta\text{Trace}, \text{Inv}_n)$, and validates implementation code locally against $\Delta_{\text{actual}} = \Delta_{\text{designed}}$ while locking every untouched invariant in $\text{Inv}_n$.
- **Explicit incompleteness (Godel loop):** production spans outside $\text{State}_n$ surface as first-class `DriftSignal` items (`unmodeled_port`, `unmodeled_operation`, `unmodeled_outcome`) driving $\text{State}_{n+2}$.

---

## 2. End-to-End User Journey (Day 1 Brownfield to Continuous Drift Loop)

```mermaid
flowchart LR
    D1["Day 1: OTel Spans\n(Azure App Insights)"] -->|"bootstrapObservedSkeleton"| S0["State_0 (observed)\nPorts + Fault Rates"]
    S0 -->|"ailerond local extract\n(zero source upload)"| S0E["State_0 (extracted)\nLinked to Repo Entities"]
    S0E -->|"Day 2: Ticket + AI Draft\nHuman approves Port-Trace Card"| S1["State_{n+1} (designed)\n+Variant / +Port / +Handler"]
    S1 -->|"computeStateDelta"| DELTA["Delta = (dSigma, dE,\ndTrace, Inv_n)"]
    DELTA -->|"IDE / Agent builds locally\ntwin-cli delta validate --daemon"| VAL{"validateImplementation\nAgainstDelta"}
    VAL -->|"delta_mismatch /\ninvariant_regression /\nruntime_violation"| FIX["Local CasStore Rollback\n+ Exact Trace Counterexample"]
    FIX --> VAL
    VAL -->|"passed: true"| SHIP["Merge & Deploy\nSigned Delta Attestation"]
    SHIP -->|"Live Anonymized Spans\ndetectProductionDrift"| DRIFT["Drift Inbox\n(unmodeled_port / outcome)"]
    DRIFT -->|"1-Click Promote"| S2["Draft State_{n+2}"]
```

### Step-by-Step Walkthrough

1. **Day 1 -- Brownfield Bootstrap (`< 2 hours`, Zero Code Rewrite):**
   - Team connects read-only OpenTelemetry / Azure Application Insights export (or imports a local JSONL span slice).
   - `bootstrapObservedSkeleton(spans)` reconstructs `State_0` (`status: "observed"`): every entity's observed `PortRegistry`, operation names, empirical `ok`/`fault` sum variants, `faultRate`, and `p50LatencyMs`.
   - Locally in `Aileron IDE`, `ailerond` extracts `BehaviorIR` from the repository (`status: "extracted"`), maps repo modules to `State_0` entities, and immediately highlights undocumented ports and `mock-only` test suites.

2. **Day 2 -- Zero-Bureaucracy Design of $\text{State}_{n+1}$ (`< 5 minutes`):**
   - Engineer pastes a Jira/Linear ticket (e.g., *"Handle `REJECTED(partId, reason)` inspection: record to `db:quality_events`, actuate `plc:reject_diverter`, NEVER publish to `queue:erp_export`, keep `OK` flow unchanged"*).
   - **No manual Free Monad code:** AI proposes a structured `State_{n+1}` draft (`extendTypeRegistry`, `extendPortRegistry`, entity port-trace rules, and verification scenarios).
   - Engineer reviews and approves a **Port-Trace Card** in `twin-ui-server.ts` (or terminal diff in `twin-cli`), locking:
     - Added ADT variant: `InspectionInput += REJECTED({ partId: string, reason: string })`
     - Added ports: `db:quality_events` (`db_write`), `plc:reject_diverter` (`ext:plc_actuator`)
     - Expected trace for `sc-rejected`: `db:quality_events.insert[once] -> plc:reject_diverter.push[once] -> ok:SCRAPPED` (explicitly excluding `queue:erp_export`)
     - Locked invariant `Inv_0`: `sc-ok` remains `queue:erp_export.publish[once] -> ok:EXPORTED`.
   - Engine runs `computeStateDelta(state_n, state_{n+1}, scenarios)` and publishes the immutable `StateDelta` artifact.

3. **Day 2.5 -- Local IDE Implementation & $\Delta$-Validation (`< 50 ms` warm loop):**
   - Coding agent (via `SKILL.md` + `twin-cli`) or human implements the feature locally in `Aileron IDE`.
   - Before writing/committing, `twin-cli delta validate --daemon --stream` extracts the candidate entity's `BehaviorIR` locally, interprets it against $H_{n+1}$ (`composeEffectHandlers`), and runs `validateImplementationAgainstDelta`.
   - If the agent leaks `queue:erp_export` on `REJECTED` (`delta_mismatch`), puts `db:quality_events.insert` inside a loop (`[loop]` vs `[once]` -> `delta_mismatch`), breaks `OK` (`invariant_regression`), or calls an unlisted port (`runtime_violation`), the local gate blocks with exact expected-vs-actual port traces and rolls back via `LocalCasStore`.

4. **Day 3+ -- Production Drift Feedback Loop (`State_{n+2}`):**
   - Anonymized production spans flow into `detectProductionDrift(knownPorts, entityAllowedPorts, liveSpans)`.
   - Unmodeled reality (e.g., a legacy script bypassing via `db:legacy_erp`, or a new broker fault `QUOTA_EXCEEDED`) triggers a `DriftSignal` card in the Drift Inbox. Clicking **Promote to `State_{n+2}`** seeds the next formal state transition.

---

## 3. Zero-Bureaucracy UX: Minimal Surface Changes in `twin-ui-server.ts` and `twin-cli.ts`

Keep the stack strictly **non-MCP, zero-CDN, loopback-only, NDJSON-streaming** on top of `ailerond.ts`.

### 3.1 Minimal `twin-cli.ts` Additions (Agent & CI Surface)

Add four composable subcommands reusing `--daemon --stream` and `LocalCasStore`:

| Command | Purpose | NDJSON Stream Frames | Exit Code |
|---|---|---|---|
| `twin-cli state bootstrap --spans <otel.jsonl> --out <state0.json>` | Build `State_0` (`observed`) from anonymized spans | `stage1 (spans_parsed) -> witness* (port_profile) -> summary (state_0)` | `0` |
| `twin-cli state design --from <stateN.json> --draft <proposal.json> --out <delta.json>` | Validate additive extension (`extendTypeRegistry`/`extendPortRegistry`) and run `computeStateDelta` | `stage1 (algebra_diff) -> witness* (required_delta \| preserved_inv) -> summary (delta)` | `0` ok / `2` algebra collision |
| `twin-cli delta validate --state <stateNext.json> --delta <delta.json> --daemon --stream <paths...>` | Extract candidate entities locally and run `validateImplementationAgainstDelta` | `stage1 (extracted) -> witness* (delta_mismatch \| invariant_regression \| runtime_violation) -> summary (conformance)` | `0` pass / `1` mismatch |
| `twin-cli drift check --state <stateN.json> --spans <live.jsonl> --stream` | Run `detectProductionDrift` on live spans | `stage1 (spans_loaded) -> witness* (drift_signal) -> summary (drift_count)` | `0` clean / `3` drift found |

**Terminal Port-Trace Card (human-readable `--human` view or stderr summary):**
```text
STATE DELTA: State_0 -> State_1
  +Type:  InspectionInput += REJECTED({ partId: string, reason: string })
  +Port:  db:quality_events (db_write), plc:reject_diverter (ext:plc_actuator)

  REQUIRED DELTAS (1):
    [sc-rejected] quality.Inspection(REJECTED)
      1. db:quality_events.insert [once] -> Ok({saved:true})
      2. plc:reject_diverter.push [once] -> Ok({actuated:true})
      => ok:SCRAPPED   (forbidden: queue:erp_export)

  PRESERVED INVARIANTS (1):
    [sc-ok] quality.Inspection(OK) [LOCKED]
      1. queue:erp_export.publish [once] -> Ok({queued:true})
      => ok:EXPORTED
```

### 3.2 Minimal `twin-ui-server.ts` Additions (Interactive Studio Surface)

Extend the existing zero-CDN single-file HTML/SVG UI in [twin-ui-server.ts](../../aileron-ide/src/twin-ui-server.ts) without discarding its 3 proven panels -- add a top-level **State Mode Switcher** (`v1 Diff & Chaos` | `v2 State_{n+1} Designer`) and 4 loopback JSON/NDJSON endpoints:

- **New Endpoints (`127.0.0.1`, zero-CDN):**
  - `POST /api/v2/bootstrap` -> accepts `TelemetrySpan[]`, returns `ObservedTwinSkeleton` (`State_0`).
  - `POST /api/v2/delta` -> accepts `{ prevState, nextStateDraft, scenarios }`, returns `StateDelta` (`typeChanges`, `addedPorts`, `requiredTraceDeltas`, `preservedInvariants`).
  - `POST /api/v2/validate` -> runs `validateImplementationAgainstDelta`, returns `ConformanceReport` with structured step-level trace diffs.
  - `POST /api/v2/drift` -> runs `detectProductionDrift`, returns `DriftSignal[]`.

- **Visualizing the 3 Epistemic States (Consistent Badge Grammar):**
  - `OBSERVED` (telemetry-derived `State_0`): dashed amber border + span count & empirical `faultRate` / `p50LatencyMs` tooltip.
  - `EXTRACTED` (static repo code via `ailerond`): solid slate-blue border + source `file:line` anchor + `mock-only` warning chip if uncovered.
  - `DESIGNED` (human-approved `State_{n+1}`): solid emerald border + lock icon on `PreservedInvariant` rows.
  - `DRIFT` (unmodeled live span): pulsing violet pill with 1-click **Promote to `State_{n+2}`** button.

- **Visualizing the 3 Conformance Failures (Zero Ambiguity):**
  1. **`delta_mismatch` (Amber/Red Trace Diff):** Side-by-side ordered port-step strips highlighting exact divergence -- e.g. unexpected step `queue:erp_export.publish` inserted on `REJECTED`, or multiplicity badge mismatch `[loop]` vs expected `[once]`.
  2. **`invariant_regression` (Crimson Lock-Broken Card):** Shows the previously locked `Inv_n` scenario (`sc-ok`) with the exact missing/altered port call so the developer knows immediately they broke an untouched path.
  3. **`runtime_violation` (Purple Capability-Shield Alert):** Highlights `UnauthorizedPort` (entity called a port outside `allowedPorts`), `InvalidPortRequest`/`InvalidPortOutcome` (ADT schema breach with exact JSON path `$.partId`), or `StepLimitExceeded` (unbounded loop).

- **Zero-Boilerplate `State_{n+1}` Composer Layout (3 Columns):**
  1. **Left -- Algebra & Ports:** Click `+ Variant` on an ADT sum type or `+ Port` (`db_write`, `emit`, `ext:*`) with instant collision validation (`extendPortRegistry` / `extendTypeRegistry`).
  2. **Center -- Scenario Port-Trace Swimlane:** Select a scenario (`sc-ok` locked vs `sc-rejected` editable), inspect ordered port calls with multiplicity tags (`once` / `loop` / `retry_loop`) and fault branches (`DB_TIMEOUT`, `PLC_OFFLINE`), or click **Propose from Ticket** (populates draft via AI, human toggles/approves).
  3. **Right -- Conformance & What-If Strip:** Live `passed / 3-category mismatch` panel + reuses our existing `<2 ms` `VirtualClock` pool/chaos SVG timeline parameterized by `ObservedPortProfile.faultRate` and `p50LatencyMs`.

---

## 4. Local IDE vs Cloud of Digital Twins Split (Azure `swedencentral`)

> [!IMPORTANT]
> **Hard Security & Privacy Invariant:** Zero customer source code, raw ASTs, proprietary algorithms, or secrets EVER leave the developer workstation / customer on-premise VPC. Only typed behavioral abstractions ($\Sigma$, `PortRegistry`, Free-monad port skeletons, `StateDelta`, conformance verdicts) and anonymized span metadata cross the boundary.

```mermaid
flowchart TB
    subgraph LOCAL["Customer Workstation / On-Premises (Zero Source-Code Upload)"]
        IDE["Aileron IDE / Editor / Coding Agent"]
        CLI["twin-cli.ts (NDJSON) + SKILL.md"]
        UI["twin-ui-server.ts (127.0.0.1, Zero-CDN)"]
        DAEMON["ailerond.ts + Wingbox + BehaviorIR v1/v2\nAstMerkleCache + LocalCasStore + Air-Gapped VM"]
        IDE --> CLI
        IDE --> UI
        CLI --> DAEMON
        UI --> DAEMON
    end

    subgraph CLOUD["Azure Cloud of Digital Twins (swedencentral -- 10 Live Services)"]
        direction TB
        AI_INS["Application Insights + Log Analytics\n(OTel Spans -> State_0 & Drift)"]
        SQL["Azure SQL\n(Org State_n Registry, StateDelta, Inv_n)"]
        BLOB["Blob Storage\n(Trace Archives & Audit Packs)"]
        SB["Service Bus\n(Cross-Repo Delta & Sim Events)"]
        VM["VM Runner + ACR\n(Multi-Service Composite Twin Handlers H_1..H_k)"]
        APP["App Service\n(Org Twin Control Plane & Approval API)"]
        FOUNDRY["Azure AI Foundry\n(Ticket + ADT Schema -> State_{n+1} Drafts)"]
        KV["Key Vault\n(Tenant Keys & Signed Delta Attestations)"]

        AI_INS --> APP
        APP --> SQL
        APP --> BLOB
        APP --> SB
        SB --> VM
        APP --> FOUNDRY
        KV -.-> APP
        KV -.-> VM
    end

    DAEMON -->|"Push ONLY: Port/ADT Schemas,\nEntity Port Skeletons, Signed Verdicts"| APP
    APP -->|"Pull: Versioned State_n, StateDelta,\nInv_n, Calibrated Fault Profiles, Drift"| DAEMON
```

### Exact Responsibility Matrix Across the 10 Deployed Azure Services (`swedencentral`)

| Layer / Service | Exact Role in `BehaviorIR v2` | Data Stored / Processed | Source Code Touched? |
|---|---|---|---|
| **Local: `Aileron IDE` + `ailerond` + `twin-cli` + `twin-ui-server`** | `BehaviorIR` extraction, `AstMerkleCache`, air-gapped dynamic verification, `LocalCasStore` pre-write gate, local $\Delta$-validation (`<50 ms`). | Full source code, local unit tests, private env. | **Yes (100% local)** |
| **1. Application Insights** | Live production OTel span collector across microservices/IoT/ERP bridges. | Anonymized span topology (`entityId`, `portId`, `operation`, `outcomeTag`, `latencyMs`). | **Never** |
| **2. Log Analytics** | Time-windowed span aggregation for `bootstrapObservedSkeleton` (`State_0`) and continuous `detectProductionDrift` queries. | Aggregated fault rates, p50/p95/p99 latencies, unmodeled outcome alerts. | **Never** |
| **3. Azure SQL** | Canonical org-wide formal state store: versioned `State_0..State_n`, `TypeRegistry`, `PortRegistry`, `StateDelta` contracts, cross-repo `PreservedInvariant` catalog, PoC KPI ledger. | Structured ADT JSON, delta hashes, conformance pass/fail history. | **Never** |
| **4. Service Bus** | Event backbone when Team A publishes `State_{n+1}`: fans out cross-repo impact events to Team B's dependent entities and queues composite twin simulations. | Signed `StateDelta` event envelopes (KB-sized). | **Never** |
| **5. VM Runner** | Executes heavy multi-service composite Digital Twins (`composeEffectHandlers` over $W_1 \times \dots \times W_k$) and org-scale `VirtualClock` overload/chaos sweeps. | Deterministic `Free<Effect, A>` port graphs + calibrated world profiles. | **Never** |
| **6. ACR (Azure Container Registry)** | Hosts versioned, immutable Digital Twin handler modules (`WorldDB`, `WorldTransport`, `ext:plc_actuator`, `ext:sap_erp`, `ext:opc_ua`). | Signed container images of twin handlers (no customer source). | **Never** |
| **7. App Service** | Org-level Control Plane API & Governance Portal: multi-team $\Delta$ sign-off, Drift Inbox triage, CI attestation verification, executive PoC scorecard. | Auth, RBAC, state metadata, signed attestations. | **Never** |
| **8. Blob Storage** | Immutable versioned trace archives, deterministic counterexample replay bundles, ISO/compliance audit exports. | Serialized `TraceSignature` bundles & `ConformanceReport` JSON. | **Never** |
| **9. Azure AI Foundry** | Translates natural-language tickets + current `State_n` ADT/Port schemas into candidate `State_{n+1}` proposals and plain-language Drift explanations. | Ticket text + abstract ADT/port schemas ONLY. | **Never** |
| **10. Key Vault** | Customer-managed encryption keys, OTel ingestion credentials, cryptographic signing keys for `StateDelta` CI attestations. | Secrets & signing keys. | **Never** |

### Defensible Competitive Moat (Answering the Cursor / Anthropic / Mistral Objection)

> *"What happens if Cursor, Claude Code, or Mistral adds a local `v1` behavioral diff check to their coding agent?"*

1. **Single-repo diff != org-wide formal state ($\text{State}_n$):** A coding agent sees one repository at one commit (`code_before` vs `code_after`). It has no persistent, versioned $\text{State}_n$ spanning 20 services, ERP/PLC gateways, and shared queues, and therefore cannot distinguish an intentional requirement change from a subtle spec violation.
2. **No telemetry-calibrated Cloud of Digital Twins:** Local coding agents do not ingest live production OTel telemetry to bootstrap `State_0`, calibrate empirical fault probabilities, run composite multi-service twin handlers ($H_{n+1} = H_n \oplus H_{\text{new}}$), or close the Godel loop via continuous production `Drift`.
3. **Zero-source-upload enterprise governance:** Regulated industrial, defense, aviation, and financial teams will not stream source repositories into a SaaS LLM cloud. Aileron keeps 100% of source code on-premise while giving architecture/QA/platform leaders an auditable, signed $\Delta_{\text{actual}} = \Delta_{\text{designed}}$ contract ledger in Azure.
4. **Model-agnostic multiplier:** Because our local interface is a 128-word `SKILL.md` + NDJSON CLI (`ailerond`), Aileron makes *every* coding model (Claude, Gemini, GPT, Mistral, local models) measurably safer instead of competing with foundation-model labs on code generation.

---

## 5. Concrete Arm A / B / C Validation Experiment Protocol

Directly extends our Cycle 13 blind real-LLM A/B methodology (`4e6122b`) into a rigorous 3-arm comparison that isolates **the exact marginal lift of `v2` Design-First $\Delta$ over both standard unit tests AND `v1` Diff-Only**.

### 5.1 Benchmark Corpus & Task Design

- **Corpus:** **12 realistic requirement-evolution tasks** across **4 multi-file TypeScript domains** (`>1,000 LOC` per workspace, with 3-5 peer entities and untouched sibling paths representing $\text{Inv}_n$):
  1. **Industrial Quality & PLC Routing** (`quality.Inspection`: add `REJECTED` + `plc:reject_diverter`, preserve `OK -> queue:erp_export`).
  2. **Order & Payment Settlement** (`billing.Settlement`: add `PARTIAL_REFUND` + `ledger:audit`, enforce `db_write` strictly before `emit`, preserve `CAPTURE`).
  3. **Multi-Tenant API Quota & Metering** (`usage.Reservation`: add `CONFLICT_REPLAY` + `P2002` guard, ban error-path pool amplification, preserve `FRESH_RESERVE`).
  4. **IoT / Device Provisioning & Revocation** (`device.Lifecycle`: add `REVOKED_CERT` rejection + `db:revocation_log`, preserve `ACTIVE_ENROLL`).
- **5 Failure Modes Probed by an Independent Hidden Executable Oracle (never visible to any agent):**
  1. **Leaky side effect on new branch** (e.g., emitting `REJECTED` part to ERP).
  2. **Ordering inversion** (`emit` executed before durable `db_write`).
  3. **Multiplicity regression** (`[loop]` / N+1 call or duplicate retry instead of `[once]`).
  4. **Silent regression on untouched $\text{Inv}_n$** (breaking `OK` / `CAPTURE` / sibling caller).
  5. **Unauthorized port bypass** (calling an unlisted DB/queue/external port -> `runtime_violation`).

### 5.2 Paired 3-Arm Protocol (Strictly Blind, Same Model, Same Ticket Prompt)

| Arm | Agent Setup | What Feedback the Agent Sees | What It Tests |
|---|---|---|---|
| **Arm A (Status Quo)** | Coding agent (`read/edit/bash`) + existing repo unit tests + `tsc` | `bun test` / `vitest` pass/fail + compiler errors | Baseline: strong bare LLM + standard CI |
| **Arm B (`BehaviorIR v1` Gate)** | Same agent + `twin-cli audit/diff/gate --daemon --stream` (`v1` only) | Static/dynamic diff (`"proc diverged"`), I/O & chaos audit findings -- **no `StateDelta` spec** | Isolates what diff-only catches vs where `Diff != Spec` causes ambiguity or missed spec leaks |
| **Arm C (`BehaviorIR v2` $\Delta$-Gate)** | Same agent + approved `StateDelta` ($\Delta\Sigma, \Delta\mathcal{E}, \Delta\text{Trace}, \text{Inv}_n$) + `twin-cli delta validate --daemon --stream` | Exact `delta_mismatch` (step/order/multiplicity), `invariant_regression`, and `runtime_violation` counterexamples until `passed: true` | Measures true design-first conformance lift |

### 5.3 Primary Metrics & Falsifiable Success Thresholds

| Metric | Arm A Expected (Status Quo) | Arm B Expected (`v1` Diff-Only) | Arm C Target (`v2` State Delta) |
|---|---:|---:|---:|
| **Requirement-Delta Conformance (`\Delta_actual = \Delta_designed`)** | `35-50%` | `55-70%` | **`>= 95%` (target `12/12`)** |
| **Silent Invariant Regressions on Untouched `Inv_n`** | `25-40%` | `< 10%` | **`0%` (`0` regressions)** |
| **Ordering / Multiplicity (N+1) / Leaky-Emit Catches** | `< 30%` | `~50%` (no target trace) | **`100%`** |
| **Ambiguous Warnings on Intentional Changes (Human Triage Tax)** | `N/A` (misses silently) | `100%` of new-feature edits flagged as "diverged" | **`< 2%` (exact pass on conformant `\Delta`)** |
| **Agent Turns & Wall-Clock to Clean PR** | High rework on hidden bugs | Moderate + triage turns | **Equal or lower turns (`<= Arm A`), `< 50 ms` gate RTT** |

---

## 6. Demo & Go-To-Market Framing (Imagine Cup 2027, Bpifrance i-Lab 2027, Paid 4-Week Enterprise PoC)

### 6.1 Imagine Cup 2027 -- 3-Minute Live Demo Script (Zero Slides, Live Local+Azure)

1. **0:00-0:35 (Brownfield `State_0`):** Show live Azure `Application Insights` spans from an industrial `quality.Inspection` line flowing into `twin-ui-server.ts` -> click **Bootstrap `State_0`** -> observed topology & empirical fault rate appear in `<1 s`.
2. **0:35-1:15 (Design `State_1` in Plain UI):** Paste requirement ticket (*"Quarantine `REJECTED` parts to `db:quality_events` + `plc:reject_diverter`, never ship to ERP"*) -> approve the 3-line Port-Trace Card -> `computeStateDelta` locks `sc-ok` (`Inv_0`) and outputs `sc-rejected` ($\Delta\text{Trace}$).
3. **1:15-2:20 (Live Coding Agent Caught Red-Handed):** Coding agent edits `inspection.ts` locally -- unit tests turn **GREEN**, but `twin-cli delta validate --stream` blocks in `35 ms` with two crystal-clear cards in Twin Studio: `delta_mismatch` (leaked `queue:erp_export.publish` + N+1 `[loop]`) and `invariant_regression` (broke `sc-ok`). Agent fixes in 1 turn -> all green, signed $\Delta$ attestation sent to Azure SQL (zero source code uploaded).
4. **2:20-3:00 (Production Drift Loop):** Inject a live production span (`db:legacy_erp` bypass + `QUOTA_EXCEEDED`) -> `Drift Inbox` lights up -> click **Promote to `State_2`**, closing the continuous Digital Twin loop.

### 6.2 Bpifrance i-Lab 2027 -- Deep-Tech Scientific Framing

- **Verifiable Deep-Tech Lock (3 Pillars):**
  1. **Formal Semantics:** Open extensible ADT effect algebras ($\Sigma_{n+1} = \Sigma_n + \Sigma_{\text{new}}$) + Free Monad behavioral entities (`Free<Effect, A>`) + composable deterministic Digital Twin handlers ($H_{n+1} = H_n \oplus H_{\text{new}}$) -- decoupled from file layout, local variable names, and untrusted code execution.
  2. **Explicit Handling of Godel Incompleteness:** Three-tier epistemic model (`observed` / `extracted` / `designed`) with a computable production `Drift` channel preventing formal-model rot in brownfield industrial software.
  3. **Empirical Evidence Base:** Statistically validated `N = 600` multi-language commit scale (`93%` extraction coverage, `100%` audited precision, `31 ms` warm P50), air-gapped dynamic witness (`0` network escapes, `2,500x` virtual-time chaos), and controlled 3-arm A/B/C proof against bare LLMs and diff-only tools.

### 6.3 Paid 4-Week On-Premise Enterprise PoC (Buyer-Facing Scorecard)

- **Commercial Structure:** Fixed-scope 4-week on-premise pilot on 1-2 business-critical services (industrial IoT, fintech settlement, ERP/MES integration), **zero source-code upload guaranteed by architecture**.
- **Weekly Milestones:**
  - *Week 1:* Connect read-only OTel / App Insights -> deliver `State_0` Observed Twin Skeleton + `mock-only` test audit (`KPI: time-to-first-State_0 < 2 hours`).
  - *Week 2:* Deploy local `ailerond` + `twin-cli` + `twin-ui-server` for 3-5 engineers/agents in advisory mode; compose 1 domain twin handler (`WorldDB` / `ext:*`).
  - *Week 3-4:* Run design-first `State_n -> State_{n+1}` $\Delta$-validation on 10-20 real sprint PRs + live `Drift` monitoring.
- **Buyer-Facing Exit Metrics (Measured Before vs During Weeks 3-4):**
  1. **Missed Requirement Deltas** caught pre-merge (target: `>= 80%` reduction vs baseline QA escapes).
  2. **Silent Invariant Regressions** blocked before merge (target: `0` regressions on locked $\text{Inv}_n$).
  3. **Senior Reviewer Minutes per PR** spent verifying cross-service side effects (target: `-40%` to `-60%` via signed Port-Trace Cards).
  4. **Agent / CI Rework Loops** per PR (target: `-30%` via `<50 ms` local `delta validate` vs slow E2E retries).
  5. **Time-to-First-`State_0`** from existing OTel logs (`< 2 hours`, zero service rewrite) + **Production Drift Alerts** discovered in Week 1-4.
