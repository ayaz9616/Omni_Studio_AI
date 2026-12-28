import React, { useEffect, useState } from "react";
import {
  Bot,
  Check,
  Loader2,
  MessageSquare,
  Pencil,
  Plus,
  Share2,
  Trash2,
  Upload
} from "lucide-react";
import { api } from "../api/client";
import { Modal } from "../components/common/Modal";
import { useAppStore } from "../store/appStore";
import { useChatStore } from "../store/chatStore";
import type { Assistant, FileRecord, ThinkingEffort } from "../types";

const TOOL_OPTIONS = [
  { key: "web_search", label: "Web Search" },
  { key: "rag", label: "RAG Knowledge Base" },
  { key: "mcp", label: "MCP Servers" },
  { key: "sandbox", label: "Code Sandbox" },
  { key: "browser", label: "Browser Automation" },
  { key: "memory", label: "Long-term Memory" }
];

export const AssistantsPage: React.FC = () => {
  const models = useAppStore((s) => s.models);
  const setActiveNav = useAppStore((s) => s.setActiveNav);
  const setActiveAssistantId = useAppStore((s) => s.setActiveAssistantId);
  const pushToast = useAppStore((s) => s.pushToast);

  const createConversation = useChatStore((s) => s.createConversation);

  const [assistants, setAssistants] = useState<Assistant[]>([]);
  const [loading, setLoading] = useState(true);
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<Assistant | null>(null);
  const [saving, setSaving] = useState(false);

  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [systemPrompt, setSystemPrompt] = useState("");
  const [modelId, setModelId] = useState("auto");
  const [temperature, setTemperature] = useState(0.7);
  const [thinkingEffort, setThinkingEffort] = useState<ThinkingEffort>("medium");
  const [enabledTools, setEnabledTools] = useState<string[]>(["web_search", "rag"]);
  const [starterText, setStarterText] = useState("");
  const [fileIds, setFileIds] = useState<string[]>([]);
  const [uploadingRef, setUploadingRef] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const loadAssistants = async () => {
    setLoading(true);
    try {
      const list = await api.get<Assistant[]>("/assistants");
      setAssistants(Array.isArray(list) ? list : []);
    } catch {
      setAssistants([]);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadAssistants();
  }, []);

  const openCreate = () => {
    setEditing(null);
    setName("");
    setDescription("");
    setSystemPrompt("");
    setModelId("auto");
    setTemperature(0.7);
    setThinkingEffort("medium");
    setEnabledTools(["web_search", "rag"]);
    setStarterText("");
    setFileIds([]);
    setModalOpen(true);
  };

  const openEdit = (a: Assistant) => {
    setEditing(a);
    setName(a.name);
    setDescription(a.description);
    setSystemPrompt(a.system_prompt);
    setModelId(a.model_id || "auto");
    setTemperature(a.temperature ?? 0.7);
    setThinkingEffort((a.thinking_effort as ThinkingEffort) || "medium");
    setEnabledTools(a.enabled_tools ?? []);
    setStarterText((a.starter_prompts ?? []).join("\n"));
    setFileIds(a.file_ids ?? []);
    setModalOpen(true);
  };

  const toggleTool = (key: string) => {
    setEnabledTools((prev) => (prev.includes(key) ? prev.filter((t) => t !== key) : [...prev, key]));
  };

  const handleUploadRef = async (files: FileList) => {
    setUploadingRef(true);
    try {
      const added: string[] = [];
      for (const f of Array.from(files)) {
        const fd = new FormData();
        fd.append("file", f);
        const rec = await api.upload<FileRecord>("/files/upload", fd);
        added.push(rec.id);
      }
      setFileIds((prev) => [...prev, ...added]);
      pushToast("Reference attached", `Added ${added.length} file(s).`, "success");
    } catch (err) {
      pushToast("Upload failed", err instanceof Error ? err.message : "Could not upload reference.", "error");
    } finally {
      setUploadingRef(false);
    }
  };

  const handleSave = async () => {
    if (!name.trim() || saving) return;
    setSaving(true);
    const body = {
      name: name.trim(),
      description,
      system_prompt: systemPrompt,
      model_id: modelId || null,
      temperature,
      thinking_effort: thinkingEffort,
      enabled_tools: enabledTools,
      starter_prompts: starterText
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean),
      file_ids: fileIds
    };
    try {
      if (editing) {
        const updated = await api.patch<Assistant>(`/assistants/${editing.id}`, body);
        setAssistants((prev) => prev.map((a) => (a.id === updated.id ? updated : a)));
        pushToast("Bot updated", updated.name, "success");
      } else {
        const created = await api.post<Assistant>("/assistants", body);
        setAssistants((prev) => [created, ...prev]);
        pushToast("Bot created", created.name, "success");
      }
      setModalOpen(false);
    } catch (err) {
      pushToast("Error", err instanceof Error ? err.message : "Could not save assistant.", "error");
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (a: Assistant) => {
    if (!confirm(`Delete bot "${a.name}"?`)) return;
    try {
      await api.delete(`/assistants/${a.id}`);
      setAssistants((prev) => prev.filter((item) => item.id !== a.id));
      pushToast("Bot deleted", undefined, "info");
    } catch (err) {
      pushToast("Delete failed", err instanceof Error ? err.message : "Could not delete bot.", "error");
    }
  };

  const handleStartChat = async (a: Assistant) => {
    setActiveAssistantId(a.id);
    await createConversation({
      title: `Chat with ${a.name}`,
      assistant_id: a.id,
      model_id: a.model_id || undefined,
      thinking_effort: (a.thinking_effort as ThinkingEffort) || undefined
    });
    setActiveNav("chat");
  };

  const handleShare = async (a: Assistant) => {
    try {
      const res = await api.post<{ token?: string; share_token?: string; share_url?: string }>(
        `/assistants/${a.id}/share`
      );
      const token = res.token || res.share_token;
      const url = res.share_url || (token ? `${window.location.origin}/share/${token}` : "");
      if (url) {
        await navigator.clipboard.writeText(url);
        setCopiedId(a.id);
        setTimeout(() => setCopiedId(null), 1800);
        pushToast("Share link copied", url, "success");
      }
    } catch (err) {
      pushToast("Share failed", err instanceof Error ? err.message : "Could not share bot.", "error");
    }
  };

  return (
    <div className="flex-1 min-h-0 overflow-y-auto p-4 sm:p-6">
      <div className="max-w-6xl mx-auto space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-xl font-bold flex items-center gap-2">
              <Bot className="w-5 h-5 text-violet-400" />
              <span>Custom Bots &amp; Gems</span>
            </h1>
            <p className="text-xs text-[var(--text-secondary)] mt-0.5">
              Build reusable specialized assistants with custom prompts, models, tools, and reference files.
            </p>
          </div>
          <button
            type="button"
            onClick={openCreate}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl omni-gradient-bg text-xs font-semibold text-white"
          >
            <Plus className="w-4 h-4" />
            <span>New Bot</span>
          </button>
        </div>

        {loading ? (
          <div className="py-16 flex items-center justify-center gap-2 text-xs text-[var(--text-muted)]">
            <Loader2 className="w-4 h-4 animate-spin text-indigo-400" /> Loading bots...
          </div>
        ) : assistants.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-[var(--border-default)] bg-[var(--bg-surface)] py-16 text-center space-y-3">
            <Bot className="w-8 h-8 mx-auto text-[var(--text-muted)]" />
            <p className="text-sm font-medium">No custom bots yet</p>
            <p className="text-xs text-[var(--text-muted)] max-w-sm mx-auto">
              Create specialized agents like a Principal Code Reviewer, Research Analyst, or Writing Coach.
            </p>
            <button
              type="button"
              onClick={openCreate}
              className="px-4 py-2 rounded-xl omni-gradient-bg text-xs font-semibold text-white"
            >
              Create your first bot
            </button>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {assistants.map((a) => (
              <div
                key={a.id}
                className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--border-default)] p-4 flex flex-col gap-3 transition-colors"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <div className="w-10 h-10 rounded-xl omni-gradient-bg flex items-center justify-center shrink-0">
                      <Bot className="w-5 h-5 text-white" />
                    </div>
                    <div className="min-w-0">
                      <h3 className="text-sm font-semibold truncate">{a.name}</h3>
                      <p className="text-[10px] font-mono text-[var(--text-muted)] truncate">
                        {a.model_id || "auto"} · temp {a.temperature}
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-0.5 shrink-0">
                    <button
                      onClick={() => openEdit(a)}
                      className="p-1.5 rounded-lg text-[var(--text-muted)] hover:text-indigo-400 hover:bg-[var(--bg-hover)]"
                      title="Edit"
                    >
                      <Pencil className="w-3.5 h-3.5" />
                    </button>
                    <button
                      onClick={() => void handleShare(a)}
                      className="p-1.5 rounded-lg text-[var(--text-muted)] hover:text-cyan-400 hover:bg-[var(--bg-hover)]"
                      title="Copy share link"
                    >
                      {copiedId === a.id ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Share2 className="w-3.5 h-3.5" />}
                    </button>
                    <button
                      onClick={() => void handleDelete(a)}
                      className="p-1.5 rounded-lg text-[var(--text-muted)] hover:text-rose-400 hover:bg-[var(--bg-hover)]"
                      title="Delete"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>

                {a.description && (
                  <p className="text-xs text-[var(--text-secondary)] line-clamp-2">{a.description}</p>
                )}

                {a.enabled_tools?.length > 0 && (
                  <div className="flex flex-wrap gap-1">
                    {a.enabled_tools.map((t) => (
                      <span
                        key={t}
                        className="text-[10px] px-1.5 py-0.5 rounded-md bg-[var(--bg-elevated)] border border-[var(--border-subtle)] text-[var(--text-muted)]"
                      >
                        {t}
                      </span>
                    ))}
                  </div>
                )}

                <div className="mt-auto pt-2">
                  <button
                    type="button"
                    onClick={() => void handleStartChat(a)}
                    className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl bg-[var(--bg-elevated)] hover:bg-[var(--bg-active)] border border-[var(--border-subtle)] hover:border-indigo-500/40 text-xs font-semibold transition-colors"
                  >
                    <MessageSquare className="w-3.5 h-3.5 text-indigo-400" />
                    <span>Start chat</span>
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      <Modal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        title={editing ? "Edit Bot" : "Create Bot"}
        size="lg"
        footer={
          <>
            <button
              type="button"
              onClick={() => setModalOpen(false)}
              className="px-3.5 py-1.5 rounded-xl text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={saving || !name.trim()}
              onClick={() => void handleSave()}
              className="px-4 py-1.5 rounded-xl omni-gradient-bg text-xs font-semibold text-white disabled:opacity-50"
            >
              {saving ? "Saving..." : editing ? "Save changes" : "Create Bot"}
            </button>
          </>
        }
      >
        <div className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1">
              <label className="text-xs font-medium text-[var(--text-secondary)]">Name</label>
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Principal Engineer"
                className="w-full rounded-xl bg-[var(--bg-elevated)] border border-[var(--border-default)] px-3 py-2 text-sm outline-none focus:border-[var(--border-strong)]"
              />
            </div>
            <div className="space-y-1">
              <label className="text-xs font-medium text-[var(--text-secondary)]">Default Model</label>
              <select
                value={modelId}
                onChange={(e) => setModelId(e.target.value)}
                className="w-full rounded-xl bg-[var(--bg-elevated)] border border-[var(--border-default)] px-3 py-2 text-sm outline-none focus:border-[var(--border-strong)]"
              >
                <option value="auto">Auto Router</option>
                {models.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label || m.id}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="space-y-1">
            <label className="text-xs font-medium text-[var(--text-secondary)]">Description</label>
            <input
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Short summary of what this bot excels at"
              className="w-full rounded-xl bg-[var(--bg-elevated)] border border-[var(--border-default)] px-3 py-2 text-sm outline-none focus:border-[var(--border-strong)]"
            />
          </div>

          <div className="space-y-1">
            <label className="text-xs font-medium text-[var(--text-secondary)]">System Prompt</label>
            <textarea
              value={systemPrompt}
              onChange={(e) => setSystemPrompt(e.target.value)}
              rows={4}
              placeholder="Define the persona, reasoning approach, constraints, and output format..."
              className="w-full rounded-xl bg-[var(--bg-elevated)] border border-[var(--border-default)] px-3 py-2 text-xs font-mono outline-none focus:border-[var(--border-strong)] resize-y"
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1">
              <label className="text-xs font-medium text-[var(--text-secondary)]">
                Temperature: <span className="font-mono">{temperature.toFixed(1)}</span>
              </label>
              <input
                type="range"
                min={0}
                max={2}
                step={0.1}
                value={temperature}
                onChange={(e) => setTemperature(Number(e.target.value))}
                className="w-full accent-indigo-500"
              />
            </div>
            <div className="space-y-1">
              <label className="text-xs font-medium text-[var(--text-secondary)]">Thinking Effort</label>
              <select
                value={thinkingEffort}
                onChange={(e) => setThinkingEffort(e.target.value as ThinkingEffort)}
                className="w-full rounded-xl bg-[var(--bg-elevated)] border border-[var(--border-default)] px-3 py-2 text-sm outline-none"
              >
                <option value="low">Low</option>
                <option value="medium">Medium</option>
                <option value="high">High</option>
                <option value="max">Max</option>
              </select>
            </div>
          </div>

          <div className="space-y-1.5">
            <label className="text-xs font-medium text-[var(--text-secondary)]">Enabled Tools</label>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
              {TOOL_OPTIONS.map((t) => (
                <label
                  key={t.key}
                  className="flex items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-2 text-xs cursor-pointer"
                >
                  <input
                    type="checkbox"
                    checked={enabledTools.includes(t.key)}
                    onChange={() => toggleTool(t.key)}
                    className="accent-indigo-500"
                  />
                  <span>{t.label}</span>
                </label>
              ))}
            </div>
          </div>

          <div className="space-y-1">
            <label className="text-xs font-medium text-[var(--text-secondary)]">
              Starter Prompts (one per line)
            </label>
            <textarea
              value={starterText}
              onChange={(e) => setStarterText(e.target.value)}
              rows={3}
              placeholder={"Review this architecture for bottlenecks\nWrite unit tests for this module"}
              className="w-full rounded-xl bg-[var(--bg-elevated)] border border-[var(--border-default)] px-3 py-2 text-xs outline-none focus:border-[var(--border-strong)]"
            />
          </div>

          <div className="flex items-center justify-between gap-2 pt-1">
            <span className="text-xs text-[var(--text-muted)]">
              Reference files attached: <strong className="text-[var(--text-primary)]">{fileIds.length}</strong>
            </span>
            <label className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-[var(--border-default)] bg-[var(--bg-elevated)] text-xs font-medium cursor-pointer hover:border-indigo-400">
              {uploadingRef ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Upload className="w-3.5 h-3.5" />}
              <span>Attach file</span>
              <input
                type="file"
                multiple
                className="hidden"
                onChange={(e) => {
                  if (e.target.files?.length) void handleUploadRef(e.target.files);
                  e.target.value = "";
                }}
              />
            </label>
          </div>
        </div>
      </Modal>
    </div>
  );
};

export default AssistantsPage;
