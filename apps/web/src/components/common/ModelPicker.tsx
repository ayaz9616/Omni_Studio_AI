import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Brain,
  Check,
  ChevronDown,
  Eye,
  RefreshCw,
  Search,
  Sparkles,
  Wrench,
  Zap
} from "lucide-react";
import { useAppStore } from "../../store/appStore";
import type { ModelInfo } from "../../types";

interface ModelPickerProps {
  value?: string;
  onChange?: (modelId: string) => void;
  compact?: boolean;
  align?: "left" | "right";
}

function formatContext(tokens: number): string {
  if (!tokens) return "";
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(tokens % 1_000_000 === 0 ? 0 : 1)}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`;
  return String(tokens);
}

function groupLabel(source: string): string {
  if (source === "freellmapi") return "FreeLLMAPI";
  if (source === "agy-byom") return "agy-byom (freeai)";
  return "Custom";
}

export const ModelPicker: React.FC<ModelPickerProps> = ({
  value,
  onChange,
  compact = false,
  align = "left"
}) => {
  const models = useAppStore((s) => s.models);
  const selectedModelId = useAppStore((s) => s.selectedModelId);
  const setSelectedModelId = useAppStore((s) => s.setSelectedModelId);
  const modelsLoading = useAppStore((s) => s.modelsLoading);
  const syncModels = useAppStore((s) => s.syncModels);
  const loadModels = useAppStore((s) => s.loadModels);

  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const containerRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const activeId = value ?? selectedModelId;
  const select = (id: string) => {
    if (onChange) onChange(id);
    else setSelectedModelId(id);
    setOpen(false);
  };

  useEffect(() => {
    if (models.length === 0 && !modelsLoading) {
      void loadModels();
    }
  }, [models.length, modelsLoading, loadModels]);

  useEffect(() => {
    if (!open) return;
    setTimeout(() => searchRef.current?.focus(), 20);
    const onOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onOutside);
    document.addEventListener("keydown", onEsc);
    return () => {
      document.removeEventListener("mousedown", onOutside);
      document.removeEventListener("keydown", onEsc);
    };
  }, [open]);

  const activeModel = useMemo(() => models.find((m) => m.id === activeId), [models, activeId]);

  const grouped = useMemo(() => {
    const q = query.trim().toLowerCase();
    const filtered = models.filter((m) => {
      if (!q) return true;
      return (
        m.id.toLowerCase().includes(q) ||
        m.label.toLowerCase().includes(q) ||
        m.provider_name.toLowerCase().includes(q) ||
        m.source.toLowerCase().includes(q)
      );
    });
    const groups: Record<string, ModelInfo[]> = {
      FreeLLMAPI: [],
      "agy-byom (freeai)": [],
      Custom: []
    };
    for (const m of filtered) {
      const key = groupLabel(m.source);
      if (!groups[key]) groups[key] = [];
      groups[key].push(m);
    }
    return Object.entries(groups).filter(([, list]) => list.length > 0);
  }, [models, query]);

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className={`flex items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-elevated)] hover:border-[var(--border-default)] transition-all ${
          compact ? "px-2.5 py-1.5 text-xs" : "px-3 py-1.5 text-sm"
        } max-w-[260px]`}
      >
        <span className="w-2 h-2 rounded-full bg-gradient-to-tr from-indigo-500 via-violet-500 to-cyan-400 shrink-0" />
        <span className="truncate font-medium text-[var(--text-primary)]">
          {activeModel ? activeModel.label || activeModel.id : activeId === "auto" ? "Auto Router" : activeId}
        </span>
        {!compact && activeModel && activeModel.context_window > 0 && (
          <span className="hidden sm:inline text-[10px] font-mono px-1.5 py-0.5 rounded bg-[var(--bg-elevated)] text-[var(--text-muted)] shrink-0">
            {formatContext(activeModel.context_window)}
          </span>
        )}
        <ChevronDown className={`w-3.5 h-3.5 text-[var(--text-muted)] shrink-0 transition-transform ${open ? "rotate-180" : ""}`} />
      </button>

      {open && (
        <div
          className={`absolute top-full mt-2 z-50 w-[330px] sm:w-[370px] rounded-2xl border border-[var(--border-default)] bg-[var(--bg-surface)]/98 backdrop-blur-xl shadow-[var(--shadow-soft)] animate-fade-up overflow-hidden ${
            align === "right" ? "right-0" : "left-0"
          }`}
        >
          <div className="p-2.5 border-b border-[var(--border-subtle)] flex items-center gap-2">
            <div className="flex-1 flex items-center gap-2 rounded-xl bg-[var(--bg-elevated)] px-2.5 py-1.5 border border-[var(--border-subtle)] focus-within:border-[var(--border-strong)]">
              <Search className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
              <input
                ref={searchRef}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search models or providers..."
                className="w-full bg-transparent text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none"
              />
            </div>
            <button
              type="button"
              onClick={() => void syncModels()}
              disabled={modelsLoading}
              title="Sync models from FreeLLMAPI, agy-byom & custom providers"
              className="flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-xs font-medium bg-[var(--bg-elevated)] hover:bg-[var(--bg-active)] text-[var(--text-secondary)] hover:text-indigo-400 border border-[var(--border-subtle)] transition-colors disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${modelsLoading ? "animate-spin" : ""}`} />
              <span>Sync</span>
            </button>
          </div>

          <div className="max-h-[340px] overflow-y-auto p-1.5 space-y-2">
            <button
              type="button"
              onClick={() => select("auto")}
              className={`w-full flex items-center justify-between gap-2 px-2.5 py-2 rounded-xl text-left transition-colors ${
                activeId === "auto"
                  ? "bg-indigo-500/15 text-[var(--text-primary)] border border-indigo-500/30"
                  : "hover:bg-[var(--bg-hover)] text-[var(--text-primary)] border border-transparent"
              }`}
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="w-7 h-7 rounded-lg omni-gradient-bg flex items-center justify-center shrink-0">
                  <Sparkles className="w-3.5 h-3.5 text-white" />
                </div>
                <div className="min-w-0">
                  <div className="text-xs font-semibold truncate">Auto Router</div>
                  <div className="text-[11px] text-[var(--text-muted)] truncate">
                    Best available model for task &amp; tools
                  </div>
                </div>
              </div>
              {activeId === "auto" && <Check className="w-4 h-4 text-indigo-400 shrink-0" />}
            </button>

            {grouped.map(([group, list]) => (
              <div key={group}>
                <div className="px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)] flex items-center justify-between">
                  <span>{group}</span>
                  <span className="font-mono">{list.length}</span>
                </div>
                <div className="space-y-0.5">
                  {list.map((m) => {
                    const selected = activeId === m.id;
                    return (
                      <button
                        key={`${m.source}:${m.id}`}
                        type="button"
                        onClick={() => select(m.id)}
                        className={`w-full flex items-center justify-between gap-2 px-2.5 py-2 rounded-xl text-left transition-colors ${
                          selected
                            ? "bg-indigo-500/15 border border-indigo-500/30"
                            : "hover:bg-[var(--bg-hover)] border border-transparent"
                        } ${!m.available ? "opacity-55" : ""}`}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span className="text-xs font-medium text-[var(--text-primary)] truncate">
                              {m.label || m.id}
                            </span>
                            {!m.available && (
                              <span className="text-[9px] px-1 py-0.5 rounded bg-rose-500/15 text-rose-400">
                                Offline
                              </span>
                            )}
                          </div>
                          <div className="flex items-center flex-wrap gap-1 mt-1">
                            {m.supports_vision && (
                              <span className="inline-flex items-center gap-0.5 text-[10px] px-1.5 py-0.5 rounded-md bg-cyan-500/12 text-cyan-400">
                                <Eye className="w-2.5 h-2.5" /> Vision
                              </span>
                            )}
                            {m.supports_tools && (
                              <span className="inline-flex items-center gap-0.5 text-[10px] px-1.5 py-0.5 rounded-md bg-violet-500/12 text-violet-400">
                                <Wrench className="w-2.5 h-2.5" /> Tools
                              </span>
                            )}
                            {m.supports_reasoning && (
                              <span className="inline-flex items-center gap-0.5 text-[10px] px-1.5 py-0.5 rounded-md bg-indigo-500/15 text-indigo-300">
                                <Brain className="w-2.5 h-2.5" /> Reasoning
                              </span>
                            )}
                            {m.is_fast && (
                              <span className="inline-flex items-center gap-0.5 text-[10px] px-1.5 py-0.5 rounded-md bg-amber-500/12 text-amber-400">
                                <Zap className="w-2.5 h-2.5" /> Fast
                              </span>
                            )}
                            {m.context_window > 0 && (
                              <span className="text-[10px] font-mono px-1.5 py-0.5 rounded-md bg-[var(--bg-elevated)] text-[var(--text-muted)]">
                                {formatContext(m.context_window)}
                              </span>
                            )}
                          </div>
                        </div>
                        {selected && <Check className="w-4 h-4 text-indigo-400 shrink-0" />}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}

            {grouped.length === 0 && (
              <div className="px-3 py-6 text-center text-xs text-[var(--text-muted)]">
                {modelsLoading ? "Loading models..." : "No matching models found. Try clicking Sync."}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
