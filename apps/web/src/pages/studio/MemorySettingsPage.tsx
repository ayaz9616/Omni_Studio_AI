import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  Brain,
  Check,
  Database,
  Download,
  Edit3,
  KeyRound,
  Link2,
  Loader2,
  Moon,
  Plus,
  RefreshCw,
  Server,
  Shield,
  SlidersHorizontal,
  Sun,
  Trash2,
  Users,
  X,
} from "lucide-react";
import { API_BASE, api, getAccessToken } from "../../api/client";
import { useAppStore } from "../../store/appStore";
import { useAuthStore } from "../../store/authStore";
import type { MemoryItem, Provider, ShareLink, User } from "../../types";

type SettingsTab = "memory" | "instructions" | "providers" | "data" | "users";

const MEMORY_CATEGORIES: Array<{ id: string; label: string; badge: string }> = [
  { id: "preference", label: "Preferences", badge: "border-violet-500/30 bg-violet-500/15 text-violet-200" },
  { id: "fact", label: "Facts", badge: "border-sky-500/30 bg-sky-500/15 text-sky-200" },
  { id: "tech_stack", label: "Tech Stack", badge: "border-emerald-500/30 bg-emerald-500/15 text-emerald-200" },
  { id: "style", label: "Style & Tone", badge: "border-amber-500/30 bg-amber-500/15 text-amber-200" },
];

export function MemorySettingsPage({ initialTab = "memory" }: { initialTab?: SettingsTab } = {}) {
  const user = useAuthStore((s) => s.user);
  const updateMe = useAuthStore((s) => s.updateMe);
  const refreshMe = useAuthStore((s) => s.refreshMe);

  const models = useAppStore((s) => s.models);
  const syncModels = useAppStore((s) => s.syncModels);
  const theme = useAppStore((s) => s.theme);
  const toggleTheme = useAppStore((s) => s.toggleTheme);
  const pushToast = useAppStore((s) => s.pushToast);

  const isAdmin = user?.role === "admin";
  const [tab, setTab] = useState<SettingsTab>(initialTab);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  // Memory state
  const [memories, setMemories] = useState<MemoryItem[]>([]);
  const [newMemCat, setNewMemCat] = useState("preference");
  const [newMemText, setNewMemText] = useState("");
  const [editingMemId, setEditingMemId] = useState<string | null>(null);
  const [editingMemText, setEditingMemText] = useState("");

  // Instructions state
  const [aboutUser, setAboutUser] = useState(user?.about_user || "");
  const [responseStyle, setResponseStyle] = useState(user?.response_style || "");
  const [savingInstr, setSavingInstr] = useState(false);

  // Providers state
  const [providers, setProviders] = useState<Provider[]>([]);
  const [syncing, setSyncing] = useState(false);
  const [showAddProvider, setShowAddProvider] = useState(false);
  const [provName, setProvName] = useState("");
  const [provKind, setProvKind] = useState("openai");
  const [provUrl, setProvUrl] = useState("");
  const [provKey, setProvKey] = useState("");
  const [savingProv, setSavingProv] = useState(false);

  // Data & Export state
  const [shares, setShares] = useState<ShareLink[]>([]);
  const [wipeConfirm, setWipeConfirm] = useState("");
  const [wiping, setWiping] = useState(false);

  // Users (admin) state
  const [usersList, setUsersList] = useState<User[]>([]);

  useEffect(() => {
    setAboutUser(user?.about_user || "");
    setResponseStyle(user?.response_style || "");
  }, [user]);

  const loadMemories = useCallback(async () => {
    try {
      const res = await api.get<MemoryItem[] | { items?: MemoryItem[] }>("/memory");
      setMemories(Array.isArray(res) ? res : res.items || []);
    } catch {
      // ignore
    }
  }, []);

  const loadProviders = useCallback(async () => {
    try {
      const res = await api.get<Provider[]>("/providers");
      setProviders(Array.isArray(res) ? res : []);
    } catch {
      // ignore
    }
  }, []);

  const loadShares = useCallback(async () => {
    try {
      const res = await api.get<ShareLink[]>("/shares");
      setShares(Array.isArray(res) ? res : []);
    } catch {
      // ignore
    }
  }, []);

  const loadUsers = useCallback(async () => {
    if (!isAdmin) return;
    try {
      const res = await api.get<User[]>("/auth/users");
      setUsersList(Array.isArray(res) ? res : []);
    } catch {
      // ignore
    }
  }, [isAdmin]);

  useEffect(() => {
    void loadMemories();
    void loadProviders();
    void loadShares();
    if (isAdmin) void loadUsers();
  }, [isAdmin, loadMemories, loadProviders, loadShares, loadUsers]);

  const handleToggleMemory = async () => {
    try {
      await updateMe({ memory_enabled: !user?.memory_enabled });
      pushToast("Memory setting updated", !user?.memory_enabled ? "Cross-chat memory enabled." : "Memory paused.", "success");
    } catch (err) {
      pushToast("Update failed", err instanceof Error ? err.message : "Error", "error");
    }
  };

  const handleAddMemory = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newMemText.trim()) return;
    try {
      const item = await api.post<MemoryItem>("/memory", {
        category: newMemCat,
        content: newMemText.trim(),
      });
      setMemories((prev) => [item, ...prev]);
      setNewMemText("");
      pushToast("Memory saved", undefined, "success");
    } catch (err) {
      pushToast("Save failed", err instanceof Error ? err.message : "Error", "error");
    }
  };

  const handleSaveMemoryEdit = async (id: string) => {
    if (!editingMemText.trim()) return;
    try {
      const updated = await api.patch<MemoryItem>(`/memory/${id}`, { content: editingMemText.trim() });
      setMemories((prev) => prev.map((m) => (m.id === id ? updated : m)));
      setEditingMemId(null);
      pushToast("Memory updated", undefined, "success");
    } catch (err) {
      pushToast("Update failed", err instanceof Error ? err.message : "Error", "error");
    }
  };

  const handleDeleteMemory = async (id: string) => {
    try {
      await api.delete(`/memory/${id}`);
      setMemories((prev) => prev.filter((m) => m.id !== id));
      pushToast("Memory deleted", undefined, "info");
    } catch (err) {
      pushToast("Delete failed", err instanceof Error ? err.message : "Error", "error");
    }
  };

  const handleSaveInstructions = async () => {
    setSavingInstr(true);
    try {
      await updateMe({ about_user: aboutUser, response_style: responseStyle });
      await refreshMe();
      pushToast("Custom instructions saved", "Applied to future conversations.", "success");
    } catch (err) {
      pushToast("Save failed", err instanceof Error ? err.message : "Error", "error");
    } finally {
      setSavingInstr(false);
    }
  };

  const handleSyncModels = async () => {
    setSyncing(true);
    try {
      await syncModels();
      await loadProviders();
    } finally {
      setSyncing(false);
    }
  };

  const handleAddProvider = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!provName.trim() || !provUrl.trim()) return;
    setSavingProv(true);
    try {
      const created = await api.post<Provider>("/providers", {
        name: provName.trim(),
        kind: provKind,
        base_url: provUrl.trim(),
        api_key: provKey.trim() || undefined,
        is_enabled: true,
      });
      setProviders((prev) => [...prev, created]);
      setProvName("");
      setProvUrl("");
      setProvKey("");
      setShowAddProvider(false);
      pushToast("Provider added", "Click Sync Now to discover its models.", "success");
    } catch (err) {
      pushToast("Provider error", err instanceof Error ? err.message : "Error", "error");
    } finally {
      setSavingProv(false);
    }
  };

  const handleToggleProvider = async (p: Provider) => {
    try {
      const updated = await api.patch<Provider>(`/providers/${p.id}`, { is_enabled: !p.is_enabled });
      setProviders((prev) => prev.map((x) => (x.id === p.id ? updated : x)));
    } catch (err) {
      pushToast("Update failed", err instanceof Error ? err.message : "Error", "error");
    }
  };

  const handleDeleteProvider = async (id: string) => {
    try {
      await api.delete(`/providers/${id}`);
      setProviders((prev) => prev.filter((p) => p.id !== id));
      pushToast("Provider removed", undefined, "info");
    } catch (err) {
      pushToast("Delete failed", err instanceof Error ? err.message : "Error", "error");
    }
  };

  const handleBulkExport = async (format: "json" | "html") => {
    try {
      const token = getAccessToken();
      const res = await fetch(`${API_BASE}/conversations/export-all?format=${format}`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!res.ok) throw new Error(`Export failed (${res.status})`);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `omnistudio-chats.${format}`;
      a.click();
      URL.revokeObjectURL(url);
      pushToast("Export ready", `Downloaded omnistudio-chats.${format}`, "success");
    } catch (err) {
      pushToast("Export failed", err instanceof Error ? err.message : "Error", "error");
    }
  };

  const handleRevokeShare = async (id: string) => {
    try {
      await api.delete(`/shares/${id}`);
      setShares((prev) => prev.filter((s) => s.id !== id));
      pushToast("Share link revoked", undefined, "info");
    } catch (err) {
      pushToast("Revoke failed", err instanceof Error ? err.message : "Error", "error");
    }
  };

  const handleWipeHistory = async () => {
    if (wipeConfirm !== "DELETE ALL") return;
    setWiping(true);
    try {
      await api.delete("/conversations/wipe-all", { confirm: true });
      setWipeConfirm("");
      pushToast("All conversation history wiped", undefined, "success");
    } catch (err) {
      pushToast("Wipe failed", err instanceof Error ? err.message : "Error", "error");
    } finally {
      setWiping(false);
    }
  };

  const freellmapiCount = useMemo(() => models.filter((m) => m.source === "freellmapi").length, [models]);
  const agyByomCount = useMemo(() => models.filter((m) => m.source === "agy-byom").length, [models]);
  const customCount = useMemo(() => models.filter((m) => m.source === "custom").length, [models]);

  const groupedMemories = useMemo(() => {
    const map: Record<string, MemoryItem[]> = {};
    for (const c of MEMORY_CATEGORIES) map[c.id] = [];
    for (const m of memories) {
      const key = map[m.category] ? m.category : "fact";
      map[key].push(m);
    }
    return map;
  }, [memories]);

  const tabs: Array<{ id: SettingsTab; label: string; icon: React.ComponentType<{ className?: string }> }> = [
    { id: "memory", label: "Memory", icon: Brain },
    { id: "instructions", label: "Custom Instructions", icon: SlidersHorizontal },
    { id: "providers", label: "Providers & Gateways", icon: Server },
    { id: "data", label: "Data & Export", icon: Database },
    ...(isAdmin ? [{ id: "users" as SettingsTab, label: "Users (Admin)", icon: Users }] : []),
  ];

  return (
    <div className="h-full overflow-y-auto bg-zinc-950 p-5 text-zinc-100 lg:p-7">
      <div className="mx-auto flex max-w-5xl flex-col gap-6">
        <div>
          <h1 className="flex items-center gap-2.5 text-xl font-semibold text-white">
            <SlidersHorizontal className="h-5 w-5 text-violet-400" />
            Memory & Settings
          </h1>
          <p className="mt-1 text-xs text-zinc-400">
            Manage cross-chat memories, personalization prompts, LLM gateways, BYOK keys, exports, and account security.
          </p>
        </div>

        {/* Tabs */}
        <div className="flex flex-wrap gap-2 border-b border-white/10 pb-3">
          {tabs.map((t) => {
            const Icon = t.icon;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => setTab(t.id)}
                className={`flex items-center gap-2 rounded-xl border px-3.5 py-2 text-xs font-medium transition ${
                  tab === t.id
                    ? "border-violet-500/40 bg-violet-500/15 text-violet-100"
                    : "border-white/10 bg-zinc-900/60 text-zinc-400 hover:text-zinc-200"
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                {t.label}
              </button>
            );
          })}
        </div>

        {/* MEMORY TAB */}
        {tab === "memory" && (
          <div className="space-y-5">
            <div className="flex items-center justify-between rounded-2xl border border-white/10 bg-zinc-900/70 p-4">
              <div>
                <h3 className="text-sm font-semibold text-white">Cross-Chat Memory</h3>
                <p className="text-xs text-zinc-400">Allow OmniStudio to remember preferences, facts, and tech stack across chats.</p>
              </div>
              <button
                type="button"
                onClick={() => void handleToggleMemory()}
                className={`rounded-full border px-4 py-1.5 text-xs font-semibold transition ${
                  user?.memory_enabled
                    ? "border-emerald-500/40 bg-emerald-500/20 text-emerald-200"
                    : "border-white/10 bg-zinc-950 text-zinc-400"
                }`}
              >
                {user?.memory_enabled ? "Enabled" : "Disabled"}
              </button>
            </div>

            <form onSubmit={handleAddMemory} className="flex flex-wrap gap-2 rounded-2xl border border-white/10 bg-zinc-900/70 p-4">
              <select
                value={newMemCat}
                onChange={(e) => setNewMemCat(e.target.value)}
                className="rounded-xl border border-white/10 bg-zinc-950 px-3 py-2 text-xs text-zinc-200 outline-none"
              >
                {MEMORY_CATEGORIES.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.label}
                  </option>
                ))}
              </select>
              <input
                value={newMemText}
                onChange={(e) => setNewMemText(e.target.value)}
                placeholder="e.g. Prefers TypeScript + FastAPI with concise code-first answers"
                className="min-w-[240px] flex-1 rounded-xl border border-white/10 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 outline-none focus:border-violet-500/50"
              />
              <button
                type="submit"
                disabled={!newMemText.trim()}
                className="inline-flex items-center gap-1.5 rounded-xl bg-violet-600 px-4 py-2 text-xs font-semibold text-white hover:bg-violet-500 disabled:opacity-40"
              >
                <Plus className="h-3.5 w-3.5" /> Add Memory
              </button>
            </form>

            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              {MEMORY_CATEGORIES.map((cat) => {
                const list = groupedMemories[cat.id] || [];
                return (
                  <div key={cat.id} className="rounded-2xl border border-white/10 bg-zinc-900/70 p-4">
                    <div className="mb-3 flex items-center justify-between">
                      <span className={`rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${cat.badge}`}>{cat.label}</span>
                      <span className="text-[11px] text-zinc-500">{list.length} items</span>
                    </div>
                    {list.length === 0 ? (
                      <p className="text-xs text-zinc-500">No memories saved in this category.</p>
                    ) : (
                      <div className="space-y-2">
                        {list.map((m) => (
                          <div key={m.id} className="rounded-xl border border-white/10 bg-zinc-950/70 p-2.5 text-xs">
                            {editingMemId === m.id ? (
                              <div className="flex items-center gap-1.5">
                                <input
                                  value={editingMemText}
                                  onChange={(e) => setEditingMemText(e.target.value)}
                                  className="flex-1 rounded-lg border border-white/15 bg-zinc-900 px-2 py-1 text-xs text-white outline-none"
                                />
                                <button
                                  type="button"
                                  onClick={() => void handleSaveMemoryEdit(m.id)}
                                  className="rounded p-1 text-emerald-400 hover:bg-white/10"
                                >
                                  <Check className="h-3.5 w-3.5" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setEditingMemId(null)}
                                  className="rounded p-1 text-zinc-400 hover:bg-white/10"
                                >
                                  <X className="h-3.5 w-3.5" />
                                </button>
                              </div>
                            ) : (
                              <div className="flex items-start justify-between gap-2">
                                <span className="leading-relaxed text-zinc-200">{m.content}</span>
                                <div className="flex shrink-0 items-center gap-1">
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setEditingMemId(m.id);
                                      setEditingMemText(m.content);
                                    }}
                                    className="rounded p-1 text-zinc-500 hover:text-zinc-200"
                                  >
                                    <Edit3 className="h-3 w-3" />
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => void handleDeleteMemory(m.id)}
                                    className="rounded p-1 text-zinc-500 hover:text-rose-300"
                                  >
                                    <Trash2 className="h-3 w-3" />
                                  </button>
                                </div>
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* CUSTOM INSTRUCTIONS TAB */}
        {tab === "instructions" && (
          <div className="space-y-5">
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              <div className="rounded-2xl border border-white/10 bg-zinc-900/70 p-4">
                <label className="mb-1.5 block text-sm font-semibold text-white">What would you like AI to know about you?</label>
                <p className="mb-3 text-[11px] text-zinc-400">Your role, background, domain expertise, and ongoing projects.</p>
                <textarea
                  rows={8}
                  value={aboutUser}
                  onChange={(e) => setAboutUser(e.target.value)}
                  placeholder="Full-stack engineer building distributed AI systems in Python, FastAPI, React, and PostgreSQL…"
                  className="w-full rounded-xl border border-white/10 bg-zinc-950 p-3 text-xs text-zinc-100 outline-none focus:border-violet-500/50"
                />
              </div>

              <div className="rounded-2xl border border-white/10 bg-zinc-900/70 p-4">
                <label className="mb-1.5 block text-sm font-semibold text-white">How would you like it to respond?</label>
                <p className="mb-3 text-[11px] text-zinc-400">Formatting style, depth, tone, and code conventions.</p>
                <textarea
                  rows={8}
                  value={responseStyle}
                  onChange={(e) => setResponseStyle(e.target.value)}
                  placeholder="Be direct and technical. Prefer complete runnable examples, trade-off tables, and minimal fluff."
                  className="w-full rounded-xl border border-white/10 bg-zinc-950 p-3 text-xs text-zinc-100 outline-none focus:border-violet-500/50"
                />
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-white/10 bg-zinc-900/70 p-4">
              <div className="flex items-center gap-3">
                {theme === "dark" ? <Moon className="h-4 w-4 text-violet-300" /> : <Sun className="h-4 w-4 text-amber-300" />}
                <div>
                  <p className="text-xs font-semibold text-white">Appearance Theme</p>
                  <p className="text-[11px] text-zinc-400">Currently using {theme} mode</p>
                </div>
                <button
                  type="button"
                  onClick={toggleTheme}
                  className="rounded-xl border border-white/10 bg-zinc-950 px-3 py-1.5 text-xs text-zinc-200 hover:bg-zinc-800"
                >
                  Toggle Theme
                </button>
              </div>

              <button
                type="button"
                onClick={() => void handleSaveInstructions()}
                disabled={savingInstr}
                className="inline-flex items-center gap-2 rounded-xl bg-violet-600 px-5 py-2 text-xs font-semibold text-white hover:bg-violet-500 disabled:opacity-50"
              >
                {savingInstr && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                Save Instructions
              </button>
            </div>
          </div>
        )}

        {/* PROVIDERS & GATEWAYS TAB */}
        {tab === "providers" && (
          <div className="space-y-5">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div className="rounded-2xl border border-white/10 bg-zinc-900/70 p-4">
                <span className="text-[11px] text-zinc-400">FreeLLMAPI Gateway</span>
                <p className="mt-1 text-2xl font-bold text-white">{freellmapiCount}</p>
                <span className="text-[10px] text-emerald-400">models synced</span>
              </div>
              <div className="rounded-2xl border border-white/10 bg-zinc-900/70 p-4">
                <span className="text-[11px] text-zinc-400">agy-byom Local Bridge</span>
                <p className="mt-1 text-2xl font-bold text-white">{agyByomCount}</p>
                <span className="text-[10px] text-sky-400">models synced</span>
              </div>
              <div className="rounded-2xl border border-white/10 bg-zinc-900/70 p-4">
                <span className="text-[11px] text-zinc-400">Custom BYOK Models</span>
                <p className="mt-1 text-2xl font-bold text-white">{customCount}</p>
                <span className="text-[10px] text-violet-400">models synced</span>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-white">Configured Providers ({providers.length})</h3>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void handleSyncModels()}
                  disabled={syncing}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/10 bg-zinc-900 px-3.5 py-2 text-xs text-zinc-200 hover:bg-zinc-800"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${syncing ? "animate-spin" : ""}`} /> Sync Now
                </button>
                <button
                  type="button"
                  onClick={() => setShowAddProvider(true)}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-violet-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-violet-500"
                >
                  <Plus className="h-3.5 w-3.5" /> Add BYOK Provider
                </button>
              </div>
            </div>

            <div className="space-y-2.5">
              {providers.length === 0 ? (
                <div className="rounded-2xl border border-dashed border-white/10 bg-zinc-900/30 p-6 text-center text-xs text-zinc-500">
                  No provider rows returned yet — click Sync Now or add a custom OpenAI / Anthropic / Gemini / Ollama endpoint.
                </div>
              ) : (
                providers.map((p) => (
                  <div key={p.id} className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-white/10 bg-zinc-900/70 p-4">
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="text-sm font-semibold text-white">{p.name}</span>
                        <span className="rounded-md border border-white/10 bg-zinc-950 px-1.5 py-0.5 font-mono text-[10px] text-zinc-400">
                          {p.kind}
                        </span>
                        {p.is_system && (
                          <span className="rounded-full border border-sky-500/30 bg-sky-500/10 px-2 py-0.5 text-[10px] text-sky-300">
                            system
                          </span>
                        )}
                      </div>
                      <p className="mt-0.5 font-mono text-[11px] text-zinc-500">{p.base_url}</p>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => void handleToggleProvider(p)}
                        className={`rounded-xl border px-3 py-1.5 text-xs ${
                          p.is_enabled
                            ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                            : "border-white/10 bg-zinc-950 text-zinc-500"
                        }`}
                      >
                        {p.is_enabled ? "Enabled" : "Disabled"}
                      </button>
                      {!p.is_system && (
                        <button
                          type="button"
                          onClick={() => void handleDeleteProvider(p.id)}
                          className="rounded-xl border border-white/10 bg-zinc-950 p-2 text-zinc-400 hover:text-rose-300"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        )}

        {/* DATA & EXPORT TAB */}
        {tab === "data" && (
          <div className="space-y-5">
            <div className="rounded-2xl border border-white/10 bg-zinc-900/70 p-5">
              <h3 className="text-sm font-semibold text-white">Bulk Export Conversations</h3>
              <p className="mt-1 text-xs text-zinc-400">Download all of your OmniStudio chats and messages in portable format.</p>
              <div className="mt-3 flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => void handleBulkExport("json")}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/10 bg-zinc-950 px-4 py-2 text-xs text-zinc-200 hover:bg-zinc-800"
                >
                  <Download className="h-3.5 w-3.5" /> Export All (JSON)
                </button>
                <button
                  type="button"
                  onClick={() => void handleBulkExport("html")}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/10 bg-zinc-950 px-4 py-2 text-xs text-zinc-200 hover:bg-zinc-800"
                >
                  <Download className="h-3.5 w-3.5" /> Export All (HTML)
                </button>
              </div>
            </div>

            <div className="rounded-2xl border border-white/10 bg-zinc-900/70 p-5">
              <h3 className="flex items-center gap-2 text-sm font-semibold text-white">
                <Link2 className="h-4 w-4 text-sky-400" /> Active Share Links ({shares.length})
              </h3>
              {shares.length === 0 ? (
                <p className="mt-2 text-xs text-zinc-500">You have no active public/unlisted share links.</p>
              ) : (
                <div className="mt-3 space-y-2">
                  {shares.map((s) => (
                    <div key={s.id} className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/10 bg-zinc-950 px-3 py-2.5 text-xs">
                      <div className="min-w-0">
                        <p className="truncate font-medium text-zinc-200">{s.title || s.resource_type}</p>
                        <p className="font-mono text-[10px] text-sky-300">/share/{s.token}</p>
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleRevokeShare(s.id)}
                        className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-1 text-[11px] text-rose-300 hover:bg-rose-500/20"
                      >
                        Revoke
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="rounded-2xl border border-rose-500/30 bg-rose-500/5 p-5">
              <h3 className="text-sm font-semibold text-rose-300">Danger Zone: Wipe All History</h3>
              <p className="mt-1 text-xs text-rose-200/75">
                Permanently deletes all of your conversations and message trees. Type <span className="font-mono font-bold">DELETE ALL</span> to confirm.
              </p>
              <div className="mt-3 flex flex-wrap gap-2">
                <input
                  value={wipeConfirm}
                  onChange={(e) => setWipeConfirm(e.target.value)}
                  placeholder="Type DELETE ALL"
                  className="rounded-xl border border-rose-500/30 bg-zinc-950 px-3 py-2 text-xs text-white outline-none"
                />
                <button
                  type="button"
                  onClick={() => void handleWipeHistory()}
                  disabled={wipeConfirm !== "DELETE ALL" || wiping}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-rose-600 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-500 disabled:opacity-40"
                >
                  {wiping && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  Wipe All Conversations
                </button>
              </div>
            </div>
          </div>
        )}

        {/* USERS (ADMIN) TAB */}
        {tab === "users" && isAdmin && (
          <div className="overflow-hidden rounded-2xl border border-white/10 bg-zinc-900/70">
            <div className="flex items-center justify-between border-b border-white/10 px-5 py-3.5">
              <div className="flex items-center gap-2 text-sm font-semibold text-white">
                <Shield className="h-4 w-4 text-amber-400" /> Workspace Users ({usersList.length})
              </div>
              <button type="button" onClick={() => void loadUsers()} className="text-xs text-zinc-400 hover:text-white">
                Refresh
              </button>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-white/10 bg-zinc-950/60 text-[10px] uppercase tracking-wider text-zinc-400">
                  <tr>
                    <th className="px-4 py-3">Name</th>
                    <th className="px-4 py-3">Email</th>
                    <th className="px-4 py-3">Role</th>
                    <th className="px-4 py-3">Joined</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/5">
                  {usersList.map((u) => (
                    <tr key={u.id} className="hover:bg-white/[0.02]">
                      <td className="px-4 py-3 font-medium text-white">{u.name}</td>
                      <td className="px-4 py-3 font-mono text-zinc-400">{u.email}</td>
                      <td className="px-4 py-3">
                        <span
                          className={`rounded-full border px-2 py-0.5 text-[10px] ${
                            u.role === "admin"
                              ? "border-amber-500/30 bg-amber-500/15 text-amber-200"
                              : "border-white/10 bg-zinc-800 text-zinc-300"
                          }`}
                        >
                          {u.role}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-zinc-500">
                        {u.created_at ? new Date(u.created_at).toLocaleDateString() : "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>

      {/* Add Custom BYOK Provider Modal */}
      {showAddProvider && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm">
          <form
            onSubmit={handleAddProvider}
            className="w-full max-w-md overflow-hidden rounded-2xl border border-white/10 bg-zinc-950 shadow-2xl"
          >
            <div className="flex items-center justify-between border-b border-white/10 bg-zinc-900/70 px-5 py-3.5">
              <div className="flex items-center gap-2 text-sm font-semibold text-white">
                <KeyRound className="h-4 w-4 text-violet-400" /> Add Custom BYOK Provider
              </div>
              <button type="button" onClick={() => setShowAddProvider(false)} className="text-zinc-400 hover:text-white">
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-3 p-5">
              <div>
                <label className="mb-1 block text-[11px] text-zinc-400">Display Name</label>
                <input
                  required
                  value={provName}
                  onChange={(e) => setProvName(e.target.value)}
                  placeholder="My Ollama / OpenAI / Anthropic"
                  className="w-full rounded-xl border border-white/10 bg-zinc-900 px-3 py-2 text-xs text-white outline-none"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-zinc-400">Kind</label>
                <select
                  value={provKind}
                  onChange={(e) => setProvKind(e.target.value)}
                  className="w-full rounded-xl border border-white/10 bg-zinc-900 px-3 py-2 text-xs text-white outline-none"
                >
                  <option value="openai">OpenAI / OpenAI-Compatible</option>
                  <option value="anthropic">Anthropic</option>
                  <option value="gemini">Gemini</option>
                  <option value="ollama">Ollama</option>
                  <option value="freellmapi">FreeLLMAPI</option>
                </select>
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-zinc-400">Base URL</label>
                <input
                  required
                  value={provUrl}
                  onChange={(e) => setProvUrl(e.target.value)}
                  placeholder="https://api.openai.com/v1"
                  className="w-full rounded-xl border border-white/10 bg-zinc-900 px-3 py-2 font-mono text-xs text-white outline-none"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-zinc-400">API Key (encrypted, optional for Ollama)</label>
                <input
                  type="password"
                  value={provKey}
                  onChange={(e) => setProvKey(e.target.value)}
                  placeholder="sk-..."
                  className="w-full rounded-xl border border-white/10 bg-zinc-900 px-3 py-2 font-mono text-xs text-white outline-none"
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowAddProvider(false)}
                  className="rounded-xl border border-white/10 bg-zinc-900 px-4 py-2 text-xs text-zinc-400"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={savingProv}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-violet-600 px-4 py-2 text-xs font-semibold text-white hover:bg-violet-500 disabled:opacity-50"
                >
                  {savingProv && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  Save Provider
                </button>
              </div>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}

export default MemorySettingsPage;
