import React, { useMemo, useRef, useState } from "react";
import {
  Brain,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Copy,
  FileCode2,
  FileText,
  Paperclip,
  Pencil,
  Quote,
  RefreshCw,
  Share2,
  Sparkles,
  Square,
  ThumbsDown,
  ThumbsUp,
  Volume2,
  Wrench
} from "lucide-react";
import { api, fetchAuthBlob } from "../../api/client";
import { useAppStore } from "../../store/appStore";
import { useChatStore } from "../../store/chatStore";
import type { Artifact, Attachment, Citation, FileRecord, Message } from "../../types";
import { MarkdownRenderer } from "./MarkdownRenderer";

interface MessageItemProps {
  message: Message;
  isStreaming?: boolean;
  isLastAssistant?: boolean;
  siblingIds: string[];
  onSwitchBranch: (msgId: string) => void;
  onEditAndFork: (msgId: string, content: string) => void;
  onRegenerate: (assistantMsgId: string, modelId?: string, instruction?: string) => void;
  onFollowUp?: (text: string) => void;
  onQuoteReply?: (text: string) => void;
}

function guessArtifactKind(language: string): Artifact["kind"] {
  const l = language.toLowerCase();
  if (l === "html" || l === "htm") return "html";
  if (l === "tsx" || l === "jsx" || l === "react") return "react";
  if (l === "svg") return "svg";
  if (l === "mermaid") return "mermaid";
  if (l === "latex" || l === "tex") return "latex";
  if (l === "md" || l === "markdown") return "markdown";
  if (l === "json" || l === "csv") return "chart";
  return "code";
}

export const MessageItem: React.FC<MessageItemProps> = ({
  message,
  isStreaming = false,
  isLastAssistant = false,
  siblingIds,
  onSwitchBranch,
  onEditAndFork,
  onRegenerate,
  onFollowUp,
  onQuoteReply
}) => {
  const models = useAppStore((s) => s.models);
  const openCanvas = useAppStore((s) => s.openCanvas);
  const openFileViewer = useAppStore((s) => s.openFileViewer);
  const pushToast = useAppStore((s) => s.pushToast);

  const submitFeedback = useChatStore((s) => s.submitFeedback);
  const activeConversation = useChatStore((s) => s.activeConversation);

  const [editing, setEditing] = useState(false);
  const [editText, setEditText] = useState(message.content);
  const [thoughtOpen, setThoughtOpen] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [regenMenuOpen, setRegenMenuOpen] = useState(false);
  const [regenInstruction, setRegenInstruction] = useState("");
  const [selectionQuote, setSelectionQuote] = useState<string | null>(null);

  const audioRef = useRef<HTMLAudioElement | null>(null);

  const isUser = message.role === "user";
  const siblingIndex = useMemo(
    () => siblingIds.indexOf(message.id),
    [siblingIds, message.id]
  );
  const hasBranches = siblingIds.length > 1 && siblingIndex !== -1;

  const handleCopy = (asMarkdown = false) => {
    const text = asMarkdown ? message.content : message.content.replace(/```[\w-]*\n?/g, "");
    void navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  const stopSpeaking = () => {
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current = null;
    }
    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      window.speechSynthesis.cancel();
    }
    setSpeaking(false);
  };

  const handleReadAloud = async () => {
    if (speaking) {
      stopSpeaking();
      return;
    }
    const text = message.content.trim();
    if (!text) return;
    setSpeaking(true);
    try {
      const savedVoice = (() => {
        try {
          return localStorage.getItem("omnistudio_tts_voice") || "en-IN-NeerjaExpressiveNeural";
        } catch {
          return "en-IN-NeerjaExpressiveNeural";
        }
      })();
      const res = await fetchAuthBlob("/voice/tts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: text.slice(0, 4000), voice: savedVoice })
      });
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      audioRef.current = audio;
      audio.onended = () => {
        URL.revokeObjectURL(url);
        setSpeaking(false);
      };
      audio.onerror = () => {
        URL.revokeObjectURL(url);
        setSpeaking(false);
      };
      await audio.play();
    } catch {
      // Web Speech fallback
      if (typeof window !== "undefined" && "speechSynthesis" in window) {
        const utter = new SpeechSynthesisUtterance(text.slice(0, 4000));
        utter.onend = () => setSpeaking(false);
        utter.onerror = () => setSpeaking(false);
        window.speechSynthesis.speak(utter);
      } else {
        setSpeaking(false);
        pushToast("TTS unavailable", "No speech synthesis engine is available.", "warning");
      }
    }
  };

  const handleShareMessage = async () => {
    const snippet = message.content.slice(0, 2000);
    if (activeConversation && !activeConversation.is_temporary) {
      try {
        const res = await api.post<{ token: string; share_url?: string }>("/shares", {
          resource_type: "conversation",
          resource_id: activeConversation.id,
          title: `${activeConversation.title} — excerpt`,
          visibility: "unlisted"
        });
        const url = res.share_url || `${window.location.origin}/share/${res.token}`;
        await navigator.clipboard.writeText(`${url}\n\n${snippet}`);
        pushToast("Shared link copied", "Conversation share link & message copied.", "success");
        return;
      } catch {
        // Fallback to plain text copy
      }
    }
    await navigator.clipboard.writeText(snippet);
    pushToast("Copied message", "Message text copied to clipboard.", "info");
  };

  const handleOpenAttachment = async (att: Attachment) => {
    const fileId = att.file_id || att.id;
    if (!fileId) return;
    try {
      const record = await api.get<FileRecord>(`/files/${fileId}`);
      openFileViewer(record);
    } catch {
      openFileViewer({
        id: fileId,
        filename: att.filename,
        mime_type: att.mime_type || "application/octet-stream",
        file_kind: att.file_kind || "text",
        size_bytes: att.size_bytes || 0,
        page_count: att.page_count ?? null,
        index_status: "indexed",
        created_at: new Date().toISOString()
      });
    }
  };

  const handleCitationClick = async (cit: Citation) => {
    if (cit.file_id) {
      try {
        const record = await api.get<FileRecord>(`/files/${cit.file_id}`);
        openFileViewer(record, cit.page_number ?? 1, cit.snippet);
      } catch {
        openFileViewer(
          {
            id: cit.file_id,
            filename: cit.filename || cit.title,
            mime_type: "application/pdf",
            file_kind: "pdf",
            size_bytes: 0,
            index_status: "indexed",
            created_at: new Date().toISOString()
          },
          cit.page_number ?? 1,
          cit.snippet
        );
      }
    } else if (cit.url) {
      window.open(cit.url, "_blank", "noopener,noreferrer");
    }
  };

  const handleOpenCodeInCanvas = async (code: string, language: string) => {
    const kind = guessArtifactKind(language);
    const title = `${language.toUpperCase() || "Code"} Snippet`;
    try {
      const artifact = await api.post<Artifact>("/artifacts", {
        conversation_id: activeConversation?.id ?? undefined,
        title,
        kind,
        language: language || "text",
        content: code,
        current_content: code
      });
      openCanvas(artifact);
    } catch {
      // Local ephemeral artifact fallback if backend artifact save isn't available
      openCanvas({
        id: `local-${Date.now()}`,
        conversation_id: activeConversation?.id ?? null,
        title,
        kind,
        language: language || "text",
        current_content: code,
        current_version: 1,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      });
    }
  };

  const handleMouseUp = () => {
    if (isUser || !onQuoteReply) return;
    const sel = window.getSelection()?.toString().trim() ?? "";
    if (sel.length >= 4 && sel.length <= 1200) {
      setSelectionQuote(sel);
    } else {
      setSelectionQuote(null);
    }
  };

  const branchNav = hasBranches && (
    <div className="inline-flex items-center gap-0.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1 py-0.5 text-[10px] font-mono text-[var(--text-secondary)]">
      <button
        type="button"
        disabled={siblingIndex === 0}
        onClick={() => onSwitchBranch(siblingIds[siblingIndex - 1])}
        className="p-0.5 hover:text-[var(--text-primary)] disabled:opacity-35"
        aria-label="Previous branch"
      >
        <ChevronLeft className="w-3 h-3" />
      </button>
      <span className="px-0.5">
        {siblingIndex + 1}/{siblingIds.length}
      </span>
      <button
        type="button"
        disabled={siblingIndex === siblingIds.length - 1}
        onClick={() => onSwitchBranch(siblingIds[siblingIndex + 1])}
        className="p-0.5 hover:text-[var(--text-primary)] disabled:opacity-35"
        aria-label="Next branch"
      >
        <ChevronRight className="w-3 h-3" />
      </button>
    </div>
  );

  if (isUser) {
    return (
      <div className="group flex flex-col items-end gap-1.5 animate-fade-up">
        <div className="max-w-[85%] sm:max-w-[75%] space-y-1.5">
          {message.quoted_text && (
            <div className="flex items-start gap-2 rounded-xl border-l-2 border-indigo-500 bg-indigo-500/10 px-3 py-1.5 text-xs text-[var(--text-secondary)]">
              <Quote className="w-3.5 h-3.5 text-indigo-400 shrink-0 mt-0.5" />
              <span className="line-clamp-3 italic">{message.quoted_text}</span>
            </div>
          )}

          {message.attachments?.length > 0 && (
            <div className="flex flex-wrap justify-end gap-1.5">
              {message.attachments.map((att, idx) => (
                <button
                  key={`${att.file_id || att.id || idx}`}
                  type="button"
                  onClick={() => void handleOpenAttachment(att)}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-default)] bg-[var(--bg-elevated)] hover:border-indigo-500/40 px-2.5 py-1.5 text-xs text-[var(--text-primary)] transition-colors"
                >
                  <Paperclip className="w-3 h-3 text-indigo-400" />
                  <span className="max-w-[180px] truncate">{att.filename}</span>
                </button>
              ))}
            </div>
          )}

          {editing ? (
            <div className="rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] p-3 space-y-2 min-w-[280px] sm:min-w-[420px]">
              <textarea
                value={editText}
                onChange={(e) => setEditText(e.target.value)}
                rows={4}
                autoFocus
                className="w-full resize-y bg-transparent text-sm text-[var(--text-primary)] outline-none"
              />
              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setEditing(false);
                    setEditText(message.content);
                  }}
                  className="px-3 py-1 rounded-lg text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setEditing(false);
                    if (editText.trim()) onEditAndFork(message.id, editText.trim());
                  }}
                  className="px-3 py-1 rounded-lg omni-gradient-bg text-xs font-medium text-white"
                >
                  Save &amp; Fork
                </button>
              </div>
            </div>
          ) : (
            <div className="rounded-2xl rounded-tr-sm border border-[var(--border-default)] bg-[var(--bg-elevated)] px-4 py-2.5 text-sm text-[var(--text-primary)] whitespace-pre-wrap leading-relaxed shadow-sm">
              {message.content}
            </div>
          )}

          <div className="flex items-center justify-end gap-1 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
            {branchNav}
            <button
              type="button"
              onClick={() => {
                setEditText(message.content);
                setEditing(true);
              }}
              title="Edit & fork branch"
              className="p-1 rounded-lg text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
            >
              <Pencil className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => handleCopy(true)}
              title="Copy"
              className="p-1 rounded-lg text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
            >
              {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="group flex items-start gap-3 animate-fade-up" onMouseUp={handleMouseUp}>
      <div className="w-7 h-7 rounded-xl omni-gradient-bg flex items-center justify-center shrink-0 mt-0.5 shadow-sm">
        <Sparkles className="w-3.5 h-3.5 text-white" />
      </div>

      <div className="min-w-0 flex-1 space-y-2">
        {/* Header meta */}
        <div className="flex items-center gap-2 text-[11px] text-[var(--text-muted)]">
          <span className="font-semibold text-[var(--text-primary)]">OmniStudio</span>
          {message.model_id && (
            <span className="font-mono px-1.5 py-0.5 rounded bg-[var(--bg-elevated)] border border-[var(--border-subtle)] text-[10px]">
              {message.model_id}
            </span>
          )}
        </div>

        {/* Collapsible Thought Process */}
        {message.thought_process && (
          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/70 overflow-hidden">
            <button
              type="button"
              onClick={() => setThoughtOpen((v) => !v)}
              className="w-full flex items-center justify-between px-3 py-1.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] transition-colors"
            >
              <span className="flex items-center gap-1.5 font-medium">
                <Brain className="w-3.5 h-3.5 text-indigo-400" />
                <span>{isStreaming && !message.content ? "Thinking..." : "Thought process"}</span>
              </span>
              {thoughtOpen ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
            </button>
            {thoughtOpen && (
              <div className="px-3 py-2 border-t border-[var(--border-subtle)] text-xs text-[var(--text-secondary)] whitespace-pre-wrap leading-relaxed font-mono max-h-64 overflow-y-auto">
                {message.thought_process}
              </div>
            )}
          </div>
        )}

        {/* Tool Calls */}
        {message.tool_calls?.length > 0 && (
          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 overflow-hidden">
            <button
              type="button"
              onClick={() => setToolsOpen((v) => !v)}
              className="w-full flex items-center justify-between px-3 py-1.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
            >
              <span className="flex items-center gap-1.5 font-medium">
                <Wrench className="w-3.5 h-3.5 text-cyan-400" />
                <span>Used {message.tool_calls.length} tool{message.tool_calls.length > 1 ? "s" : ""}</span>
              </span>
              {toolsOpen ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
            </button>
            {toolsOpen && (
              <div className="px-3 py-2 border-t border-[var(--border-subtle)] space-y-1.5">
                {message.tool_calls.map((tc) => (
                  <div key={tc.id} className="text-[11px] font-mono rounded-lg bg-[var(--bg-surface)] p-2 border border-[var(--border-subtle)]">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-cyan-400">{tc.name}</span>
                      <span
                        className={`px-1.5 py-0.5 rounded text-[10px] ${
                          tc.status === "error"
                            ? "bg-rose-500/15 text-rose-400"
                            : tc.status === "running"
                              ? "bg-amber-500/15 text-amber-400"
                              : "bg-emerald-500/15 text-emerald-400"
                        }`}
                      >
                        {tc.status}
                      </span>
                    </div>
                    {tc.result_preview && (
                      <p className="mt-1 text-[var(--text-muted)] line-clamp-3">{tc.result_preview}</p>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Main rendered Markdown */}
        <div className="text-[var(--text-primary)]">
          {message.content ? (
            <MarkdownRenderer
              content={message.content}
              citations={message.citations}
              streaming={isStreaming}
              onCitationClick={(c) => void handleCitationClick(c)}
              onOpenCodeInCanvas={(code, lang) => void handleOpenCodeInCanvas(code, lang)}
            />
          ) : isStreaming ? (
            <div className="flex items-center gap-2 text-xs text-[var(--text-muted)] py-1">
              <span className="flex gap-1">
                <span className="w-1.5 h-1.5 rounded-full bg-indigo-400 animate-bounce" style={{ animationDelay: "0ms" }} />
                <span className="w-1.5 h-1.5 rounded-full bg-violet-400 animate-bounce" style={{ animationDelay: "120ms" }} />
                <span className="w-1.5 h-1.5 rounded-full bg-cyan-400 animate-bounce" style={{ animationDelay: "240ms" }} />
              </span>
              <span>Generating response...</span>
            </div>
          ) : null}
        </div>

        {/* Highlight Quote & Reply Popover */}
        {selectionQuote && onQuoteReply && (
          <div className="animate-fade-in">
            <button
              type="button"
              onClick={() => {
                onQuoteReply(selectionQuote);
                setSelectionQuote(null);
                window.getSelection()?.removeAllRanges();
              }}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full omni-gradient-bg text-xs font-medium text-white shadow-md hover:opacity-95"
            >
              <Quote className="w-3 h-3" />
              <span>Quote &amp; Reply</span>
            </button>
          </div>
        )}

        {/* Citations bar */}
        {message.citations?.length > 0 && (
          <div className="flex flex-wrap gap-1.5 pt-1">
            {message.citations.map((cit) => (
              <button
                key={`${cit.id}-${cit.file_id || cit.url || cit.title}`}
                type="button"
                onClick={() => void handleCitationClick(cit)}
                className="inline-flex items-center gap-1.5 max-w-[260px] px-2.5 py-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] hover:border-indigo-500/40 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors"
                title={cit.snippet}
              >
                <span className="w-4 h-4 rounded-full bg-indigo-500/20 text-indigo-300 font-semibold flex items-center justify-center text-[9px] shrink-0">
                  {cit.id}
                </span>
                <FileText className="w-3 h-3 shrink-0 opacity-65" />
                <span className="truncate">{cit.filename || cit.title}</span>
                {cit.page_number && (
                  <span className="text-[10px] font-mono text-[var(--text-muted)] shrink-0">
                    p.{cit.page_number}
                  </span>
                )}
              </button>
            ))}
          </div>
        )}

        {/* Action toolbar */}
        {!isStreaming && message.content && (
          <div className="relative flex flex-wrap items-center gap-1 pt-0.5 text-[var(--text-muted)]">
            {branchNav}

            <button
              type="button"
              onClick={() => handleCopy(false)}
              title="Copy text"
              className="p-1.5 rounded-lg hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition-colors"
            >
              {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
            </button>
            <button
              type="button"
              onClick={() => handleCopy(true)}
              title="Copy Markdown"
              className="px-1.5 py-1 rounded-lg text-[10px] font-mono hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition-colors flex items-center gap-0.5"
            >
              <FileCode2 className="w-3 h-3" />
              <span>MD</span>
            </button>
            <button
              type="button"
              onClick={() => void handleReadAloud()}
              title={speaking ? "Stop reading" : "Read aloud"}
              className={`p-1.5 rounded-lg hover:bg-[var(--bg-hover)] transition-colors ${
                speaking ? "text-cyan-400 bg-cyan-500/10" : "hover:text-[var(--text-primary)]"
              }`}
            >
              {speaking ? <Square className="w-3.5 h-3.5 fill-current" /> : <Volume2 className="w-3.5 h-3.5" />}
            </button>

            <button
              type="button"
              onClick={() => void submitFeedback(message.id, message.feedback === 1 ? null : 1)}
              title="Good response"
              className={`p-1.5 rounded-lg hover:bg-[var(--bg-hover)] transition-colors ${
                message.feedback === 1 ? "text-emerald-400 bg-emerald-500/10" : "hover:text-[var(--text-primary)]"
              }`}
            >
              <ThumbsUp className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => void submitFeedback(message.id, message.feedback === -1 ? null : -1)}
              title="Needs improvement"
              className={`p-1.5 rounded-lg hover:bg-[var(--bg-hover)] transition-colors ${
                message.feedback === -1 ? "text-rose-400 bg-rose-500/10" : "hover:text-[var(--text-primary)]"
              }`}
            >
              <ThumbsDown className="w-3.5 h-3.5" />
            </button>

            {/* Regenerate dropdown */}
            <div className="relative">
              <button
                type="button"
                onClick={() => setRegenMenuOpen((v) => !v)}
                title="Regenerate response"
                className="flex items-center gap-0.5 p-1.5 rounded-lg hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition-colors"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <ChevronDown className="w-2.5 h-2.5" />
              </button>
              {regenMenuOpen && (
                <div className="absolute left-0 top-full mt-1 z-30 w-64 rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] shadow-xl p-2 space-y-2 animate-fade-up">
                  <button
                    type="button"
                    onClick={() => {
                      setRegenMenuOpen(false);
                      onRegenerate(message.id);
                    }}
                    className="w-full text-left px-2.5 py-1.5 rounded-lg text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                  >
                    Try again (same model)
                  </button>
                  <div className="space-y-1 px-1">
                    <input
                      value={regenInstruction}
                      onChange={(e) => setRegenInstruction(e.target.value)}
                      placeholder="Custom instruction (e.g. shorter)..."
                      className="w-full rounded-lg bg-[var(--bg-elevated)] border border-[var(--border-subtle)] px-2 py-1 text-xs outline-none focus:border-[var(--border-strong)]"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        setRegenMenuOpen(false);
                        onRegenerate(message.id, undefined, regenInstruction.trim() || undefined);
                        setRegenInstruction("");
                      }}
                      className="w-full px-2.5 py-1 rounded-lg bg-indigo-500/20 text-indigo-300 hover:bg-indigo-500/30 text-xs font-medium"
                    >
                      Regenerate with instruction
                    </button>
                  </div>
                  {models.length > 0 && (
                    <div className="border-t border-[var(--border-subtle)] pt-1.5">
                      <div className="px-2 pb-1 text-[10px] uppercase tracking-wider text-[var(--text-muted)]">
                        Switch model
                      </div>
                      <div className="max-h-36 overflow-y-auto space-y-0.5">
                        {models.slice(0, 12).map((m) => (
                          <button
                            key={m.id}
                            type="button"
                            onClick={() => {
                              setRegenMenuOpen(false);
                              onRegenerate(message.id, m.id);
                            }}
                            className="w-full text-left px-2 py-1 rounded-lg text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] truncate"
                          >
                            {m.label || m.id}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>

            <button
              type="button"
              onClick={() => void handleShareMessage()}
              title="Share"
              className="p-1.5 rounded-lg hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition-colors"
            >
              <Share2 className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* Follow-up suggestions */}
        {isLastAssistant && !isStreaming && message.follow_ups?.length > 0 && onFollowUp && (
          <div className="flex flex-wrap gap-1.5 pt-1.5">
            {message.follow_ups.map((s, idx) => (
              <button
                key={idx}
                type="button"
                onClick={() => onFollowUp(s)}
                className="text-left text-xs px-3 py-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-active)] hover:border-indigo-500/35 text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-all"
              >
                {s}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
