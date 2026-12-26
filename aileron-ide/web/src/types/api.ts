export interface HealthApiResponse {
  readonly ok: boolean;
  readonly mode: string;
  readonly zeroCdn: boolean;
  readonly workspaceRoot: string | null;
  readonly daemonAttached: boolean;
  readonly astCacheEntries: number;
  readonly uptimeMs: number;
}

export interface TraceSignature {
  readonly outcome: string;
  readonly steps: readonly string[];
}

export interface ScenarioTraceDelta {
  readonly scenarioId: string;
  readonly entityId: string;
  readonly before?: TraceSignature;
  readonly after: TraceSignature;
}

export interface PreservedInvariant {
  readonly scenarioId: string;
  readonly entityId: string;
  readonly expected: TraceSignature;
}

export interface StateDelta {
  readonly fromVersion: string;
  readonly toVersion: string;
  readonly addedPorts: readonly string[];
  readonly removedPorts: readonly string[];
  readonly requiredTraceDeltas: readonly ScenarioTraceDelta[];
  readonly preservedInvariants: readonly PreservedInvariant[];
}

export interface ValidationMismatch {
  readonly scenarioId: string;
  readonly entityId: string;
  readonly category: "delta_mismatch" | "invariant_regression" | "runtime_violation";
  readonly expected?: TraceSignature;
  readonly actual?: TraceSignature;
  readonly reason: string;
}

export interface ConformanceReport {
  readonly passed: boolean;
  readonly checkedDeltas: number;
  readonly checkedInvariants: number;
  readonly mismatches: readonly ValidationMismatch[];
}

export interface DemoCandidatePreset {
  readonly id: string;
  readonly label: string;
  readonly expectedCategory: "pass" | "delta_mismatch" | "invariant_regression" | "runtime_violation";
  readonly source: string;
}

export type CandidatePresetKey =
  | "clean"
  | "leakyErp"
  | "nPlusOneLoop"
  | "brokenOkInvariant"
  | "unauthorizedPort";

export interface TelemetrySpan {
  readonly traceId: string;
  readonly entityId: string;
  readonly portId: string;
  readonly category: string;
  readonly operation: string;
  readonly requestTag: string;
  readonly outcomeStatus: "ok" | "fault";
  readonly outcomeTag: string;
  readonly latencyMs: number;
}

export interface SerializedFormalState {
  readonly version: string;
  readonly types: Readonly<Record<string, unknown>>;
  readonly ports: Readonly<Record<string, unknown>>;
  readonly entities: Readonly<Record<string, unknown>>;
  readonly handlerRules: readonly unknown[];
}

export interface VerificationScenario {
  readonly id: string;
  readonly entityId: string;
  readonly input: unknown;
}

export interface ImagineCupDemoBundle {
  readonly title: string;
  readonly entityId: string;
  readonly filePath: string;
  readonly state0Spans: readonly TelemetrySpan[];
  readonly state0: SerializedFormalState;
  readonly state1: SerializedFormalState;
  readonly scenarios: readonly VerificationScenario[];
  readonly delta: StateDelta;
  readonly candidates: Readonly<Record<CandidatePresetKey, DemoCandidatePreset>>;
  readonly driftSpans: readonly TelemetrySpan[];
}

export interface V2DemoApiResponse {
  readonly ok: true;
  readonly demo: ImagineCupDemoBundle;
  readonly portTraceCard: string;
  readonly elapsedMs: number;
}

export interface V2ValidateApiResponse {
  readonly ok: true;
  readonly conformance: ConformanceReport;
  readonly portTraceCard: string;
  readonly elapsedMs: number;
}

export interface DriftSignal {
  readonly kind: "unmodeled_port" | "unmodeled_outcome" | "unauthorized_port_observed";
  readonly entityId: string;
  readonly portId: string;
  readonly detail: string;
}

export interface V2DriftApiResponse {
  readonly ok: true;
  readonly driftSignals: readonly DriftSignal[];
  readonly driftCount: number;
  readonly promotedState?: SerializedFormalState;
  readonly elapsedMs: number;
}

export type WhatIfWorkerPattern =
  | "tight_retry_storm"
  | "connection_leak"
  | "reentrant_deadlock"
  | "resilient_backoff";

export interface WhatIfTimelinePoint {
  readonly tMs: number;
  readonly activeConnections: number;
  readonly queuedWaiters: number;
  readonly cumulativeAttempts: number;
  readonly cumulativeErrors: number;
}

export interface PoolAnomaly {
  readonly kind: string;
  readonly severity: string;
  readonly detail: string;
}

export interface FaultProbe {
  readonly rank: number;
  readonly mode: string;
  readonly riskScore: number;
  readonly rationale: string;
}

export interface WhatIfApiResponse {
  readonly ok: true;
  readonly workerPattern: WhatIfWorkerPattern;
  readonly schedule: {
    readonly totalCandidatesEvaluated: number;
    readonly probes: readonly FaultProbe[];
  };
  readonly poolReport: {
    readonly passed: boolean;
    readonly retryStormDetected: boolean;
    readonly deadlockDetected: boolean;
    readonly anomalies: readonly PoolAnomaly[];
    readonly metrics: {
      readonly retryAmplificationFactor: number;
      readonly peakQueueDepth: number;
      readonly leakedConnections: number;
      readonly virtualElapsedMs: number;
      readonly speedupVsRealTime: number;
    };
  };
  readonly timeline: readonly WhatIfTimelinePoint[];
  readonly elapsedMs: number;
}

export type WorkspacePortKind = "db" | "http" | "fs" | "mq" | "cache" | "process" | "ext";

export interface WorkspacePresetTask {
  readonly id: string;
  readonly label: string;
  readonly task: string;
  readonly targetFiles?: readonly string[];
}

export interface WorkspacePresetItem {
  readonly id: string;
  readonly label: string;
  readonly rootDir: string;
  readonly description: string;
  readonly sampleTasks: readonly WorkspacePresetTask[];
}

export interface WorkspacePresetsApiResponse {
  readonly ok: true;
  readonly defaultRootDir: string;
  readonly presets: readonly WorkspacePresetItem[];
}

export interface WorkspaceDiscoveredPort {
  readonly portId: string;
  readonly kind: WorkspacePortKind | string;
  readonly category: string;
  readonly source: string;
  readonly receiver: string;
  readonly operations: readonly string[];
  readonly filePath: string;
  readonly line: number;
}

export interface WorkspaceDesignConflict {
  readonly kind: string;
  readonly filePath: string;
  readonly portId: string;
  readonly ruleId?: string;
  readonly resolution: string;
  readonly detail: string;
}

export interface WorkspaceDesignContract {
  readonly schemaVersion?: string;
  readonly deltaId: string;
  readonly task: string;
  readonly baseStateVersion?: number | string;
  readonly targetStateVersion?: number | string;
  readonly createdAt?: string;
  readonly impactedFiles: readonly string[];
  readonly blastRadiusFiles: readonly string[];
  readonly existingPorts?: readonly string[];
  readonly proposedAllowedPorts: readonly string[];
  readonly proposedForbiddenPorts: readonly string[];
  readonly proposedRequiredPorts?: readonly string[];
  readonly forbidSequentialLoopPorts: readonly string[];
  readonly preferParallelPorts?: readonly string[];
  readonly conflicts?: readonly WorkspaceDesignConflict[];
  readonly humanSummary: string;
  readonly compactSexp: string;
}

export interface WorkspaceInspectApiResponse {
  readonly ok: true;
  readonly rootDir: string;
  readonly initialized: boolean;
  readonly persisted: boolean;
  readonly stateVersion: string;
  readonly filesScanned: number;
  readonly portsCount: number;
  readonly portsByKind: Readonly<Record<string, number>>;
  readonly ports: readonly WorkspaceDiscoveredPort[];
  readonly entitiesCount: number;
  readonly channelEdgeCount: number;
  readonly invariantsCount: number;
  readonly sampleFiles: readonly string[];
  readonly activeDelta: WorkspaceDesignContract | null;
  readonly durationMs: number;
}

export interface WorkspaceDesignApiResponse extends WorkspaceDesignContract {
  readonly ok: true;
  readonly rootDir: string;
  readonly persisted: boolean;
  readonly contract: WorkspaceDesignContract;
  readonly durationMs: number;
}

export interface WorkspaceViolationItem {
  readonly kind: string;
  readonly severity: "high" | "medium" | string;
  readonly filePath: string;
  readonly ruleId: string;
  readonly portId: string;
  readonly line?: number;
  readonly detail: string;
}

export interface WorkspaceCheckApiResponse {
  readonly ok: true;
  readonly passed: boolean;
  readonly rootDir: string;
  readonly filePath: string;
  readonly stateVersion: string;
  readonly activeDeltaId?: string | null;
  readonly cacheHit: boolean;
  readonly observedPorts: readonly string[];
  readonly sequentialLoopPorts: readonly string[];
  readonly parallelPorts: readonly string[];
  readonly rulesEvaluated: number;
  readonly violations: readonly WorkspaceViolationItem[];
  readonly durationMs: number;
}
