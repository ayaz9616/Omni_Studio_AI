import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  BookOpen,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  Download,
  ExternalLink,
  FileText,
  Globe,
  Layers,
  Loader2,
  Play,
  RefreshCw,
  Search,
  Sparkles,
  Square,
} from "lucide-react";
import { api, streamSSE } from "../../api/client";
import { useAppStore } from "../../store/appStore";
import type { SwarmRun } from "../../types";
import { MarkdownRenderer } from "../../components/chat/MarkdownRenderer";
import { ModelPicker } from "../../components/common/ModelPicker";

type Depth = "quick" | "standard" | "deep";

interface ResearchStep {
  id?: string;
  stage?: string;
  phase?: string;
  name?: string;
  title?: string;
  status?: string;
  detail?: string;
  summary?: string;
  output?: string;
}

interface ResearchSource {
  id?: string | number;
  title?: string;
  url?: string;
  domain?: string;
  snippet?: string;
}

const DEPTH_OPTIONS: Array<{ id: Depth; label: string; desc: string }> = [
  { id: "quick", label: "Quick", desc: "Fast scan & brief" },
  { id: "standard", label: "Standard", desc: "Balanced multi-source" },
  { id: "deep", label: "Deep", desc: "Exhaustive cited report" },
];

const PIPELINE_STAGES = [
  { id: "plan", label: "Plan", match: ["plan", "decompose", "query"], icon: Layers },
  { id: "search", label: "Search", match: ["search", "discover", "web"], icon: Search },
  { id: "read", label: "Read Pages", match: ["read", "fetch", "scrape", "crawl"], icon: BookOpen },
  { id: "analyze", label: "Analyze", match: ["analyz", "extract", "synthes", "verify"], icon: Sparkles },
  { id: "compile", label: "Compile Report", match: ["compil", "report", "write", "final"], icon: FileText },
];

function extractRuns(payload: unknown): SwarmRun[] {
  if (Array.isArray(payload)) return payload as SwarmRun[];
  if (payload && typeof payload === "object") {
    const obj = payload as Record<string, unknown>;
    if (Array.isArray(obj.runs)) return obj.runs as SwarmRun[];
    if (Array.isArray(obj.items)) return obj.items as SwarmRun[];
  }
  return [];
}

function getDomain(url?: string, fallback?: string): string {
  if (fallback) return fallback;
  if (!url) return "source";
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

function statusPill(status?: string): { cls: string; label: string } {
  const s = (status || "queued").toLowerCase();
  if (s === "completed" || s === "done") return { cls: "border-emerald-500/30 bg-emerald-500/15 text-emerald-300", label: "Done" };
  if (s === "running") return { cls: "border-cyan-500/30 bg-cyan-500/15 text-cyan-200", label: "Running" };
  if (s === "failed" || s === "error") return { cls: "border-rose-500/30 bg-rose-500/15 text-rose-300", label: "Failed" };
  if (s === "cancelled") return { cls: "border-amber-500/30 bg-amber-500/15 text-amber-300", label: "Cancelled" };
  return { cls: "border-white/10 bg-zinc-800/80 text-zinc-400", label: "Queued" };
}

export function ResearchPage() {
  const selectedModelId = useAppStore((s) => s.selectedModelId);
  const openCanvas = useAppStore((s) => s.openCanvas);
  const pushToast = useAppStore((s) => s.pushToast);

  const [runs, setRuns] = useState<SwarmRun[]>([]);
  const [loading, setLoading] = useState(false);
  const [activeRun, setActiveRun] = useState<SwarmRun | null>(null);
  const [query, setQuery] = useState("");
  const [depth, setDepth] = useState<Depth>("standard");
  const [modelId, setModelId] = useState(selectedModelId || "");
  const [background, setBackground] = useState(false);
  const [starting, setStarting] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");
  const [copied, setCopied] = useState(false);

  const abortRef = useRef<AbortController | null>(null);

  const notify = useCallback(
    (msg: string, type: "info" | "success" | "error" | "warning" = "info") => {
      pushToast(msg, undefined, type);
    },
    [pushToast]
  );

  const loadRuns = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.get<unknown>("/research/runs");
      const list = extractRuns(res);
      setRuns(list);
      setActiveRun((prev) => {
        if (!prev) return list[0] || null;
        return list.find((r) => r.id === prev.id) || prev;
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Failed to load research runs.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadRuns();
    return () => abortRef.current?.abort();
  }, [loadRuns]);

  const subscribeStream = useCallback(async (runId: string) => {
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    try {
      await streamSSE(`/research/runs/${runId}/stream`, {
        method: "GET",
        signal: ctrl.signal,
        onEvent: (event, data) => {
          const payload = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
          if (event === "init" || event === "run" || payload.run) {
            const updated = (payload.run || payload) as SwarmRun;
            setActiveRun(updated);
            setRuns((prev) => [updated, ...prev.filter((r) => r.id !== updated.id)]);
          } else if (event === "step") {
            const step = (payload.step && typeof payload.step === "object" ? payload.step : payload) as ResearchStep;
            setActiveRun((prev) => {
              if (!prev || prev.id !== runId) return prev;
              const list = [...((prev.steps || []) as ResearchStep[])];
              const key = step.id || step.stage || step.name || step.title;
              const idx = list.findIndex((s) => (s.id || s.stage || s.name || s.title) === key);
              if (idx >= 0) list[idx] = { ...list[idx], ...step };
              else list.push(step);
              return { ...prev, steps: list as SwarmRun["steps"], status: "running" };
            });
          } else if (event === "sources" && Array.isArray(payload.sources)) {
            setActiveRun((prev) =>
              prev && prev.id === runId ? { ...prev, sources: payload.sources as SwarmRun["sources"] } : prev
            );
          } else if (event === "source") {
            const src = payload as ResearchSource;
            setActiveRun((prev) => {
              if (!prev || prev.id !== runId) return prev;
              const sources = [...((prev.sources || []) as ResearchSource[])];
              if (!sources.some((s) => s.url && s.url === src.url)) {
                sources.push(src);
              }
              return { ...prev, sources: sources as SwarmRun["sources"] };
            });
          } else if (event === "token" && payload.delta) {
            const delta = String(payload.delta);
            setActiveRun((prev) =>
              prev && prev.id === runId ? { ...prev, final_output: (prev.final_output || "") + delta } : prev
            );
          } else if (event === "done") {
            void api
              .get<SwarmRun | { run: SwarmRun }>(`/research/runs/${runId}`)
              .then((r) => {
                const unwrapped = "run" in (r as Record<string, unknown>) ? (r as { run: SwarmRun }).run : (r as SwarmRun);
                setActiveRun(unwrapped);
                setRuns((prev) => [unwrapped, ...prev.filter((x) => x.id !== unwrapped.id)]);
              })
              .catch(() => {});
          } else if (event === "error") {
            const msg = String(payload.message || "Research failed.");
            setErrorMsg(msg);
            setActiveRun((prev) => (prev && prev.id === runId ? { ...prev, status: "failed", error: msg } : prev));
          }
        },
      });
    } catch {
      if (!ctrl.signal.aborted) {
        void api
          .get<SwarmRun | { run: SwarmRun }>(`/research/runs/${runId}`)
          .then((r) => {
            const unwrapped = "run" in (r as Record<string, unknown>) ? (r as { run: SwarmRun }).run : (r as SwarmRun);
            setActiveRun(unwrapped);
            setRuns((prev) => [unwrapped, ...prev.filter((x) => x.id !== unwrapped.id)]);
          })
          .catch(() => {});
      }
    }
  }, []);

  const handleStart = async () => {
    if (!query.trim()) return;
    setErrorMsg("");
    setStarting(true);
    try {
      const res = await api.post<{ run?: SwarmRun } & Partial<SwarmRun>>("/research/runs", {
        query: query.trim(),
        depth,
        model_id: modelId || undefined,
        background,
      });
      const run = (res.run || res) as SwarmRun;
      setActiveRun(run);
      setRuns((prev) => [run, ...prev.filter((r) => r.id !== run.id)]);
      notify(background ? "Deep research queued in background" : "Deep research started", "success");
      if (run.id && (!background || run.status === "running" || run.status === "queued")) {
        void subscribeStream(run.id);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Failed to start research.");
    } finally {
      setStarting(false);
    }
  };

  const handleCancel = async () => {
    if (!activeRun?.id) return;
    abortRef.current?.abort();
    try {
      await api.post(`/research/runs/${activeRun.id}/cancel`);
      setActiveRun((prev) => (prev ? { ...prev, status: "cancelled" } : prev));
      setRuns((prev) => prev.map((r) => (r.id === activeRun.id ? { ...r, status: "cancelled" } : r)));
      notify("Research run cancelled", "info");
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Cancel failed.");
    }
  };

  const steps = useMemo(() => (activeRun?.steps || []) as ResearchStep[], [activeRun]);
  const sources = useMemo(() => (activeRun?.sources || []) as ResearchSource[], [activeRun]);

  const stageState = (stageId: string, matches: string[]): "pending" | "running" | "done" | "error" => {
    if (!activeRun) return "pending";
    const found = steps.find((s) => {
      const hay = `${s.stage || ""} ${s.phase || ""} ${s.name || ""} ${s.title || ""}`.toLowerCase();
      return matches.some((m) => hay.includes(m));
    });
    if (found) {
      const st = (found.status || "").toLowerCase();
      if (st === "failed" || st === "error") return "error";
      if (st === "running") return "running";
      return "done";
    }
    if (activeRun.status === "completed") return "done";
    if (activeRun.status === "failed" && stageId === "compile") return "error";
    return "pending";
  };

  const isRunning = activeRun?.status === "running" || activeRun?.status === "queued";

  const handleCopy = () => {
    if (!activeRun?.final_output) return;
    void navigator.clipboard.writeText(activeRun.final_output);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  };

  const normalizedCitations = useMemo(
    () =>
      sources.map((s, idx) => ({
        id: s.id ?? idx + 1,
        title: s.title || s.domain || s.url || `Source ${idx + 1}`,
        url: s.url || null,
        snippet: s.snippet || "",
      })),
    [sources]
  );

  const handleOpenCanvas = () => {
    if (!activeRun?.final_output) return;
    const now = new Date().toISOString();
    openCanvas({
      id: `research-${activeRun.id}`,
      title: `Research: ${activeRun.task.slice(0, 48)}`,
      kind: "markdown",
      language: "markdown",
      current_content: activeRun.final_output,
      current_version: 1,
      created_at: activeRun.created_at || now,
      updated_at: activeRun.completed_at || now,
    });
  };

  const handleDownload = () => {
    if (!activeRun?.final_output) return;
    const blob = new Blob([activeRun.final_output], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `research-${activeRun.id.slice(0, 8)}.md`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-zinc-950 text-zinc-100 lg:flex-row">
      {/* History Sidebar */}
      <aside className="flex w-full shrink-0 flex-col border-b border-white/10 bg-zinc-900/40 lg:w-72 lg:border-b-0 lg:border-r">
        <div className="flex items-center justify-between border-b border-white/10 px-4 py-3.5">
          <div className="flex items-center gap-2">
            <BookOpen className="h-4 w-4 text-cyan-400" />
            <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-300">Research Runs</h2>
          </div>
          <button
            type="button"
            onClick={() => void loadRuns()}
            className="rounded-lg p-1.5 text-zinc-400 hover:bg-white/5 hover:text-zinc-200"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          </button>
        </div>

        <div className="flex max-h-48 flex-1 flex-col gap-1.5 overflow-y-auto p-3 lg:max-h-none">
          {runs.length === 0 ? (
            <div className="rounded-xl border border-dashed border-white/10 p-4 text-center text-xs text-zinc-500">
              No deep research reports yet.
            </div>
          ) : (
            runs.map((run) => {
              const badge = statusPill(run.status);
              return (
                <button
                  key={run.id}
                  type="button"
                  onClick={() => setActiveRun(run)}
                  className={`flex flex-col gap-1 rounded-xl border p-3 text-left transition ${
                    activeRun?.id === run.id
                      ? "border-cyan-500/40 bg-cyan-500/10"
                      : "border-white/5 bg-zinc-900/60 hover:border-white/15"
                  }`}
                >
                  <p className="line-clamp-2 text-xs font-medium text-zinc-200">{run.task}</p>
                  <div className="flex items-center justify-between text-[10px]">
                    <span className={`rounded-full border px-1.5 py-0.5 ${badge.cls}`}>{badge.label}</span>
                    <span className="flex items-center gap-1 text-zinc-500">
                      <Clock className="h-2.5 w-2.5" />
                      {new Date(run.created_at).toLocaleDateString()}
                    </span>
                  </div>
                </button>
              );
            })
          )}
        </div>
      </aside>

      {/* Main Content */}
      <main className="flex-1 overflow-y-auto p-5 lg:p-7">
        <div className="mx-auto flex max-w-5xl flex-col gap-6">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div>
              <h1 className="flex items-center gap-2.5 text-xl font-semibold text-white">
                <Globe className="h-5 w-5 text-cyan-400" />
                Deep Research Studio
              </h1>
              <p className="mt-1 text-xs text-zinc-400">
                Autonomous web planning, page reading, cross-verification, and cited Markdown synthesis.
              </p>
            </div>
            <ModelPicker value={modelId} onChange={setModelId} compact />
          </div>

          {errorMsg && (
            <div className="flex items-center gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-2.5 text-xs text-rose-200">
              <AlertCircle className="h-4 w-4 shrink-0" />
              <span>{errorMsg}</span>
            </div>
          )}

          {/* Query Box */}
          <section className="rounded-2xl border border-white/10 bg-zinc-900/70 p-4 shadow-lg">
            <textarea
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              rows={2}
              placeholder="What topic should I research in depth? (e.g. State of open-weight reasoning models in 2026)"
              className="w-full resize-none rounded-xl border border-white/10 bg-zinc-950/90 p-3 text-sm text-zinc-100 placeholder-zinc-500 outline-none focus:border-cyan-500/50"
            />
            <div className="mt-3.5 flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2">
                {DEPTH_OPTIONS.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setDepth(opt.id)}
                    className={`rounded-xl border px-3 py-1.5 text-left transition ${
                      depth === opt.id
                        ? "border-cyan-500/40 bg-cyan-500/15 text-cyan-100"
                        : "border-white/10 bg-zinc-950/60 text-zinc-400 hover:text-zinc-200"
                    }`}
                  >
                    <div className="text-xs font-semibold">{opt.label}</div>
                    <div className="text-[10px] opacity-75">{opt.desc}</div>
                  </button>
                ))}
              </div>

              <div className="flex items-center gap-3">
                <label className="flex cursor-pointer items-center gap-1.5 text-xs text-zinc-400">
                  <input
                    type="checkbox"
                    checked={background}
                    onChange={(e) => setBackground(e.target.checked)}
                    className="accent-cyan-500"
                  />
                  Background
                </label>
                {isRunning && (
                  <button
                    type="button"
                    onClick={() => void handleCancel()}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-rose-500/40 bg-rose-500/15 px-3.5 py-2 text-xs font-semibold text-rose-200 hover:bg-rose-500/25"
                  >
                    <Square className="h-3.5 w-3.5" /> Cancel
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void handleStart()}
                  disabled={starting || !query.trim()}
                  className="inline-flex items-center gap-2 rounded-xl bg-cyan-600 px-4 py-2 text-xs font-semibold text-white shadow-lg shadow-cyan-600/20 hover:bg-cyan-500 disabled:opacity-40"
                >
                  {starting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
                  Start Research
                </button>
              </div>
            </div>
          </section>

          {/* 5-Stage Timeline */}
          <section className="rounded-2xl border border-white/10 bg-zinc-900/60 p-4">
            <h3 className="mb-3 text-xs font-semibold uppercase tracking-wider text-zinc-400">Research Timeline</h3>
            <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-5">
              {PIPELINE_STAGES.map((stage, idx) => {
                const Icon = stage.icon;
                const st = stageState(stage.id, stage.match);
                return (
                  <div
                    key={stage.id}
                    className={`flex flex-col items-center gap-1.5 rounded-xl border p-3 text-center transition ${
                      st === "running"
                        ? "border-cyan-500/50 bg-cyan-500/15 text-cyan-100"
                        : st === "done"
                          ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-200"
                          : st === "error"
                            ? "border-rose-500/30 bg-rose-500/10 text-rose-200"
                            : "border-white/10 bg-zinc-950/60 text-zinc-500"
                    }`}
                  >
                    {st === "running" ? (
                      <Loader2 className="h-4 w-4 animate-spin text-cyan-300" />
                    ) : st === "done" ? (
                      <CheckCircle2 className="h-4 w-4 text-emerald-400" />
                    ) : st === "error" ? (
                      <AlertCircle className="h-4 w-4 text-rose-400" />
                    ) : (
                      <Icon className="h-4 w-4" />
                    )}
                    <span className="text-[11px] font-medium">
                      {idx + 1}. {stage.label}
                    </span>
                  </div>
                );
              })}
            </div>

            {steps.length > 0 && (
              <div className="mt-4 space-y-2 border-t border-white/10 pt-3">
                {steps.map((step, i) => (
                  <div key={step.id || i} className="rounded-xl border border-white/5 bg-zinc-950/60 px-3 py-2 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-zinc-200">
                        {step.title || step.name || step.stage || step.phase || `Step ${i + 1}`}
                      </span>
                      <span className={`rounded-full border px-2 py-0.5 text-[10px] ${statusPill(step.status).cls}`}>
                        {statusPill(step.status).label}
                      </span>
                    </div>
                    {(step.detail || step.summary || step.output) && (
                      <p className="mt-1 line-clamp-3 text-[11px] text-zinc-400">
                        {step.detail || step.summary || step.output}
                      </p>
                    )}
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* Source Cards */}
          {sources.length > 0 && (
            <section className="space-y-3">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">Sources ({sources.length})</h3>
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3">
                {sources.map((src, i) => {
                  const domain = getDomain(src.url, src.domain);
                  return (
                    <a
                      key={String(src.id ?? src.url ?? i)}
                      href={src.url || "#"}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="group flex flex-col justify-between gap-2 rounded-2xl border border-white/10 bg-zinc-900/70 p-3.5 transition hover:border-cyan-500/40 hover:bg-zinc-900"
                    >
                      <div>
                        <div className="flex items-center justify-between gap-2 text-[10px] text-cyan-300">
                          <span className="truncate font-mono">
                            [{i + 1}] {domain}
                          </span>
                          <ExternalLink className="h-3 w-3 shrink-0 opacity-60 group-hover:opacity-100" />
                        </div>
                        <h4 className="mt-1 line-clamp-2 text-xs font-semibold text-zinc-100 group-hover:text-cyan-100">
                          {src.title || src.url || "Source"}
                        </h4>
                        {src.snippet && <p className="mt-1 line-clamp-3 text-[11px] text-zinc-400">{src.snippet}</p>}
                      </div>
                    </a>
                  );
                })}
              </div>
            </section>
          )}

          {/* Cited Final Report */}
          {activeRun?.final_output && (
            <section className="overflow-hidden rounded-2xl border border-cyan-500/30 bg-zinc-900/80 shadow-xl">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 bg-cyan-500/10 px-5 py-3">
                <div className="flex items-center gap-2">
                  <FileText className="h-4 w-4 text-cyan-300" />
                  <h3 className="text-sm font-semibold text-white">Cited Research Report</h3>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={handleCopy}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-200 hover:bg-zinc-800"
                  >
                    {copied ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
                    {copied ? "Copied" : "Copy"}
                  </button>
                  <button
                    type="button"
                    onClick={handleDownload}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-200 hover:bg-zinc-800"
                  >
                    <Download className="h-3.5 w-3.5" /> .md
                  </button>
                  <button
                    type="button"
                    onClick={handleOpenCanvas}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-cyan-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-cyan-500"
                  >
                    <ExternalLink className="h-3.5 w-3.5" /> Open in Canvas
                  </button>
                </div>
              </div>
              <div className="p-5">
                <MarkdownRenderer content={activeRun.final_output} citations={normalizedCitations} />
              </div>
            </section>
          )}
        </div>
      </main>
    </div>
  );
}

export default ResearchPage;
