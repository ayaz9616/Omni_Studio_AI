import React, { useState } from "react";
import {
  Bell,
  Brain,
  Camera,
  Check,
  Code2,
  Copy,
  Globe,
  Headphones,
  Minimize2,
  MonitorUp,
  Network,
  PanelLeft,
  Share2,
  Sparkles
} from "lucide-react";
import { api } from "../../api/client";
import { useAppStore } from "../../store/appStore";
import { useChatStore } from "../../store/chatStore";
import type { ChatMode, ShareLink, ThinkingEffort } from "../../types";
import { ModelPicker } from "../common/ModelPicker";
import { Modal } from "../common/Modal";

const MODE_OPTIONS: Array<{ id: ChatMode; label: string; icon: React.ComponentType<{ className?: string }> }> = [
  { id: "chat", label: "Chat", icon: Sparkles },
  { id: "swarm", label: "Swarm", icon: Network },
  { id: "research", label: "Research", icon: Globe },
  { id: "code", label: "Code", icon: Code2 }
];

const EFFORT_OPTIONS: ThinkingEffort[] = ["low", "medium", "high", "max"];

export const TopBar: React.FC = () => {
  const sidebarOpen = useAppStore((s) => s.sidebarOpen);
  const setSidebarOpen = useAppStore((s) => s.setSidebarOpen);
  const activeMode = useAppStore((s) => s.activeMode);
  const setActiveMode = useAppStore((s) => s.setActiveMode);
  const activeNav = useAppStore((s) => s.activeNav);
  const thinkingEffort = useAppStore((s) => s.thinkingEffort);
  const setThinkingEffort = useAppStore((s) => s.setThinkingEffort);
  const setVoiceModalOpen = useAppStore((s) => s.setVoiceModalOpen);
  const setVoiceMode = useAppStore((s) => s.setVoiceMode);
  const jobs = useAppStore((s) => s.jobs);
  const setJobsDrawerOpen = useAppStore((s) => s.setJobsDrawerOpen);
  const pushToast = useAppStore((s) => s.pushToast);

  const activeConversation = useChatStore((s) => s.activeConversation);
  const contextTokensUsed = useChatStore((s) => s.contextTokensUsed);
  const contextWindowLimit = useChatStore((s) => s.contextWindowLimit);
  const compactConversation = useChatStore((s) => s.compactConversation);

  const [shareOpen, setShareOpen] = useState(false);
  const [shareLink, setShareLink] = useState<ShareLink | null>(null);
  const [sharing, setSharing] = useState(false);
  const [copied, setCopied] = useState(false);
  const [compacting, setCompacting] = useState(false);

  const activeJobsCount = jobs.filter((j) => j.status === "running" || j.status === "queued").length;
  const pct = contextWindowLimit > 0 ? Math.min(100, Math.round((contextTokensUsed / contextWindowLimit) * 100)) : 0;

  const openVoice = (mode: "duplex" | "camera" | "screen") => {
    setVoiceMode(mode);
    setVoiceModalOpen(true);
  };

  const handleShare = async () => {
    if (!activeConversation) {
      pushToast("No active chat", "Send a message first to share this conversation.", "info");
      return;
    }
    setShareOpen(true);
    setSharing(true);
    try {
      const link = await api.post<ShareLink>("/shares", {
        resource_type: "conversation",
        resource_id: activeConversation.id,
        title: activeConversation.title,
        visibility: "unlisted"
      });
      setShareLink(link);
    } catch (err) {
      pushToast("Share failed", err instanceof Error ? err.message : "Could not create share link.", "error");
    } finally {
      setSharing(false);
    }
  };

  const fullShareUrl = shareLink
    ? shareLink.share_url || `${window.location.origin}/share/${shareLink.token}`
    : "";

  const copyShareUrl = () => {
    if (!fullShareUrl) return;
    void navigator.clipboard.writeText(fullShareUrl);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  const handleCompact = async () => {
    if (!activeConversation || compacting) return;
    setCompacting(true);
    await compactConversation();
    setCompacting(false);
  };

  return (
    <>
      <header className="h-14 shrink-0 flex items-center justify-between gap-2 px-3 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/90 backdrop-blur-md z-20">
        {/* Left: sidebar toggle + model picker + mode pills */}
        <div className="flex items-center gap-2 min-w-0">
          <button
            type="button"
            onClick={() => setSidebarOpen(!sidebarOpen)}
            className="p-2 rounded-xl text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors"
            title="Toggle sidebar"
          >
            <PanelLeft className="w-4 h-4" />
          </button>

          <ModelPicker compact />

          {activeNav === "chat" && (
            <div className="hidden xl:flex items-center gap-0.5 p-0.5 rounded-xl bg-[var(--bg-elevated)] border border-[var(--border-subtle)]">
              {MODE_OPTIONS.map(({ id, label, icon: Icon }) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setActiveMode(id)}
                  className={`flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-medium transition-all ${
                    activeMode === id
                      ? "bg-[var(--bg-surface)] text-indigo-400 shadow-sm"
                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  <Icon className="w-3 h-3" />
                  <span>{label}</span>
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Right: effort + context meter + voice controls + jobs + share */}
        <div className="flex items-center gap-1.5 shrink-0">
          {/* Thinking Effort */}
          <div className="hidden md:flex items-center gap-1 px-2 py-1 rounded-xl bg-[var(--bg-elevated)] border border-[var(--border-subtle)]">
            <Brain className="w-3.5 h-3.5 text-indigo-400" />
            <select
              value={thinkingEffort}
              onChange={(e) => setThinkingEffort(e.target.value as ThinkingEffort)}
              aria-label="Thinking effort"
              className="bg-transparent text-xs font-medium text-[var(--text-primary)] outline-none cursor-pointer capitalize"
            >
              {EFFORT_OPTIONS.map((eff) => (
                <option key={eff} value={eff} className="bg-[var(--bg-surface)] text-[var(--text-primary)]">
                  {eff}
                </option>
              ))}
            </select>
          </div>

          {/* Context Token Meter + Compact */}
          {activeNav === "chat" && activeConversation && (
            <div className="hidden lg:flex items-center gap-2 px-2.5 py-1 rounded-xl bg-[var(--bg-elevated)] border border-[var(--border-subtle)]">
              <div className="flex items-center gap-1.5" title={`${contextTokensUsed.toLocaleString()} / ${contextWindowLimit.toLocaleString()} tokens`}>
                <div className="w-12 h-1.5 rounded-full bg-black/20 dark:bg-white/10 overflow-hidden">
                  <div
                    className={`h-full rounded-full transition-all ${
                      pct > 85 ? "bg-rose-500" : pct > 60 ? "bg-amber-500" : "omni-gradient-bg"
                    }`}
                    style={{ width: `${pct}%` }}
                  />
                </div>
                <span className="text-[10px] font-mono text-[var(--text-muted)]">{pct}%</span>
              </div>
              <button
                type="button"
                onClick={() => void handleCompact()}
                disabled={compacting}
                title="Compact conversation context"
                className="p-0.5 rounded text-[var(--text-muted)] hover:text-indigo-400 transition-colors disabled:opacity-50"
              >
                <Minimize2 className="w-3 h-3" />
              </button>
            </div>
          )}

          {/* Live Voice / Camera / Screen buttons */}
          <div className="hidden sm:flex items-center gap-0.5 p-0.5 rounded-xl bg-[var(--bg-elevated)] border border-[var(--border-subtle)]">
            <button
              type="button"
              onClick={() => openVoice("duplex")}
              title="Live Duplex Voice"
              className="p-1.5 rounded-lg text-[var(--text-secondary)] hover:text-cyan-400 hover:bg-[var(--bg-hover)] transition-colors"
            >
              <Headphones className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => openVoice("camera")}
              title="Live Camera Vision"
              className="p-1.5 rounded-lg text-[var(--text-secondary)] hover:text-indigo-400 hover:bg-[var(--bg-hover)] transition-colors"
            >
              <Camera className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => openVoice("screen")}
              title="Share Screen Live"
              className="p-1.5 rounded-lg text-[var(--text-secondary)] hover:text-violet-400 hover:bg-[var(--bg-hover)] transition-colors"
            >
              <MonitorUp className="w-3.5 h-3.5" />
            </button>
          </div>

          {/* Jobs bell */}
          <button
            type="button"
            onClick={() => setJobsDrawerOpen(true)}
            title="Background Jobs"
            className="relative p-2 rounded-xl text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors"
          >
            <Bell className="w-4 h-4" />
            {activeJobsCount > 0 && (
              <span className="absolute top-1 right-1 min-w-[15px] h-[15px] px-1 rounded-full omni-gradient-bg text-[9px] font-bold text-white flex items-center justify-center">
                {activeJobsCount}
              </span>
            )}
          </button>

          {/* Share button */}
          {activeNav === "chat" && (
            <button
              type="button"
              onClick={() => void handleShare()}
              className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] hover:bg-[var(--bg-active)] text-xs font-medium text-[var(--text-primary)] transition-colors"
            >
              <Share2 className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Share</span>
            </button>
          )}
        </div>
      </header>

      <Modal
        open={shareOpen}
        onClose={() => setShareOpen(false)}
        title="Share conversation"
        description="Anyone with this link can view a read-only snapshot of this conversation."
        size="sm"
      >
        {sharing ? (
          <div className="py-6 text-center text-xs text-[var(--text-muted)]">Generating share link...</div>
        ) : shareLink ? (
          <div className="space-y-3">
            <div className="flex items-center gap-2 rounded-xl border border-[var(--border-default)] bg-[var(--bg-elevated)] px-3 py-2">
              <input
                readOnly
                value={fullShareUrl}
                className="flex-1 bg-transparent text-xs font-mono text-[var(--text-primary)] outline-none"
              />
              <button
                type="button"
                onClick={copyShareUrl}
                className="flex items-center gap-1 px-2.5 py-1 rounded-lg omni-gradient-bg text-xs font-medium text-white"
              >
                {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                <span>{copied ? "Copied" : "Copy"}</span>
              </button>
            </div>
            <p className="text-[11px] text-[var(--text-muted)]">
              Visibility: <span className="font-medium capitalize text-[var(--text-secondary)]">{shareLink.visibility}</span>
            </p>
          </div>
        ) : (
          <div className="py-4 text-xs text-rose-400">Failed to generate share link.</div>
        )}
      </Modal>
    </>
  );
};
