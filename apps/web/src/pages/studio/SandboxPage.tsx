import React, { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  Bot,
  Code2,
  Download,
  FileCode2,
  Folder,
  FolderGit2,
  GitBranch,
  Globe,
  Loader2,
  Play,
  RefreshCw,
  Save,
  ShieldAlert,
  Terminal,
} from "lucide-react";
import { api, downloadAuthFile } from "../../api/client";
import { useAppStore } from "../../store/appStore";
import { ModelPicker } from "../../components/common/ModelPicker";

type SandboxTab = "interpreter" | "repo" | "browser";

interface SandboxStatusInfo {
  docker?: { available: boolean; docker_cli?: boolean; reason?: string };
  node_available?: boolean;
  git_available?: boolean;
  python_available?: boolean;
  default_backend?: string;
  workspace_configured?: boolean;
  workspace_root?: string;
  workspace_message?: string;
}

interface ExecResult {
  run_id: string;
  backend: string;
  language: string;
  exit_code: number;
  stdout: string;
  stderr: string;
  duration_ms: number;
  timed_out?: boolean;
  note?: string;
  exports?: Array<{ filename: string; mime_type: string; size_bytes: number; url: string }>;
}

interface WorkspaceEntry {
  name: string;
  path: string;
  is_dir: boolean;
  size_bytes: number;
}

interface BrowserStatus {
  available: boolean;
  package_installed?: boolean;
  chromium_installed?: boolean;
  install_command?: string;
  message?: string;
}

interface BrowserStep {
  step: number;
  url?: string;
  title?: string;
  thought?: string;
  action?: string;
  selector?: string;
  approval_status?: string;
  screenshot_base64?: string;
  error?: string;
}

interface BrowserRunRecord {
  id: string;
  url: string;
  goal: string;
  status: string;
  steps?: BrowserStep[];
  summary?: string;
  error?: string;
  created_at?: string;
}

const DEFAULT_PYTHON = `import math, json

data = [{"x": i, "sin": round(math.sin(i * 0.5), 3)} for i in range(6)]
with open("wave.json", "w") as f:
    json.dump(data, f, indent=2)

print("Generated wave.json with", len(data), "points!")
print(json.dumps(data, indent=2))`;

const DEFAULT_NODE = `const items = Array.from({ length: 5 }, (_, i) => ({ n: i + 1, sq: (i + 1) ** 2 }));
console.log("Node.js sandbox output:");
console.table(items);`;

export function SandboxPage() {
  const selectedModelId = useAppStore((s) => s.selectedModelId);
  const loadApprovals = useAppStore((s) => s.loadApprovals);
  const pushToast = useAppStore((s) => s.pushToast);

  const [tab, setTab] = useState<SandboxTab>("interpreter");
  const [sbxStatus, setSbxStatus] = useState<SandboxStatusInfo | null>(null);

  // Code Interpreter
  const [language, setLanguage] = useState<"python" | "node">("python");
  const [code, setCode] = useState(DEFAULT_PYTHON);
  const [runningCode, setRunningCode] = useState(false);
  const [execResult, setExecResult] = useState<ExecResult | null>(null);

  // Local Repo & Terminal
  const [wsPath, setWsPath] = useState("");
  const [entries, setEntries] = useState<WorkspaceEntry[]>([]);
  const [wsError, setWsError] = useState("");
  const [selectedFile, setSelectedFile] = useState<string>("");
  const [fileContent, setFileContent] = useState("");
  const [fileSaving, setFileSaving] = useState(false);
  const [terminalCmd, setTerminalCmd] = useState("git status");
  const [terminalBusy, setTerminalBusy] = useState(false);
  const [terminalOut, setTerminalOut] = useState("");
  const [gitMsg, setGitMsg] = useState("");
  const [gitOut, setGitOut] = useState("");
  const [gitBusy, setGitBusy] = useState(false);
  const [approvalBanner, setApprovalBanner] = useState("");

  // Browser Agent
  const [browserStatus, setBrowserStatus] = useState<BrowserStatus | null>(null);
  const [browserUrl, setBrowserUrl] = useState("https://example.com");
  const [browserGoal, setBrowserGoal] = useState("Summarize the main content and links on this page.");
  const [browserModelId, setBrowserModelId] = useState(selectedModelId || "");
  const [maxSteps, setMaxSteps] = useState(6);
  const [browserRunning, setBrowserRunning] = useState(false);
  const [browserRuns, setBrowserRuns] = useState<BrowserRunRecord[]>([]);
  const [activeBrowserRun, setActiveBrowserRun] = useState<BrowserRunRecord | null>(null);

  const refreshStatus = useCallback(async () => {
    try {
      const [s, b, br] = await Promise.all([
        api.get<SandboxStatusInfo>("/sandbox/status"),
        api.get<BrowserStatus>("/browser/status"),
        api.get<BrowserRunRecord[]>("/browser/runs"),
      ]);
      setSbxStatus(s);
      setBrowserStatus(b);
      if (Array.isArray(br)) {
        setBrowserRuns(br);
        if (br.length > 0 && !activeBrowserRun) setActiveBrowserRun(br[0]);
      }
    } catch {
      // silent
    }
  }, [activeBrowserRun]);

  useEffect(() => {
    void refreshStatus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const loadFiles = useCallback(async (relPath = "") => {
    setWsError("");
    try {
      const res = await api.get<{ path: string; entries: WorkspaceEntry[] }>(`/sandbox/files?path=${encodeURIComponent(relPath)}`);
      setWsPath(res.path || "");
      setEntries(res.entries || []);
    } catch (err) {
      setWsError(err instanceof Error ? err.message : "Could not load workspace files.");
      setEntries([]);
    }
  }, []);

  useEffect(() => {
    if (tab === "repo") void loadFiles(wsPath);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab]);

  const handleRunCode = async () => {
    if (!code.trim()) return;
    setRunningCode(true);
    try {
      const res = await api.post<ExecResult>("/sandbox/execute", { language, code, timeout: 45 });
      setExecResult(res);
      pushToast(
        res.exit_code === 0 ? "Execution finished" : `Exited with code ${res.exit_code}`,
        `${res.backend} • ${res.duration_ms}ms`,
        res.exit_code === 0 ? "success" : "warning"
      );
    } catch (err) {
      pushToast("Execution failed", err instanceof Error ? err.message : "Error", "error");
    } finally {
      setRunningCode(false);
    }
  };

  const handleOpenFile = async (entry: WorkspaceEntry) => {
    if (entry.is_dir) {
      void loadFiles(entry.path);
      return;
    }
    try {
      const res = await api.post<{ path: string; content: string }>("/sandbox/files/read", { path: entry.path });
      setSelectedFile(res.path);
      setFileContent(res.content);
    } catch (err) {
      pushToast("Read failed", err instanceof Error ? err.message : "Error", "error");
    }
  };

  const handleSaveFile = async () => {
    if (!selectedFile) return;
    setFileSaving(true);
    setApprovalBanner(`Waiting for HITL approval to save ${selectedFile}. Check the approval banner at the top of the app!`);
    const timer = window.setTimeout(() => void loadApprovals(), 400);
    try {
      const res = await api.post<{ executed: boolean; approval_status: string; reason?: string }>("/sandbox/files/write", {
        path: selectedFile,
        content: fileContent,
        note: "Saved from Sandbox Repo Editor",
      });
      if (res.executed) {
        pushToast("File saved", selectedFile, "success");
      } else {
        pushToast("Save rejected", res.reason || res.approval_status, "warning");
      }
    } catch (err) {
      pushToast("Save error", err instanceof Error ? err.message : "Error", "error");
    } finally {
      window.clearTimeout(timer);
      setApprovalBanner("");
      setFileSaving(false);
      void loadApprovals();
    }
  };

  const handleRunTerminal = async () => {
    if (!terminalCmd.trim()) return;
    setTerminalBusy(true);
    setApprovalBanner(`Waiting for HITL approval to run: ${terminalCmd}. Check the top approval banner!`);
    const timer = window.setTimeout(() => void loadApprovals(), 400);
    try {
      const res = await api.post<{
        executed: boolean;
        stdout?: string;
        stderr?: string;
        exit_code?: number;
        reason?: string;
      }>("/sandbox/terminal", {
        command: terminalCmd.trim(),
        cwd: wsPath,
      });
      if (res.executed) {
        setTerminalOut(`$ ${terminalCmd}\n[exit ${res.exit_code}]\n${res.stdout || ""}${res.stderr ? `\n[stderr]\n${res.stderr}` : ""}`);
      } else {
        setTerminalOut(`Approval ${res.reason || "rejected"} — command was not executed.`);
      }
    } catch (err) {
      setTerminalOut(`Error: ${err instanceof Error ? err.message : "Failed"}`);
    } finally {
      window.clearTimeout(timer);
      setApprovalBanner("");
      setTerminalBusy(false);
      void loadApprovals();
    }
  };

  const handleGit = async (action: "status" | "diff" | "log" | "commit") => {
    setGitBusy(true);
    if (action === "commit") {
      setApprovalBanner(`Waiting for HITL approval for git commit: "${gitMsg}". Check the top approval banner!`);
      window.setTimeout(() => void loadApprovals(), 400);
    }
    try {
      const res = await api.post<{ executed: boolean; stdout?: string; stderr?: string; reason?: string }>("/sandbox/git", {
        action,
        message: action === "commit" ? gitMsg : "",
        cwd: wsPath,
      });
      setGitOut(
        res.executed
          ? `${res.stdout || "(clean / empty output)"}${res.stderr ? `\n${res.stderr}` : ""}`
          : `Blocked: ${res.reason || "Rejected by user"}`
      );
      if (action === "commit" && res.executed) setGitMsg("");
    } catch (err) {
      setGitOut(`Error: ${err instanceof Error ? err.message : "Git failed"}`);
    } finally {
      if (action === "commit") setApprovalBanner("");
      setGitBusy(false);
      void loadApprovals();
    }
  };

  const handleRunBrowser = async () => {
    if (!browserUrl.trim() || !browserGoal.trim()) return;
    setBrowserRunning(true);
    try {
      const res = await api.post<BrowserRunRecord>("/browser/run", {
        url: browserUrl.trim(),
        goal: browserGoal.trim(),
        model_id: browserModelId || undefined,
        max_steps: maxSteps,
      });
      setActiveBrowserRun(res);
      setBrowserRuns((prev) => [res, ...prev.filter((r) => r.id !== res.id)]);
      pushToast("Browser run completed", `${res.steps?.length || 0} steps captured.`, "success");
    } catch (err) {
      pushToast("Browser agent failed", err instanceof Error ? err.message : "Error", "error");
    } finally {
      setBrowserRunning(false);
    }
  };

  return (
    <div className="h-full overflow-y-auto bg-zinc-950 p-5 text-zinc-100 lg:p-7">
      <div className="mx-auto flex max-w-6xl flex-col gap-6">
        {/* Header */}
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h1 className="flex items-center gap-2.5 text-xl font-semibold text-white">
              <Terminal className="h-5 w-5 text-amber-400" />
              Sandbox, Repo Agent & Browser
            </h1>
            <p className="mt-1 text-xs text-zinc-400">
              Execute Python/Node code, inspect your jailed local workspace with HITL approvals, and run Playwright browser tasks.
            </p>
          </div>
          {sbxStatus && (
            <div className="flex flex-wrap items-center gap-2 text-[11px]">
              <span
                className={`rounded-full border px-2.5 py-1 font-medium ${
                  sbxStatus.default_backend === "docker"
                    ? "border-sky-500/30 bg-sky-500/15 text-sky-200"
                    : "border-amber-500/30 bg-amber-500/15 text-amber-200"
                }`}
              >
                Backend: {sbxStatus.default_backend === "docker" ? "Docker Sandbox" : "Temp Subprocess"}
              </span>
              <span
                className={`rounded-full border px-2.5 py-1 ${
                  sbxStatus.workspace_configured
                    ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                    : "border-white/10 bg-zinc-900 text-zinc-400"
                }`}
              >
                {sbxStatus.workspace_configured ? "Workspace Ready" : "Workspace Unset"}
              </span>
            </div>
          )}
        </div>

        {/* Approval Wait Banner */}
        {approvalBanner && (
          <div className="flex items-center gap-2.5 rounded-2xl border border-amber-500/40 bg-amber-500/15 px-4 py-3 text-xs text-amber-100">
            <ShieldAlert className="h-4 w-4 shrink-0 animate-pulse text-amber-300" />
            <span>{approvalBanner}</span>
          </div>
        )}

        {/* Tabs */}
        <div className="flex flex-wrap gap-2 border-b border-white/10 pb-3">
          {[
            { id: "interpreter" as SandboxTab, label: "Code Interpreter", icon: Code2 },
            { id: "repo" as SandboxTab, label: "Local Repo & Terminal", icon: FolderGit2 },
            { id: "browser" as SandboxTab, label: "Browser Agent (Playwright)", icon: Globe },
          ].map((t) => {
            const Icon = t.icon;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => setTab(t.id)}
                className={`flex items-center gap-2 rounded-xl border px-4 py-2 text-xs font-medium transition ${
                  tab === t.id
                    ? "border-amber-500/40 bg-amber-500/15 text-amber-100"
                    : "border-white/10 bg-zinc-900/60 text-zinc-400 hover:text-zinc-200"
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                {t.label}
              </button>
            );
          })}
        </div>

        {/* TAB 1: CODE INTERPRETER */}
        {tab === "interpreter" && (
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
            <div className="space-y-3 rounded-2xl border border-white/10 bg-zinc-900/70 p-4 lg:col-span-7">
              <div className="flex items-center justify-between">
                <div className="flex gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      setLanguage("python");
                      setCode(DEFAULT_PYTHON);
                    }}
                    className={`rounded-lg border px-3 py-1.5 text-xs font-medium ${
                      language === "python" ? "border-amber-500/40 bg-amber-500/15 text-amber-200" : "border-white/10 bg-zinc-950 text-zinc-400"
                    }`}
                  >
                    Python
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setLanguage("node");
                      setCode(DEFAULT_NODE);
                    }}
                    className={`rounded-lg border px-3 py-1.5 text-xs font-medium ${
                      language === "node" ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-200" : "border-white/10 bg-zinc-950 text-zinc-400"
                    }`}
                  >
                    Node.js
                  </button>
                </div>
                <button
                  type="button"
                  onClick={() => void handleRunCode()}
                  disabled={runningCode || !code.trim()}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-amber-500 px-4 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-amber-400 disabled:opacity-50"
                >
                  {runningCode ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
                  Run Code
                </button>
              </div>
              <textarea
                rows={16}
                value={code}
                onChange={(e) => setCode(e.target.value)}
                spellCheck={false}
                className="w-full rounded-xl border border-white/10 bg-zinc-950 p-3.5 font-mono text-xs leading-relaxed text-zinc-100 outline-none focus:border-amber-500/40"
              />
            </div>

            <div className="flex flex-col gap-3 rounded-2xl border border-white/10 bg-zinc-900/70 p-4 lg:col-span-5">
              <div className="flex items-center justify-between text-xs">
                <span className="font-semibold text-zinc-200">Console Output</span>
                {execResult && (
                  <div className="flex items-center gap-2 text-[10px]">
                    <span
                      className={`rounded-full border px-2 py-0.5 font-medium ${
                        execResult.backend === "docker"
                          ? "border-sky-500/30 bg-sky-500/15 text-sky-300"
                          : "border-amber-500/30 bg-amber-500/15 text-amber-300"
                      }`}
                    >
                      {execResult.backend}
                    </span>
                    <span className={execResult.exit_code === 0 ? "text-emerald-400" : "text-rose-400"}>
                      exit {execResult.exit_code} • {execResult.duration_ms}ms
                    </span>
                  </div>
                )}
              </div>

              {execResult?.note && (
                <div className="rounded-lg border border-white/10 bg-zinc-950/80 px-2.5 py-1.5 text-[11px] text-zinc-400">
                  {execResult.note}
                </div>
              )}

              <div className="flex-1 overflow-auto rounded-xl border border-white/10 bg-black/70 p-3 font-mono text-[11px]">
                {!execResult ? (
                  <span className="text-zinc-500">stdout / stderr will appear here after running code.</span>
                ) : (
                  <>
                    {execResult.stdout && <pre className="whitespace-pre-wrap text-emerald-200">{execResult.stdout}</pre>}
                    {execResult.stderr && <pre className="mt-2 whitespace-pre-wrap text-rose-300">{execResult.stderr}</pre>}
                    {!execResult.stdout && !execResult.stderr && <span className="text-zinc-500">(no output)</span>}
                  </>
                )}
              </div>

              {execResult?.exports && execResult.exports.length > 0 && (
                <div className="space-y-1.5 border-t border-white/10 pt-2.5">
                  <p className="text-[11px] font-medium text-zinc-400">Generated Artifacts</p>
                  {execResult.exports.map((ex) => (
                    <button
                      key={ex.url}
                      type="button"
                      onClick={() => void downloadAuthFile(ex.url.replace(/^\/api\/v1/, ""), ex.filename)}
                      className="flex w-full items-center justify-between rounded-xl border border-white/10 bg-zinc-950 px-3 py-2 text-left text-xs text-zinc-200 hover:border-amber-500/40"
                    >
                      <span className="truncate font-mono">{ex.filename}</span>
                      <span className="inline-flex items-center gap-1 text-[11px] text-amber-300">
                        <Download className="h-3 w-3" /> {(ex.size_bytes / 1024).toFixed(1)} KB
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        {/* TAB 2: LOCAL REPO & TERMINAL */}
        {tab === "repo" && (
          <div className="space-y-4">
            {wsError && (
              <div className="flex items-start gap-2.5 rounded-2xl border border-amber-500/30 bg-amber-500/10 p-4 text-xs text-amber-100">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <div>
                  <p className="font-semibold">Workspace unavailable</p>
                  <p className="mt-0.5 opacity-85">{wsError}</p>
                </div>
              </div>
            )}

            <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
              {/* File Tree */}
              <div className="flex flex-col rounded-2xl border border-white/10 bg-zinc-900/70 p-3 lg:col-span-4">
                <div className="mb-2 flex items-center justify-between">
                  <span className="truncate font-mono text-[11px] text-zinc-400">/{wsPath || "."}</span>
                  <div className="flex items-center gap-1">
                    {wsPath && (
                      <button
                        type="button"
                        onClick={() => {
                          const parent = wsPath.split("/").slice(0, -1).join("/");
                          void loadFiles(parent);
                        }}
                        className="rounded border border-white/10 px-2 py-0.5 text-[10px] text-zinc-300 hover:bg-white/5"
                      >
                        ..
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => void loadFiles(wsPath)}
                      className="rounded p-1 text-zinc-400 hover:text-white"
                    >
                      <RefreshCw className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
                <div className="max-h-96 space-y-0.5 overflow-y-auto">
                  {entries.length === 0 ? (
                    <p className="p-3 text-center text-xs text-zinc-500">No entries.</p>
                  ) : (
                    entries.map((entry) => (
                      <button
                        key={entry.path}
                        type="button"
                        onClick={() => void handleOpenFile(entry)}
                        className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition ${
                          selectedFile === entry.path ? "bg-amber-500/15 text-amber-200" : "text-zinc-300 hover:bg-white/5"
                        }`}
                      >
                        {entry.is_dir ? (
                          <Folder className="h-3.5 w-3.5 shrink-0 text-sky-400" />
                        ) : (
                          <FileCode2 className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
                        )}
                        <span className="truncate">{entry.name}</span>
                      </button>
                    ))
                  )}
                </div>
              </div>

              {/* File Editor */}
              <div className="flex flex-col gap-2 rounded-2xl border border-white/10 bg-zinc-900/70 p-3 lg:col-span-8">
                <div className="flex items-center justify-between">
                  <span className="truncate font-mono text-xs text-zinc-300">{selectedFile || "Select a file to inspect or edit"}</span>
                  <button
                    type="button"
                    onClick={() => void handleSaveFile()}
                    disabled={!selectedFile || fileSaving}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-amber-500 px-3 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-amber-400 disabled:opacity-40"
                  >
                    {fileSaving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
                    Save (HITL Approval)
                  </button>
                </div>
                <textarea
                  rows={14}
                  value={fileContent}
                  onChange={(e) => setFileContent(e.target.value)}
                  disabled={!selectedFile}
                  spellCheck={false}
                  className="w-full flex-1 rounded-xl border border-white/10 bg-zinc-950 p-3 font-mono text-xs text-zinc-100 outline-none disabled:opacity-50"
                />
              </div>
            </div>

            {/* Terminal & Git */}
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              <div className="space-y-2.5 rounded-2xl border border-white/10 bg-zinc-900/70 p-4">
                <div className="flex items-center justify-between">
                  <h3 className="flex items-center gap-2 text-xs font-semibold text-zinc-200">
                    <Terminal className="h-3.5 w-3.5 text-amber-400" />
                    Terminal Command (HITL Approval)
                  </h3>
                </div>
                <div className="flex gap-2">
                  <input
                    value={terminalCmd}
                    onChange={(e) => setTerminalCmd(e.target.value)}
                    onKeyDown={(e) => e.key === "Enter" && void handleRunTerminal()}
                    placeholder="ls -la"
                    className="flex-1 rounded-xl border border-white/10 bg-zinc-950 px-3 py-2 font-mono text-xs text-zinc-100 outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => void handleRunTerminal()}
                    disabled={terminalBusy || !terminalCmd.trim()}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-amber-500 px-3.5 py-2 text-xs font-semibold text-zinc-950 hover:bg-amber-400 disabled:opacity-40"
                  >
                    {terminalBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
                    Run
                  </button>
                </div>
                <pre className="h-44 overflow-auto rounded-xl border border-white/10 bg-black/70 p-3 font-mono text-[11px] text-zinc-200">
                  {terminalOut || "Terminal output appears here after approval."}
                </pre>
              </div>

              <div className="space-y-2.5 rounded-2xl border border-white/10 bg-zinc-900/70 p-4">
                <h3 className="flex items-center gap-2 text-xs font-semibold text-zinc-200">
                  <GitBranch className="h-3.5 w-3.5 text-emerald-400" />
                  Git Actions
                </h3>
                <div className="flex flex-wrap gap-2">
                  {(["status", "diff", "log"] as const).map((act) => (
                    <button
                      key={act}
                      type="button"
                      onClick={() => void handleGit(act)}
                      disabled={gitBusy}
                      className="rounded-xl border border-white/10 bg-zinc-950 px-3 py-1.5 text-xs capitalize text-zinc-200 hover:border-emerald-500/40"
                    >
                      git {act}
                    </button>
                  ))}
                </div>
                <div className="flex gap-2">
                  <input
                    value={gitMsg}
                    onChange={(e) => setGitMsg(e.target.value)}
                    placeholder="Commit message (requires approval)"
                    className="flex-1 rounded-xl border border-white/10 bg-zinc-950 px-3 py-1.5 text-xs text-zinc-100 outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => void handleGit("commit")}
                    disabled={gitBusy || !gitMsg.trim()}
                    className="rounded-xl bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-40"
                  >
                    Commit
                  </button>
                </div>
                <pre className="h-36 overflow-auto rounded-xl border border-white/10 bg-black/70 p-3 font-mono text-[11px] text-emerald-200">
                  {gitOut || "Run status, diff, log, or commit."}
                </pre>
              </div>
            </div>
          </div>
        )}

        {/* TAB 3: BROWSER AGENT */}
        {tab === "browser" && (
          <div className="space-y-5">
            {browserStatus && !browserStatus.available && (
              <div className="flex items-start gap-3 rounded-2xl border border-amber-500/30 bg-amber-500/10 p-4 text-xs text-amber-100">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-300" />
                <div>
                  <p className="font-semibold">Playwright / Chromium not detected</p>
                  <p className="mt-1 opacity-85">{browserStatus.message}</p>
                  {browserStatus.install_command && (
                    <pre className="mt-2 rounded-lg border border-white/10 bg-black/50 px-3 py-2 font-mono text-[11px] text-amber-200">
                      {browserStatus.install_command}
                    </pre>
                  )}
                </div>
              </div>
            )}

            <div className="space-y-3 rounded-2xl border border-white/10 bg-zinc-900/70 p-4">
              <div className="grid grid-cols-1 gap-3 md:grid-cols-12">
                <div className="md:col-span-5">
                  <label className="mb-1 block text-[11px] text-zinc-400">Starting URL</label>
                  <input
                    value={browserUrl}
                    onChange={(e) => setBrowserUrl(e.target.value)}
                    placeholder="https://..."
                    className="w-full rounded-xl border border-white/10 bg-zinc-950 px-3 py-2 font-mono text-xs text-zinc-100 outline-none"
                  />
                </div>
                <div className="md:col-span-4">
                  <label className="mb-1 block text-[11px] text-zinc-400">Reasoning Model</label>
                  <ModelPicker value={browserModelId} onChange={setBrowserModelId} />
                </div>
                <div className="md:col-span-3">
                  <label className="mb-1 block text-[11px] text-zinc-400">Max Steps ({maxSteps})</label>
                  <input
                    type="range"
                    min={2}
                    max={15}
                    value={maxSteps}
                    onChange={(e) => setMaxSteps(Number(e.target.value))}
                    className="mt-2 w-full accent-sky-500"
                  />
                </div>
              </div>

              <textarea
                rows={2}
                value={browserGoal}
                onChange={(e) => setBrowserGoal(e.target.value)}
                placeholder="Describe the autonomous browsing task…"
                className="w-full rounded-xl border border-white/10 bg-zinc-950 p-3 text-xs text-zinc-100 outline-none"
              />

              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={() => void handleRunBrowser()}
                  disabled={browserRunning || !browserUrl.trim() || !browserGoal.trim() || browserStatus?.available === false}
                  className="inline-flex items-center gap-2 rounded-xl bg-sky-600 px-5 py-2 text-xs font-semibold text-white hover:bg-sky-500 disabled:opacity-40"
                >
                  {browserRunning ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Bot className="h-3.5 w-3.5" />}
                  Run Browser Agent
                </button>
              </div>
            </div>

            {/* Active Browser Run Gallery */}
            {activeBrowserRun && (
              <div className="space-y-4 rounded-2xl border border-white/10 bg-zinc-900/70 p-4">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 pb-3">
                  <div>
                    <h3 className="text-sm font-semibold text-white">{activeBrowserRun.goal}</h3>
                    <p className="font-mono text-[11px] text-zinc-400">{activeBrowserRun.url}</p>
                  </div>
                  <span className="rounded-full border border-sky-500/30 bg-sky-500/15 px-2.5 py-0.5 text-[11px] text-sky-200">
                    {activeBrowserRun.status}
                  </span>
                </div>

                {activeBrowserRun.summary && (
                  <div className="rounded-xl border border-emerald-500/20 bg-emerald-500/5 p-3 text-xs text-emerald-100">
                    <strong className="font-semibold text-emerald-300">Summary: </strong>
                    {activeBrowserRun.summary}
                  </div>
                )}

                <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                  {(activeBrowserRun.steps || []).map((st) => (
                    <div key={st.step} className="overflow-hidden rounded-xl border border-white/10 bg-zinc-950/80">
                      {st.screenshot_base64 && (
                        <img
                          src={`data:image/png;base64,${st.screenshot_base64}`}
                          alt={`Step ${st.step}`}
                          className="h-48 w-full border-b border-white/10 object-cover object-top"
                        />
                      )}
                      <div className="space-y-1 p-3 text-xs">
                        <div className="flex items-center justify-between">
                          <span className="font-semibold text-white">Step {st.step}: {st.action}</span>
                          {st.selector && <span className="max-w-[160px] truncate font-mono text-[10px] text-sky-300">{st.selector}</span>}
                        </div>
                        {st.thought && <p className="text-[11px] text-zinc-400">{st.thought}</p>}
                        {st.error && <p className="text-[11px] text-rose-300">{st.error}</p>}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {browserRuns.length > 1 && (
              <div className="space-y-2">
                <h4 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">Recent Browser Runs</h4>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {browserRuns.map((run) => (
                    <button
                      key={run.id}
                      type="button"
                      onClick={() => setActiveBrowserRun(run)}
                      className={`rounded-xl border p-3 text-left text-xs transition ${
                        activeBrowserRun?.id === run.id ? "border-sky-500/40 bg-sky-500/10" : "border-white/10 bg-zinc-900/60 hover:border-white/20"
                      }`}
                    >
                      <p className="truncate font-medium text-zinc-200">{run.goal}</p>
                      <p className="mt-0.5 truncate font-mono text-[10px] text-zinc-500">
                        {run.url} • {run.steps?.length || 0} steps
                      </p>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

export default SandboxPage;
