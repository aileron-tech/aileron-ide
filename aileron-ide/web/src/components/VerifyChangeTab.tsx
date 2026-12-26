import {
  AlertTriangle,
  ArrowRight,
  Ban,
  CheckCircle2,
  ChevronDown,
  Code2,
  Loader2,
  Lock,
  Play,
  Radio,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  XCircle,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import {
  buildCandidateFlowSteps,
  buildHumanVerdict,
  formatDriftSignalPlain,
  formatOutcomeLabel,
  formatPortFriendlyName,
  parseTraceStep,
  type AnnotatedCandidateStep,
} from "@/lib/humanize";
import type {
  CandidatePresetKey,
  ConformanceReport,
  DriftSignal,
  ImagineCupDemoBundle,
  SerializedFormalState,
  StateDelta,
  V2DemoApiResponse,
  V2DriftApiResponse,
  V2ValidateApiResponse,
} from "@/types/api";

interface ScenarioOption {
  readonly key: CandidatePresetKey;
  readonly label: string;
}

const SCENARIO_OPTIONS: readonly ScenarioOption[] = [
  { key: "clean", label: "Clean Implementation" },
  { key: "leakyErp", label: "Extra ERP Export Leak" },
  { key: "nPlusOneLoop", label: "N+1 Database Loop" },
  { key: "brokenOkInvariant", label: "Broken OK Flow" },
  { key: "unauthorizedPort", label: "Unauthorized Legacy DB" },
];

export interface VerifyChangeTabProps {
  readonly onValidationLatency?: (ms: number) => void;
}

function StepRow({
  index,
  step,
}: {
  readonly index: number;
  readonly step: AnnotatedCandidateStep;
}) {
  const tone =
    step.status === "match"
      ? "border-border bg-background"
      : step.status === "loop"
        ? "border-warn bg-warn-surface/60"
        : "border-destructive bg-err-surface/70";

  return (
    <li className={`flex items-start justify-between gap-3 border px-3.5 py-2.5 ${tone}`}>
      <div className="flex items-start gap-2.5">
        <span className="mt-0.5 shrink-0">
          {step.status === "match" && <CheckCircle2 className="h-4 w-4 text-ok" />}
          {step.status === "loop" && <AlertTriangle className="h-4 w-4 text-warn" />}
          {(step.status === "extra" ||
            step.status === "missing" ||
            step.status === "unauthorized") && (
            <XCircle className="h-4 w-4 text-destructive" />
          )}
        </span>
        <div className="flex flex-col gap-0.5">
          <div className="text-sm font-medium text-foreground">
            <span className="mr-1.5 font-mono text-xs text-muted-foreground">{index + 1}.</span>
            {step.label}
          </div>
          <div className="font-mono text-[11px] text-muted-foreground" translate="no">
            {step.portId}
          </div>
          {step.note && (
            <div
              className={`mt-0.5 text-xs font-medium ${
                step.status === "loop" ? "text-warn" : "text-destructive"
              }`}
            >
              {step.note}
            </div>
          )}
        </div>
      </div>

      <Badge
        variant={
          step.status === "match"
            ? "success"
            : step.status === "loop"
              ? "warning"
              : "destructive"
        }
        className="shrink-0"
      >
        {step.status === "extra"
          ? "LEAKED"
          : step.status === "missing"
            ? "MISSING"
            : step.status === "unauthorized"
              ? "BLOCKED"
              : step.multiplicity}
      </Badge>
    </li>
  );
}

export function VerifyChangeTab({ onValidationLatency }: VerifyChangeTabProps) {
  const [demo, setDemo] = useState<ImagineCupDemoBundle | null>(null);
  const [activeState, setActiveState] = useState<SerializedFormalState | null>(null);
  const [activeDelta, setActiveDelta] = useState<StateDelta | null>(null);
  const [selectedPreset, setSelectedPreset] = useState<CandidatePresetKey>("leakyErp");
  const [candidateCode, setCandidateCode] = useState("");
  const [conformance, setConformance] = useState<ConformanceReport | null>(null);
  const [portTraceCard, setPortTraceCard] = useState("");
  const [validateMs, setValidateMs] = useState<number | null>(null);
  const [validating, setValidating] = useState(false);
  const [driftSignals, setDriftSignals] = useState<readonly DriftSignal[]>([]);
  const [promoting, setPromoting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const runValidation = useCallback(
    async (
      bundle: ImagineCupDemoBundle,
      stateToCheck: SerializedFormalState,
      deltaToCheck: StateDelta,
      source: string,
    ) => {
      setValidating(true);
      setError(null);
      try {
        const res = await fetch("/api/v2/validate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            stateNext: stateToCheck,
            delta: deltaToCheck,
            scenarios: bundle.scenarios,
            candidateSource: source,
            candidateFilePath: bundle.filePath,
          }),
        });
        const data = (await res.json()) as V2ValidateApiResponse & { readonly error?: string };
        if (!res.ok || !data.ok) {
          setError(data.error ?? `Validation failed (HTTP ${res.status})`);
          return;
        }
        setConformance(data.conformance);
        setPortTraceCard(data.portTraceCard);
        setValidateMs(data.elapsedMs);
        onValidationLatency?.(data.elapsedMs);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to reach local engine");
      } finally {
        setValidating(false);
      }
    },
    [onValidationLatency],
  );

  const runDriftCheck = useCallback(
    async (
      stateToCheck: SerializedFormalState,
      spans: ImagineCupDemoBundle["driftSpans"],
      promoteToVersion?: string,
    ) => {
      setPromoting(true);
      try {
        const res = await fetch("/api/v2/drift", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            state: stateToCheck,
            spans,
            ...(promoteToVersion ? { promoteToVersion } : {}),
          }),
        });
        const data = (await res.json()) as V2DriftApiResponse & { readonly error?: string };
        if (!res.ok || !data.ok) {
          setError(data.error ?? `Drift check failed (HTTP ${res.status})`);
          return;
        }
        setDriftSignals(data.driftSignals);
        if (data.promotedState) {
          setActiveState(data.promotedState);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : "Drift check failed");
      } finally {
        setPromoting(false);
      }
    },
    [],
  );

  const initializeDemo = useCallback(async () => {
    setError(null);
    try {
      const res = await fetch("/api/v2/demo");
      const data = (await res.json()) as V2DemoApiResponse & { readonly error?: string };
      if (!res.ok || !data.ok) {
        setError(data.error ?? "Unable to load local demo contract");
        return;
      }
      const bundle = data.demo;
      setDemo(bundle);
      setActiveState(bundle.state1);
      setActiveDelta(bundle.delta);
      const initialPreset: CandidatePresetKey = "leakyErp";
      const initialSource = bundle.candidates[initialPreset].source;
      setSelectedPreset(initialPreset);
      setCandidateCode(initialSource);

      await Promise.all([
        runValidation(bundle, bundle.state1, bundle.delta, initialSource),
        runDriftCheck(bundle.state1, bundle.driftSpans),
      ]);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to load local demo");
    }
  }, [runDriftCheck, runValidation]);

  useEffect(() => {
    void initializeDemo();
  }, [initializeDemo]);

  const selectScenario = (key: CandidatePresetKey) => {
    if (!demo || !activeState || !activeDelta) return;
    const nextSource = demo.candidates[key].source;
    setSelectedPreset(key);
    setCandidateCode(nextSource);
    void runValidation(demo, activeState, activeDelta, nextSource);
  };

  const handleVerifyClick = () => {
    if (!demo || !activeState || !activeDelta) return;
    void runValidation(demo, activeState, activeDelta, candidateCode);
  };

  const handlePromoteState2 = () => {
    if (!demo || !activeState) return;
    void runDriftCheck(activeState, demo.driftSpans, "State_2");
  };

  const verdict = useMemo(
    () => (conformance ? buildHumanVerdict(conformance) : null),
    [conformance],
  );

  const primaryDelta = activeDelta?.requiredTraceDeltas[0];
  const primaryInvariant = activeDelta?.preservedInvariants[0];

  const expectedDeltaSteps = useMemo(
    () => (primaryDelta ? primaryDelta.after.steps.map(parseTraceStep) : []),
    [primaryDelta],
  );

  const forbiddenPorts = useMemo(() => {
    if (!activeState || !primaryDelta) return [];
    const used = new Set(expectedDeltaSteps.map((s) => s.portId));
    return Object.keys(activeState.ports).filter((p) => !used.has(p));
  }, [activeState, primaryDelta, expectedDeltaSteps]);

  const expectedInvariantSteps = useMemo(
    () => (primaryInvariant ? primaryInvariant.expected.steps.map(parseTraceStep) : []),
    [primaryInvariant],
  );

  const deltaMismatch = useMemo(
    () =>
      conformance?.mismatches.find(
        (m) => primaryDelta && m.scenarioId === primaryDelta.scenarioId,
      ),
    [conformance, primaryDelta],
  );

  const invariantMismatch = useMemo(
    () =>
      conformance?.mismatches.find(
        (m) => primaryInvariant && m.scenarioId === primaryInvariant.scenarioId,
      ),
    [conformance, primaryInvariant],
  );

  const candidateDeltaFlow = useMemo(
    () =>
      primaryDelta ? buildCandidateFlowSteps(primaryDelta.after, deltaMismatch) : null,
    [primaryDelta, deltaMismatch],
  );

  const candidateInvariantFlow = useMemo(
    () =>
      primaryInvariant
        ? buildCandidateFlowSteps(primaryInvariant.expected, invariantMismatch)
        : null,
    [primaryInvariant, invariantMismatch],
  );

  const activeVersion = activeState?.version ?? "State_1";
  const contractRange = `${activeDelta?.fromVersion ?? "State_0"} -> ${activeVersion}`;

  return (
    <div className="flex flex-col gap-5">
      {/* Hero & Scenario Selector */}
      <section className="flex flex-col gap-3">
        <div className="flex flex-col gap-1">
          <span className="font-mono text-[10px] font-medium uppercase tracking-[0.14em] text-primary">
            [01] BEHAVIORAL CONTRACT VERIFICATION
          </span>
          <h1 className="text-xl font-semibold tracking-tight text-foreground sm:text-2xl">
            Verify a change before it ships
          </h1>
          <p className="max-w-2xl text-xs text-muted-foreground sm:text-sm">
            Compare what your code actually does against the approved system behavior -- catching
            silent leaks, loops, and broken invariants in milliseconds.
          </p>
        </div>

        <Card variant="plate">
          <CardContent className="flex flex-col gap-3 p-3.5">
            <div className="flex flex-col gap-2.5 lg:flex-row lg:items-center lg:justify-between">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="mr-1 font-mono text-[10px] uppercase tracking-[0.12em] text-muted-foreground">
                  Scenario:
                </span>
                {SCENARIO_OPTIONS.map((opt) => {
                  const isActive = selectedPreset === opt.key;
                  return (
                    <Button
                      key={opt.key}
                      type="button"
                      variant={isActive ? "outline" : "secondary"}
                      size="sm"
                      disabled={validating || !demo}
                      onClick={() => selectScenario(opt.key)}
                      aria-pressed={isActive}
                      className={
                        isActive
                          ? "border-primary bg-accent text-accent-foreground"
                          : undefined
                      }
                    >
                      {opt.label}
                    </Button>
                  );
                })}
              </div>

              <Button
                type="button"
                size="default"
                disabled={validating || !demo}
                onClick={handleVerifyClick}
                className="shrink-0"
              >
                {validating ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    Verifying...
                  </>
                ) : (
                  <>
                    <Play className="h-3 w-3" />
                    Verify Change
                  </>
                )}
              </Button>
            </div>
          </CardContent>
        </Card>
      </section>

      {error && (
        <Alert variant="destructive">
          <AlertTitle>Verification Error</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      {/* Big Verdict Plate */}
      {verdict && (
        <section className="flex flex-col gap-4" aria-live="polite">
          <Card variant="inverted">
            <CardHeader className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
              <div className="flex flex-col gap-1.5">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant={verdict.passed ? "success" : "destructive"}>
                    {verdict.passed ? (
                      <ShieldCheck className="h-3 w-3" />
                    ) : (
                      <ShieldAlert className="h-3 w-3" />
                    )}
                    {verdict.badgeText}
                  </Badge>
                  <Badge variant="default" translate="no">
                    {contractRange}
                  </Badge>
                  {validateMs !== null && (
                    <Badge variant="accent">{validateMs.toFixed(1)} ms</Badge>
                  )}
                </div>

                <CardTitle className="text-base sm:text-lg">{verdict.headline}</CardTitle>
                <CardDescription className="max-w-3xl text-xs text-foreground/85 sm:text-sm">
                  {verdict.explanation}
                </CardDescription>
              </div>
            </CardHeader>
          </Card>

          {/* 4 Flat Crisp KPI Cards (no corner brackets) */}
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
            <Card variant="plain" className="px-3.5 py-2.5">
              <div className="font-mono text-[10px] uppercase tracking-[0.1em] text-muted-foreground">
                Contract
              </div>
              <div
                className="mt-0.5 font-mono text-base font-semibold tabular-nums text-foreground"
                translate="no"
              >
                {contractRange}
              </div>
            </Card>

            <Card variant="plain" className="px-3.5 py-2.5">
              <div className="font-mono text-[10px] uppercase tracking-[0.1em] text-muted-foreground">
                New Behaviors
              </div>
              <div
                className={`mt-0.5 font-mono text-base font-semibold tabular-nums ${
                  verdict.newBehaviorPassed ? "text-ok" : "text-destructive"
                }`}
              >
                {conformance?.checkedDeltas ?? 1}{" "}
                {verdict.newBehaviorPassed ? "PASS" : "FAIL"}
              </div>
            </Card>

            <Card variant="plain" className="px-3.5 py-2.5">
              <div className="font-mono text-[10px] uppercase tracking-[0.1em] text-muted-foreground">
                Locked Invariants
              </div>
              <div
                className={`mt-0.5 font-mono text-base font-semibold tabular-nums ${
                  verdict.invariantIntact ? "text-ok" : "text-destructive"
                }`}
              >
                {conformance?.checkedInvariants ?? 1}{" "}
                {verdict.invariantIntact ? "INTACT" : "BROKEN"}
              </div>
            </Card>

            <Card variant="plain" className="px-3.5 py-2.5">
              <div className="font-mono text-[10px] uppercase tracking-[0.1em] text-muted-foreground">
                Latency
              </div>
              <div className="mt-0.5 font-mono text-base font-semibold tabular-nums text-foreground">
                {validateMs !== null ? `${Math.max(1, Math.round(validateMs))} ms` : "--"}
              </div>
            </Card>
          </div>
        </section>
      )}

      {/* [02] Expected vs Actual Flow */}
      {primaryDelta && candidateDeltaFlow && (
        <section className="flex flex-col gap-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-mono text-[11px] font-medium uppercase tracking-[0.12em] text-primary">
              [02] EXPECTED VS ACTUAL FLOW
            </span>
            <span className="font-mono text-[11px] text-muted-foreground" translate="no">
              Quality Inspection Router ({demo?.filePath ?? "src/quality-inspection.ts"})
            </span>
          </div>

          <div className="grid gap-3 lg:grid-cols-2">
            {/* Left Card: Approved Contract */}
            <Card variant="plain">
              <CardHeader className="pb-3">
                <div className="flex items-center justify-between gap-2">
                  <CardTitle className="font-mono text-xs uppercase tracking-[0.12em]">
                    Approved Contract ({activeVersion})
                  </CardTitle>
                  <Badge variant="accent">REQUIRED SPEC</Badge>
                </div>
                <CardDescription>
                  Rejected Part Routing -- exact ordered side effects allowed
                </CardDescription>
              </CardHeader>
              <CardContent className="flex flex-col gap-4">
                <ol className="flex flex-col gap-2">
                  {expectedDeltaSteps.map((step, idx) => (
                    <li
                      key={`${step.portId}-${idx}`}
                      className="flex items-center justify-between gap-3 border border-border bg-background px-3.5 py-2.5"
                    >
                      <div className="flex flex-col gap-0.5">
                        <span className="text-sm font-medium text-foreground">
                          <span className="mr-1.5 font-mono text-xs text-muted-foreground">
                            {idx + 1}.
                          </span>
                          {step.label}
                        </span>
                        <span
                          className="font-mono text-[11px] text-muted-foreground"
                          translate="no"
                        >
                          {step.portId}
                        </span>
                      </div>
                      <Badge variant="default">{step.multiplicity}</Badge>
                    </li>
                  ))}
                </ol>

                <div className="flex flex-wrap items-center justify-between gap-2 border border-border bg-secondary/60 px-3.5 py-2">
                  <span className="inline-flex items-center gap-1.5 font-mono text-xs text-muted-foreground">
                    <ArrowRight className="h-3.5 w-3.5 text-primary" />
                    Expected Outcome
                  </span>
                  <Badge variant="success">
                    {formatOutcomeLabel(primaryDelta.after.outcome)}
                  </Badge>
                </div>

                {forbiddenPorts.length > 0 && (
                  <div className="flex flex-wrap items-center gap-2">
                    {forbiddenPorts.map((portId) => (
                      <Badge key={portId} variant="destructive">
                        <Ban className="h-3 w-3" />
                        FORBIDDEN: {formatPortFriendlyName(portId)}
                      </Badge>
                    ))}
                  </div>
                )}

                {primaryInvariant && (
                  <>
                    <Separator />
                    <div className="flex flex-col gap-2 border border-border bg-muted/60 p-3.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="inline-flex items-center gap-1.5 font-mono text-[11px] font-semibold uppercase tracking-[0.1em] text-foreground">
                          <Lock className="h-3.5 w-3.5 text-primary" />
                          OK Shipment (Locked Invariant)
                        </span>
                        <Badge variant="default">MUST NOT CHANGE</Badge>
                      </div>
                      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                        {expectedInvariantSteps.map((s, idx) => (
                          <span key={s.portId} className="font-mono text-foreground">
                            {idx + 1}. {s.label} ({s.multiplicity})
                          </span>
                        ))}
                        <ArrowRight className="h-3 w-3 text-primary" />
                        <Badge variant="success">
                          {formatOutcomeLabel(primaryInvariant.expected.outcome)}
                        </Badge>
                      </div>
                    </div>
                  </>
                )}
              </CardContent>
            </Card>

            {/* Right Card: Candidate Implementation */}
            <Card variant="plain">
              <CardHeader className="pb-3">
                <div className="flex items-center justify-between gap-2">
                  <CardTitle className="font-mono text-xs uppercase tracking-[0.12em]">
                    Candidate Implementation
                  </CardTitle>
                  <Badge variant={deltaMismatch ? "destructive" : "success"}>
                    {deltaMismatch ? "VIOLATION DETECTED" : "MATCHES CONTRACT"}
                  </Badge>
                </div>
                <CardDescription>
                  Observed static execution path extracted from your TypeScript code
                </CardDescription>
              </CardHeader>
              <CardContent className="flex flex-col gap-4">
                <ol className="flex flex-col gap-2">
                  {candidateDeltaFlow.steps.map((step, idx) => (
                    <StepRow key={step.key} index={idx} step={step} />
                  ))}
                </ol>

                <div className="flex flex-wrap items-center justify-between gap-2 border border-border bg-secondary/60 px-3.5 py-2">
                  <span className="inline-flex items-center gap-1.5 font-mono text-xs text-muted-foreground">
                    <ArrowRight className="h-3.5 w-3.5 text-primary" />
                    Candidate Outcome
                  </span>
                  <Badge variant={candidateDeltaFlow.outcomeDiverged ? "destructive" : "success"}>
                    {candidateDeltaFlow.outcome}
                  </Badge>
                </div>

                {primaryInvariant && candidateInvariantFlow && (
                  <>
                    <Separator />
                    <div
                      className={`flex flex-col gap-2 border p-3.5 ${
                        invariantMismatch
                          ? "border-destructive bg-err-surface/70"
                          : "border-border bg-muted/60"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="inline-flex items-center gap-1.5 font-mono text-[11px] font-semibold uppercase tracking-[0.1em] text-foreground">
                          <Lock className="h-3.5 w-3.5 text-primary" />
                          OK Shipment Status
                        </span>
                        <Badge variant={invariantMismatch ? "destructive" : "success"}>
                          {invariantMismatch ? "BROKEN INVARIANT" : "INTACT"}
                        </Badge>
                      </div>
                      <ul className="flex flex-col gap-1.5">
                        {candidateInvariantFlow.steps.map((s) => (
                          <li
                            key={s.key}
                            className="flex items-center justify-between gap-2 text-xs"
                          >
                            <span
                              className={
                                s.status === "match"
                                  ? "font-mono text-foreground"
                                  : "font-mono font-medium text-destructive"
                              }
                            >
                              {s.label} ({s.portId})
                            </span>
                            <Badge variant={s.status === "match" ? "success" : "destructive"}>
                              {s.status === "match" ? s.multiplicity : "MISSING"}
                            </Badge>
                          </li>
                        ))}
                      </ul>
                    </div>
                  </>
                )}
              </CardContent>
            </Card>
          </div>
        </section>
      )}

      {/* Collapsible Code & Raw Trace Drawer */}
      <Card variant="plain">
        <details className="group">
          <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-5 py-3.5 font-mono text-xs font-semibold uppercase tracking-[0.12em] text-foreground hover:bg-secondary/50">
            <span className="inline-flex items-center gap-2">
              <Code2 className="h-4 w-4 text-primary" />
              Inspect Code &amp; Raw Trace
            </span>
            <span className="inline-flex items-center gap-2 text-[11px] font-normal text-muted-foreground">
              Edit TypeScript candidate or view serialized contract
              <ChevronDown className="h-4 w-4 transition-transform group-open:rotate-180" />
            </span>
          </summary>

          <Separator />

          <div className="grid gap-4 p-5 lg:grid-cols-2">
            <div className="flex flex-col gap-2.5">
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="candidate-code-editor"
                  className="font-mono text-[11px] uppercase tracking-[0.12em] text-muted-foreground"
                >
                  Candidate TypeScript Source
                </label>
                <Button
                  type="button"
                  size="sm"
                  disabled={validating || !demo}
                  onClick={handleVerifyClick}
                >
                  <Play className="h-3.5 w-3.5" />
                  Re-run Custom Code
                </Button>
              </div>
              <textarea
                id="candidate-code-editor"
                value={candidateCode}
                onChange={(e) => setCandidateCode(e.target.value)}
                rows={13}
                spellCheck={false}
                className="w-full border border-input bg-background p-3 font-mono text-xs leading-relaxed text-foreground focus-visible:border-primary focus-visible:outline-2 focus-visible:outline-offset-[-1px] focus-visible:outline-ring"
              />
            </div>

            <div className="flex flex-col gap-2.5">
              <span className="font-mono text-[11px] uppercase tracking-[0.12em] text-muted-foreground">
                Raw Serialized Verification Trace
              </span>
              <pre
                className="max-h-72 overflow-auto border border-border bg-background p-3 font-mono text-[11px] leading-relaxed text-muted-foreground"
                translate="no"
              >
                {portTraceCard || "Run verification to inspect raw trace."}
              </pre>
            </div>
          </div>
        </details>
      </Card>

      {/* [03] Production Drift */}
      <section className="flex flex-col gap-2.5">
        <span className="font-mono text-[11px] font-medium uppercase tracking-[0.12em] text-primary">
          [03] PRODUCTION DRIFT
        </span>

        <Card variant="plate">
          <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex flex-col gap-1">
              <div className="flex flex-wrap items-center gap-2">
                <CardTitle className="flex items-center gap-2 text-base">
                  <Radio className="h-4 w-4 text-primary" />
                  Live Production Telemetry vs {activeVersion}
                </CardTitle>
                <Badge variant={driftSignals.length > 0 ? "warning" : "success"}>
                  {driftSignals.length > 0
                    ? `${driftSignals.length} DRIFT SIGNALS`
                    : "IN SYNC"}
                </Badge>
              </div>
              <CardDescription>
                {driftSignals.length > 0
                  ? "Production observed behavior outside your approved model. Promote these observations to evolve the contract safely."
                  : `All observed production ports and fault outcomes are captured in ${activeVersion}.`}
              </CardDescription>
            </div>

            <div className="flex shrink-0 items-center gap-2">
              {driftSignals.length > 0 ? (
                <Button
                  type="button"
                  size="default"
                  disabled={promoting || !activeState}
                  onClick={handlePromoteState2}
                >
                  {promoting ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" />
                      Promoting...
                    </>
                  ) : (
                    <>
                      Promote to State_2
                      <ArrowRight className="h-4 w-4" />
                    </>
                  )}
                </Button>
              ) : (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={promoting}
                  onClick={() => void initializeDemo()}
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  Reset Demo
                </Button>
              )}
            </div>
          </CardHeader>

          <CardContent className="flex flex-col gap-2.5">
            {driftSignals.length > 0 ? (
              driftSignals.map((sig, idx) => {
                const plain = formatDriftSignalPlain(sig);
                return (
                  <div
                    key={`${sig.portId}-${sig.kind}-${idx}`}
                    className="flex flex-col justify-between gap-2 border border-warn/60 bg-warn-surface/50 px-4 py-3 sm:flex-row sm:items-center"
                  >
                    <div className="flex flex-col gap-0.5">
                      <span className="text-sm font-semibold text-foreground">{plain.title}</span>
                      <span className="text-xs text-muted-foreground">{plain.detail}</span>
                    </div>
                    <Badge variant="warning" className="w-fit shrink-0">
                      {plain.tag}
                    </Badge>
                  </div>
                );
              })
            ) : (
              <div className="flex items-center gap-2.5 border border-ok/50 bg-ok-surface/60 px-4 py-3 text-sm text-foreground">
                <CheckCircle2 className="h-4 w-4 shrink-0 text-ok" />
                <span>
                  0 unresolved drift signals. Contract promoted cleanly to{" "}
                  <strong className="font-mono">{activeVersion}</strong>.
                </span>
              </div>
            )}
          </CardContent>
        </Card>
      </section>
    </div>
  );
}
