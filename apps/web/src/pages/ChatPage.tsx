import React, { useEffect, useMemo, useRef } from "react";
import { Ghost, Loader2 } from "lucide-react";
import { ChatComposer } from "../components/chat/ChatComposer";
import { ChatEmptyState } from "../components/chat/ChatEmptyState";
import { MessageItem } from "../components/chat/MessageItem";
import { useChatStore } from "../store/chatStore";
import type { Message } from "../types";

export const ChatPage: React.FC = () => {
  const messages = useChatStore((s) => s.messages);
  const activePathIds = useChatStore((s) => s.activePathIds);
  const branches = useChatStore((s) => s.branches);
  const isStreaming = useChatStore((s) => s.isStreaming);
  const streamingAssistantId = useChatStore((s) => s.streamingAssistantId);
  const conversationLoading = useChatStore((s) => s.conversationLoading);
  const isTemporaryMode = useChatStore((s) => s.isTemporaryMode);
  const error = useChatStore((s) => s.error);
  const clearError = useChatStore((s) => s.clearError);
  const switchBranch = useChatStore((s) => s.switchBranch);
  const editAndFork = useChatStore((s) => s.editAndFork);
  const regenerate = useChatStore((s) => s.regenerate);
  const sendMessage = useChatStore((s) => s.sendMessage);
  const setQuotedText = useChatStore((s) => s.setQuotedText);

  const bottomRef = useRef<HTMLDivElement>(null);

  const visibleMessages = useMemo(() => {
    const byId = new Map(messages.map((m) => [m.id, m]));
    return activePathIds.map((id) => byId.get(id)).filter((m): m is Message => Boolean(m));
  }, [messages, activePathIds]);

  const lastAssistantId = useMemo(() => {
    for (let i = visibleMessages.length - 1; i >= 0; i--) {
      if (visibleMessages[i].role === "assistant") return visibleMessages[i].id;
    }
    return null;
  }, [visibleMessages]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: isStreaming ? "auto" : "smooth", block: "end" });
  }, [visibleMessages.length, isStreaming]);

  const streamingContentLen = visibleMessages[visibleMessages.length - 1]?.content?.length ?? 0;
  useEffect(() => {
    if (isStreaming) {
      bottomRef.current?.scrollIntoView({ behavior: "auto", block: "end" });
    }
  }, [isStreaming, streamingContentLen]);

  return (
    <div className="flex-1 min-h-0 flex flex-col bg-[var(--bg-base)] relative">
      {isTemporaryMode && (
        <div className="shrink-0 flex items-center justify-center gap-2 py-1.5 px-4 border-b border-violet-500/25 bg-violet-500/10 text-xs text-violet-300">
          <Ghost className="w-3.5 h-3.5" />
          <span>Temporary chat — won&apos;t appear in sidebar history.</span>
        </div>
      )}

      {error && (
        <div className="shrink-0 mx-auto max-w-3xl w-full px-4 pt-3">
          <div className="flex items-start justify-between gap-3 rounded-xl border border-rose-500/35 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-400">
            <span className="min-w-0 flex-1 break-words leading-relaxed">{error}</span>
            <button onClick={clearError} className="shrink-0 font-semibold hover:underline">
              Dismiss
            </button>
          </div>
        </div>
      )}

      {conversationLoading ? (
        <div className="flex-1 flex items-center justify-center gap-2 text-xs text-[var(--text-muted)]">
          <Loader2 className="w-4 h-4 animate-spin text-indigo-400" />
          <span>Loading conversation...</span>
        </div>
      ) : visibleMessages.length === 0 ? (
        <ChatEmptyState />
      ) : (
        <div className="flex-1 overflow-y-auto px-3 sm:px-6 py-6">
          <div className="max-w-3xl mx-auto space-y-6 pb-6">
            {visibleMessages.map((msg) => {
              const parentKey = msg.parent_id ?? "root";
              const siblingIds = branches[parentKey] ?? [msg.id];
              return (
                <MessageItem
                  key={msg.id}
                  message={msg}
                  isStreaming={isStreaming && msg.id === streamingAssistantId}
                  isLastAssistant={msg.id === lastAssistantId}
                  siblingIds={siblingIds}
                  onSwitchBranch={(id) => void switchBranch(id)}
                  onEditAndFork={(id, content) => void editAndFork(id, content)}
                  onRegenerate={(id, modelId, instruction) => void regenerate(id, modelId, instruction)}
                  onFollowUp={(s) => void sendMessage({ content: s })}
                  onQuoteReply={(q) => setQuotedText(q)}
                />
              );
            })}
            <div ref={bottomRef} />
          </div>
        </div>
      )}

      <ChatComposer />
    </div>
  );
};

export default ChatPage;
