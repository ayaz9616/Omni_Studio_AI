import React, { useEffect, useMemo, useRef, useState } from "react";
import mermaid from "mermaid";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis
} from "recharts";
import {
  Check,
  ChevronDown,
  Code2,
  Copy,
  Download,
  Eye,
  History,
  Loader2,
  Redo2,
  RotateCcw,
  Save,
  Share2,
  Sparkles,
  Undo2,
  X
} from "lucide-react";
import { api, downloadAuthFile } from "../../api/client";
import { useAppStore } from "../../store/appStore";
import type { Artifact, ArtifactVersion, ShareLink } from "../../types";
import { MarkdownRenderer } from "../chat/MarkdownRenderer";
import { Modal } from "../common/Modal";
import { LatexPreview } from "./LatexPreview";

function isLatexArtifact(kind: string, language: string, content: string): boolean {
  const k = (kind || "").toLowerCase();
  const l = (language || "").toLowerCase();
  if (k === "latex" || k === "tex" || l === "latex" || l === "tex") return true;
  return /\\documentclass\b|\\begin\{document\}/.test(content || "");
}

interface CanvasPaneProps {
  artifact: Artifact;
}

const EXPORT_FORMATS = ["pdf", "docx", "xlsx", "pptx", "csv", "md", "html"] as const;

function buildReactIframeSrcDoc(code: string): string {
  const safeCode = code.replace(/<\/script>/gi, "<\\/script>");
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <script src="https://unpkg.com/react@18/umd/react.production.min.js" crossorigin></script>
  <script src="https://unpkg.com/react-dom@18/umd/react-dom.production.min.js" crossorigin></script>
  <script src="https://unpkg.com/@babel/standalone/babel.min.js"></script>
  <script src="https://cdn.tailwindcss.com"></script>
  <style>
    body { margin: 0; font-family: Inter, system-ui, sans-serif; background: #0f1117; color: #f4f4f5; padding: 16px; }
    #error { color: #f87171; background: rgba(248,113,113,0.1); border: 1px solid rgba(248,113,113,0.3); border-radius: 10px; padding: 12px; font-family: monospace; font-size: 12px; white-space: pre-wrap; display: none; }
  </style>
</head>
<body>
  <div id="root"></div>
  <pre id="error"></pre>
  <script type="text/babel" data-presets="react,typescript">
    const { useState, useEffect, useMemo, useRef, useCallback } = React;
    try {
      ${safeCode}
      const Candidate = typeof App !== "undefined" ? App : typeof Component !== "undefined" ? Component : typeof Default !== "undefined" ? Default : null;
      if (Candidate) {
        ReactDOM.createRoot(document.getElementById("root")).render(React.createElement(Candidate));
      }
    } catch (err) {
      const el = document.getElementById("error");
      el.style.display = "block";
      el.textContent = String(err && err.stack ? err.stack : err);
    }
  </script>
</body>
</html>`;
}

function buildHtmlIframeSrcDoc(code: string): string {
  if (/<!doctype html>|<html[\s>]/i.test(code)) return code;
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <style>
    body { margin: 0; padding: 16px; font-family: Inter, system-ui, sans-serif; background: #0f1117; color: #f4f4f5; }
  </style>
</head>
<body>${code}</body>
</html>`;
}

function parseChartData(raw: string): { rows: Array<Record<string, unknown>>; keys: string[]; xKey: string } | null {
  try {
    const parsed = JSON.parse(raw);
    const arr = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.data)
        ? parsed.data
        : null;
    if (!arr || arr.length === 0 || typeof arr[0] !== "object") return null;
    const keys = Object.keys(arr[0] as Record<string, unknown>);
    const xKey = keys.find((k) => typeof (arr[0] as Record<string, unknown>)[k] === "string") ?? keys[0];
    const numericKeys = keys.filter((k) => k !== xKey && typeof Number((arr[0] as Record<string, unknown>)[k]) === "number" && !Number.isNaN(Number((arr[0] as Record<string, unknown>)[k])));
    if (!numericKeys.length) return null;
    return { rows: arr as Array<Record<string, unknown>>, keys: numericKeys, xKey };
  } catch {
    // Try simple CSV
    const lines = raw.trim().split(/\r?\n/);
    if (lines.length < 2) return null;
    const headers = lines[0].split(",").map((h) => h.trim());
    if (headers.length < 2) return null;
    const rows = lines.slice(1).map((line) => {
      const cols = line.split(",").map((c) => c.trim());
      const obj: Record<string, unknown> = {};
      headers.forEach((h, i) => {
        const num = Number(cols[i]);
        obj[h] = cols[i] !== "" && !Number.isNaN(num) ? num : cols[i];
      });
      return obj;
    });
    const xKey = headers[0];
    const numericKeys = headers.slice(1).filter((h) => typeof rows[0][h] === "number");
    if (!numericKeys.length) return null;
    return { rows, keys: numericKeys, xKey };
  }
}

const MermaidPreview: React.FC<{ code: string }> = ({ code }) => {
  const [svg, setSvg] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const theme = useAppStore((s) => s.theme);

  useEffect(() => {
    let active = true;
    mermaid.initialize({
      startOnLoad: false,
      theme: theme === "dark" ? "dark" : "default",
      securityLevel: "strict"
    });
    const id = `omni-mermaid-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    mermaid
      .render(id, code)
      .then((res) => {
        if (active) {
          setSvg(res.svg);
          setErr(null);
        }
      })
      .catch((e) => {
        if (active) {
          setErr(e instanceof Error ? e.message : "Failed to render Mermaid diagram");
          setSvg("");
        }
      });
    return () => {
      active = false;
    };
  }, [code, theme]);

  if (err) {
    return (
      <div className="p-4 m-4 rounded-xl border border-rose-500/30 bg-rose-500/10 text-xs font-mono text-rose-400">
        {err}
      </div>
    );
  }
  return (
    <div
      className="p-6 flex items-center justify-center overflow-auto min-h-full"
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
};

const CHART_COLORS = ["#6366f1", "#06b6d4", "#8b5cf6", "#10b981", "#f59e0b", "#ec4899"];

export const CanvasPane: React.FC<CanvasPaneProps> = ({ artifact }) => {
  const closeSidePane = useAppStore((s) => s.closeSidePane);
  const setActiveCanvasArtifact = useAppStore((s) => s.setActiveCanvasArtifact);
  const selectedModelId = useAppStore((s) => s.selectedModelId);
  const pushToast = useAppStore((s) => s.pushToast);

  const isLocal = artifact.id.startsWith("local-");
  const initialIsLatex = isLatexArtifact(artifact.kind, artifact.language, artifact.current_content);
  const canPreview =
    initialIsLatex ||
    ["html", "react", "svg", "mermaid", "markdown", "document", "chart", "table", "latex", "tex"].includes(
      artifact.kind.toLowerCase()
    );

  const [tab, setTab] = useState<"edit" | "preview" | "versions">(canPreview ? "preview" : "edit");
  const [content, setContent] = useState(artifact.current_content);
  const [undoStack, setUndoStack] = useState<string[]>([]);
  const [redoStack, setRedoStack] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [copied, setCopied] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [chartType, setChartType] = useState<"bar" | "line">("bar");

  // Versions
  const [versions, setVersions] = useState<ArtifactVersion[]>([]);
  const [versionsLoading, setVersionsLoading] = useState(false);

  // Inline edit selection
  const editorRef = useRef<HTMLTextAreaElement>(null);
  const [selectedText, setSelectedText] = useState("");
  const [inlineInstruction, setInlineInstruction] = useState("");
  const [inlineBusy, setInlineBusy] = useState(false);

  // Share
  const [shareOpen, setShareOpen] = useState(false);
  const [shareLink, setShareLink] = useState<ShareLink | null>(null);
  const [shareCopied, setShareCopied] = useState(false);

  useEffect(() => {
    setContent(artifact.current_content);
    setUndoStack([]);
    setRedoStack([]);
    setTab(
      isLatexArtifact(artifact.kind, artifact.language, artifact.current_content) ||
        ["html", "react", "svg", "mermaid", "markdown", "document", "chart", "table", "latex", "tex"].includes(
          artifact.kind.toLowerCase()
        )
        ? "preview"
        : "edit"
    );
  }, [artifact.id, artifact.kind, artifact.language]);

  useEffect(() => {
    if (artifact.current_content !== content && undoStack.length === 0) {
      setContent(artifact.current_content);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [artifact.current_content]);

  const loadVersions = async () => {
    if (isLocal) return;
    setVersionsLoading(true);
    try {
      const list = await api.get<ArtifactVersion[]>(`/artifacts/${artifact.id}/versions`);
      setVersions(Array.isArray(list) ? list : []);
    } catch {
      setVersions([]);
    } finally {
      setVersionsLoading(false);
    }
  };

  useEffect(() => {
    if (tab === "versions") void loadVersions();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, artifact.id]);

  const updateContentWithHistory = (next: string) => {
    setUndoStack((s) => [...s.slice(-24), content]);
    setRedoStack([]);
    setContent(next);
  };

  const handleUndo = () => {
    if (undoStack.length === 0) return;
    const prev = undoStack[undoStack.length - 1];
    setUndoStack((s) => s.slice(0, -1));
    setRedoStack((s) => [...s, content]);
    setContent(prev);
  };

  const handleRedo = () => {
    if (redoStack.length === 0) return;
    const next = redoStack[redoStack.length - 1];
    setRedoStack((s) => s.slice(0, -1));
    setUndoStack((s) => [...s, content]);
    setContent(next);
  };

  const handleSave = async () => {
    if (isLocal) {
      setActiveCanvasArtifact({ ...artifact, current_content: content, current_version: artifact.current_version + 1 });
      pushToast("Saved locally", "Canvas updated in session.", "success");
      return;
    }
    setSaving(true);
    try {
      const updated = await api.patch<Artifact>(`/artifacts/${artifact.id}`, {
        current_content: content,
        content
      });
      setActiveCanvasArtifact(updated);
      pushToast("Artifact saved", `Version ${updated.current_version}`, "success");
      if (tab === "versions") void loadVersions();
    } catch (err) {
      pushToast("Save failed", err instanceof Error ? err.message : "Could not save artifact.", "error");
    } finally {
      setSaving(false);
    }
  };

  const handleRestore = async (versionNum: number) => {
    if (isLocal) return;
    try {
      const updated = await api.post<Artifact>(`/artifacts/${artifact.id}/restore/${versionNum}`);
      setActiveCanvasArtifact(updated);
      setContent(updated.current_content);
      pushToast("Restored version", `Back to v${versionNum}`, "success");
      void loadVersions();
    } catch (err) {
      pushToast("Restore failed", err instanceof Error ? err.message : "Could not restore version.", "error");
    }
  };

  const handleInlineEdit = async () => {
    if (!selectedText.trim() || !inlineInstruction.trim() || inlineBusy) return;
    if (isLocal) {
      pushToast("Save artifact first", "Inline AI edits require a saved artifact.", "warning");
      return;
    }
    setInlineBusy(true);
    try {
      const res = await api.post<any>(`/artifacts/${artifact.id}/inline-edit`, {
        selected_text: selectedText,
        instruction: inlineInstruction,
        model_id: selectedModelId
      });
      const updated: Artifact | null = res?.artifact ?? (res?.current_content ? res : null);
      if (updated?.current_content) {
        updateContentWithHistory(updated.current_content);
        setActiveCanvasArtifact(updated);
      } else if (typeof res?.updated_content === "string") {
        updateContentWithHistory(res.updated_content);
      } else if (typeof res?.replacement === "string") {
        updateContentWithHistory(content.replace(selectedText, res.replacement));
      }
      setSelectedText("");
      setInlineInstruction("");
      pushToast("Inline edit applied", undefined, "success");
    } catch (err) {
      pushToast("Inline edit failed", err instanceof Error ? err.message : "Could not rewrite selection.", "error");
    } finally {
      setInlineBusy(false);
    }
  };

  const handleEditorSelect = () => {
    const el = editorRef.current;
    if (!el) return;
    const sel = content.slice(el.selectionStart, el.selectionEnd).trim();
    setSelectedText(sel.length >= 3 ? sel : "");
  };

  const handleExport = async (fmt: (typeof EXPORT_FORMATS)[number]) => {
    setExportOpen(false);
    const safeName = (artifact.title || "artifact").replace(/[^\w.-]+/g, "_");
    if (isLocal) {
      const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${safeName}.${fmt === "md" ? "md" : fmt === "html" ? "html" : "txt"}`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      return;
    }
    try {
      await downloadAuthFile(`/artifacts/${artifact.id}/export?format=${fmt}`, `${safeName}.${fmt}`);
      pushToast("Exported", `${safeName}.${fmt}`, "success");
    } catch (err) {
      pushToast("Export failed", err instanceof Error ? err.message : "Could not export artifact.", "error");
    }
  };

  const handleShare = async () => {
    if (isLocal) {
      pushToast("Save first", "Local snippets cannot be shared until persisted.", "warning");
      return;
    }
    setShareOpen(true);
    try {
      const link = await api.post<ShareLink>("/shares", {
        resource_type: "artifact",
        resource_id: artifact.id,
        title: artifact.title,
        visibility: "unlisted"
      });
      setShareLink(link);
    } catch (err) {
      pushToast("Share failed", err instanceof Error ? err.message : "Could not share artifact.", "error");
    }
  };

  const chartData = useMemo(() => {
    const k = artifact.kind.toLowerCase();
    if (k !== "chart" && k !== "table") return null;
    return parseChartData(content);
  }, [artifact.kind, content]);

  const kind = artifact.kind.toLowerCase();

  const renderPreview = () => {
    if (kind === "html") {
      return (
        <iframe
          title={artifact.title}
          sandbox="allow-scripts"
          srcDoc={buildHtmlIframeSrcDoc(content)}
          className="w-full h-full border-0 bg-[#0f1117]"
        />
      );
    }
    if (kind === "react") {
      return (
        <iframe
          title={artifact.title}
          sandbox="allow-scripts"
          srcDoc={buildReactIframeSrcDoc(content)}
          className="w-full h-full border-0 bg-[#0f1117]"
        />
      );
    }
    if (kind === "svg") {
      const svgDoc = `<!doctype html><html><body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0f1117;">${content}</body></html>`;
      return (
        <iframe
          title={artifact.title}
          sandbox=""
          srcDoc={svgDoc}
          className="w-full h-full border-0 bg-[#0f1117]"
        />
      );
    }
    if (kind === "mermaid") {
      return <MermaidPreview code={content} />;
    }
    if (isLatexArtifact(artifact.kind, artifact.language, content)) {
      return <LatexPreview source={content} title={artifact.title} />;
    }
    if (chartData) {
      return (
        <div className="p-4 h-full flex flex-col gap-3">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setChartType("bar")}
              className={`px-2.5 py-1 rounded-lg text-xs font-medium border ${
                chartType === "bar"
                  ? "bg-indigo-500/20 border-indigo-500/40 text-indigo-300"
                  : "border-[var(--border-subtle)] text-[var(--text-secondary)]"
              }`}
            >
              Bar Chart
            </button>
            <button
              type="button"
              onClick={() => setChartType("line")}
              className={`px-2.5 py-1 rounded-lg text-xs font-medium border ${
                chartType === "line"
                  ? "bg-indigo-500/20 border-indigo-500/40 text-indigo-300"
                  : "border-[var(--border-subtle)] text-[var(--text-secondary)]"
              }`}
            >
              Line Chart
            </button>
          </div>
          <div className="flex-1 min-h-[280px] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 p-3">
            <ResponsiveContainer width="100%" height="100%">
              {chartType === "bar" ? (
                <BarChart data={chartData.rows}>
                  <CartesianGrid strokeDasharray="3 3" stroke="rgba(148,163,184,0.18)" />
                  <XAxis dataKey={chartData.xKey} stroke="#94a3b8" fontSize={11} />
                  <YAxis stroke="#94a3b8" fontSize={11} />
                  <Tooltip contentStyle={{ background: "#18181f", border: "1px solid rgba(255,255,255,0.12)", borderRadius: 10 }} />
                  {chartData.keys.map((key, i) => (
                    <Bar key={key} dataKey={key} fill={CHART_COLORS[i % CHART_COLORS.length]} radius={[4, 4, 0, 0]} />
                  ))}
                </BarChart>
              ) : (
                <LineChart data={chartData.rows}>
                  <CartesianGrid strokeDasharray="3 3" stroke="rgba(148,163,184,0.18)" />
                  <XAxis dataKey={chartData.xKey} stroke="#94a3b8" fontSize={11} />
                  <YAxis stroke="#94a3b8" fontSize={11} />
                  <Tooltip contentStyle={{ background: "#18181f", border: "1px solid rgba(255,255,255,0.12)", borderRadius: 10 }} />
                  {chartData.keys.map((key, i) => (
                    <Line key={key} type="monotone" dataKey={key} stroke={CHART_COLORS[i % CHART_COLORS.length]} strokeWidth={2} />
                  ))}
                </LineChart>
              )}
            </ResponsiveContainer>
          </div>
        </div>
      );
    }
    if (kind === "markdown" || kind === "document") {
      return (
        <div className="p-5 overflow-y-auto h-full">
          <MarkdownRenderer content={content} />
        </div>
      );
    }
    return (
      <div className="p-4 h-full overflow-auto">
        <MarkdownRenderer content={`\`\`\`${artifact.language || "text"}\n${content}\n\`\`\``} />
      </div>
    );
  };

  return (
    <div className="h-full flex flex-col bg-[var(--bg-surface)]">
      {/* Header */}
      <div className="h-14 px-3 flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] shrink-0">
        <div className="min-w-0 flex items-center gap-2">
          <div className="w-7 h-7 rounded-lg bg-indigo-500/15 text-indigo-400 flex items-center justify-center shrink-0">
            <Code2 className="w-4 h-4" />
          </div>
          <div className="min-w-0 leading-tight">
            <div className="text-xs font-semibold text-[var(--text-primary)] truncate">{artifact.title}</div>
            <div className="text-[10px] font-mono text-[var(--text-muted)] uppercase">
              {artifact.kind} · v{artifact.current_version}
            </div>
          </div>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={handleUndo}
            disabled={undoStack.length === 0}
            title="Undo"
            className="p-1.5 rounded-lg text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-30"
          >
            <Undo2 className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={handleRedo}
            disabled={redoStack.length === 0}
            title="Redo"
            className="p-1.5 rounded-lg text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-30"
          >
            <Redo2 className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => {
              void navigator.clipboard.writeText(content);
              setCopied(true);
              setTimeout(() => setCopied(false), 1600);
            }}
            title="Copy content"
            className="p-1.5 rounded-lg text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
          >
            {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
          </button>
          <button
            type="button"
            onClick={() => void handleSave()}
            disabled={saving}
            title="Save version"
            className="flex items-center gap-1 px-2 py-1 rounded-lg bg-indigo-500/15 hover:bg-indigo-500/25 text-indigo-300 text-xs font-medium disabled:opacity-50"
          >
            {saving ? <Loader2 className="w-3 h-3 animate-spin" /> : <Save className="w-3 h-3" />}
            <span className="hidden sm:inline">Save</span>
          </button>

          {/* Export dropdown */}
          <div className="relative">
            <button
              type="button"
              onClick={() => setExportOpen((v) => !v)}
              className="flex items-center gap-1 px-2 py-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            >
              <Download className="w-3 h-3" />
              <ChevronDown className="w-3 h-3" />
            </button>
            {exportOpen && (
              <div className="absolute right-0 top-full mt-1 z-30 w-28 rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] shadow-xl p-1 animate-fade-up">
                {EXPORT_FORMATS.map((fmt) => (
                  <button
                    key={fmt}
                    type="button"
                    onClick={() => void handleExport(fmt)}
                    className="w-full text-left px-2.5 py-1.5 rounded-lg text-xs font-mono uppercase text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    .{fmt}
                  </button>
                ))}
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={() => void handleShare()}
            title="Share artifact"
            className="p-1.5 rounded-lg text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
          >
            <Share2 className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={closeSidePane}
            title="Close Canvas"
            className="p-1.5 rounded-lg text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Tabs */}
      <div className="px-3 py-1.5 border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 flex items-center gap-1 shrink-0">
        {(
          [
            { id: "edit", label: "Code / Edit", icon: Code2 },
            { id: "preview", label: "Live Preview", icon: Eye },
            { id: "versions", label: "Versions", icon: History }
          ] as const
        ).map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            type="button"
            onClick={() => setTab(id)}
            className={`flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-medium transition-colors ${
              tab === id
                ? "bg-[var(--bg-surface)] text-indigo-400 border border-[var(--border-subtle)] shadow-sm"
                : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            }`}
          >
            <Icon className="w-3.5 h-3.5" />
            <span>{label}</span>
          </button>
        ))}
      </div>

      {/* Body */}
      <div className="flex-1 min-h-0 flex flex-col overflow-hidden relative">
        {tab === "edit" && (
          <>
            {selectedText && (
              <div className="px-3 py-2 border-b border-indigo-500/30 bg-indigo-500/10 flex flex-wrap items-center gap-2 shrink-0 animate-fade-in">
                <Sparkles className="w-3.5 h-3.5 text-indigo-400 shrink-0" />
                <input
                  value={inlineInstruction}
                  onChange={(e) => setInlineInstruction(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void handleInlineEdit();
                  }}
                  placeholder={`Rewrite selection (${selectedText.length} chars)...`}
                  className="flex-1 min-w-[160px] rounded-lg bg-[var(--bg-surface)] border border-[var(--border-default)] px-2.5 py-1 text-xs outline-none focus:border-indigo-400"
                />
                <button
                  type="button"
                  disabled={inlineBusy || !inlineInstruction.trim()}
                  onClick={() => void handleInlineEdit()}
                  className="px-2.5 py-1 rounded-lg omni-gradient-bg text-xs font-medium text-white disabled:opacity-45"
                >
                  {inlineBusy ? "Rewriting..." : "Apply"}
                </button>
                <button
                  type="button"
                  onClick={() => setSelectedText("")}
                  className="p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}
            <textarea
              ref={editorRef}
              value={content}
              onChange={(e) => updateContentWithHistory(e.target.value)}
              onSelect={handleEditorSelect}
              spellCheck={false}
              className="flex-1 w-full resize-none bg-[var(--code-bg)] text-[var(--code-fg)] p-4 text-[12.5px] font-mono leading-relaxed outline-none"
            />
          </>
        )}

        {tab === "preview" && <div className="flex-1 min-h-0 overflow-auto">{renderPreview()}</div>}

        {tab === "versions" && (
          <div className="flex-1 overflow-y-auto p-3 space-y-2">
            {isLocal ? (
              <div className="py-10 text-center text-xs text-[var(--text-muted)]">
                Save this snippet to enable persistent version history.
              </div>
            ) : versionsLoading ? (
              <div className="py-10 flex items-center justify-center gap-2 text-xs text-[var(--text-muted)]">
                <Loader2 className="w-4 h-4 animate-spin" /> Loading history...
              </div>
            ) : versions.length === 0 ? (
              <div className="py-10 text-center text-xs text-[var(--text-muted)]">No saved versions yet.</div>
            ) : (
              versions.map((v) => (
                <div
                  key={v.id}
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3 flex items-center justify-between gap-3"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-mono font-semibold text-indigo-400">v{v.version}</span>
                      {v.version === artifact.current_version && (
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-400">
                          Current
                        </span>
                      )}
                    </div>
                    <div className="text-xs text-[var(--text-secondary)] truncate mt-0.5">
                      {v.note || "Snapshot"}
                    </div>
                    <div className="text-[10px] text-[var(--text-muted)]">
                      {new Date(v.created_at).toLocaleString()}
                    </div>
                  </div>
                  {v.version !== artifact.current_version && (
                    <button
                      type="button"
                      onClick={() => void handleRestore(v.version)}
                      className="flex items-center gap-1 px-2.5 py-1 rounded-lg border border-[var(--border-default)] hover:border-indigo-400 text-xs text-[var(--text-primary)]"
                    >
                      <RotateCcw className="w-3 h-3" />
                      <span>Restore</span>
                    </button>
                  )}
                </div>
              ))
            )}
          </div>
        )}
      </div>

      <Modal
        open={shareOpen}
        onClose={() => setShareOpen(false)}
        title="Share Canvas artifact"
        size="sm"
      >
        {shareLink ? (
          <div className="flex items-center gap-2 rounded-xl border border-[var(--border-default)] bg-[var(--bg-elevated)] px-3 py-2">
            <input
              readOnly
              value={shareLink.share_url || `${window.location.origin}/share/${shareLink.token}`}
              className="flex-1 bg-transparent text-xs font-mono outline-none"
            />
            <button
              type="button"
              onClick={() => {
                void navigator.clipboard.writeText(
                  shareLink.share_url || `${window.location.origin}/share/${shareLink.token}`
                );
                setShareCopied(true);
                setTimeout(() => setShareCopied(false), 1600);
              }}
              className="px-2.5 py-1 rounded-lg omni-gradient-bg text-xs text-white font-medium"
            >
              {shareCopied ? "Copied" : "Copy"}
            </button>
          </div>
        ) : (
          <div className="py-4 text-center text-xs text-[var(--text-muted)]">Creating share link...</div>
        )}
      </Modal>
    </div>
  );
};
