import { Moon, Sun } from "lucide-react";
import { useEffect, useState } from "react";
import { LoadChaosTab } from "@/components/LoadChaosTab";
import { LocalWorkspaceTab } from "@/components/LocalWorkspaceTab";
import { VerifyChangeTab } from "@/components/VerifyChangeTab";
import { AileronMark } from "@/components/ui/aileron-mark";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type { HealthApiResponse } from "@/types/api";

type ThemeMode = "light" | "dark";

function useAileronTheme() {
  const [mode, setMode] = useState<ThemeMode>(() => {
    try {
      const saved = localStorage.getItem("aileron-theme");
      if (saved === "dark") return "dark";
    } catch {
      // ignore storage failure
    }
    return "light";
  });

  useEffect(() => {
    const html = document.documentElement;
    html.classList.remove("light", "dark");
    html.classList.add(mode);

    const csMeta = document.querySelector('meta[name="color-scheme"]');
    if (csMeta) csMeta.setAttribute("content", mode);

    const themeMeta = document.getElementById("meta-theme-color");
    if (themeMeta) {
      themeMeta.setAttribute("content", mode === "dark" ? "#04080f" : "#f7f7f4");
    }

    try {
      localStorage.setItem("aileron-theme", mode);
    } catch {
      // ignore storage failure
    }
  }, [mode]);

  useEffect(() => {
    const onStorage = (ev: StorageEvent) => {
      if (ev.key === "aileron-theme" && (ev.newValue === "light" || ev.newValue === "dark")) {
        setMode(ev.newValue);
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const toggle = () => setMode((prev) => (prev === "dark" ? "light" : "dark"));
  return { mode, toggle };
}

export function App() {
  const { mode, toggle } = useAileronTheme();
  const [health, setHealth] = useState<HealthApiResponse | null>(null);
  const [lastLatencyMs, setLastLatencyMs] = useState<number | null>(null);

  useEffect(() => {
    void (async () => {
      try {
        const res = await fetch("/api/health");
        if (res.ok) {
          setHealth((await res.json()) as HealthApiResponse);
        }
      } catch {
        // leave offline indicator
      }
    })();
  }, []);

  const latencyPill =
    lastLatencyMs !== null
      ? `VALIDATED ${Math.max(1, Math.round(lastLatencyMs))} MS`
      : "VALIDATED <5 MS";

  return (
    <div className="flex min-h-screen flex-col">
      <header className="border-b border-border bg-card">
        <div className="mx-auto flex max-w-5xl items-center justify-between gap-3 px-4 py-2.5">
          <div className="flex items-center gap-2.5">
            <AileronMark />
            <span
              translate="no"
              className="font-mono text-[11px] font-semibold uppercase tracking-[0.14em] text-foreground"
            >
              AILERON
            </span>
            <span className="text-border">/</span>
            <span className="font-mono text-[11px] uppercase tracking-[0.1em] text-muted-foreground">
              Twin Studio
            </span>
          </div>

          <div className="flex items-center gap-2">
            <Badge variant={health?.ok ? "accent" : "default"}>LOCAL ENGINE</Badge>
            <Badge variant="success" className="hidden sm:inline-flex">
              {latencyPill}
            </Badge>
            <Button
              type="button"
              variant="outline"
              size="icon"
              onClick={toggle}
              aria-label={mode === "dark" ? "Switch to light theme" : "Switch to dark theme"}
              title={mode === "dark" ? "Light theme" : "Dark theme"}
            >
              {mode === "dark" ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
            </Button>
          </div>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col px-4 py-5">
        <Tabs defaultValue="verify" className="flex flex-col gap-5">
          <TabsList aria-label="Aileron Twin Studio views">
            <TabsTrigger value="verify">[01] VERIFY CHANGE</TabsTrigger>
            <TabsTrigger value="chaos">[02] LOAD &amp; CHAOS</TabsTrigger>
            <TabsTrigger value="workspace">[03] LOCAL REPO</TabsTrigger>
          </TabsList>

          <TabsContent value="verify">
            <VerifyChangeTab onValidationLatency={setLastLatencyMs} />
          </TabsContent>

          <TabsContent value="chaos">
            <LoadChaosTab />
          </TabsContent>

          <TabsContent value="workspace">
            <LocalWorkspaceTab onCheckLatency={setLastLatencyMs} />
          </TabsContent>
        </Tabs>
      </main>

      <footer className="border-t border-border bg-card">
        <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-2 px-4 py-2.5 font-mono text-[10px] uppercase tracking-[0.12em] text-muted-foreground">
          <span translate="no">AILERON TECHNOLOGIES SAS</span>
          <span>100% LOCAL LOOPBACK -- ZERO EXTERNAL CDN</span>
        </div>
      </footer>
    </div>
  );
}
