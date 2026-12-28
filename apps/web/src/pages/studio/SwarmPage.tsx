import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Code2,
  Copy,
  Download,
  ExternalLink,
  Layers,
  Loader2,
  Network,
  Play,
  RefreshCw,
  Search,
  ShieldAlert,
  Sparkles,
  Square,
  TrendingUp,
} from "lucide-react";
import { api, streamSSE } from "../../api/client";
import { useAppStore } from "../../store/appStore";
import type { SwarmRun } from "../../types";
import { MarkdownRenderer } from "../../components/chat/MarkdownRenderer";
import { ModelPicker } from "../../components/common/ModelPicker";

interface SwarmStep {
  id?: string;
  agent?: string;
  role?: string;
  status?: string;
  output?: string;
  content?: string;
  summary?: string;
  started_at?: string;
  completed_at?: string;
  duration_ms?: number;
  error?: string;
}

const ROLES: Array<{
  id: string;
  label: string;
  desc: string;
  icon: React.ComponentType<{ className?: string }>;
  color: string;
}> = [
  { id: "researcher", label: "Researcher", desc: "Gathers facts & evidence", icon: Search, color: "text-sky-300 border-sky-500/30 bg-sky-500/10" },
  { id: "coder", label: "Coder", desc: "Drafts code & architecture", icon: Code2, color: "text-emerald-300 border-emerald-500/30 bg-emerald-500/10" },
  { id: "analyst", label: "Analyst", desc: "Breaks down trade-offs", icon: TrendingUp, color: "text-amber-300 border-amber-500/30 bg-amber-500/10" },
  { id: "critic", label: "Critic", desc: "Finds bugs & blind spots", icon: ShieldAlert, color: "text-rose-300 border-rose-500/30 bg-rose-500/10" },
  { id: "synthesizer", label: "Synthesizer", desc: "Merges final deliverable", icon: Layers, color: "text-violet-300 border-violet-500/30 bg-violet-500/10" },
];

const STARTER_TASKS = [
  "Design a production-ready multi-tenant webhook delivery system with retries, signing, and observability.",
  "Compare PostgreSQL + pgvector vs Qdrant vs Milvus for a 50M-chunk RAG platform and recommend an architecture.",
  "Audit an OAuth2 + PKCE authentication flow for a React SPA and produce a hardened implementation checklist.",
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

function statusPill(status?: string): { cls: string; label: string } {
  const s = (status || "queued").toLowerCase();
  if (s === "completed" || s === "done") return { cls: "border-emerald-500/30 bg-emerald-500/15 text-emerald-300", label: "Done" };
  if (s === "running") return { cls: "border-violet-500/30 bg-violet-500/15 text-violet-200", label: "Running" };
  if (s === "failed" || s === "error") return { cls: "border-rose-500/30 bg-rose-500/15 text-rose-300", label: "Error" };
  if (s === "cancelled") return { cls: "border-amber-500/30 bg-amber-500/15 text-amber-300", label: "Cancelled" };
  return { cls: "border-white/10 bg-zinc-800/80 text-zinc-400", label: "Queued" };
}

function formatTime(iso?: string | null): string {
  if (!iso) return "";
  try {
    return new Date(iso).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  } catch {
    return iso;
  }
}

export function SwarmPage() {
  const selectedModelId = useAppStore((s) => s.selectedModelId);
  const openCanvas = useAppStore((s) => s.openCanvas);
  const pushToast = useAppStore((s) => s.pushToast);

  const [runs, setRuns] = useState<SwarmRun[]>([]);
  const [loadingRuns, setLoadingRuns] = useState(false);
  const [activeRun, setActiveRun] = useState<SwarmRun | null>(null);
  const [task, setTask] = useState("");
  const [modelId, setModelId] = useState(selectedModelId || "");
  const [selectedRoles, setSelectedRoles] = useState<string[]>(["researcher", "coder", "analyst", "critic", "synthesizer"]);
  const [maxRounds, setMaxRounds] = useState(1);
  const [background, setBackground] = useState(false);
  const [launching, setLaunching] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");
  const [historyFilter, setHistoryFilter] = useState("");
  const [expandedSteps, setExpandedSteps] = useState<Record<string, boolean>>({});
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);

  const notify = useCallback(
    (msg: string, type: "info" | "success" | "error" | "warning" = "info") => {
      pushToast(msg, undefined, type);
    },
    [pushToast]
  );

  const loadRuns = useCallback(async () => {
    setLoadingRuns(true);
    try {
      const res = await api.get<unknown>("/swarm/runs");
      const list = extractRuns(res).filter((r) => (r.mode || "swarm") === "swarm");
      setRuns(list);
      setActiveRun((prev) => {
        if (!prev) return list[0] || null;
        return list.find((r) => r.id === prev.id) || prev;
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Failed to load swarm runs.");
    } finally {
      setLoadingRuns(false);
    }
  }, []);

  useEffect(() => {
    void loadRuns();
    return () => {
      abortRef.current?.abort();
    };
  }, [loadRuns]);

  const subscribeStream = useCallback(
    async (runId: string) => {
      abortRef.current?.abort();
      const ctrl = new AbortController();
      abortRef.current = ctrl;
      try {
        await streamSSE(`/swarm/runs/${runId}/stream`, {
          method: "GET",
          signal: ctrl.signal,
          onEvent: (event, data) => {
            const payload = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
            if (event === "init" || event === "run" || payload.run) {
              const updated = (payload.run || payload) as SwarmRun;
              setActiveRun(updated);
              setRuns((prev) => [updated, ...prev.filter((r) => r.id !== updated.id)]);
            } else if (event === "step") {
              const step = (payload.step && typeof payload.step === "object" ? payload.step : payload) as SwarmStep;
              setActiveRun((prev) => {
                if (!prev || prev.id !== runId) return prev;
                const existing = [...((prev.steps || []) as SwarmStep[])];
                const key = step.id || step.role || step.agent;
                const idx = existing.findIndex((s) => (s.id || s.role || s.agent) === key);
                if (idx >= 0) existing[idx] = { ...existing[idx], ...step };
                else existing.push(step);
                return { ...prev, steps: existing as SwarmRun["steps"], status: "running" };
              });
              const expandKey = String(step.id || step.role || step.agent || "");
              if (expandKey) {
                setExpandedSteps((prev) => ({ ...prev, [expandKey]: true }));
              }
            } else if (event === "sources" && Array.isArray(payload.sources)) {
              setActiveRun((prev) =>
                prev && prev.id === runId ? { ...prev, sources: payload.sources as SwarmRun["sources"] } : prev
              );
            } else if (event === "token" && payload.delta) {
              const delta = String(payload.delta);
              setActiveRun((prev) =>
                prev && prev.id === runId ? { ...prev, final_output: (prev.final_output || "") + delta } : prev
              );
            } else if (event === "done") {
              const finalRun = (payload.run || null) as SwarmRun | null;
              if (finalRun) {
                setActiveRun(finalRun);
                setRuns((prev) => [finalRun, ...prev.filter((r) => r.id !== finalRun.id)]);
              } else {
                void api.get<SwarmRun | { run: SwarmRun }>(`/swarm/runs/${runId}`).then((r) => {
                  const unwrapped = "run" in (r as Record<string, unknown>) ? (r as { run: SwarmRun }).run : (r as SwarmRun);
                  setActiveRun(unwrapped);
                  setRuns((prev) => [unwrapped, ...prev.filter((x) => x.id !== unwrapped.id)]);
                });
              }
            } else if (event === "error") {
              const msg = String(payload.message || "Swarm execution failed.");
              setErrorMsg(msg);
              setActiveRun((prev) => (prev && prev.id === runId ? { ...prev, status: "failed", error: msg } : prev));
            }
          },
        });
      } catch {
        // stream aborted or closed; fall back to final fetch
        if (!ctrl.signal.aborted) {
          void api
            .get<SwarmRun | { run: SwarmRun }>(`/swarm/runs/${runId}`)
            .then((r) => {
              const unwrapped = "run" in (r as Record<string, unknown>) ? (r as { run: SwarmRun }).run : (r as SwarmRun);
              setActiveRun(unwrapped);
              setRuns((prev) => [unwrapped, ...prev.filter((x) => x.id !== unwrapped.id)]);
            })
            .catch(() => {});
        }
      }
    },
    []
  );

  const toggleRole = (roleId: string) => {
    setSelectedRoles((prev) => {
      if (prev.includes(roleId)) {
        if (prev.length === 1) return prev;
        return prev.filter((r) => r !== roleId);
      }
      return [...prev, roleId];
    });
  };

  const handleLaunch = async () => {
    if (!task.trim()) return;
    setErrorMsg("");
    setLaunching(true);
    try {
      const res = await api.post<{ run?: SwarmRun } & Partial<SwarmRun>>("/swarm/runs", {
        task: task.trim(),
        model_id: modelId || undefined,
        roles: selectedRoles,
        max_rounds: maxRounds,
        background,
      });
      const run = (res.run || res) as SwarmRun;
      setActiveRun(run);
      setRuns((prev) => [run, ...prev.filter((r) => r.id !== run.id)]);
      notify(background ? "Swarm queued in background" : "Multi-agent swarm started", "success");
      if (run.id && (!background || run.status === "running" || run.status === "queued")) {
        void subscribeStream(run.id);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Failed to launch swarm.");
    } finally {
      setLaunching(false);
    }
  };

  const handleCancel = async () => {
    if (!activeRun?.id) return;
    abortRef.current?.abort();
    try {
      await api.post(`/swarm/runs/${activeRun.id}/cancel`);
      setActiveRun((prev) => (prev ? { ...prev, status: "cancelled" } : prev));
      setRuns((prev) => prev.map((r) => (r.id === activeRun.id ? { ...r, status: "cancelled" } : r)));
      notify("Swarm run cancelled", "info");
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Failed to cancel run.");
    }
  };

  const handleCopy = (id: string, text: string) => {
    void navigator.clipboard.writeText(text);
    setCopiedId(id);
    window.setTimeout(() => setCopiedId(null), 1600);
  };

  const handleOpenCanvas = () => {
    if (!activeRun?.final_output) return;
    const now = new Date().toISOString();
    openCanvas({
      id: `swarm-${activeRun.id}`,
      title: `Swarm: ${activeRun.task.slice(0, 48)}`,
      kind: "markdown",
      language: "markdown",
      current_content: activeRun.final_output,
      current_version: 1,
      created_at: activeRun.created_at || now,
      updated_at: activeRun.completed_at || now,
    });
  };

  const handleDownloadMd = () => {
    if (!activeRun?.final_output) return;
    const blob = new Blob([activeRun.final_output], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `swarm-${activeRun.id.slice(0, 8)}.md`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const steps = useMemo(() => (activeRun?.steps || []) as SwarmStep[], [activeRun]);

  const roleStatus = useCallback(
    (roleId: string): string => {
      if (roleId === "supervisor") {
        if (!activeRun) return "queued";
        if (activeRun.status === "failed") return "error";
        if (activeRun.status === "completed") return "done";
        if (activeRun.status === "running" || steps.length > 0) return "done";
        return activeRun.status;
      }
      const step = steps.find(
        (s) => (s.role || s.agent || "").toLowerCase().includes(roleId.toLowerCase())
      );
      if (step?.status) return step.status;
      if (activeRun?.status === "completed" && roleId === "synthesizer" && activeRun.final_output) return "done";
      return "queued";
    },
    [activeRun, steps]
  );

  const workerRoles = useMemo(() => {
    const cfgRoles = (activeRun?.agent_config as { roles?: string[] } | undefined)?.roles;
    const activeRoleList = cfgRoles && cfgRoles.length > 0 ? cfgRoles : selectedRoles;
    return activeRoleList.filter((r) => ["researcher", "coder", "analyst"].includes(r));
  }, [activeRun, selectedRoles]);

  const hasCritic = useMemo(() => {
    const cfgRoles = (activeRun?.agent_config as { roles?: string[] } | undefined)?.roles;
    return (cfgRoles && cfgRoles.length > 0 ? cfgRoles : selectedRoles).includes("critic");
  }, [activeRun, selectedRoles]);

  const hasSynthesizer = useMemo(() => {
    const cfgRoles = (activeRun?.agent_config as { roles?: string[] } | undefined)?.roles;
    return (cfgRoles && cfgRoles.length > 0 ? cfgRoles : selectedRoles).includes("synthesizer");
  }, [activeRun, selectedRoles]);

  const filteredRuns = useMemo(() => {
    const q = historyFilter.trim().toLowerCase();
    if (!q) return runs;
    return runs.filter((r) => r.task.toLowerCase().includes(q));
  }, [runs, historyFilter]);

  const isRunning = activeRun?.status === "running" || activeRun?.status === "queued";

  const renderDagNode = (id: string, label: string, Icon: React.ComponentType<{ className?: string }>, st: string) => {
    const badge = statusPill(st);
    const active = st === "running";
    return (
      <div
        key={id}
        className={`flex min-w-[126px] flex-col items-center gap-1.5 rounded-2xl border px-3.5 py-3 transition ${
          active
            ? "border-violet-500/50 bg-violet-500/15 shadow-lg shadow-violet-500/10"
            : st === "done" || st === "completed"
              ? "border-emerald-500/30 bg-emerald-500/10"
              : st === "error" || st === "failed"
                ? "border-rose-500/30 bg-rose-500/10"
                : "border-white/10 bg-zinc-900/80"
        }`}
      >
        <div className="flex items-center gap-1.5 text-xs font-semibold text-zinc-100">
          {active ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin text-violet-300" />
          ) : st === "done" || st === "completed" ? (
            <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
          ) : st === "error" || st === "failed" ? (
            <AlertCircle className="h-3.5 w-3.5 text-rose-400" />
          ) : (
            <Icon className="h-3.5 w-3.5 text-zinc-400" />
          )}
          <span>{label}</span>
        </div>
        <span className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${badge.cls}`}>{badge.label}</span>
      </div>
    );
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-zinc-950 text-zinc-100 lg:flex-row">
      {/* Run History Sidebar */}
      <aside className="flex w-full shrink-0 flex-col border-b border-white/10 bg-zinc-900/40 lg:w-72 lg:border-b-0 lg:border-r">
        <div className="flex items-center justify-between border-b border-white/10 px-4 py-3.5">
          <div className="flex items-center gap-2">
            <Network className="h-4 w-4 text-violet-400" />
            <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-300">Swarm History</h2>
          </div>
          <button
            type="button"
            onClick={() => void loadRuns()}
            className="rounded-lg p-1.5 text-zinc-400 hover:bg-white/5 hover:text-zinc-200"
            title="Refresh runs"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loadingRuns ? "animate-spin" : ""}`} />
          </button>
        </div>

        <div className="p-3">
          <input
            type="text"
            value={historyFilter}
            onChange={(e) => setHistoryFilter(e.target.value)}
            placeholder="Filter past swarms…"
            className="w-full rounded-xl border border-white/10 bg-zinc-950 px-3 py-1.5 text-xs text-zinc-200 placeholder-zinc-500 outline-none focus:border-violet-500/40"
          />
        </div>

        <div className="flex max-h-48 flex-1 flex-col gap-1.5 overflow-y-auto px-3 pb-3 lg:max-h-none">
          {filteredRuns.length === 0 ? (
            <div className="rounded-xl border border-dashed border-white/10 p-4 text-center text-xs text-zinc-500">
              No swarm runs yet. Launch one to collaborate across specialist agents.
            </div>
          ) : (
            filteredRuns.map((run) => {
              const badge = statusPill(run.status);
              const selected = activeRun?.id === run.id;
              return (
                <button
                  key={run.id}
                  type="button"
                  onClick={() => setActiveRun(run)}
                  className={`flex flex-col gap-1 rounded-xl border p-3 text-left transition ${
                    selected
                      ? "border-violet-500/40 bg-violet-500/10"
                      : "border-white/5 bg-zinc-900/60 hover:border-white/15"
                  }`}
                >
                  <p className="line-clamp-2 text-xs font-medium text-zinc-200">{run.task}</p>
                  <div className="flex items-center justify-between text-[10px]">
                    <span className={`rounded-full border px-1.5 py-0.5 ${badge.cls}`}>{badge.label}</span>
                    <span className="flex items-center gap-1 text-zinc-500">
                      <Clock className="h-2.5 w-2.5" />
                      {formatTime(run.created_at)}
                    </span>
                  </div>
                </button>
              );
            })
          )}
        </div>
      </aside>

      {/* Main Workspace */}
      <main className="flex-1 overflow-y-auto p-5 lg:p-7">
        <div className="mx-auto flex max-w-5xl flex-col gap-6">
          {/* Header */}
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div>
              <h1 className="flex items-center gap-2.5 text-xl font-semibold text-white">
                <Sparkles className="h-5 w-5 text-violet-400" />
                Multi-Agent Swarm Studio
              </h1>
              <p className="mt-1 text-xs text-zinc-400">
                Orchestrate Supervisor → parallel Specialists → Critic → Synthesizer with live streaming output.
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

          {/* Launcher Card */}
          <section className="rounded-2xl border border-white/10 bg-zinc-900/70 p-4 shadow-lg">
            <textarea
              value={task}
              onChange={(e) => setTask(e.target.value)}
              rows={3}
              placeholder="Describe a complex engineering, analysis, or strategy task for the swarm…"
              className="w-full resize-none rounded-xl border border-white/10 bg-zinc-950/90 p-3 text-sm text-zinc-100 placeholder-zinc-500 outline-none focus:border-violet-500/50"
            />

            <div className="mt-2.5 flex flex-wrap gap-1.5">
              {STARTER_TASKS.map((prompt) => (
                <button
                  key={prompt}
                  type="button"
                  onClick={() => setTask(prompt)}
                  className="rounded-lg border border-white/5 bg-zinc-800/60 px-2.5 py-1 text-[11px] text-zinc-400 transition hover:border-white/15 hover:text-zinc-200"
                >
                  {prompt.slice(0, 52)}…
                </button>
              ))}
            </div>

            <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-white/10 pt-3.5">
              {/* Role toggles */}
              <div className="flex flex-wrap items-center gap-2">
                {ROLES.map((role) => {
                  const Icon = role.icon;
                  const on = selectedRoles.includes(role.id);
                  return (
                    <button
                      key={role.id}
                      type="button"
                      onClick={() => toggleRole(role.id)}
                      title={role.desc}
                      className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-medium transition ${
                        on
                          ? role.color
                          : "border-white/5 bg-zinc-950/60 text-zinc-500 hover:border-white/15 hover:text-zinc-300"
                      }`}
                    >
                      <Icon className="h-3.5 w-3.5" />
                      {role.label}
                    </button>
                  );
                })}
              </div>

              <div className="flex flex-wrap items-center gap-3">
                <label className="flex items-center gap-1.5 text-xs text-zinc-400">
                  Rounds
                  <select
                    value={maxRounds}
                    onChange={(e) => setMaxRounds(Number(e.target.value))}
                    className="rounded-lg border border-white/10 bg-zinc-950 px-2 py-1 text-xs text-zinc-200"
                  >
                    <option value={1}>1</option>
                    <option value={2}>2</option>
                    <option value={3}>3</option>
                  </select>
                </label>

                <label className="flex cursor-pointer items-center gap-1.5 text-xs text-zinc-400">
                  <input
                    type="checkbox"
                    checked={background}
                    onChange={(e) => setBackground(e.target.checked)}
                    className="accent-violet-500"
                  />
                  Background
                </label>

                {isRunning ? (
                  <button
                    type="button"
                    onClick={() => void handleCancel()}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-rose-500/40 bg-rose-500/15 px-4 py-2 text-xs font-semibold text-rose-200 hover:bg-rose-500/25"
                  >
                    <Square className="h-3.5 w-3.5" />
                    Cancel
                  </button>
                ) : null}

                <button
                  type="button"
                  onClick={() => void handleLaunch()}
                  disabled={launching || !task.trim()}
                  className="inline-flex items-center gap-2 rounded-xl bg-violet-600 px-4 py-2 text-xs font-semibold text-white shadow-lg shadow-violet-600/20 transition hover:bg-violet-500 disabled:opacity-40"
                >
                  {launching ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
                  Launch Swarm
                </button>
              </div>
            </div>
          </section>

          {/* Visual DAG Pipeline Strip */}
          <section className="rounded-2xl border border-white/10 bg-zinc-900/60 p-4">
            <div className="mb-3 flex items-center justify-between">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">Execution DAG Pipeline</h3>
              {activeRun && (
                <span className={`rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${statusPill(activeRun.status).cls}`}>
                  {statusPill(activeRun.status).label}
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center justify-center gap-3 overflow-x-auto py-2">
              {renderDagNode("supervisor", "Supervisor", Bot, roleStatus("supervisor"))}

              {workerRoles.length > 0 && (
                <>
                  <ChevronRight className="hidden h-5 w-5 text-zinc-600 sm:block" />
                  <div className="flex flex-col gap-2 rounded-2xl border border-dashed border-white/10 bg-zinc-950/40 p-2.5 sm:flex-row">
                    {workerRoles.map((rid) => {
                      const def = ROLES.find((r) => r.id === rid) || ROLES[0];
                      return renderDagNode(rid, def.label, def.icon, roleStatus(rid));
                    })}
                  </div>
                </>
              )}

              {hasCritic && (
                <>
                  <ChevronRight className="hidden h-5 w-5 text-zinc-600 sm:block" />
                  {renderDagNode("critic", "Critic", ShieldAlert, roleStatus("critic"))}
                </>
              )}

              {hasSynthesizer && (
                <>
                  <ChevronRight className="hidden h-5 w-5 text-zinc-600 sm:block" />
                  {renderDagNode("synthesizer", "Synthesizer", Layers, roleStatus("synthesizer"))}
                </>
              )}
            </div>
          </section>

          {/* Per-Agent Output Cards */}
          {activeRun && steps.length > 0 && (
            <section className="space-y-3">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">Agent Step Outputs ({steps.length})</h3>
              <div className="grid grid-cols-1 gap-3">
                {steps.map((step, idx) => {
                  const key = step.id || step.role || step.agent || `step-${idx}`;
                  const label = step.role || step.agent || `Agent ${idx + 1}`;
                  const body = step.output || step.content || step.summary || step.error || "";
                  const open = expandedSteps[key] ?? idx === steps.length - 1;
                  const badge = statusPill(step.status);
                  return (
                    <div key={key} className="overflow-hidden rounded-2xl border border-white/10 bg-zinc-900/70">
                      <button
                        type="button"
                        onClick={() => setExpandedSteps((prev) => ({ ...prev, [key]: !open }))}
                        className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition hover:bg-white/5"
                      >
                        <div className="flex items-center gap-2.5">
                          {open ? <ChevronDown className="h-4 w-4 text-zinc-400" /> : <ChevronRight className="h-4 w-4 text-zinc-400" />}
                          <span className="text-sm font-semibold capitalize text-zinc-100">{label}</span>
                          <span className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${badge.cls}`}>{badge.label}</span>
                          {step.duration_ms ? (
                            <span className="text-[11px] text-zinc-500">{(step.duration_ms / 1000).toFixed(1)}s</span>
                          ) : null}
                        </div>
                        <span className="text-[11px] text-zinc-500">{body.length.toLocaleString()} chars</span>
                      </button>
                      {open && (
                        <div className="border-t border-white/10 bg-zinc-950/60 p-4">
                          {body ? (
                            <MarkdownRenderer content={body} />
                          ) : (
                            <div className="flex items-center gap-2 text-xs text-zinc-400">
                              <Loader2 className="h-3.5 w-3.5 animate-spin" /> Waiting for output…
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {/* Final Synthesized Result */}
          {activeRun?.final_output && (
            <section className="overflow-hidden rounded-2xl border border-violet-500/30 bg-zinc-900/80 shadow-xl">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 bg-violet-500/10 px-5 py-3">
                <div className="flex items-center gap-2">
                  <Layers className="h-4 w-4 text-violet-300" />
                  <h3 className="text-sm font-semibold text-white">Final Synthesized Deliverable</h3>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => handleCopy("final", activeRun.final_output)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-200 hover:bg-zinc-800"
                  >
                    {copiedId === "final" ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
                    {copiedId === "final" ? "Copied" : "Copy"}
                  </button>
                  <button
                    type="button"
                    onClick={handleDownloadMd}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-200 hover:bg-zinc-800"
                  >
                    <Download className="h-3.5 w-3.5" />
                    .md
                  </button>
                  <button
                    type="button"
                    onClick={handleOpenCanvas}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-violet-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-violet-500"
                  >
                    <ExternalLink className="h-3.5 w-3.5" />
                    Open in Canvas
                  </button>
                </div>
              </div>
              <div className="p-5">
                <MarkdownRenderer content={activeRun.final_output} />
              </div>
            </section>
          )}
        </div>
      </main>
    </div>
  );
}

export default SwarmPage;
