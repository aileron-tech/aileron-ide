import type {
  ConformanceReport,
  DriftSignal,
  TraceSignature,
  ValidationMismatch,
} from "@/types/api";

export interface ParsedFlowStep {
  readonly raw: string;
  readonly portId: string;
  readonly operation: string;
  readonly multiplicity: string;
  readonly label: string;
  readonly portLabel: string;
}

export type CandidateStepStatus = "match" | "extra" | "loop" | "missing" | "unauthorized";

export interface AnnotatedCandidateStep {
  readonly key: string;
  readonly label: string;
  readonly portId: string;
  readonly multiplicity: string;
  readonly status: CandidateStepStatus;
  readonly note?: string;
}

export interface HumanVerdict {
  readonly passed: boolean;
  readonly badgeText: "SAFE TO SHIP" | "BLOCKED";
  readonly headline: string;
  readonly explanation: string;
  readonly newBehaviorPassed: boolean;
  readonly invariantIntact: boolean;
}

const PORT_OP_LABELS: Readonly<Record<string, string>> = {
  "db:quality_events.insert": "Save Quality Event",
  "plc:reject_diverter.push": "Trigger Reject Diverter",
  "queue:erp_export.emit": "Emit to ERP Export",
  "db:legacy_erp.write": "Write to Legacy ERP DB",
};

const PORT_FRIENDLY_NAMES: Readonly<Record<string, string>> = {
  "db:quality_events": "Quality Events DB",
  "plc:reject_diverter": "Reject Diverter PLC",
  "queue:erp_export": "ERP Export",
  "db:legacy_erp": "Legacy ERP DB",
};

function toTitleCase(input: string): string {
  return input
    .replaceAll("_", " ")
    .replaceAll("-", " ")
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

export function formatPortFriendlyName(portId: string): string {
  const known = PORT_FRIENDLY_NAMES[portId];
  if (known) return known;
  const parts = portId.split(":");
  const suffix = parts.length > 1 ? (parts[1] ?? portId) : portId;
  return toTitleCase(suffix);
}

export function parseTraceStep(raw: string): ParsedFlowStep {
  // Format: portId.operation[multiplicity](payload)->Ok:TAG
  const m = /^([^.]+)\.([^[\s(]+)\[([^\]]+)\]/.exec(raw);
  if (!m) {
    return {
      raw,
      portId: raw,
      operation: "call",
      multiplicity: "once",
      label: raw,
      portLabel: raw,
    };
  }
  const portId = m[1] ?? raw;
  const operation = m[2] ?? "call";
  const multiplicity = m[3] ?? "once";
  const opKey = `${portId}.${operation}`;
  const label = PORT_OP_LABELS[opKey] ?? `${toTitleCase(operation)} (${formatPortFriendlyName(portId)})`;
  return {
    raw,
    portId,
    operation,
    multiplicity,
    label,
    portLabel: formatPortFriendlyName(portId),
  };
}

export function formatOutcomeLabel(rawOutcome: string): string {
  if (rawOutcome.startsWith("ok:")) {
    const body = rawOutcome.slice(3);
    const stripped = body.replace(/\(\)$/, "");
    return stripped || "OK";
  }
  if (rawOutcome.startsWith("fail:")) {
    return `FAILED (${rawOutcome.slice(5)})`;
  }
  return rawOutcome;
}

function extractUnauthorizedPortFromReason(reason: string): string | null {
  try {
    const parsed = JSON.parse(reason) as {
      readonly error?: { readonly portId?: string; readonly kind?: string };
      readonly portId?: string;
    };
    if (typeof parsed.error?.portId === "string") return parsed.error.portId;
    if (typeof parsed.portId === "string") return parsed.portId;
  } catch {
    // fall back to regex extraction
  }
  const m = /"portId"\s*:\s*"([^"]+)"/.exec(reason);
  return m?.[1] ?? null;
}

export function buildHumanVerdict(conformance: ConformanceReport): HumanVerdict {
  const hasDeltaFailure = conformance.mismatches.some(
    (m) => m.category === "delta_mismatch" || m.category === "runtime_violation",
  );
  const hasInvariantFailure = conformance.mismatches.some(
    (m) => m.category === "invariant_regression",
  );

  if (conformance.passed) {
    return {
      passed: true,
      badgeText: "SAFE TO SHIP",
      headline: "All behavioral contracts verified",
      explanation:
        "All new requirements match the approved contract and existing flows are untouched.",
      newBehaviorPassed: true,
      invariantIntact: true,
    };
  }

  const primary = conformance.mismatches[0];
  if (!primary) {
    return {
      passed: false,
      badgeText: "BLOCKED",
      headline: "Behavioral mismatch detected",
      explanation: "Candidate implementation diverges from the approved contract.",
      newBehaviorPassed: !hasDeltaFailure,
      invariantIntact: !hasInvariantFailure,
    };
  }

  if (primary.category === "runtime_violation") {
    const portId = extractUnauthorizedPortFromReason(primary.reason) ?? "unregistered port";
    return {
      passed: false,
      badgeText: "BLOCKED",
      headline: `Unauthorized access to ${portId}`,
      explanation: `Code calls unauthorized port ${portId}, which is blocked by the approved contract.`,
      newBehaviorPassed: false,
      invariantIntact: !hasInvariantFailure,
    };
  }

  if (primary.category === "invariant_regression") {
    const expectedSteps = (primary.expected?.steps ?? []).map(parseTraceStep);
    const actualSteps = (primary.actual?.steps ?? []).map(parseTraceStep);
    const missing = expectedSteps.find(
      (exp) => !actualSteps.some((act) => act.portId === exp.portId && act.operation === exp.operation),
    );
    if (missing) {
      return {
        passed: false,
        badgeText: "BLOCKED",
        headline: "Existing OK shipment flow lost a required call",
        explanation: `Existing OK shipment flow lost its ${missing.portLabel} call (${missing.portId}).`,
        newBehaviorPassed: !hasDeltaFailure,
        invariantIntact: false,
      };
    }
    return {
      passed: false,
      badgeText: "BLOCKED",
      headline: "Regression on locked existing flow",
      explanation: "A previously working production behavior changed unexpectedly.",
      newBehaviorPassed: !hasDeltaFailure,
      invariantIntact: false,
    };
  }

  // delta_mismatch: inspect expected vs actual trace steps for exact plain-English cause
  const expectedSteps = (primary.expected?.steps ?? []).map(parseTraceStep);
  const actualSteps = (primary.actual?.steps ?? []).map(parseTraceStep);

  const loopStep = actualSteps.find(
    (act, idx) =>
      act.multiplicity !== "once" &&
      (expectedSteps[idx]?.multiplicity === "once" ||
        expectedSteps.some((e) => e.portId === act.portId && e.multiplicity === "once")),
  );
  if (loopStep) {
    return {
      passed: false,
      badgeText: "BLOCKED",
      headline: `N+1 loop detected on ${loopStep.portLabel}`,
      explanation: `${loopStep.label} (${loopStep.portId}) runs inside a loop instead of executing once per part.`,
      newBehaviorPassed: false,
      invariantIntact: !hasInvariantFailure,
    };
  }

  const expectedPortSet = new Set(expectedSteps.map((s) => `${s.portId}.${s.operation}`));
  const extraStep = actualSteps.find((act) => !expectedPortSet.has(`${act.portId}.${act.operation}`));
  if (extraStep) {
    return {
      passed: false,
      badgeText: "BLOCKED",
      headline: `Rejected parts leak into ${extraStep.portLabel}`,
      explanation: `Rejected parts are leaking into ${extraStep.portLabel} (${extraStep.portId}). Existing OK shipments remain intact.`,
      newBehaviorPassed: false,
      invariantIntact: !hasInvariantFailure,
    };
  }

  const missingStep = expectedSteps.find(
    (exp) => !actualSteps.some((act) => act.portId === exp.portId && act.operation === exp.operation),
  );
  if (missingStep) {
    return {
      passed: false,
      badgeText: "BLOCKED",
      headline: `Missing required step: ${missingStep.label}`,
      explanation: `Expected call to ${missingStep.portLabel} (${missingStep.portId}) was never executed.`,
      newBehaviorPassed: false,
      invariantIntact: !hasInvariantFailure,
    };
  }

  return {
    passed: false,
    badgeText: "BLOCKED",
    headline: "Execution sequence diverges from contract",
    explanation:
      "Side-effect ordering or return outcome does not match the approved State_1 specification.",
    newBehaviorPassed: false,
    invariantIntact: !hasInvariantFailure,
  };
}

export function buildCandidateFlowSteps(
  expected: TraceSignature,
  mismatch: ValidationMismatch | undefined,
): {
  readonly steps: readonly AnnotatedCandidateStep[];
  readonly outcome: string;
  readonly outcomeDiverged: boolean;
} {
  const expParsed = expected.steps.map(parseTraceStep);

  // Clean match for this scenario
  if (!mismatch) {
    return {
      steps: expParsed.map((s, idx) => ({
        key: `ok-${idx}-${s.portId}`,
        label: s.label,
        portId: s.portId,
        multiplicity: s.multiplicity,
        status: "match",
      })),
      outcome: formatOutcomeLabel(expected.outcome),
      outcomeDiverged: false,
    };
  }

  // Runtime violation (e.g. unauthorized port blocked before completing)
  if (mismatch.category === "runtime_violation") {
    const blockedPort = extractUnauthorizedPortFromReason(mismatch.reason) ?? "unknown_port";
    const blockedStep: AnnotatedCandidateStep = {
      key: `unauth-${blockedPort}`,
      label: `Unauthorized call to ${formatPortFriendlyName(blockedPort)}`,
      portId: blockedPort,
      multiplicity: "blocked",
      status: "unauthorized",
      note: `Port ${blockedPort} is not allowed in this contract`,
    };
    const skippedSteps: AnnotatedCandidateStep[] = expParsed.map((s, idx) => ({
      key: `skip-${idx}-${s.portId}`,
      label: s.label,
      portId: s.portId,
      multiplicity: s.multiplicity,
      status: "missing",
      note: "Never reached after unauthorized port halt",
    }));
    return {
      steps: [blockedStep, ...skippedSteps],
      outcome: "BLOCKED AT RUNTIME",
      outcomeDiverged: true,
    };
  }

  const actualSig = mismatch.actual;
  const actParsed = (actualSig?.steps ?? []).map(parseTraceStep);
  const expByKey = new Map(expParsed.map((s) => [`${s.portId}.${s.operation}`, s]));
  const seenActKeys = new Set<string>();
  const annotated: AnnotatedCandidateStep[] = [];

  for (let i = 0; i < actParsed.length; i++) {
    const act = actParsed[i]!;
    const key = `${act.portId}.${act.operation}`;
    seenActKeys.add(key);
    const exp = expByKey.get(key);

    if (!exp) {
      annotated.push({
        key: `extra-${i}-${act.portId}`,
        label: act.label,
        portId: act.portId,
        multiplicity: act.multiplicity,
        status: "extra",
        note: "Forbidden side effect not permitted by contract",
      });
    } else if (act.multiplicity !== exp.multiplicity) {
      annotated.push({
        key: `loop-${i}-${act.portId}`,
        label: act.label,
        portId: act.portId,
        multiplicity: "loop (N+1)",
        status: "loop",
        note: `Runs inside a loop instead of executing ${exp.multiplicity}`,
      });
    } else {
      annotated.push({
        key: `match-${i}-${act.portId}`,
        label: act.label,
        portId: act.portId,
        multiplicity: act.multiplicity,
        status: "match",
      });
    }
  }

  for (let i = 0; i < expParsed.length; i++) {
    const exp = expParsed[i]!;
    const key = `${exp.portId}.${exp.operation}`;
    if (!seenActKeys.has(key)) {
      annotated.push({
        key: `missing-${i}-${exp.portId}`,
        label: exp.label,
        portId: exp.portId,
        multiplicity: "missing",
        status: "missing",
        note: "Required call was dropped by candidate code",
      });
    }
  }

  const actualOutcome = actualSig ? formatOutcomeLabel(actualSig.outcome) : "UNKNOWN";
  const expectedOutcome = formatOutcomeLabel(expected.outcome);
  return {
    steps: annotated,
    outcome: actualOutcome,
    outcomeDiverged: actualOutcome !== expectedOutcome,
  };
}

export function formatDriftSignalPlain(signal: DriftSignal): {
  readonly title: string;
  readonly detail: string;
  readonly tag: string;
} {
  if (signal.kind === "unmodeled_port" || signal.kind === "unauthorized_port_observed") {
    return {
      title: `Unmodeled port: ${signal.portId}`,
      detail: `Production telemetry observed calls to ${formatPortFriendlyName(signal.portId)} (${signal.portId}), which is outside the current model.`,
      tag: "UNMODELED PORT",
    };
  }
  const faultMatch = /'([^']+)'/.exec(signal.detail) ?? /\b([A-Z][A-Z0-9_]{2,})\b/.exec(signal.detail);
  const faultName = faultMatch?.[1] ?? "UNKNOWN_FAULT";
  return {
    title: `New broker fault: ${faultName}`,
    detail: `Production observed fault outcome ${faultName} on ${signal.portId}, not yet captured in the fault contract.`,
    tag: "NEW FAULT OUTCOME",
  };
}
