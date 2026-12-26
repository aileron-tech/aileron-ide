import {
  AlertTriangle,
  Ban,
  CheckCircle2,
  ChevronRight,
  Code2,
  Database,
  FileCode2,
  FolderSearch,
  Layers,
  Loader2,
  Play,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Terminal,
  Zap,
} from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from "react";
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
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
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
  WorkspaceCheckApiResponse,
  WorkspaceDesignApiResponse,
  WorkspaceDesignContract,
  WorkspaceInspectApiResponse,
  WorkspacePresetItem,
  WorkspacePresetsApiResponse,
} from "@/types/api";

const PORT_KIND_ORDER = ["db", "http", "fs", "cache", "mq", "process", "ext"] as const;

const DEFAULT_EXAMPLE_TASKS: readonly {
  readonly id: string;
  readonly label: string;
  readonly task: string;
}[] = [
  {
    id: "example-no-db-n1",
    label: "Forbid DB Writes + No N+1 HTTP Loops",
    task: "Refactor twin-ui-server to forbid db writes and enforce no sequential N+1 loops on http ports",
  },
  {
    id: "example-parallel-cache",
    label: "Parallel Cache Lookup + Lock FS Ports",
    task: "Add concurrent Promise.all cache lookup in workspace-state-store without unauthorized fs writes",
  },
];

function kindBadgeVariant(
  kind: string,
): "accent" | "success" | "warning" | "destructive" | "default" | "outline" {
  switch (kind) {
    case "db":
      return "accent";
    case "http":
      return "success";
    case "fs":
      return "warning";
    case "mq":
      return "destructive";
    case "cache":
      return "outline";
    default:
      return "default";
  }
}

export interface LocalWorkspaceTabProps {
  readonly onCheckLatency?: (ms: number) => void;
}

export function LocalWorkspaceTab({ onCheckLatency }: LocalWorkspaceTabProps) {
  const pathInputId = useId();
  const pathErrorId = useId();
  const taskInputId = useId();
  const taskErrorId = useId();
  const checkFileInputId = useId();
  const checkSourceInputId = useId();
  const checkErrorId = useId();
  const scanHeadingId = useId();
  const designHeadingId = useId();
  const checkHeadingId = useId();
  const portsCaptionId = useId();

  const pathInputRef = useRef<HTMLInputElement | null>(null);
  const taskTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const checkFileInputRef = useRef<HTMLInputElement | null>(null);

  const [presets, setPresets] = useState<readonly WorkspacePresetItem[]>([]);
  const [rootDir, setRootDir] = useState("");
  const [pathError, setPathError] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);
  const [initializing, setInitializing] = useState(false);
  const [inspectData, setInspectData] = useState<WorkspaceInspectApiResponse | null>(null);
  const [selectedKindFilter, setSelectedKindFilter] = useState<string>("all");

  const [taskPrompt, setTaskPrompt] = useState(DEFAULT_EXAMPLE_TASKS[0]?.task ?? "");
  const [taskError, setTaskError] = useState<string | null>(null);
  const [designing, setDesigning] = useState(false);
  const [contract, setContract] = useState<WorkspaceDesignContract | null>(null);
  const [designDurationMs, setDesignDurationMs] = useState<number | null>(null);
  const [contractPersisted, setContractPersisted] = useState(false);

  const [checkFilePath, setCheckFilePath] = useState("");
  const [candidateSource, setCandidateSource] = useState("");
  const [checkError, setCheckError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [checkResult, setCheckResult] = useState<WorkspaceCheckApiResponse | null>(null);

  const [globalError, setGlobalError] = useState<string | null>(null);

  const runInspect = useCallback(async (targetRoot: string, persist: boolean) => {
    const trimmed = targetRoot.trim();
    if (trimmed.length === 0) {
      setPathError("Enter an absolute local repository directory path to inspect.");
      pathInputRef.current?.focus();
      return;
    }

    setPathError(null);
    setGlobalError(null);
    if (persist) {
      setInitializing(true);
    } else {
      setScanning(true);
    }

    try {
      const res = await fetch("/api/workspace/inspect", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rootDir: trimmed, persist }),
      });
      const data = (await res.json()) as WorkspaceInspectApiResponse & { readonly error?: string };
      if (!res.ok || !data.ok) {
        setGlobalError(data.error ?? `Workspace inspect failed (HTTP ${res.status})`);
        return;
      }

      setInspectData(data);
      setRootDir(data.rootDir);
      setSelectedKindFilter("all");
      if (data.activeDelta) {
        setContract(data.activeDelta);
        setContractPersisted(true);
      }
      if (data.sampleFiles.length > 0) {
        setCheckFilePath((prev) => (prev.trim().length > 0 ? prev : data.sampleFiles[0] ?? ""));
      }
    } catch (err) {
      setGlobalError(err instanceof Error ? err.message : "Failed to reach local workspace API");
    } finally {
      setScanning(false);
      setInitializing(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const res = await fetch("/api/workspace/presets");
        if (!res.ok) return;
        const data = (await res.json()) as WorkspacePresetsApiResponse & { readonly error?: string };
        if (!active || !data.ok) return;
        setPresets(data.presets);
        if (data.defaultRootDir) {
          setRootDir((prev) => (prev.trim().length > 0 ? prev : data.defaultRootDir));
          const firstTask = data.presets[0]?.sampleTasks[0]?.task;
          if (firstTask) {
            setTaskPrompt(firstTask);
          }
          await runInspect(data.defaultRootDir, false);
        }
      } catch {
        // user can enter a path manually if preset lookup fails
      }
    })();
    return () => {
      active = false;
    };
  }, [runInspect]);

  const handleScanSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void runInspect(rootDir, false);
  };

  const handleInitClick = () => {
    void runInspect(rootDir, true);
  };

  const handlePresetClick = (preset: WorkspacePresetItem) => {
    setRootDir(preset.rootDir);
    setPathError(null);
    const sampleTask = preset.sampleTasks[0]?.task;
    if (sampleTask) {
      setTaskPrompt(sampleTask);
    }
    void runInspect(preset.rootDir, false);
  };

  const runDesign = useCallback(
    async (persistDelta: boolean) => {
      const targetRoot = (inspectData?.rootDir ?? rootDir).trim();
      if (targetRoot.length === 0) {
        setPathError("Select or enter a local repository path before designing a delta.");
        pathInputRef.current?.focus();
        return;
      }
      const trimmedTask = taskPrompt.trim();
      if (trimmedTask.length === 0) {
        setTaskError("Describe the change or behavioral guardrail to synthesize a State_{n+1} contract.");
        taskTextareaRef.current?.focus();
        return;
      }

      setTaskError(null);
      setGlobalError(null);
      setDesigning(true);
      try {
        const res = await fetch("/api/workspace/design", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            rootDir: targetRoot,
            task: trimmedTask,
            persist: persistDelta,
          }),
        });
        const data = (await res.json()) as WorkspaceDesignApiResponse & { readonly error?: string };
        if (!res.ok || !data.ok) {
          setGlobalError(data.error ?? `Contract design failed (HTTP ${res.status})`);
          return;
        }
        setContract(data.contract);
        setDesignDurationMs(data.durationMs);
        setContractPersisted(data.persisted);
        if (data.contract.impactedFiles.length > 0) {
          setCheckFilePath(data.contract.impactedFiles[0] ?? "");
        }
      } catch (err) {
        setGlobalError(err instanceof Error ? err.message : "Failed to design workspace delta");
      } finally {
        setDesigning(false);
      }
    },
    [inspectData?.rootDir, rootDir, taskPrompt],
  );

  const handleDesignSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void runDesign(false);
  };

  const handleCheckSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const targetRoot = (inspectData?.rootDir ?? rootDir).trim();
    if (targetRoot.length === 0) {
      setPathError("Scan a local repository path first.");
      pathInputRef.current?.focus();
      return;
    }
    const trimmedFile = checkFilePath.trim();
    if (trimmedFile.length === 0) {
      setCheckError("Provide a relative or absolute TypeScript file path inside the repository.");
      checkFileInputRef.current?.focus();
      return;
    }

    setCheckError(null);
    setGlobalError(null);
    setChecking(true);
    try {
      const payload: {
        readonly rootDir: string;
        readonly filePath: string;
        readonly candidateSource?: string;
      } = {
        rootDir: targetRoot,
        filePath: trimmedFile,
        ...(candidateSource.trim().length > 0 ? { candidateSource } : {}),
      };
      const res = await fetch("/api/workspace/check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = (await res.json()) as WorkspaceCheckApiResponse & { readonly error?: string };
      if (!res.ok || !data.ok) {
        setCheckError(data.error ?? `Pre-write check failed (HTTP ${res.status})`);
        return;
      }
      setCheckResult(data);
      onCheckLatency?.(data.durationMs);
    } catch (err) {
      setCheckError(err instanceof Error ? err.message : "Failed to run candidate check");
    } finally {
      setChecking(false);
    }
  };

  const activePreset = presets.find((p) => p.rootDir === rootDir) ?? presets[0];
  const examplePrompts =
    activePreset && activePreset.sampleTasks.length > 0
      ? activePreset.sampleTasks
      : DEFAULT_EXAMPLE_TASKS;

  const visiblePorts = (inspectData?.ports ?? []).filter(
    (p) => selectedKindFilter === "all" || p.kind === selectedKindFilter,
  );

  return (
    <div className="flex flex-col gap-5">
      {/* Header & Workspace Selector */}
      <section className="flex flex-col gap-3">
        <div className="flex flex-col gap-1">
          <span className="font-mono text-[10px] font-medium uppercase tracking-[0.14em] text-primary">
            [03] LIVE LOCAL REPO STUDIO
          </span>
          <h2 className="text-xl font-semibold tracking-tight text-foreground sm:text-2xl">
            Inspect any local repository &amp; design State_&#123;n+1&#125; contracts
          </h2>
          <p className="max-w-2xl text-xs text-muted-foreground sm:text-sm">
            Zero-config AST port discovery runs strictly read-only on loopback until you explicitly
            initialize <code className="font-mono text-foreground">.aileron/</code>.
          </p>
        </div>

        <Card variant="plate">
          <CardHeader className="pb-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <CardTitle id={scanHeadingId} className="flex items-center gap-2 font-mono text-xs uppercase tracking-[0.12em]">
                <FolderSearch className="h-4 w-4 text-primary" aria-hidden="true" />
                Workspace Target
              </CardTitle>
              <div className="flex flex-wrap items-center gap-1.5">
                {inspectData && (
                  <Badge variant={inspectData.initialized ? "success" : "outline"}>
                    {inspectData.initialized
                      ? `.AILERON ACTIVE (${inspectData.stateVersion})`
                      : "READ-ONLY PREVIEW"}
                  </Badge>
                )}
                {inspectData && (
                  <Badge variant="default">
                    {inspectData.invariantsCount} LOCKED INVARIANTS
                  </Badge>
                )}
              </div>
            </div>
          </CardHeader>

          <CardContent className="flex flex-col gap-3">
            <form
              aria-labelledby={scanHeadingId}
              onSubmit={handleScanSubmit}
              className="flex flex-col gap-2.5"
              noValidate
            >
              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor={pathInputId}
                  className="font-mono text-[10px] uppercase tracking-[0.12em] text-muted-foreground"
                >
                  Local Repository Directory
                </label>
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                  <Input
                    ref={pathInputRef}
                    id={pathInputId}
                    name="rootDir"
                    type="text"
                    value={rootDir}
                    onChange={(e) => {
                      setRootDir(e.target.value);
                      if (pathError) setPathError(null);
                    }}
                    placeholder="/path/to/local/repo/src"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    aria-invalid={pathError ? "true" : undefined}
                    aria-describedby={pathError ? pathErrorId : undefined}
                    required
                    className="flex-1"
                  />

                  <div className="flex shrink-0 flex-wrap items-center gap-2">
                    <Button type="submit" disabled={scanning || initializing}>
                      {scanning ? (
                        <>
                          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                          Scanning...
                        </>
                      ) : (
                        <>
                          <FolderSearch className="h-3.5 w-3.5" aria-hidden="true" />
                          Scan Read-Only
                        </>
                      )}
                    </Button>

                    <Button
                      type="button"
                      variant="outline"
                      disabled={scanning || initializing}
                      onClick={handleInitClick}
                    >
                      {initializing ? (
                        <>
                          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                          Initializing...
                        </>
                      ) : (
                        <>
                          <Database className="h-3.5 w-3.5" aria-hidden="true" />
                          Init .aileron/
                        </>
                      )}
                    </Button>
                  </div>
                </div>
                {pathError && (
                  <p id={pathErrorId} role="alert" className="text-xs font-medium text-destructive">
                    {pathError}
                  </p>
                )}
              </div>

              {presets.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="mr-1 font-mono text-[10px] uppercase tracking-[0.12em] text-muted-foreground">
                    Presets:
                  </span>
                  {presets.map((preset) => {
                    const active = rootDir === preset.rootDir;
                    return (
                      <Button
                        key={preset.id}
                        type="button"
                        size="sm"
                        variant={active ? "outline" : "secondary"}
                        aria-pressed={active}
                        disabled={scanning || initializing}
                        onClick={() => handlePresetClick(preset)}
                        className={
                          active
                            ? "border-primary bg-accent text-accent-foreground"
                            : undefined
                        }
                      >
                        {preset.label}
                      </Button>
                    );
                  })}
                </div>
              )}
            </form>
          </CardContent>
        </Card>
      </section>

      {globalError && (
        <Alert variant="destructive">
          <AlertTitle className="flex items-center gap-1.5">
            <ShieldAlert className="h-3.5 w-3.5" aria-hidden="true" />
            Workspace Engine Notice
          </AlertTitle>
          <AlertDescription>{globalError}</AlertDescription>
        </Alert>
      )}

      {/* 4 Flat Crisp KPI Cards -- NO corner brackets */}
      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4" aria-live="polite">
        <Card variant="plain" className="px-3.5 py-2.5">
          <div className="font-mono text-[10px] uppercase tracking-[0.1em] text-muted-foreground">
            Files Scanned
          </div>
          <div className="mt-0.5 font-mono text-lg font-semibold tabular-nums text-foreground">
            {inspectData ? inspectData.filesScanned : "--"}
          </div>
        </Card>

        <Card variant="plain" className="px-3.5 py-2.5">
          <div className="font-mono text-[10px] uppercase tracking-[0.1em] text-muted-foreground">
            Auto-Bound Ports
          </div>
          <div className="mt-0.5 font-mono text-lg font-semibold tabular-nums text-primary">
            {inspectData ? inspectData.portsCount : "--"}
          </div>
        </Card>

        <Card variant="plain" className="px-3.5 py-2.5">
          <div className="font-mono text-[10px] uppercase tracking-[0.1em] text-muted-foreground">
            Entities
          </div>
          <div className="mt-0.5 font-mono text-lg font-semibold tabular-nums text-foreground">
            {inspectData ? inspectData.entitiesCount : "--"}
          </div>
        </Card>

        <Card variant="plain" className="px-3.5 py-2.5">
          <div className="font-mono text-[10px] uppercase tracking-[0.1em] text-muted-foreground">
            Scan Time
          </div>
          <div className="mt-0.5 font-mono text-lg font-semibold tabular-nums text-ok">
            {inspectData ? `${Math.max(1, Math.round(inspectData.durationMs))} ms` : "--"}
          </div>
        </Card>
      </div>

      {/* Primary Plate Card 1: Auto-Discovered Port & Channel Map */}
      <Card variant="plate">
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="flex items-center gap-2 font-mono text-xs uppercase tracking-[0.12em]">
              <Layers className="h-4 w-4 text-primary" aria-hidden="true" />
              Auto-Discovered Port &amp; Channel Map
            </CardTitle>
            {inspectData && (
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge variant="outline">
                  {inspectData.channelEdgeCount} CHANNEL EDGES
                </Badge>
                <Badge variant="default">
                  SHOWING {visiblePorts.length} / {inspectData.portsCount}
                </Badge>
              </div>
            )}
          </div>
          <CardDescription>
            Zero-config I/O ports grouped by kind (<span translate="no">db / http / fs / cache / mq / process / ext</span>)
          </CardDescription>
        </CardHeader>

        <CardContent className="flex flex-col gap-3">
          {/* Grouped Kind Badges / Filter */}
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant={selectedKindFilter === "all" ? "outline" : "secondary"}
              aria-pressed={selectedKindFilter === "all"}
              onClick={() => setSelectedKindFilter("all")}
              className={
                selectedKindFilter === "all"
                  ? "border-primary bg-accent text-accent-foreground"
                  : undefined
              }
            >
              ALL ({inspectData?.portsCount ?? 0})
            </Button>
            {PORT_KIND_ORDER.map((kind) => {
              const count = inspectData?.portsByKind[kind] ?? 0;
              const active = selectedKindFilter === kind;
              return (
                <Button
                  key={kind}
                  type="button"
                  size="sm"
                  variant={active ? "outline" : "secondary"}
                  aria-pressed={active}
                  onClick={() => setSelectedKindFilter(kind)}
                  className={
                    active ? "border-primary bg-accent text-accent-foreground" : undefined
                  }
                >
                  <span translate="no">{kind.toUpperCase()}</span>
                  <span className="tabular-nums">({count})</span>
                </Button>
              );
            })}
          </div>

          {inspectData && visiblePorts.length > 0 ? (
            <Table captionId={portsCaptionId}>
              <TableCaption id={portsCaptionId}>
                Top {visiblePorts.length} discovered I/O ports and operations in{" "}
                <span translate="no">{inspectData.rootDir}</span>
              </TableCaption>
              <TableHeader>
                <TableRow>
                  <TableHead scope="col">Port ID</TableHead>
                  <TableHead scope="col">Kind</TableHead>
                  <TableHead scope="col">Operations</TableHead>
                  <TableHead scope="col">Source File</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {visiblePorts.map((port) => (
                  <TableRow key={`${port.portId}-${port.filePath}-${port.line}`}>
                    <TableHead
                      scope="row"
                      className="font-mono text-xs font-semibold text-foreground"
                      translate="no"
                    >
                      {port.portId}
                    </TableHead>
                    <TableCell>
                      <Badge variant={kindBadgeVariant(port.kind)}>{port.kind}</Badge>
                    </TableCell>
                    <TableCell className="font-mono text-[11px] text-muted-foreground" translate="no">
                      {port.operations.length > 0
                        ? port.operations.slice(0, 6).join(", ")
                        : port.category}
                    </TableCell>
                    <TableCell className="font-mono text-[11px] text-muted-foreground" translate="no">
                      {port.filePath}:{port.line}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          ) : (
            <div className="border border-border bg-background px-4 py-3 text-xs text-muted-foreground">
              {inspectData
                ? `No discovered ports match kind filter "${selectedKindFilter}".`
                : 'Click "Scan Read-Only" to discover live repository ports without modifying disk.'}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Primary Plate Card 2: Design State_{n+1} Contract & Quick Candidate Check */}
      <Card variant="plate">
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle id={designHeadingId} className="flex items-center gap-2 font-mono text-xs uppercase tracking-[0.12em]">
              <Sparkles className="h-4 w-4 text-primary" aria-hidden="true" />
              Design State_&#123;n+1&#125; Contract
            </CardTitle>
            {contract && (
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge variant="accent">{contract.deltaId}</Badge>
                {designDurationMs !== null && (
                  <Badge variant="success">{designDurationMs.toFixed(1)} MS</Badge>
                )}
                {contractPersisted && <Badge variant="outline">ACTIVE DELTA</Badge>}
              </div>
            )}
          </div>
          <CardDescription>
            Translate an engineering task into deterministic impacted files, blast radius, and
            allowed / forbidden / no-N+1 port contracts.
          </CardDescription>
        </CardHeader>

        <CardContent className="flex flex-col gap-4">
          <form
            aria-labelledby={designHeadingId}
            onSubmit={handleDesignSubmit}
            className="flex flex-col gap-3"
            noValidate
          >
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="mr-1 font-mono text-[10px] uppercase tracking-[0.12em] text-muted-foreground">
                Examples:
              </span>
              {examplePrompts.slice(0, 2).map((example) => (
                <Button
                  key={example.id}
                  type="button"
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    setTaskPrompt(example.task);
                    if (taskError) setTaskError(null);
                  }}
                >
                  {example.label}
                </Button>
              ))}
            </div>

            <div className="flex flex-col gap-1.5">
              <label
                htmlFor={taskInputId}
                className="font-mono text-[10px] uppercase tracking-[0.12em] text-muted-foreground"
              >
                Change Intent / Behavioral Requirement
              </label>
              <textarea
                ref={taskTextareaRef}
                id={taskInputId}
                name="task"
                rows={3}
                value={taskPrompt}
                onChange={(e) => {
                  setTaskPrompt(e.target.value);
                  if (taskError) setTaskError(null);
                }}
                placeholder="Describe the feature or refactor (e.g. forbid db writes, enforce parallel Promise.all, no sequential N+1 loops)"
                aria-invalid={taskError ? "true" : undefined}
                aria-describedby={taskError ? taskErrorId : undefined}
                required
                className="w-full border border-input bg-background p-3 font-mono text-xs leading-relaxed text-foreground placeholder:text-muted-foreground focus-visible:border-primary focus-visible:outline-2 focus-visible:outline-offset-[-1px] focus-visible:outline-ring"
              />
              {taskError && (
                <p id={taskErrorId} role="alert" className="text-xs font-medium text-destructive">
                  {taskError}
                </p>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <Button type="submit" disabled={designing}>
                {designing ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                    Designing...
                  </>
                ) : (
                  <>
                    <Zap className="h-3.5 w-3.5" aria-hidden="true" />
                    Design Delta
                  </>
                )}
              </Button>

              {inspectData?.initialized && (
                <Button
                  type="button"
                  variant="outline"
                  disabled={designing}
                  onClick={() => void runDesign(true)}
                >
                  Save to .aileron/active-delta.json
                </Button>
              )}
            </div>
          </form>

          {contract && (
            <div className="flex flex-col gap-4" aria-live="polite">
              {/* Scannable 1-line Contract Verdict Strip (raw spec moved behind <details>) */}
              <div className="flex flex-wrap items-center justify-between gap-2 border border-border bg-secondary/40 px-3.5 py-2.5 text-xs text-foreground">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono font-semibold text-primary">
                    State_{contract.baseStateVersion} -&gt; State_{contract.targetStateVersion}
                  </span>
                  <span className="text-muted-foreground">|</span>
                  <span>
                    <strong className="font-semibold">{contract.impactedFiles.length}</strong>{" "}
                    {contract.impactedFiles.length === 1 ? "file" : "files"} to edit
                  </span>
                  <span className="text-muted-foreground">|</span>
                  <span>
                    <strong className="font-semibold">{contract.blastRadiusFiles.length}</strong>{" "}
                    downstream
                  </span>
                  <span className="text-muted-foreground">|</span>
                  <span className="text-ok">
                    <strong className="font-semibold">{contract.proposedAllowedPorts.length}</strong>{" "}
                    allowed
                  </span>
                  <span className="text-muted-foreground">|</span>
                  <span className="text-destructive">
                    <strong className="font-semibold">{contract.proposedForbiddenPorts.length}</strong>{" "}
                    blocked
                  </span>
                </div>
                {(contract.conflicts?.length ?? 0) > 0 && (
                  <Badge variant="warning">
                    {contract.conflicts?.length} INVARIANT CONFLICT
                    {contract.conflicts?.length === 1 ? "" : "S"}
                  </Badge>
                )}
              </div>

              {(contract.conflicts?.length ?? 0) > 0 && (
                <div className="flex flex-col gap-1 border border-warn/40 bg-warn/10 px-3.5 py-2.5 text-xs text-foreground">
                  <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.12em] text-warn">
                    Locked Invariant Conflicts ({contract.conflicts?.length ?? 0})
                  </span>
                  <ul className="flex flex-col gap-1 text-[11px] text-foreground">
                    {(contract.conflicts ?? []).slice(0, 5).map((c, idx) => (
                      <li key={`${c.filePath}-${c.portId}-${idx}`}>
                        <code className="font-mono font-semibold" translate="no">
                          {c.portId}
                        </code>{" "}
                        in{" "}
                        <code className="font-mono" translate="no">
                          {c.filePath}
                        </code>
                        : {c.detail}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {/* Impacted & Blast Radius Files */}
              <div className="grid gap-3 md:grid-cols-2">
                <div className="flex flex-col gap-2 border border-border bg-background p-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 font-mono text-[10px] font-semibold uppercase tracking-[0.12em] text-foreground">
                      <FileCode2 className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
                      Impacted Files
                    </span>
                    <Badge variant="accent">{contract.impactedFiles.length}</Badge>
                  </div>
                  {contract.impactedFiles.length > 0 ? (
                    <ul className="flex flex-col gap-1 font-mono text-[11px] text-foreground" translate="no">
                      {contract.impactedFiles.slice(0, 10).map((f) => (
                        <li key={f} className="flex items-center justify-between gap-2">
                          <span className="truncate">{f}</span>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            onClick={() => setCheckFilePath(f)}
                            className="h-5 px-1.5 text-[9px]"
                          >
                            Use
                          </Button>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <span className="text-xs text-muted-foreground">No specific files matched.</span>
                  )}
                </div>

                <div className="flex flex-col gap-2 border border-border bg-background p-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 font-mono text-[10px] font-semibold uppercase tracking-[0.12em] text-foreground">
                      <AlertTriangle className="h-3.5 w-3.5 text-warn" aria-hidden="true" />
                      Blast Radius (1-Hop)
                    </span>
                    <Badge variant="warning">{contract.blastRadiusFiles.length}</Badge>
                  </div>
                  {contract.blastRadiusFiles.length > 0 ? (
                    <ul className="flex flex-col gap-1 font-mono text-[11px] text-muted-foreground" translate="no">
                      {contract.blastRadiusFiles.slice(0, 10).map((f) => (
                        <li key={f} className="truncate">
                          {f}
                        </li>
                      ))}
                      {contract.blastRadiusFiles.length > 10 && (
                        <li className="text-[10px] text-muted-foreground">
                          +{contract.blastRadiusFiles.length - 10} more downstream files
                        </li>
                      )}
                    </ul>
                  ) : (
                    <span className="text-xs text-muted-foreground">
                      0 downstream 1-hop channel dependents.
                    </span>
                  )}
                </div>
              </div>

              {/* Port Policy Matrix: Allowed / Forbidden / No-N+1 (capped cleanly to 12 badges per box) */}
              <div className="grid gap-3 md:grid-cols-3">
                <div className="flex flex-col gap-2 border border-border bg-background p-3">
                  <span className="inline-flex items-center gap-1.5 font-mono text-[10px] font-semibold uppercase tracking-[0.12em] text-ok">
                    <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                    Allowed Ports ({contract.proposedAllowedPorts.length})
                  </span>
                  <div className="flex flex-wrap gap-1.5">
                    {contract.proposedAllowedPorts.length > 0 ? (
                      <>
                        {contract.proposedAllowedPorts.slice(0, 12).map((p) => (
                          <Badge key={p} variant="success" translate="no">
                            {p}
                          </Badge>
                        ))}
                        {contract.proposedAllowedPorts.length > 12 && (
                          <Badge variant="outline">
                            +{contract.proposedAllowedPorts.length - 12} more
                          </Badge>
                        )}
                      </>
                    ) : (
                      <span className="text-xs text-muted-foreground">None proposed</span>
                    )}
                  </div>
                </div>

                <div className="flex flex-col gap-2 border border-border bg-background p-3">
                  <span className="inline-flex items-center gap-1.5 font-mono text-[10px] font-semibold uppercase tracking-[0.12em] text-destructive">
                    <Ban className="h-3.5 w-3.5" aria-hidden="true" />
                    Blocked Ports ({contract.proposedForbiddenPorts.length})
                  </span>
                  <div className="flex flex-wrap gap-1.5">
                    {contract.proposedForbiddenPorts.length > 0 ? (
                      <>
                        {contract.proposedForbiddenPorts.slice(0, 12).map((p) => (
                          <Badge key={p} variant="destructive" translate="no">
                            {p}
                          </Badge>
                        ))}
                        {contract.proposedForbiddenPorts.length > 12 && (
                          <Badge variant="outline">
                            +{contract.proposedForbiddenPorts.length - 12} more
                          </Badge>
                        )}
                      </>
                    ) : (
                      <span className="text-xs text-muted-foreground">None blocked</span>
                    )}
                  </div>
                </div>

                <div className="flex flex-col gap-2 border border-border bg-background p-3">
                  <span className="inline-flex items-center gap-1.5 font-mono text-[10px] font-semibold uppercase tracking-[0.12em] text-warn">
                    <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
                    No-N+1 Loop Guards ({contract.forbidSequentialLoopPorts.length})
                  </span>
                  <div className="flex flex-wrap gap-1.5">
                    {contract.forbidSequentialLoopPorts.length > 0 ? (
                      <>
                        {contract.forbidSequentialLoopPorts.slice(0, 12).map((p) => (
                          <Badge key={p} variant="warning" translate="no">
                            {p}
                          </Badge>
                        ))}
                        {contract.forbidSequentialLoopPorts.length > 12 && (
                          <Badge variant="outline">
                            +{contract.forbidSequentialLoopPorts.length - 12} more
                          </Badge>
                        )}
                      </>
                    ) : (
                      <span className="text-xs text-muted-foreground">None flagged</span>
                    )}
                  </div>
                </div>
              </div>

              {/* Secondary raw contract details moved behind on-demand native <details> */}
              <details className="group border border-border bg-background">
                <summary className="flex cursor-pointer list-none items-center gap-2 px-3.5 py-2.5 font-mono text-[11px] font-semibold uppercase tracking-[0.12em] text-foreground hover:bg-secondary/50">
                  <ChevronRight
                    className="h-3.5 w-3.5 shrink-0 text-primary transition-transform group-open:rotate-90"
                    aria-hidden="true"
                  />
                  <Code2 className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
                  <span>Formal Contract (S-Expression &amp; Plain Text)</span>
                  <span className="ml-auto font-normal text-muted-foreground">
                    {contract.compactSexp.length} chars
                  </span>
                </summary>
                <Separator />
                <pre
                  className="max-h-64 overflow-auto p-3.5 font-mono text-[11px] leading-relaxed text-muted-foreground"
                  translate="no"
                >
                  {contract.compactSexp}
                </pre>
                <Separator />
                <pre
                  className="max-h-48 overflow-auto bg-secondary/30 p-3.5 font-mono text-[11px] leading-relaxed text-muted-foreground whitespace-pre-wrap"
                  translate="no"
                >
                  {contract.humanSummary}
                </pre>
              </details>
            </div>
          )}

          <Separator />

          {/* Quick Candidate Pre-Write Check Runner */}
          <form
            aria-labelledby={checkHeadingId}
            onSubmit={(e) => void handleCheckSubmit(e)}
            className="flex flex-col gap-3"
            noValidate
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span
                id={checkHeadingId}
                className="inline-flex items-center gap-1.5 font-mono text-[11px] font-semibold uppercase tracking-[0.12em] text-foreground"
              >
                <Terminal className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
                Check Candidate (In-Memory Pre-Write Gate)
              </span>
              {checkResult && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant={checkResult.passed ? "success" : "destructive"}>
                    {checkResult.passed
                      ? "PASS (0 VIOLATIONS)"
                      : `BLOCKED (${checkResult.violations.length})`}
                  </Badge>
                  <Badge variant="outline">
                    {checkResult.cacheHit ? "CACHE HIT" : "FRESH PARSE"}
                  </Badge>
                  {checkResult.activeDeltaId && (
                    <Badge variant="outline" translate="no">
                      {checkResult.activeDeltaId}
                    </Badge>
                  )}
                  <Badge variant="accent">{checkResult.durationMs.toFixed(2)} MS</Badge>
                </div>
              )}
            </div>

            <div className="grid gap-3 md:grid-cols-2">
              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor={checkFileInputId}
                  className="font-mono text-[10px] uppercase tracking-[0.12em] text-muted-foreground"
                >
                  Target File Path (relative to repo root)
                </label>
                <Input
                  ref={checkFileInputRef}
                  id={checkFileInputId}
                  name="filePath"
                  type="text"
                  value={checkFilePath}
                  onChange={(e) => {
                    setCheckFilePath(e.target.value);
                    if (checkError) setCheckError(null);
                  }}
                  placeholder="twin-ui-server.ts"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  aria-invalid={checkError ? "true" : undefined}
                  aria-describedby={checkError ? checkErrorId : undefined}
                  required
                />
              </div>

              <div className="flex items-end">
                <Button type="submit" disabled={checking}>
                  {checking ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                      Checking...
                    </>
                  ) : (
                    <>
                      <Play className="h-3.5 w-3.5" aria-hidden="true" />
                      Check Candidate
                    </>
                  )}
                </Button>
              </div>
            </div>

            <div className="flex flex-col gap-1.5">
              <label
                htmlFor={checkSourceInputId}
                className="font-mono text-[10px] uppercase tracking-[0.12em] text-muted-foreground"
              >
                Optional In-Memory Candidate Source (leave blank to check file on disk)
              </label>
              <textarea
                id={checkSourceInputId}
                name="candidateSource"
                rows={4}
                value={candidateSource}
                onChange={(e) => setCandidateSource(e.target.value)}
                placeholder="// Optional: paste candidate TypeScript edit to evaluate purely in memory before writing to disk"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                className="w-full border border-input bg-background p-3 font-mono text-xs leading-relaxed text-foreground placeholder:text-muted-foreground focus-visible:border-primary focus-visible:outline-2 focus-visible:outline-offset-[-1px] focus-visible:outline-ring"
              />
            </div>

            {checkError && (
              <p id={checkErrorId} role="alert" className="text-xs font-medium text-destructive">
                {checkError}
              </p>
            )}

            {checkResult && (
              <div className="flex flex-col gap-2" aria-live="polite">
                {checkResult.passed ? (
                  <div className="flex items-center gap-2 border border-ok/60 bg-ok-surface/60 px-3.5 py-2.5 text-xs text-foreground">
                    <CheckCircle2 className="h-4 w-4 shrink-0 text-ok" aria-hidden="true" />
                    <span>
                      Passed {checkResult.rulesEvaluated} rule(s) in{" "}
                      <strong className="font-mono">{checkResult.durationMs.toFixed(2)} ms</strong>{" "}
                      ({checkResult.observedPorts.length} observed ports).
                    </span>
                  </div>
                ) : (
                  <ul className="flex flex-col gap-2">
                    {checkResult.violations.map((v, idx) => (
                      <li
                        key={`${v.kind}-${v.portId}-${v.line ?? idx}`}
                        className="flex flex-col gap-1 border border-destructive/70 bg-err-surface/70 px-3.5 py-2.5 text-xs"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-mono font-semibold text-destructive" translate="no">
                            {v.kind} -- {v.portId}
                            {v.line !== undefined ? ` (L${v.line})` : ""}
                          </span>
                          <Badge variant="destructive">{v.ruleId}</Badge>
                        </div>
                        <span className="text-foreground">{v.detail}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </form>
        </CardContent>
      </Card>
    </div>
  );
}
