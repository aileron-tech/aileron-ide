import { Activity, CheckCircle2, Flame, ShieldAlert } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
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
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import type {
  WhatIfApiResponse,
  WhatIfTimelinePoint,
  WhatIfWorkerPattern,
} from "@/types/api";

interface PatternOption {
  readonly id: WhatIfWorkerPattern;
  readonly label: string;
}

const PATTERN_OPTIONS: readonly PatternOption[] = [
  { id: "tight_retry_storm", label: "Tight Retry Storm" },
  { id: "connection_leak", label: "Connection Leak" },
  { id: "reentrant_deadlock", label: "Reentrant Deadlock" },
  { id: "resilient_backoff", label: "Resilient Backoff" },
];

function PoolTimelineChart({
  points,
  maxConns,
}: {
  readonly points: readonly WhatIfTimelinePoint[];
  readonly maxConns: number;
}) {
  const W = 720;
  const H = 220;
  const PAD_L = 40;
  const PAD_R = 20;
  const PAD_T = 26;
  const PAD_B = 28;

  if (points.length < 2) {
    return (
      <div className="flex h-52 items-center justify-center border border-border bg-background font-mono text-xs text-muted-foreground">
        No timeline samples available
      </div>
    );
  }

  const maxT = Math.max(1, points[points.length - 1]?.tMs ?? 1);
  const maxY = Math.max(
    maxConns + 2,
    ...points.map((p) => Math.max(p.activeConnections, p.queuedWaiters)),
  );
  const sx = (t: number) => PAD_L + (t / maxT) * (W - PAD_L - PAD_R);
  const sy = (v: number) => H - PAD_B - (v / maxY) * (H - PAD_T - PAD_B);

  const activePath = points
    .map((p, i) => `${i === 0 ? "M" : "L"}${sx(p.tMs).toFixed(1)},${sy(p.activeConnections).toFixed(1)}`)
    .join(" ");
  const queuedPath = points
    .map((p, i) => `${i === 0 ? "M" : "L"}${sx(p.tMs).toFixed(1)},${sy(p.queuedWaiters).toFixed(1)}`)
    .join(" ");
  const capY = sy(maxConns);

  return (
    <div className="border border-border bg-background p-3">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2 font-mono text-[11px] uppercase tracking-[0.1em] text-muted-foreground">
        <div className="flex flex-wrap items-center gap-4">
          <span className="inline-flex items-center gap-1.5 text-foreground">
            <span className="inline-block h-2.5 w-2.5 bg-primary" />
            Active Connections
          </span>
          <span className="inline-flex items-center gap-1.5 text-foreground">
            <span className="inline-block h-2.5 w-2.5 bg-destructive" />
            Queued Waiters
          </span>
          <span className="inline-flex items-center gap-1.5 text-foreground">
            <span className="inline-block h-0.5 w-3.5 border-t-2 border-dashed border-warn" />
            Pool Cap ({maxConns})
          </span>
        </div>
        <span>{maxT} ms virtual horizon</span>
      </div>

      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="block h-52 w-full"
        role="img"
        aria-label="Virtual-time connection pool queue and active connections timeline"
      >
        {/* Horizontal grid lines */}
        {[0, 0.5, 1].map((frac) => {
          const val = Math.round(maxY * frac);
          const y = sy(val);
          return (
            <g key={frac}>
              <line
                x1={PAD_L}
                y1={y}
                x2={W - PAD_R}
                y2={y}
                stroke="var(--border)"
                strokeWidth="1"
              />
              <text
                x={PAD_L - 8}
                y={y + 4}
                textAnchor="end"
                fill="var(--muted-foreground)"
                fontSize="10"
                fontFamily="var(--font-mono)"
              >
                {val}
              </text>
            </g>
          );
        })}

        {/* Pool capacity threshold */}
        <line
          x1={PAD_L}
          y1={capY}
          x2={W - PAD_R}
          y2={capY}
          stroke="var(--warn)"
          strokeDasharray="6 4"
          strokeWidth="1.5"
        />

        {/* Active connections (Aileron Cobalt) */}
        <path d={activePath} fill="none" stroke="var(--primary)" strokeWidth="2.25" />

        {/* Queued waiters (Destructive Crimson) */}
        <path d={queuedPath} fill="none" stroke="var(--destructive)" strokeWidth="2.25" />

        {/* X-axis ticks */}
        <text
          x={PAD_L}
          y={H - 8}
          fill="var(--muted-foreground)"
          fontSize="10"
          fontFamily="var(--font-mono)"
        >
          0 ms
        </text>
        <text
          x={W - PAD_R}
          y={H - 8}
          textAnchor="end"
          fill="var(--muted-foreground)"
          fontSize="10"
          fontFamily="var(--font-mono)"
        >
          {maxT} ms
        </text>
      </svg>
    </div>
  );
}

export function LoadChaosTab() {
  const [pattern, setPattern] = useState<WhatIfWorkerPattern>("tight_retry_storm");
  const [errorRatePct, setErrorRatePct] = useState(35);
  const [p99Ms, setP99Ms] = useState(650);
  const [poolSize, setPoolSize] = useState(3);
  const [burstConcurrency, setBurstConcurrency] = useState(24);
  const [result, setResult] = useState<WhatIfApiResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const runSimulation = useCallback(
    async (params: {
      readonly workerPattern: WhatIfWorkerPattern;
      readonly errorRate: number;
      readonly p99Ms: number;
      readonly poolMaxConnections: number;
      readonly burstConcurrency: number;
    }) => {
      try {
        const timeoutMs = params.workerPattern === "resilient_backoff" ? 2400 : 320;
        const res = await fetch("/api/what-if", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            ...params,
            timeoutMs,
            probeBudgetK: 5,
            seed: 42,
          }),
        });
        const data = (await res.json()) as WhatIfApiResponse & { readonly error?: string };
        if (!res.ok || !data.ok) {
          setError(data.error ?? `Simulation failed (HTTP ${res.status})`);
          return;
        }
        setError(null);
        setResult(data);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Simulation failed");
      }
    },
    [],
  );

  useEffect(() => {
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      void runSimulation({
        workerPattern: pattern,
        errorRate: errorRatePct / 100,
        p99Ms,
        poolMaxConnections: poolSize,
        burstConcurrency,
      });
    }, 35);
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, [pattern, errorRatePct, p99Ms, poolSize, burstConcurrency, runSimulation]);

  const metrics = result?.poolReport.metrics;
  const passed = result?.poolReport.passed ?? false;

  return (
    <div className="flex flex-col gap-5">
      <section className="flex flex-col gap-1">
        <span className="font-mono text-[10px] font-medium uppercase tracking-[0.14em] text-primary">
          [02] COUNTERFACTUAL LOAD &amp; CHAOS
        </span>
        <h2 className="text-xl font-semibold tracking-tight text-foreground sm:text-2xl">
          Simulate pool exhaustion &amp; retry storms in virtual time
        </h2>
        <p className="max-w-2xl text-xs text-muted-foreground sm:text-sm">
          Replay production tail latency, connection pool caps, and retry policies in deterministic
          virtual time to expose collapse modes before deploy.
        </p>
      </section>

      <Card variant="plate">
        <CardContent className="flex flex-col gap-4 p-4">
          <div className="flex flex-wrap items-center gap-2">
            <span className="mr-1 font-mono text-[11px] uppercase tracking-[0.12em] text-muted-foreground">
              Worker Pattern:
            </span>
            {PATTERN_OPTIONS.map((opt) => {
              const active = pattern === opt.id;
              return (
                <Button
                  key={opt.id}
                  type="button"
                  size="sm"
                  variant={active ? "outline" : "secondary"}
                  aria-pressed={active}
                  onClick={() => setPattern(opt.id)}
                  className={
                    active ? "border-primary bg-accent text-accent-foreground" : undefined
                  }
                >
                  {opt.label}
                </Button>
              );
            })}
          </div>

          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <div className="flex flex-col gap-1.5 border border-border bg-background p-3">
              <label
                htmlFor="slider-error-rate"
                className="flex items-center justify-between font-mono text-[11px] uppercase tracking-[0.1em] text-muted-foreground"
              >
                <span>Error Rate</span>
                <span className="font-semibold tabular-nums text-foreground">{errorRatePct}%</span>
              </label>
              <input
                id="slider-error-rate"
                type="range"
                min={0}
                max={60}
                step={5}
                value={errorRatePct}
                onChange={(e) => setErrorRatePct(Number(e.target.value))}
                className="w-full cursor-pointer"
              />
            </div>

            <div className="flex flex-col gap-1.5 border border-border bg-background p-3">
              <label
                htmlFor="slider-p99"
                className="flex items-center justify-between font-mono text-[11px] uppercase tracking-[0.1em] text-muted-foreground"
              >
                <span>p99 Latency</span>
                <span className="font-semibold tabular-nums text-foreground">{p99Ms} ms</span>
              </label>
              <input
                id="slider-p99"
                type="range"
                min={80}
                max={3000}
                step={50}
                value={p99Ms}
                onChange={(e) => setP99Ms(Number(e.target.value))}
                className="w-full cursor-pointer"
              />
            </div>

            <div className="flex flex-col gap-1.5 border border-border bg-background p-3">
              <label
                htmlFor="slider-pool-size"
                className="flex items-center justify-between font-mono text-[11px] uppercase tracking-[0.1em] text-muted-foreground"
              >
                <span>Pool Size</span>
                <span className="font-semibold tabular-nums text-foreground">{poolSize}</span>
              </label>
              <input
                id="slider-pool-size"
                type="range"
                min={1}
                max={16}
                step={1}
                value={poolSize}
                onChange={(e) => setPoolSize(Number(e.target.value))}
                className="w-full cursor-pointer"
              />
            </div>

            <div className="flex flex-col gap-1.5 border border-border bg-background p-3">
              <label
                htmlFor="slider-burst"
                className="flex items-center justify-between font-mono text-[11px] uppercase tracking-[0.1em] text-muted-foreground"
              >
                <span>Burst Concurrency</span>
                <span className="font-semibold tabular-nums text-foreground">
                  {burstConcurrency}
                </span>
              </label>
              <input
                id="slider-burst"
                type="range"
                min={4}
                max={48}
                step={2}
                value={burstConcurrency}
                onChange={(e) => setBurstConcurrency(Number(e.target.value))}
                className="w-full cursor-pointer"
              />
            </div>
          </div>
        </CardContent>
      </Card>

      {error && (
        <Alert variant="destructive">
          <AlertTitle>Simulation Error</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      {result && metrics && (
        <section className="flex flex-col gap-5" aria-live="polite">
          <Card variant="inverted">
            <CardHeader className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex flex-col gap-1.5">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant={passed ? "success" : "destructive"}>
                    {passed ? (
                      <CheckCircle2 className="h-3.5 w-3.5" />
                    ) : (
                      <ShieldAlert className="h-3.5 w-3.5" />
                    )}
                    {passed
                      ? "STABLE UNDER BURST"
                      : `COLLAPSE DETECTED (${result.poolReport.anomalies.length})`}
                  </Badge>
                  <Badge variant="accent">{result.elapsedMs.toFixed(1)} ms wall</Badge>
                  <Badge variant="default">{metrics.virtualElapsedMs} ms virtual</Badge>
                </div>
                <CardTitle className="text-lg">
                  {passed
                    ? "Backoff and fail-fast limits kept the pool healthy under transient faults."
                    : result.poolReport.anomalies[0]?.detail ??
                      "Pool saturation detected under simulated burst load."}
                </CardTitle>
              </div>
            </CardHeader>
          </Card>

          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
            <Card variant="plain" className="px-3.5 py-2.5">
              <div className="font-mono text-[10px] uppercase tracking-[0.1em] text-muted-foreground">
                Retry Amplification
              </div>
              <div className="mt-0.5 font-mono text-lg font-semibold tabular-nums text-foreground">
                {metrics.retryAmplificationFactor.toFixed(2)}x
              </div>
            </Card>

            <Card variant="plain" className="px-3.5 py-2.5">
              <div className="font-mono text-[10px] uppercase tracking-[0.1em] text-muted-foreground">
                Peak Queue Depth
              </div>
              <div className="mt-0.5 font-mono text-lg font-semibold tabular-nums text-foreground">
                {metrics.peakQueueDepth}
              </div>
            </Card>

            <Card variant="plain" className="px-3.5 py-2.5">
              <div className="font-mono text-[10px] uppercase tracking-[0.1em] text-muted-foreground">
                Leaked Connections
              </div>
              <div
                className={`mt-0.5 font-mono text-lg font-semibold tabular-nums ${
                  metrics.leakedConnections > 0 ? "text-destructive" : "text-ok"
                }`}
              >
                {metrics.leakedConnections}
              </div>
            </Card>

            <Card variant="plain" className="px-3.5 py-2.5">
              <div className="font-mono text-[10px] uppercase tracking-[0.1em] text-muted-foreground">
                Virtual Speedup
              </div>
              <div className="mt-0.5 font-mono text-lg font-semibold tabular-nums text-primary">
                {metrics.speedupVsRealTime}x
              </div>
            </Card>
          </div>

          <Card variant="plain">
            <CardHeader className="pb-3">
              <CardTitle className="flex items-center gap-2 font-mono text-xs uppercase tracking-[0.12em]">
                <Activity className="h-4 w-4 text-primary" />
                Virtual-Time Pool Timeline
              </CardTitle>
              <CardDescription>
                Discrete-event saturation curve comparing active leases against queued waiters
              </CardDescription>
            </CardHeader>
            <CardContent>
              <PoolTimelineChart points={result.timeline} maxConns={poolSize} />
            </CardContent>
          </Card>

          {result.poolReport.anomalies.length > 0 && (
            <div className="flex flex-col gap-2.5">
              {result.poolReport.anomalies.map((anomaly, idx) => (
                <Alert key={`${anomaly.kind}-${idx}`} variant="destructive">
                  <AlertTitle className="flex items-center gap-2">
                    <Flame className="h-3.5 w-3.5" />
                    {anomaly.kind} ({anomaly.severity})
                  </AlertTitle>
                  <AlertDescription>{anomaly.detail}</AlertDescription>
                </Alert>
              ))}
            </div>
          )}

          <Table captionId="fault-schedule-caption">
            <TableCaption id="fault-schedule-caption">
              Top-{result.schedule.probes.length} highest-risk counterfactual fault probes
            </TableCaption>
            <TableHeader>
              <TableRow>
                <TableHead>Rank</TableHead>
                <TableHead>Fault Mode</TableHead>
                <TableHead>Risk Score</TableHead>
                <TableHead>Rationale</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {result.schedule.probes.map((probe) => (
                <TableRow key={`${probe.rank}-${probe.mode}`}>
                  <TableCell className="font-mono text-xs">{probe.rank}</TableCell>
                  <TableCell className="font-mono text-xs font-medium" translate="no">
                    {probe.mode}
                  </TableCell>
                  <TableCell className="font-mono text-xs">
                    {probe.riskScore.toFixed(4)}
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground">{probe.rationale}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </section>
      )}
    </div>
  );
}
