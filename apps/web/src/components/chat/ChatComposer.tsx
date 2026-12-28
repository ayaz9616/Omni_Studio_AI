import React, { useEffect, useRef, useState } from "react";
import {
  ArrowUp,
  Brain,
  Camera,
  Code2,
  Database,
  Globe,
  Headphones,
  Loader2,
  Mic,
  MicOff,
  MonitorUp,
  Network,
  Paperclip,
  Plug,
  Quote,
  Sparkles,
  Square,
  Wand2,
  X
} from "lucide-react";
import { api } from "../../api/client";
import { useAppStore } from "../../store/appStore";
import { useChatStore } from "../../store/chatStore";
import type { Attachment, ChatMode, FileRecord } from "../../types";

interface SpeechRecognitionInstance {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  start: () => void;
  stop: () => void;
  onresult: ((ev: any) => void) | null;
  onerror: (() => void) | null;
  onend: (() => void) | null;
}

const MODES: Array<{ id: ChatMode; label: string; icon: React.ComponentType<{ className?: string }> }> = [
  { id: "chat", label: "Chat", icon: Sparkles },
  { id: "swarm", label: "Swarm", icon: Network },
  { id: "research", label: "Research", icon: Globe },
  { id: "code", label: "Code", icon: Code2 }
];

export const ChatComposer: React.FC = () => {
  const activeMode = useAppStore((s) => s.activeMode);
  const setActiveMode = useAppStore((s) => s.setActiveMode);
  const activeProjectId = useAppStore((s) => s.activeProjectId);
  const setVoiceMode = useAppStore((s) => s.setVoiceMode);
  const setVoiceModalOpen = useAppStore((s) => s.setVoiceModalOpen);
  const pushToast = useAppStore((s) => s.pushToast);
  const chatPrefill = useAppStore((s) => s.chatPrefill);
  const setChatPrefill = useAppStore((s) => s.setChatPrefill);

  const activeConversation = useChatStore((s) => s.activeConversation);
  const isStreaming = useChatStore((s) => s.isStreaming);
  const quotedText = useChatStore((s) => s.quotedText);
  const setQuotedText = useChatStore((s) => s.setQuotedText);
  const webSearch = useChatStore((s) => s.webSearch);
  const setWebSearch = useChatStore((s) => s.setWebSearch);
  const useRag = useChatStore((s) => s.useRag);
  const setUseRag = useChatStore((s) => s.setUseRag);
  const useMcp = useChatStore((s) => s.useMcp);
  const setUseMcp = useChatStore((s) => s.setUseMcp);
  const useMemory = useChatStore((s) => s.useMemory);
  const setUseMemory = useChatStore((s) => s.setUseMemory);
  const sendMessage = useChatStore((s) => s.sendMessage);
  const stopGenerating = useChatStore((s) => s.stopGenerating);
  const enhancePrompt = useChatStore((s) => s.enhancePrompt);

  const [text, setText] = useState("");
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [uploading, setUploading] = useState(false);
  const [enhancing, setEnhancing] = useState(false);
  const [enhanceChips, setEnhanceChips] = useState<string[]>([]);
  const [isDragging, setIsDragging] = useState(false);
  const [listening, setListening] = useState(false);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const recognitionRef = useRef<SpeechRecognitionInstance | null>(null);

  useEffect(() => {
    if (chatPrefill) {
      setText(chatPrefill);
      setChatPrefill(null);
      setTimeout(() => textareaRef.current?.focus(), 20);
    }
  }, [chatPrefill, setChatPrefill]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
  }, [text]);

  const uploadFiles = async (fileList: FileList | File[]) => {
    const files = Array.from(fileList);
    if (!files.length) return;
    setUploading(true);
    try {
      for (const file of files) {
        const fd = new FormData();
        fd.append("file", file);
        if (activeProjectId) fd.append("project_id", activeProjectId);
        if (activeConversation?.id) fd.append("conversation_id", activeConversation.id);
        const rec = await api.upload<FileRecord>("/files/upload", fd);
        setAttachments((prev) => [
          ...prev,
          {
            id: rec.id,
            file_id: rec.id,
            filename: rec.filename,
            mime_type: rec.mime_type,
            file_kind: rec.file_kind,
            size_bytes: rec.size_bytes,
            page_count: rec.page_count
          }
        ]);
      }
      pushToast("Uploaded", `${files.length} file${files.length > 1 ? "s" : ""} attached.`, "success");
    } catch (err) {
      pushToast("Upload failed", err instanceof Error ? err.message : "Could not upload file.", "error");
    } finally {
      setUploading(false);
    }
  };

  const handleSend = async () => {
    if (isStreaming) return;
    if (!text.trim() && attachments.length === 0) return;
    const payloadText = text;
    const payloadAttachments = attachments;
    setText("");
    setAttachments([]);
    setEnhanceChips([]);
    await sendMessage({
      content: payloadText,
      attachments: payloadAttachments,
      attachmentIds: payloadAttachments.map((a) => a.file_id || a.id || "").filter(Boolean)
    });
  };

  const handleEnhance = async () => {
    if (!text.trim() || enhancing) return;
    setEnhancing(true);
    const res = await enhancePrompt(text);
    if (res?.enhanced_prompt) {
      setText(res.enhanced_prompt);
      setEnhanceChips(Array.isArray(res.chips) ? res.chips : []);
    }
    setEnhancing(false);
  };

  const toggleDictation = () => {
    const SpeechRec = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!SpeechRec) {
      pushToast("Dictation unsupported", "Your browser does not support Web Speech recognition.", "warning");
      return;
    }
    if (listening) {
      recognitionRef.current?.stop();
      setListening(false);
      return;
    }
    const rec: SpeechRecognitionInstance = new SpeechRec();
    rec.continuous = true;
    rec.interimResults = true;
    rec.lang = "en-US";
    let baseText = text ? `${text} ` : "";
    rec.onresult = (event: any) => {
      let transcript = "";
      for (let i = 0; i < event.results.length; i++) {
        transcript += event.results[i][0].transcript;
      }
      setText(baseText + transcript);
    };
    rec.onerror = () => setListening(false);
    rec.onend = () => setListening(false);
    recognitionRef.current = rec;
    setListening(true);
    rec.start();
  };

  const openVoice = (mode: "duplex" | "camera" | "screen") => {
    setVoiceMode(mode);
    setVoiceModalOpen(true);
  };

  const toggleClass = (active: boolean, activeColor: string) =>
    `inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] font-medium border transition-colors ${
      active
        ? activeColor
        : "border-transparent bg-transparent text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
    }`;

  return (
    <div className="shrink-0 px-3 sm:px-6 pb-4 pt-2 bg-gradient-to-t from-[var(--bg-base)] via-[var(--bg-base)] to-transparent">
      <div className="max-w-3xl mx-auto space-y-2">
        {/* Enhance chips */}
        {enhanceChips.length > 0 && (
          <div className="flex flex-wrap gap-1.5 animate-fade-in">
            {enhanceChips.map((chip, i) => (
              <button
                key={i}
                type="button"
                onClick={() => setText((t) => `${t} ${chip}`.trim())}
                className="text-[11px] px-2.5 py-1 rounded-full bg-indigo-500/12 border border-indigo-500/30 text-indigo-300 hover:bg-indigo-500/20"
              >
                + {chip}
              </button>
            ))}
          </div>
        )}

        {/* Composer card */}
        <div
          onDragOver={(e) => {
            e.preventDefault();
            setIsDragging(true);
          }}
          onDragLeave={() => setIsDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setIsDragging(false);
            if (e.dataTransfer.files?.length) void uploadFiles(e.dataTransfer.files);
          }}
          className={`rounded-2xl border transition-all bg-[var(--bg-surface)] shadow-[var(--shadow-soft)] ${
            isDragging
              ? "border-indigo-400 ring-2 ring-indigo-500/30"
              : "border-[var(--border-default)] focus-within:border-[var(--border-strong)]"
          }`}
        >
          {/* Quoted text chip */}
          {quotedText && (
            <div className="mx-3 mt-2.5 flex items-start gap-2 rounded-xl border-l-2 border-indigo-500 bg-indigo-500/10 px-3 py-2 text-xs text-[var(--text-secondary)]">
              <Quote className="w-3.5 h-3.5 text-indigo-400 shrink-0 mt-0.5" />
              <span className="flex-1 line-clamp-2 italic">{quotedText}</span>
              <button
                type="button"
                onClick={() => setQuotedText(null)}
                className="text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {/* Attachments chips */}
          {attachments.length > 0 && (
            <div className="px-3 pt-2.5 flex flex-wrap gap-1.5">
              {attachments.map((att, idx) => (
                <div
                  key={`${att.file_id || idx}`}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-xl bg-[var(--bg-elevated)] border border-[var(--border-default)] text-xs"
                >
                  <Paperclip className="w-3 h-3 text-indigo-400" />
                  <span className="max-w-[160px] truncate">{att.filename}</span>
                  <button
                    type="button"
                    onClick={() => setAttachments((prev) => prev.filter((_, i) => i !== idx))}
                    className="text-[var(--text-muted)] hover:text-rose-400"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </div>
              ))}
            </div>
          )}

          {/* Textarea */}
          <div className="px-4 pt-3 pb-2">
            <textarea
              ref={textareaRef}
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void handleSend();
                }
              }}
              rows={1}
              placeholder={
                isDragging
                  ? "Drop files here to attach..."
                  : activeMode === "research"
                    ? "Ask for a deep, cited web & document research report..."
                    : activeMode === "swarm"
                      ? "Describe a complex goal for your multi-agent swarm..."
                      : activeMode === "code"
                        ? "Describe what to build, debug, or refactor..."
                        : "Message OmniStudio AI... (Shift+Enter for new line)"
              }
              className="w-full resize-none bg-transparent text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none leading-relaxed max-h-[220px]"
            />
          </div>

          {/* Bottom toolbar */}
          <div className="px-2.5 pb-2.5 pt-1 flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-0.5">
              {/* File attach */}
              <input
                ref={fileInputRef}
                type="file"
                multiple
                className="hidden"
                onChange={(e) => {
                  if (e.target.files?.length) void uploadFiles(e.target.files);
                  e.target.value = "";
                }}
              />
              <button
                type="button"
                disabled={uploading}
                onClick={() => fileInputRef.current?.click()}
                title="Attach files (PDF, DOCX, XLSX, PPTX, Images, Code, Audio, Video)"
                className="p-1.5 rounded-lg text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
              >
                {uploading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Paperclip className="w-4 h-4" />}
              </button>

              {/* Mode pills */}
              <div className="hidden sm:flex items-center gap-0.5 mx-1 p-0.5 rounded-lg bg-[var(--bg-elevated)] border border-[var(--border-subtle)]">
                {MODES.map(({ id, label, icon: Icon }) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setActiveMode(id)}
                    className={`flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-medium transition-colors ${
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

              {/* Capability toggles */}
              <button
                type="button"
                onClick={() => setWebSearch(!webSearch)}
                title="Toggle Web Search"
                className={toggleClass(webSearch, "border-cyan-500/35 bg-cyan-500/12 text-cyan-400")}
              >
                <Globe className="w-3.5 h-3.5" />
                <span className="hidden md:inline">Web</span>
              </button>
              <button
                type="button"
                onClick={() => setUseRag(!useRag)}
                title="Toggle RAG Knowledge Search"
                className={toggleClass(useRag, "border-indigo-500/35 bg-indigo-500/12 text-indigo-400")}
              >
                <Database className="w-3.5 h-3.5" />
                <span className="hidden md:inline">RAG</span>
              </button>
              <button
                type="button"
                onClick={() => setUseMcp(!useMcp)}
                title="Toggle MCP Tools"
                className={toggleClass(useMcp, "border-violet-500/35 bg-violet-500/12 text-violet-400")}
              >
                <Plug className="w-3.5 h-3.5" />
                <span className="hidden md:inline">MCP</span>
              </button>
              <button
                type="button"
                onClick={() => setUseMemory(!useMemory)}
                title="Toggle Personal Memory"
                className={toggleClass(useMemory, "border-emerald-500/35 bg-emerald-500/12 text-emerald-400")}
              >
                <Brain className="w-3.5 h-3.5" />
                <span className="hidden md:inline">Mem</span>
              </button>
            </div>

            <div className="flex items-center gap-1">
              {/* Enhance prompt */}
              <button
                type="button"
                onClick={() => void handleEnhance()}
                disabled={!text.trim() || enhancing}
                title="Enhance prompt"
                className="p-1.5 rounded-lg text-[var(--text-secondary)] hover:text-violet-400 hover:bg-violet-500/10 disabled:opacity-35 transition-colors"
              >
                {enhancing ? <Loader2 className="w-4 h-4 animate-spin" /> : <Wand2 className="w-4 h-4" />}
              </button>

              {/* Dictation mic */}
              <button
                type="button"
                onClick={toggleDictation}
                title={listening ? "Stop dictation" : "Voice dictation"}
                className={`p-1.5 rounded-lg transition-colors ${
                  listening
                    ? "bg-rose-500/20 text-rose-400 animate-pulse"
                    : "text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                }`}
              >
                {listening ? <MicOff className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
              </button>

              {/* Live multimodal triggers */}
              <button
                type="button"
                onClick={() => openVoice("duplex")}
                title="Live Voice"
                className="hidden sm:flex p-1.5 rounded-lg text-[var(--text-secondary)] hover:text-cyan-400 hover:bg-[var(--bg-hover)]"
              >
                <Headphones className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={() => openVoice("camera")}
                title="Live Camera"
                className="hidden sm:flex p-1.5 rounded-lg text-[var(--text-secondary)] hover:text-indigo-400 hover:bg-[var(--bg-hover)]"
              >
                <Camera className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={() => openVoice("screen")}
                title="Share Screen"
                className="hidden sm:flex p-1.5 rounded-lg text-[var(--text-secondary)] hover:text-violet-400 hover:bg-[var(--bg-hover)]"
              >
                <MonitorUp className="w-4 h-4" />
              </button>

              {/* Send or Stop */}
              {isStreaming ? (
                <button
                  type="button"
                  onClick={() => void stopGenerating()}
                  title="Stop generating"
                  className="ml-1 w-8 h-8 rounded-xl bg-rose-500 hover:bg-rose-400 text-white flex items-center justify-center transition-colors shadow-sm"
                >
                  <Square className="w-3.5 h-3.5 fill-current" />
                </button>
              ) : (
                <button
                  type="button"
                  disabled={!text.trim() && attachments.length === 0}
                  onClick={() => void handleSend()}
                  title="Send message"
                  className="ml-1 w-8 h-8 rounded-xl omni-gradient-bg text-white flex items-center justify-center transition-all hover:opacity-95 disabled:opacity-35 shadow-sm"
                >
                  <ArrowUp className="w-4 h-4" />
                </button>
              )}
            </div>
          </div>
        </div>
        <p className="text-[10px] text-center text-[var(--text-muted)]">
          OmniStudio AI can make mistakes. Verify critical code, citations, and approval commands before executing.
        </p>
      </div>
    </div>
  );
};
