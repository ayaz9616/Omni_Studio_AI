import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Link2,
  Loader2,
  Play,
  Plug,
  Plus,
  Power,
  RefreshCw,
  Server,
  Settings2,
  Trash2,
  Wrench,
  X,
} from "lucide-react";
import { api } from "../../api/client";
import { useAppStore } from "../../store/appStore";
import type { McpServer, McpTool } from "../../types";

interface ConnectorField {
  name: string;
  label: string;
  type: "text" | "password" | string;
  required?: boolean;
  placeholder?: string;
}

interface RichConnector {
  key: string;
  name: string;
  category: string;
  auth_type: string;
  description: string;
  docs_url?: string;
  setup_instructions?: string;
  scopes?: string[];
  fields: ConnectorField[];
  status: "not_configured" | "configured" | "connected" | "error" | string;
  configured_fields?: string[];
  masked_credentials?: Record<string, string>;
  settings?: Record<string, unknown>;
  last_tested_at?: string | null;
  last_error?: string;
}

type Tab = "mcp" | "connectors";

const STATUS_BADGE: Record<string, string> = {
  connected: "border-emerald-500/30 bg-emerald-500/15 text-emerald-300",
  configured: "border-sky-500/30 bg-sky-500/15 text-sky-300",
  error: "border-rose-500/30 bg-rose-500/15 text-rose-300",
  disconnected: "border-white/10 bg-zinc-800/80 text-zinc-400",
  not_configured: "border-white/10 bg-zinc-800/60 text-zinc-500",
};

const CATEGORY_LABELS: Record<string, string> = {
  google: "Google Workspace & Maps",
  productivity: "Productivity",
  communication: "Communication",
  engineering: "Engineering",
  design: "Design",
};

export function McpConnectorsPage() {
  const pushToast = useAppStore((s) => s.pushToast);

  const [tab, setTab] = useState<Tab>("mcp");
  const [servers, setServers] = useState<McpServer[]>([]);
  const [connectors, setConnectors] = useState<RichConnector[]>([]);
  const [loading, setLoading] = useState(false);
  const [connectingId, setConnectingId] = useState<string | null>(null);
  const [expandedServer, setExpandedServer] = useState<string | null>(null);

  // Add MCP server form
  const [showAddForm, setShowAddForm] = useState(false);
  const [srvName, setSrvName] = useState("");
  const [srvTransport, setSrvTransport] = useState<"stdio" | "sse" | "streamable_http">("stdio");
  const [srvCommand, setSrvCommand] = useState("");
  const [srvArgs, setSrvArgs] = useState("");
  const [srvEnv, setSrvEnv] = useState("");
  const [srvUrl, setSrvUrl] = useState("");
  const [srvHeaders, setSrvHeaders] = useState("");
  const [savingServer, setSavingServer] = useState(false);

  // Interactive tool test runner
  const [activeTool, setActiveTool] = useState<{ serverId: string; serverName: string; tool: McpTool } | null>(null);
  const [toolArgsJson, setToolArgsJson] = useState("{}");
  const [toolRunning, setToolRunning] = useState(false);
  const [toolResult, setToolResult] = useState<string>("");

  // Connector modal
  const [editingConnector, setEditingConnector] = useState<RichConnector | null>(null);
  const [credDraft, setCredDraft] = useState<Record<string, string>>({});
  const [savingConnector, setSavingConnector] = useState(false);
  const [testingConnectorKey, setTestingConnectorKey] = useState<string | null>(null);
  const [testFeedback, setTestFeedback] = useState<{ ok: boolean; message: string } | null>(null);
  const [categoryFilter, setCategoryFilter] = useState("all");

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [srvRes, connRes] = await Promise.all([
        api.get<McpServer[]>("/mcp/servers"),
        api.get<RichConnector[]>("/connectors"),
      ]);
      setServers(Array.isArray(srvRes) ? srvRes : []);
      setConnectors(Array.isArray(connRes) ? connRes : []);
    } catch (err) {
      pushToast("Load failed", err instanceof Error ? err.message : "Could not load MCP & connectors.", "error");
    } finally {
      setLoading(false);
    }
  }, [pushToast]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const parseJsonObj = (raw: string, label: string): Record<string, string> | null => {
    const trimmed = raw.trim();
    if (!trimmed) return {};
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return Object.fromEntries(Object.entries(parsed).map(([k, v]) => [k, String(v)]));
      }
      pushToast("Invalid JSON", `${label} must be a JSON object.`, "error");
      return null;
    } catch {
      pushToast("Invalid JSON", `Could not parse ${label}.`, "error");
      return null;
    }
  };

  const handleAddServer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!srvName.trim()) return;
    const envObj = parseJsonObj(srvEnv, "Environment JSON");
    if (envObj === null) return;
    const hdrObj = parseJsonObj(srvHeaders, "Headers JSON");
    if (hdrObj === null) return;

    setSavingServer(true);
    try {
      const argsList = srvArgs
        .split(/\s+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const created = await api.post<McpServer>("/mcp/servers", {
        name: srvName.trim(),
        transport: srvTransport,
        command: srvTransport === "stdio" ? srvCommand.trim() : "",
        args: srvTransport === "stdio" ? argsList : [],
        env: srvTransport === "stdio" ? envObj : {},
        url: srvTransport !== "stdio" ? srvUrl.trim() : "",
        headers: srvTransport !== "stdio" ? hdrObj : {},
        is_enabled: true,
      });
      setServers((prev) => [created, ...prev]);
      setExpandedServer(created.id);
      setSrvName("");
      setSrvCommand("");
      setSrvArgs("");
      setSrvEnv("");
      setSrvUrl("");
      setSrvHeaders("");
      setShowAddForm(false);
      pushToast("MCP server added", "Click Connect / Discover to inspect its tools.", "success");
    } catch (err) {
      pushToast("Create failed", err instanceof Error ? err.message : "Could not add server.", "error");
    } finally {
      setSavingServer(false);
    }
  };

  const handleConnectServer = async (id: string) => {
    setConnectingId(id);
    try {
      const res = await api.post<{ ok: boolean; error?: string; server: McpServer; tools: McpTool[] }>(
        `/mcp/servers/${id}/connect`
      );
      setServers((prev) => prev.map((s) => (s.id === id ? res.server : s)));
      setExpandedServer(id);
      if (res.ok) {
        pushToast("MCP connected", `Discovered ${res.tools?.length || 0} tools.`, "success");
      } else {
        pushToast("Connection error", res.error || "Failed to connect MCP server.", "error");
      }
    } catch (err) {
      pushToast("Connection failed", err instanceof Error ? err.message : "Could not connect.", "error");
    } finally {
      setConnectingId(null);
    }
  };

  const handleToggleServer = async (srv: McpServer) => {
    try {
      const updated = await api.patch<McpServer>(`/mcp/servers/${srv.id}`, { is_enabled: !srv.is_enabled });
      setServers((prev) => prev.map((s) => (s.id === srv.id ? updated : s)));
    } catch (err) {
      pushToast("Toggle failed", err instanceof Error ? err.message : "Could not update server.", "error");
    }
  };

  const handleDeleteServer = async (id: string) => {
    try {
      await api.delete(`/mcp/servers/${id}`);
      setServers((prev) => prev.filter((s) => s.id !== id));
      if (activeTool?.serverId === id) setActiveTool(null);
      pushToast("MCP server removed", undefined, "info");
    } catch (err) {
      pushToast("Delete failed", err instanceof Error ? err.message : "Could not remove server.", "error");
    }
  };

  const openToolRunner = (srv: McpServer, tool: McpTool) => {
    setActiveTool({ serverId: srv.id, serverName: srv.name, tool });
    setToolResult("");
    const schema = (tool.inputSchema || {}) as { properties?: Record<string, { type?: string }> };
    if (schema.properties) {
      const starter: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(schema.properties)) {
        starter[k] = v.type === "number" || v.type === "integer" ? 0 : v.type === "boolean" ? false : "";
      }
      setToolArgsJson(JSON.stringify(starter, null, 2));
    } else {
      setToolArgsJson("{}");
    }
  };

  const handleRunTool = async () => {
    if (!activeTool) return;
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(toolArgsJson || "{}");
    } catch {
      pushToast("Invalid arguments JSON", "Fix JSON syntax before running tool.", "error");
      return;
    }
    setToolRunning(true);
    setToolResult("");
    try {
      const res = await api.post<unknown>(`/mcp/servers/${activeTool.serverId}/call`, {
        tool_name: activeTool.tool.name,
        arguments: parsed,
      });
      setToolResult(JSON.stringify(res, null, 2));
      pushToast("Tool executed", activeTool.tool.name, "success");
    } catch (err) {
      setToolResult(JSON.stringify({ error: err instanceof Error ? err.message : "Execution failed" }, null, 2));
      pushToast("Tool call failed", err instanceof Error ? err.message : "Error", "error");
    } finally {
      setToolRunning(false);
    }
  };

  const openConnectorModal = (c: RichConnector) => {
    setEditingConnector(c);
    setTestFeedback(null);
    const draft: Record<string, string> = {};
    for (const f of c.fields || []) {
      draft[f.name] = c.masked_credentials?.[f.name] || "";
    }
    setCredDraft(draft);
  };

  const handleSaveConnector = async () => {
    if (!editingConnector) return;
    setSavingConnector(true);
    try {
      const updated = await api.put<RichConnector>(`/connectors/${editingConnector.key}`, {
        credentials: credDraft,
        settings: editingConnector.settings || {},
      });
      setConnectors((prev) => prev.map((c) => (c.key === updated.key ? updated : c)));
      setEditingConnector(updated);
      pushToast(`${updated.name} saved`, "Credentials encrypted at rest.", "success");
    } catch (err) {
      pushToast("Save failed", err instanceof Error ? err.message : "Could not save connector.", "error");
    } finally {
      setSavingConnector(false);
    }
  };

  const handleTestConnector = async (key: string) => {
    setTestingConnectorKey(key);
    setTestFeedback(null);
    try {
      const res = await api.post<{ ok: boolean; message: string; connector?: RichConnector }>(`/connectors/${key}/test`);
      if (res.connector) {
        setConnectors((prev) => prev.map((c) => (c.key === key ? res.connector! : c)));
        if (editingConnector?.key === key) setEditingConnector(res.connector);
      }
      setTestFeedback({ ok: res.ok, message: res.message });
      pushToast(res.ok ? "Connection verified" : "Test incomplete", res.message, res.ok ? "success" : "warning");
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Test failed.";
      setTestFeedback({ ok: false, message: msg });
      pushToast("Test failed", msg, "error");
    } finally {
      setTestingConnectorKey(null);
    }
  };

  const handleDisconnectConnector = async (key: string) => {
    try {
      await api.delete(`/connectors/${key}`);
      setEditingConnector(null);
      await loadAll();
      pushToast("Connector cleared", undefined, "info");
    } catch (err) {
      pushToast("Delete failed", err instanceof Error ? err.message : "Failed", "error");
    }
  };

  const filteredConnectors = useMemo(() => {
    if (categoryFilter === "all") return connectors;
    return connectors.filter((c) => c.category === categoryFilter);
  }, [connectors, categoryFilter]);

  const totalTools = useMemo(
    () => servers.reduce((acc, s) => acc + (s.discovered_tools?.length || 0), 0),
    [servers]
  );

  return (
    <div className="h-full overflow-y-auto bg-zinc-950 p-5 text-zinc-100 lg:p-7">
      <div className="mx-auto flex max-w-6xl flex-col gap-6">
        {/* Header */}
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h1 className="flex items-center gap-2.5 text-xl font-semibold text-white">
              <Plug className="h-5 w-5 text-emerald-400" />
              MCP Servers & App Connectors
            </h1>
            <p className="mt-1 text-xs text-zinc-400">
              Attach live Model Context Protocol servers ({totalTools} discovered tools) or configure 13 encrypted app integrations.
            </p>
          </div>
          <button
            type="button"
            onClick={() => void loadAll()}
            className="inline-flex items-center gap-1.5 rounded-xl border border-white/10 bg-zinc-900 px-3 py-2 text-xs text-zinc-300 hover:bg-zinc-800"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} /> Refresh
          </button>
        </div>

        {/* Tabs */}
        <div className="flex gap-2 border-b border-white/10 pb-3">
          <button
            type="button"
            onClick={() => setTab("mcp")}
            className={`flex items-center gap-2 rounded-xl border px-4 py-2 text-xs font-medium transition ${
              tab === "mcp"
                ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-200"
                : "border-white/10 bg-zinc-900/60 text-zinc-400 hover:text-zinc-200"
            }`}
          >
            <Server className="h-3.5 w-3.5" />
            MCP Servers ({servers.length})
          </button>
          <button
            type="button"
            onClick={() => setTab("connectors")}
            className={`flex items-center gap-2 rounded-xl border px-4 py-2 text-xs font-medium transition ${
              tab === "connectors"
                ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-200"
                : "border-white/10 bg-zinc-900/60 text-zinc-400 hover:text-zinc-200"
            }`}
          >
            <Link2 className="h-3.5 w-3.5" />
            App Connectors ({connectors.length})
          </button>
        </div>

        {/* MCP TAB */}
        {tab === "mcp" && (
          <div className="space-y-5">
            <div className="flex items-center justify-between">
              <p className="text-xs text-zinc-400">
                Supports <span className="font-mono text-zinc-200">stdio</span>, <span className="font-mono text-zinc-200">sse</span>, and{" "}
                <span className="font-mono text-zinc-200">streamable_http</span> transports with encrypted env/headers.
              </p>
              <button
                type="button"
                onClick={() => setShowAddForm((v) => !v)}
                className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-emerald-500"
              >
                <Plus className="h-3.5 w-3.5" /> Add MCP Server
              </button>
            </div>

            {showAddForm && (
              <form onSubmit={handleAddServer} className="space-y-4 rounded-2xl border border-white/10 bg-zinc-900/70 p-5">
                <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                  <div>
                    <label className="mb-1 block text-[11px] text-zinc-400">Server Name</label>
                    <input
                      required
                      value={srvName}
                      onChange={(e) => setSrvName(e.target.value)}
                      placeholder="e.g. Filesystem MCP or GitHub MCP"
                      className="w-full rounded-xl border border-white/10 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 outline-none focus:border-emerald-500/50"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-[11px] text-zinc-400">Transport</label>
                    <select
                      value={srvTransport}
                      onChange={(e) => setSrvTransport(e.target.value as "stdio" | "sse" | "streamable_http")}
                      className="w-full rounded-xl border border-white/10 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 outline-none"
                    >
                      <option value="stdio">stdio (local process)</option>
                      <option value="sse">SSE (HTTP Server-Sent Events)</option>
                      <option value="streamable_http">Streamable HTTP</option>
                    </select>
                  </div>
                </div>

                {srvTransport === "stdio" ? (
                  <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                    <div>
                      <label className="mb-1 block text-[11px] text-zinc-400">Command</label>
                      <input
                        required
                        value={srvCommand}
                        onChange={(e) => setSrvCommand(e.target.value)}
                        placeholder="npx or uvx or python"
                        className="w-full rounded-xl border border-white/10 bg-zinc-950 px-3 py-2 font-mono text-xs text-zinc-100 outline-none"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-[11px] text-zinc-400">Arguments (space-separated)</label>
                      <input
                        value={srvArgs}
                        onChange={(e) => setSrvArgs(e.target.value)}
                        placeholder="-y @modelcontextprotocol/server-filesystem ."
                        className="w-full rounded-xl border border-white/10 bg-zinc-950 px-3 py-2 font-mono text-xs text-zinc-100 outline-none"
                      />
                    </div>
                    <div className="md:col-span-2">
                      <label className="mb-1 block text-[11px] text-zinc-400">Environment Variables (JSON object, encrypted)</label>
                      <textarea
                        rows={2}
                        value={srvEnv}
                        onChange={(e) => setSrvEnv(e.target.value)}
                        placeholder='{"API_KEY": "..."}'
                        className="w-full rounded-xl border border-white/10 bg-zinc-950 p-2.5 font-mono text-xs text-zinc-100 outline-none"
                      />
                    </div>
                  </div>
                ) : (
                  <div className="grid grid-cols-1 gap-3">
                    <div>
                      <label className="mb-1 block text-[11px] text-zinc-400">Endpoint URL</label>
                      <input
                        required
                        value={srvUrl}
                        onChange={(e) => setSrvUrl(e.target.value)}
                        placeholder="http://localhost:3001/mcp"
                        className="w-full rounded-xl border border-white/10 bg-zinc-950 px-3 py-2 font-mono text-xs text-zinc-100 outline-none"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-[11px] text-zinc-400">Headers (JSON object, encrypted)</label>
                      <textarea
                        rows={2}
                        value={srvHeaders}
                        onChange={(e) => setSrvHeaders(e.target.value)}
                        placeholder='{"Authorization": "Bearer ..."}'
                        className="w-full rounded-xl border border-white/10 bg-zinc-950 p-2.5 font-mono text-xs text-zinc-100 outline-none"
                      />
                    </div>
                  </div>
                )}

                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setShowAddForm(false)}
                    className="rounded-xl border border-white/10 bg-zinc-950 px-4 py-2 text-xs text-zinc-400 hover:text-zinc-200"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={savingServer}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
                  >
                    {savingServer && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                    Save Server
                  </button>
                </div>
              </form>
            )}

            {/* Server List */}
            {servers.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-white/10 bg-zinc-900/30 p-10 text-center text-xs text-zinc-500">
                <Server className="mx-auto mb-2 h-8 w-8 opacity-40" />
                No MCP servers registered yet. Add a stdio, SSE, or streamable HTTP server to expose live tools to chat and swarms.
              </div>
            ) : (
              <div className="space-y-3">
                {servers.map((srv) => {
                  const expanded = expandedServer === srv.id;
                  const tools = srv.discovered_tools || [];
                  const badgeCls = STATUS_BADGE[srv.status] || STATUS_BADGE.disconnected;
                  return (
                    <div key={srv.id} className="overflow-hidden rounded-2xl border border-white/10 bg-zinc-900/70">
                      <div className="flex flex-wrap items-center justify-between gap-3 p-4">
                        <button
                          type="button"
                          onClick={() => setExpandedServer(expanded ? null : srv.id)}
                          className="flex min-w-0 flex-1 items-center gap-3 text-left"
                        >
                          {expanded ? <ChevronDown className="h-4 w-4 text-zinc-400" /> : <ChevronRight className="h-4 w-4 text-zinc-400" />}
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-sm font-semibold text-white">{srv.name}</span>
                              <span className="rounded-md border border-white/10 bg-zinc-950 px-1.5 py-0.5 font-mono text-[10px] text-zinc-400">
                                {srv.transport}
                              </span>
                              <span className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${badgeCls}`}>
                                {srv.status}
                              </span>
                              <span className="text-[11px] text-zinc-500">{tools.length} tools</span>
                            </div>
                            <p className="mt-0.5 truncate font-mono text-[11px] text-zinc-500">
                              {srv.transport === "stdio" ? `${srv.command} ${(srv.args || []).join(" ")}` : srv.url}
                            </p>
                          </div>
                        </button>

                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => void handleConnectServer(srv.id)}
                            disabled={connectingId === srv.id}
                            className="inline-flex items-center gap-1.5 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3 py-1.5 text-xs font-medium text-emerald-200 hover:bg-emerald-500/20 disabled:opacity-50"
                          >
                            {connectingId === srv.id ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <Plug className="h-3.5 w-3.5" />
                            )}
                            Connect / Discover
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleToggleServer(srv)}
                            className={`rounded-xl border p-2 transition ${
                              srv.is_enabled
                                ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                                : "border-white/10 bg-zinc-950 text-zinc-500"
                            }`}
                            title={srv.is_enabled ? "Disable server" : "Enable server"}
                          >
                            <Power className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleDeleteServer(srv.id)}
                            className="rounded-xl border border-white/10 bg-zinc-950 p-2 text-zinc-400 hover:border-rose-500/30 hover:text-rose-300"
                            title="Delete server"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>

                      {srv.last_error && (
                        <div className="mx-4 mb-3 flex items-start gap-2 rounded-xl border border-rose-500/25 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-200">
                          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                          <span className="break-all">{srv.last_error}</span>
                        </div>
                      )}

                      {expanded && (
                        <div className="border-t border-white/10 bg-zinc-950/60 p-4">
                          {tools.length === 0 ? (
                            <p className="text-xs text-zinc-500">No tools discovered yet. Click Connect / Discover.</p>
                          ) : (
                            <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
                              {tools.map((tool) => (
                                <div
                                  key={tool.name}
                                  className="flex flex-col justify-between gap-2 rounded-xl border border-white/10 bg-zinc-900/80 p-3"
                                >
                                  <div>
                                    <div className="flex items-center gap-1.5 font-mono text-xs font-semibold text-emerald-300">
                                      <Wrench className="h-3 w-3" />
                                      {tool.name}
                                    </div>
                                    <p className="mt-1 line-clamp-2 text-[11px] text-zinc-400">
                                      {tool.description || "No description provided."}
                                    </p>
                                  </div>
                                  <button
                                    type="button"
                                    onClick={() => openToolRunner(srv, tool)}
                                    className="inline-flex w-fit items-center gap-1 rounded-lg border border-white/10 bg-zinc-950 px-2.5 py-1 text-[11px] text-zinc-200 hover:border-emerald-500/40"
                                  >
                                    <Play className="h-3 w-3 text-emerald-400" /> Test Tool
                                  </button>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* CONNECTORS TAB */}
        {tab === "connectors" && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-2">
              {["all", "google", "productivity", "communication", "engineering", "design"].map((cat) => (
                <button
                  key={cat}
                  type="button"
                  onClick={() => setCategoryFilter(cat)}
                  className={`rounded-xl border px-3 py-1.5 text-xs transition ${
                    categoryFilter === cat
                      ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-200"
                      : "border-white/10 bg-zinc-900/60 text-zinc-400 hover:text-zinc-200"
                  }`}
                >
                  {cat === "all" ? "All (13)" : CATEGORY_LABELS[cat] || cat}
                </button>
              ))}
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {filteredConnectors.map((c) => {
                const badgeCls = STATUS_BADGE[c.status] || STATUS_BADGE.not_configured;
                return (
                  <div
                    key={c.key}
                    className="flex flex-col justify-between gap-3 rounded-2xl border border-white/10 bg-zinc-900/70 p-4 transition hover:border-white/20"
                  >
                    <div>
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <h3 className="text-sm font-semibold text-white">{c.name}</h3>
                          <span className="text-[10px] uppercase tracking-wider text-zinc-500">{c.auth_type}</span>
                        </div>
                        <span className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${badgeCls}`}>
                          {c.status.replace("_", " ")}
                        </span>
                      </div>
                      <p className="mt-2 text-xs leading-relaxed text-zinc-400">{c.description}</p>
                      {c.last_error && (
                        <p className="mt-2 line-clamp-2 rounded-lg border border-rose-500/20 bg-rose-500/10 px-2 py-1 text-[10px] text-rose-200">
                          {c.last_error}
                        </p>
                      )}
                    </div>

                    <div className="flex items-center justify-between gap-2 border-t border-white/5 pt-3">
                      <button
                        type="button"
                        onClick={() => openConnectorModal(c)}
                        className="inline-flex items-center gap-1.5 rounded-xl bg-zinc-800 px-3 py-1.5 text-xs font-medium text-zinc-100 hover:bg-zinc-700"
                      >
                        <Settings2 className="h-3.5 w-3.5" />
                        {c.status === "not_configured" ? "Configure" : "Manage"}
                      </button>
                      {c.status !== "not_configured" && (
                        <button
                          type="button"
                          onClick={() => void handleTestConnector(c.key)}
                          disabled={testingConnectorKey === c.key}
                          className="inline-flex items-center gap-1 rounded-xl border border-white/10 bg-zinc-950 px-2.5 py-1.5 text-[11px] text-zinc-300 hover:border-emerald-500/40"
                        >
                          {testingConnectorKey === c.key ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : (
                            <CheckCircle2 className="h-3 w-3 text-emerald-400" />
                          )}
                          Test
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* Tool Test Runner Modal */}
      {activeTool && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm">
          <div className="flex w-full max-w-xl flex-col overflow-hidden rounded-2xl border border-white/10 bg-zinc-950 shadow-2xl">
            <div className="flex items-center justify-between border-b border-white/10 bg-zinc-900/70 px-5 py-3.5">
              <div>
                <h3 className="font-mono text-sm font-semibold text-emerald-300">{activeTool.tool.name}</h3>
                <p className="text-[11px] text-zinc-400">Server: {activeTool.serverName}</p>
              </div>
              <button type="button" onClick={() => setActiveTool(null)} className="rounded-lg p-1 text-zinc-400 hover:text-white">
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-3 p-5">
              {activeTool.tool.description && <p className="text-xs text-zinc-300">{activeTool.tool.description}</p>}
              <div>
                <label className="mb-1 block text-[11px] text-zinc-400">Arguments (JSON)</label>
                <textarea
                  rows={6}
                  value={toolArgsJson}
                  onChange={(e) => setToolArgsJson(e.target.value)}
                  className="w-full rounded-xl border border-white/10 bg-zinc-900 p-3 font-mono text-xs text-zinc-100 outline-none focus:border-emerald-500/50"
                />
              </div>
              <button
                type="button"
                onClick={() => void handleRunTool()}
                disabled={toolRunning}
                className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-600 py-2.5 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
              >
                {toolRunning ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}
                Execute Tool
              </button>
              {toolResult && (
                <pre className="max-h-60 overflow-auto rounded-xl border border-white/10 bg-black/60 p-3 font-mono text-[11px] text-emerald-200">
                  {toolResult}
                </pre>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Connector Setup Modal */}
      {editingConnector && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm">
          <div className="flex max-h-[90vh] w-full max-w-lg flex-col overflow-hidden rounded-2xl border border-white/10 bg-zinc-950 shadow-2xl">
            <div className="flex items-center justify-between border-b border-white/10 bg-zinc-900/70 px-5 py-3.5">
              <div>
                <h3 className="text-sm font-semibold text-white">{editingConnector.name} Setup</h3>
                <span className={`mt-0.5 inline-block rounded-full border px-2 py-0.5 text-[10px] ${STATUS_BADGE[editingConnector.status] || STATUS_BADGE.not_configured}`}>
                  {editingConnector.status.replace("_", " ")}
                </span>
              </div>
              <button type="button" onClick={() => setEditingConnector(null)} className="rounded-lg p-1 text-zinc-400 hover:text-white">
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="space-y-4 overflow-y-auto p-5">
              <p className="text-xs text-zinc-300">{editingConnector.description}</p>

              {editingConnector.setup_instructions && (
                <div className="rounded-xl border border-white/10 bg-zinc-900/70 p-3 text-[11px] leading-relaxed text-zinc-300">
                  <p className="mb-1 font-semibold text-zinc-200">Setup Instructions</p>
                  <p className="whitespace-pre-line">{editingConnector.setup_instructions}</p>
                  {editingConnector.docs_url && (
                    <a
                      href={editingConnector.docs_url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="mt-2 inline-flex items-center gap-1 text-emerald-300 hover:underline"
                    >
                      Official Docs <ExternalLink className="h-3 w-3" />
                    </a>
                  )}
                </div>
              )}

              <div className="space-y-3">
                {(editingConnector.fields || []).map((field) => (
                  <div key={field.name}>
                    <label className="mb-1 block text-[11px] font-medium text-zinc-300">
                      {field.label} {field.required && <span className="text-rose-400">*</span>}
                    </label>
                    <input
                      type={field.type === "password" ? "password" : "text"}
                      value={credDraft[field.name] || ""}
                      onChange={(e) => setCredDraft((prev) => ({ ...prev, [field.name]: e.target.value }))}
                      placeholder={field.placeholder || ""}
                      className="w-full rounded-xl border border-white/10 bg-zinc-900 px-3 py-2 font-mono text-xs text-zinc-100 outline-none focus:border-emerald-500/50"
                    />
                  </div>
                ))}
              </div>

              {testFeedback && (
                <div
                  className={`rounded-xl border px-3 py-2 text-xs ${
                    testFeedback.ok
                      ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-200"
                      : "border-amber-500/30 bg-amber-500/10 text-amber-200"
                  }`}
                >
                  {testFeedback.message}
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/10 pt-3">
                {editingConnector.status !== "not_configured" ? (
                  <button
                    type="button"
                    onClick={() => void handleDisconnectConnector(editingConnector.key)}
                    className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300 hover:bg-rose-500/20"
                  >
                    Clear Keys
                  </button>
                ) : (
                  <span />
                )}
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void handleTestConnector(editingConnector.key)}
                    disabled={testingConnectorKey === editingConnector.key}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-white/10 bg-zinc-900 px-3.5 py-2 text-xs text-zinc-200 hover:bg-zinc-800 disabled:opacity-50"
                  >
                    {testingConnectorKey === editingConnector.key && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                    Test Connection
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleSaveConnector()}
                    disabled={savingConnector}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
                  >
                    {savingConnector && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                    Save Encrypted
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default McpConnectorsPage;
