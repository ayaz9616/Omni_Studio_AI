import React, { useCallback, useEffect, useState } from "react";
import {
  CalendarClock,
  ChevronDown,
  ChevronRight,
  Clock,
  Edit3,
  Loader2,
  Play,
  Plus,
  Power,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { api } from "../../api/client";
import { useAppStore } from "../../store/appStore";
import type { ScheduledTask } from "../../types";
import { ModelPicker } from "../../components/common/ModelPicker";

const CRON_PRESETS = [
  { label: "Every morning 8 AM", cron: "0 8 * * *" },
  { label: "Every Monday 9 AM", cron: "0 9 * * 1" },
  { label: "Hourly", cron: "0 * * * *" },
  { label: "Daily midnight", cron: "0 0 * * *" },
];

export function SchedulerPage() {
  const selectedModelId = useAppStore((s) => s.selectedModelId);
  const pushToast = useAppStore((s) => s.pushToast);

  const [tasks, setTasks] = useState<ScheduledTask[]>([]);
  const [loading, setLoading] = useState(false);
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [prompt, setPrompt] = useState("");
  const [cron, setCron] = useState("0 8 * * *");
  const [mode, setMode] = useState<"chat" | "research" | "swarm">("chat");
  const [modelId, setModelId] = useState(selectedModelId || "");
  const [saving, setSaving] = useState(false);
  const [runningId, setRunningId] = useState<string | null>(null);
  const [expandedLogs, setExpandedLogs] = useState<Record<string, boolean>>({});

  const loadTasks = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.get<ScheduledTask[] | { tasks?: ScheduledTask[] }>("/scheduler/tasks");
      const list = Array.isArray(res) ? res : res.tasks || [];
      setTasks(list);
    } catch (err) {
      pushToast("Load failed", err instanceof Error ? err.message : "Could not load scheduled tasks.", "error");
    } finally {
      setLoading(false);
    }
  }, [pushToast]);

  useEffect(() => {
    void loadTasks();
  }, [loadTasks]);

  const resetForm = () => {
    setEditingId(null);
    setName("");
    setPrompt("");
    setCron("0 8 * * *");
    setMode("chat");
    setModelId(selectedModelId || "");
    setShowForm(false);
  };

  const openEdit = (t: ScheduledTask) => {
    setEditingId(t.id);
    setName(t.name);
    setPrompt(t.prompt);
    setCron(t.cron_expression);
    setMode((["chat", "research", "swarm"].includes(t.mode) ? t.mode : "chat") as "chat" | "research" | "swarm");
    setModelId(t.model_id || selectedModelId || "");
    setShowForm(true);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !prompt.trim() || !cron.trim()) return;
    setSaving(true);
    try {
      const body = {
        name: name.trim(),
        prompt: prompt.trim(),
        cron_expression: cron.trim(),
        mode,
        model_id: modelId || "auto",
      };
      if (editingId) {
        const updated = await api.patch<ScheduledTask>(`/scheduler/tasks/${editingId}`, body);
        setTasks((prev) => prev.map((t) => (t.id === editingId ? updated : t)));
        pushToast("Automation updated", updated.name, "success");
      } else {
        const created = await api.post<ScheduledTask>("/scheduler/tasks", { ...body, is_enabled: true });
        setTasks((prev) => [created, ...prev]);
        pushToast("Automation created", created.name, "success");
      }
      resetForm();
    } catch (err) {
      pushToast("Save failed", err instanceof Error ? err.message : "Could not save task.", "error");
    } finally {
      setSaving(false);
    }
  };

  const handleToggle = async (task: ScheduledTask) => {
    try {
      const updated = await api.patch<ScheduledTask>(`/scheduler/tasks/${task.id}`, { is_enabled: !task.is_enabled });
      setTasks((prev) => prev.map((t) => (t.id === task.id ? updated : t)));
    } catch (err) {
      pushToast("Toggle failed", err instanceof Error ? err.message : "Error", "error");
    }
  };

  const handleRunNow = async (id: string) => {
    setRunningId(id);
    try {
      const res = await api.post<{ ok: boolean; status: string; task?: ScheduledTask }>(`/scheduler/tasks/${id}/run`);
      if (res.task) {
        setTasks((prev) => prev.map((t) => (t.id === id ? res.task! : t)));
        setExpandedLogs((prev) => ({ ...prev, [id]: true }));
      } else {
        void loadTasks();
      }
      pushToast(res.ok ? "Automation completed" : "Automation finished", `Status: ${res.status}`, res.ok ? "success" : "warning");
    } catch (err) {
      pushToast("Run failed", err instanceof Error ? err.message : "Error", "error");
    } finally {
      setRunningId(null);
    }
  };

  const handleDelete = async (id: string) => {
    try {
      await api.delete(`/scheduler/tasks/${id}`);
      setTasks((prev) => prev.filter((t) => t.id !== id));
      pushToast("Automation deleted", undefined, "info");
    } catch (err) {
      pushToast("Delete failed", err instanceof Error ? err.message : "Error", "error");
    }
  };

  return (
    <div className="h-full overflow-y-auto bg-zinc-950 p-5 text-zinc-100 lg:p-7">
      <div className="mx-auto flex max-w-5xl flex-col gap-6">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h1 className="flex items-center gap-2.5 text-xl font-semibold text-white">
              <CalendarClock className="h-5 w-5 text-sky-400" />
              Scheduled Automations
            </h1>
            <p className="mt-1 text-xs text-zinc-400">
              Schedule recurring Chat, Deep Research, or Multi-Agent Swarm tasks on standard 5-field cron schedules.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void loadTasks()}
              className="rounded-xl border border-white/10 bg-zinc-900 p-2 text-zinc-400 hover:text-white"
            >
              <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
            </button>
            <button
              type="button"
              onClick={() => {
                if (showForm && !editingId) setShowForm(false);
                else {
                  resetForm();
                  setShowForm(true);
                }
              }}
              className="inline-flex items-center gap-1.5 rounded-xl bg-sky-600 px-4 py-2 text-xs font-semibold text-white hover:bg-sky-500"
            >
              <Plus className="h-3.5 w-3.5" /> New Automation
            </button>
          </div>
        </div>

        {showForm && (
          <form onSubmit={handleSave} className="space-y-4 rounded-2xl border border-white/10 bg-zinc-900/70 p-5">
            <h3 className="text-sm font-semibold text-white">{editingId ? "Edit Automation" : "Create Scheduled Task"}</h3>
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              <div>
                <label className="mb-1 block text-[11px] text-zinc-400">Name</label>
                <input
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Morning AI & Engineering Brief"
                  className="w-full rounded-xl border border-white/10 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 outline-none focus:border-sky-500/50"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-zinc-400">Mode</label>
                <select
                  value={mode}
                  onChange={(e) => setMode(e.target.value as "chat" | "research" | "swarm")}
                  className="w-full rounded-xl border border-white/10 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 outline-none"
                >
                  <option value="chat">Chat</option>
                  <option value="research">Deep Research</option>
                  <option value="swarm">Multi-Agent Swarm</option>
                </select>
              </div>
            </div>

            <div>
              <label className="mb-1 block text-[11px] text-zinc-400">Prompt / Task</label>
              <textarea
                required
                rows={3}
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                placeholder="Compile a concise brief on major open-source AI releases from the past 24 hours with links."
                className="w-full rounded-xl border border-white/10 bg-zinc-950 p-3 text-xs text-zinc-100 outline-none focus:border-sky-500/50"
              />
            </div>

            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              <div>
                <label className="mb-1 block text-[11px] text-zinc-400">Cron Schedule (5 fields)</label>
                <input
                  required
                  value={cron}
                  onChange={(e) => setCron(e.target.value)}
                  placeholder="0 8 * * *"
                  className="w-full rounded-xl border border-white/10 bg-zinc-950 px-3 py-2 font-mono text-xs text-zinc-100 outline-none"
                />
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {CRON_PRESETS.map((p) => (
                    <button
                      key={p.cron}
                      type="button"
                      onClick={() => setCron(p.cron)}
                      className={`rounded-lg border px-2 py-1 text-[10px] transition ${
                        cron === p.cron
                          ? "border-sky-500/40 bg-sky-500/15 text-sky-200"
                          : "border-white/10 bg-zinc-950 text-zinc-400 hover:text-zinc-200"
                      }`}
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-zinc-400">Model</label>
                <ModelPicker value={modelId} onChange={setModelId} />
              </div>
            </div>

            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={resetForm}
                className="rounded-xl border border-white/10 bg-zinc-950 px-4 py-2 text-xs text-zinc-400 hover:text-zinc-200"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={saving}
                className="inline-flex items-center gap-1.5 rounded-xl bg-sky-600 px-4 py-2 text-xs font-semibold text-white hover:bg-sky-500 disabled:opacity-50"
              >
                {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                {editingId ? "Update Task" : "Create Task"}
              </button>
            </div>
          </form>
        )}

        {tasks.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-white/10 bg-zinc-900/30 p-10 text-center text-xs text-zinc-500">
            <CalendarClock className="mx-auto mb-2 h-8 w-8 opacity-40" />
            No scheduled automations yet. Create one using a preset or custom cron expression.
          </div>
        ) : (
          <div className="space-y-3">
            {tasks.map((task) => {
              const history = Array.isArray(task.run_history) ? task.run_history : [];
              const logsOpen = Boolean(expandedLogs[task.id]);
              return (
                <div key={task.id} className="overflow-hidden rounded-2xl border border-white/10 bg-zinc-900/70">
                  <div className="flex flex-wrap items-start justify-between gap-3 p-4">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="text-sm font-semibold text-white">{task.name}</h3>
                        <span className="rounded-md border border-white/10 bg-zinc-950 px-2 py-0.5 font-mono text-[10px] text-sky-300">
                          {task.cron_expression}
                        </span>
                        <span className="rounded-full border border-white/10 bg-zinc-800 px-2 py-0.5 text-[10px] capitalize text-zinc-300">
                          {task.mode}
                        </span>
                        <span
                          className={`rounded-full border px-2 py-0.5 text-[10px] ${
                            task.is_enabled
                              ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                              : "border-white/10 bg-zinc-950 text-zinc-500"
                          }`}
                        >
                          {task.is_enabled ? "Enabled" : "Paused"}
                        </span>
                      </div>
                      <p className="line-clamp-2 text-xs text-zinc-400">{task.prompt}</p>
                      <div className="flex flex-wrap items-center gap-3 pt-1 text-[10px] text-zinc-500">
                        <span className="flex items-center gap-1">
                          <Clock className="h-3 w-3" />
                          Last run: {task.last_run_at ? new Date(task.last_run_at).toLocaleString() : "Never"}
                        </span>
                        <span>Status: {task.last_status}</span>
                        <span>Model: {task.model_id}</span>
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => void handleRunNow(task.id)}
                        disabled={runningId === task.id}
                        className="inline-flex items-center gap-1 rounded-xl border border-sky-500/30 bg-sky-500/10 px-3 py-1.5 text-xs font-medium text-sky-200 hover:bg-sky-500/20 disabled:opacity-50"
                      >
                        {runningId === task.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
                        Run Now
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleToggle(task)}
                        className={`rounded-xl border p-2 ${
                          task.is_enabled
                            ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                            : "border-white/10 bg-zinc-950 text-zinc-500"
                        }`}
                        title="Enable / Pause"
                      >
                        <Power className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => openEdit(task)}
                        className="rounded-xl border border-white/10 bg-zinc-950 p-2 text-zinc-400 hover:text-white"
                        title="Edit"
                      >
                        <Edit3 className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleDelete(task.id)}
                        className="rounded-xl border border-white/10 bg-zinc-950 p-2 text-zinc-400 hover:border-rose-500/30 hover:text-rose-300"
                        title="Delete"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>

                  <div className="border-t border-white/5 bg-zinc-950/50 px-4 py-2">
                    <button
                      type="button"
                      onClick={() => setExpandedLogs((prev) => ({ ...prev, [task.id]: !logsOpen }))}
                      className="flex items-center gap-1.5 text-[11px] text-zinc-400 hover:text-zinc-200"
                    >
                      {logsOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                      Run History ({history.length}){task.last_result ? " • Latest output available" : ""}
                    </button>

                    {logsOpen && (
                      <div className="mt-2.5 space-y-2 pb-2">
                        {task.last_result && (
                          <pre className="max-h-40 overflow-auto rounded-xl border border-white/10 bg-black/60 p-3 text-[11px] whitespace-pre-wrap text-zinc-200">
                            {task.last_result}
                          </pre>
                        )}
                        {history.length === 0 ? (
                          <p className="text-[11px] text-zinc-500">No historical runs recorded yet.</p>
                        ) : (
                          history.map((entry, idx) => (
                            <div key={idx} className="rounded-lg border border-white/5 bg-zinc-900/60 px-3 py-2 text-[11px] text-zinc-300">
                              <div className="flex justify-between text-[10px] text-zinc-500">
                                <span>{String(entry.status || "done")}</span>
                                <span>{entry.timestamp || entry.ran_at ? new Date(String(entry.timestamp || entry.ran_at)).toLocaleString() : ""}</span>
                              </div>
                              {(entry.output || entry.result || entry.error) ? (
                                <p className="mt-1 line-clamp-3 text-zinc-300">{String(entry.output || entry.result || entry.error)}</p>
                              ) : null}
                            </div>
                          ))
                        )}
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

export default SchedulerPage;
