import { create } from "zustand";
import { api, streamSSE } from "../api/client";
import type {
  Artifact,
  Attachment,
  ChatMode,
  Citation,
  Conversation,
  ConversationDetailResponse,
  Message,
  ThinkingEffort,
  ToolCall
} from "../types";
import { useAppStore } from "./appStore";

function computePathToLeaf(allMessages: Message[], leafId: string | null | undefined): string[] {
  if (!allMessages.length) return [];
  const byId = new Map(allMessages.map((m) => [m.id, m]));
  let cursor = leafId ? byId.get(leafId) : undefined;
  if (!cursor) {
    cursor = [...allMessages].sort((a, b) => a.created_at.localeCompare(b.created_at))[allMessages.length - 1];
  }
  const path: string[] = [];
  const visited = new Set<string>();
  while (cursor && !visited.has(cursor.id)) {
    visited.add(cursor.id);
    path.unshift(cursor.id);
    cursor = cursor.parent_id ? byId.get(cursor.parent_id) : undefined;
  }
  return path;
}

function findLatestDescendant(allMessages: Message[], startId: string): string {
  const childrenByParent = new Map<string, Message[]>();
  for (const m of allMessages) {
    const key = m.parent_id ?? "root";
    const list = childrenByParent.get(key) ?? [];
    list.push(m);
    childrenByParent.set(key, list);
  }
  let current = startId;
  const visited = new Set<string>();
  while (!visited.has(current)) {
    visited.add(current);
    const children = childrenByParent.get(current);
    if (!children || !children.length) break;
    children.sort((a, b) => b.created_at.localeCompare(a.created_at));
    current = children[0].id;
  }
  return current;
}

function buildBranchesMap(allMessages: Message[]): Record<string, string[]> {
  const sorted = [...allMessages].sort((a, b) => a.created_at.localeCompare(b.created_at));
  const map: Record<string, string[]> = {};
  for (const m of sorted) {
    const key = m.parent_id ?? "root";
    if (!map[key]) map[key] = [];
    map[key].push(m.id);
  }
  return map;
}

let activeAbortController: AbortController | null = null;

export interface SendMessageOptions {
  content: string;
  parentId?: string | null;
  modelId?: string;
  mode?: ChatMode;
  thinkingEffort?: ThinkingEffort;
  quotedText?: string | null;
  attachments?: Attachment[];
  attachmentIds?: string[];
  webSearch?: boolean;
  useRag?: boolean;
  useMcp?: boolean;
  useMemory?: boolean;
  regenerateFromMessageId?: string;
  instructionOverride?: string;
}

interface ChatState {
  conversations: Conversation[];
  conversationsLoading: boolean;
  conversationLoading: boolean;
  activeConversation: Conversation | null;
  messages: Message[];
  activePathIds: string[];
  branches: Record<string, string[]>;
  isStreaming: boolean;
  streamingAssistantId: string | null;
  streamId: string | null;
  error: string | null;
  contextTokensUsed: number;
  contextWindowLimit: number;
  quotedText: string | null;
  pendingArtifacts: Artifact[];
  webSearch: boolean;
  useRag: boolean;
  useMcp: boolean;
  useMemory: boolean;
  isTemporaryMode: boolean;

  setQuotedText: (text: string | null) => void;
  setWebSearch: (v: boolean) => void;
  setUseRag: (v: boolean) => void;
  setUseMcp: (v: boolean) => void;
  setUseMemory: (v: boolean) => void;
  setIsTemporaryMode: (v: boolean) => void;
  clearError: () => void;

  loadConversations: (params?: { q?: string; project_id?: string; archived?: boolean; pinned?: boolean }) => Promise<void>;
  loadConversation: (id: string) => Promise<void>;
  createConversation: (opts?: {
    title?: string;
    project_id?: string | null;
    assistant_id?: string | null;
    model_id?: string;
    mode?: ChatMode;
    thinking_effort?: ThinkingEffort;
    is_temporary?: boolean;
  }) => Promise<Conversation>;
  updateConversation: (
    id: string,
    patch: Partial<
      Pick<Conversation, "title" | "project_id" | "model_id" | "thinking_effort" | "is_pinned" | "is_archived" | "active_leaf_id">
    >
  ) => Promise<Conversation | null>;
  deleteConversation: (id: string) => Promise<void>;
  wipeAllConversations: () => Promise<void>;
  openTemporaryChat: () => void;
  resetDraftChat: () => void;

  switchBranch: (msgId: string) => Promise<void>;
  sendMessage: (opts: SendMessageOptions) => Promise<void>;
  stopGenerating: () => Promise<void>;
  editAndFork: (msgId: string, newContent: string) => Promise<void>;
  regenerate: (assistantMsgId: string, modelId?: string, instruction?: string) => Promise<void>;
  submitFeedback: (msgId: string, feedback: 1 | -1 | null, note?: string) => Promise<void>;
  compactConversation: () => Promise<void>;
  enhancePrompt: (prompt: string) => Promise<{ enhanced_prompt: string; chips: string[] } | null>;
}

export const useChatStore = create<ChatState>((set, get) => ({
  conversations: [],
  conversationsLoading: false,
  conversationLoading: false,
  activeConversation: null,
  messages: [],
  activePathIds: [],
  branches: {},
  isStreaming: false,
  streamingAssistantId: null,
  streamId: null,
  error: null,
  contextTokensUsed: 0,
  contextWindowLimit: 128000,
  quotedText: null,
  pendingArtifacts: [],
  webSearch: false,
  useRag: true,
  useMcp: false,
  useMemory: true,
  isTemporaryMode: false,

  setQuotedText: (quotedText) => set({ quotedText }),
  setWebSearch: (webSearch) => set({ webSearch }),
  setUseRag: (useRag) => set({ useRag }),
  setUseMcp: (useMcp) => set({ useMcp }),
  setUseMemory: (useMemory) => set({ useMemory }),
  setIsTemporaryMode: (isTemporaryMode) => set({ isTemporaryMode }),
  clearError: () => set({ error: null }),

  loadConversations: async (params) => {
    set({ conversationsLoading: true });
    try {
      const sp = new URLSearchParams();
      if (params?.q) sp.set("q", params.q);
      if (params?.project_id) sp.set("project_id", params.project_id);
      if (params?.archived !== undefined) sp.set("archived", String(params.archived));
      if (params?.pinned !== undefined) sp.set("pinned", String(params.pinned));
      const qs = sp.toString();
      const list = await api.get<Conversation[]>(`/conversations${qs ? `?${qs}` : ""}`);
      set({ conversations: Array.isArray(list) ? list : [], conversationsLoading: false });
    } catch {
      set({ conversationsLoading: false });
    }
  },

  loadConversation: async (id) => {
    if (get().isStreaming) {
      await get().stopGenerating();
    }
    set({ conversationLoading: true, error: null });
    try {
      const data = await api.get<ConversationDetailResponse>(`/conversations/${id}`);
      const messages = Array.isArray(data.messages) ? data.messages : [];
      const activePathIds =
        Array.isArray(data.active_path_ids) && data.active_path_ids.length
          ? data.active_path_ids
          : computePathToLeaf(messages, data.conversation?.active_leaf_id);
      const branches =
        data.branches && Object.keys(data.branches).length ? data.branches : buildBranchesMap(messages);
      set({
        activeConversation: data.conversation,
        messages,
        activePathIds,
        branches,
        contextTokensUsed: data.conversation?.context_tokens_used ?? 0,
        contextWindowLimit: data.conversation?.context_window_limit ?? 128000,
        isTemporaryMode: Boolean(data.conversation?.is_temporary),
        conversationLoading: false,
        quotedText: null
      });
      useAppStore.getState().setActiveConversationId(id);
      if (data.conversation?.model_id) {
        useAppStore.getState().setSelectedModelId(data.conversation.model_id);
      }
      if (data.conversation?.mode) {
        useAppStore.getState().setActiveMode(data.conversation.mode as ChatMode);
      }
      if (data.conversation?.thinking_effort) {
        useAppStore.getState().setThinkingEffort(data.conversation.thinking_effort as ThinkingEffort);
      }
    } catch (err) {
      set({
        conversationLoading: false,
        error: err instanceof Error ? err.message : "Failed to load conversation"
      });
    }
  },

  createConversation: async (opts) => {
    const app = useAppStore.getState();
    const conv = await api.post<Conversation>("/conversations", {
      title: opts?.title ?? "New chat",
      project_id: opts?.project_id ?? app.activeProjectId ?? undefined,
      assistant_id: opts?.assistant_id ?? app.activeAssistantId ?? undefined,
      model_id: opts?.model_id ?? app.selectedModelId,
      mode: opts?.mode ?? app.activeMode,
      thinking_effort: opts?.thinking_effort ?? app.thinkingEffort,
      is_temporary: opts?.is_temporary ?? get().isTemporaryMode
    });
    if (!conv.is_temporary) {
      set((state) => ({
        conversations: [conv, ...state.conversations.filter((c) => c.id !== conv.id)]
      }));
    }
    set({
      activeConversation: conv,
      messages: [],
      activePathIds: [],
      branches: {},
      contextTokensUsed: conv.context_tokens_used ?? 0,
      contextWindowLimit: conv.context_window_limit ?? 128000,
      quotedText: null,
      error: null
    });
    app.setActiveConversationId(conv.id);
    return conv;
  },

  updateConversation: async (id, patch) => {
    try {
      const updated = await api.patch<Conversation>(`/conversations/${id}`, patch);
      set((state) => ({
        conversations: state.conversations.map((c) => (c.id === id ? updated : c)),
        activeConversation: state.activeConversation?.id === id ? updated : state.activeConversation
      }));
      return updated;
    } catch (err) {
      useAppStore.getState().pushToast("Update failed", err instanceof Error ? err.message : "Could not update chat.", "error");
      return null;
    }
  },

  deleteConversation: async (id) => {
    try {
      await api.delete(`/conversations/${id}`);
      const wasActive = get().activeConversation?.id === id;
      set((state) => ({
        conversations: state.conversations.filter((c) => c.id !== id),
        ...(wasActive
          ? {
              activeConversation: null,
              messages: [],
              activePathIds: [],
              branches: {},
              contextTokensUsed: 0,
              quotedText: null
            }
          : {})
      }));
      if (wasActive) {
        useAppStore.getState().setActiveConversationId(null);
      }
    } catch (err) {
      useAppStore.getState().pushToast("Delete failed", err instanceof Error ? err.message : "Could not delete chat.", "error");
    }
  },

  wipeAllConversations: async () => {
    await api.delete("/conversations/wipe-all", { confirm: true });
    set({
      conversations: [],
      activeConversation: null,
      messages: [],
      activePathIds: [],
      branches: {},
      contextTokensUsed: 0,
      quotedText: null
    });
    useAppStore.getState().setActiveConversationId(null);
    useAppStore.getState().pushToast("History cleared", "All conversations have been deleted.", "success");
  },

  openTemporaryChat: () => {
    set({
      activeConversation: null,
      messages: [],
      activePathIds: [],
      branches: {},
      contextTokensUsed: 0,
      quotedText: null,
      isTemporaryMode: true,
      error: null
    });
    useAppStore.getState().setActiveConversationId(null);
    useAppStore.getState().setActiveNav("chat");
  },

  resetDraftChat: () => {
    set({
      activeConversation: null,
      messages: [],
      activePathIds: [],
      branches: {},
      contextTokensUsed: 0,
      quotedText: null,
      isTemporaryMode: false,
      error: null
    });
    useAppStore.getState().setActiveConversationId(null);
    useAppStore.getState().setActiveAssistantId(null);
    useAppStore.getState().setActiveNav("chat");
  },

  switchBranch: async (msgId) => {
    const { messages, activeConversation } = get();
    const leafId = findLatestDescendant(messages, msgId);
    const nextPath = computePathToLeaf(messages, leafId);
    set({ activePathIds: nextPath });
    if (activeConversation) {
      try {
        await api.patch(`/conversations/${activeConversation.id}`, { active_leaf_id: leafId });
        set((state) => ({
          activeConversation: state.activeConversation
            ? { ...state.activeConversation, active_leaf_id: leafId }
            : null
        }));
      } catch {
        // Keep optimistic branch selection
      }
    }
  },

  sendMessage: async (opts) => {
    const content = opts.content.trim();
    if (!content && (!opts.attachmentIds || opts.attachmentIds.length === 0)) return;
    if (get().isStreaming) {
      await get().stopGenerating();
    }

    const app = useAppStore.getState();
    let conversation = get().activeConversation;
    if (!conversation) {
      try {
        conversation = await get().createConversation({
          title: content.slice(0, 60) || "New chat",
          model_id: opts.modelId ?? app.selectedModelId,
          mode: opts.mode ?? app.activeMode,
          thinking_effort: opts.thinkingEffort ?? app.thinkingEffort,
          is_temporary: get().isTemporaryMode
        });
      } catch (err) {
        set({ error: err instanceof Error ? err.message : "Could not create conversation" });
        return;
      }
    }

    const currentPath = get().activePathIds;
    const parentId =
      opts.parentId !== undefined
        ? opts.parentId
        : opts.regenerateFromMessageId
          ? get().messages.find((m) => m.id === opts.regenerateFromMessageId)?.parent_id ?? null
          : currentPath.length
            ? currentPath[currentPath.length - 1]
            : null;

    const now = new Date().toISOString();
    const tempUserId = `temp-user-${Date.now()}`;
    const tempAssistantId = `temp-asst-${Date.now() + 1}`;
    const localStreamId = `stream-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    const isRegen = Boolean(opts.regenerateFromMessageId);
    const optimisticUser: Message | null = isRegen
      ? null
      : {
          id: tempUserId,
          conversation_id: conversation.id,
          parent_id: parentId,
          role: "user",
          content,
          quoted_text: opts.quotedText ?? get().quotedText ?? null,
          attachments: opts.attachments ?? [],
          citations: [],
          tool_calls: [],
          follow_ups: [],
          created_at: now
        };

    const optimisticAssistant: Message = {
      id: tempAssistantId,
      conversation_id: conversation.id,
      parent_id: optimisticUser ? tempUserId : parentId,
      role: "assistant",
      content: "",
      thought_process: "",
      model_id: opts.modelId ?? app.selectedModelId,
      attachments: [],
      citations: [],
      tool_calls: [],
      follow_ups: [],
      created_at: new Date(Date.now() + 1).toISOString()
    };

    const basePath = parentId ? computePathToLeaf(get().messages, parentId) : [];
    const nextMessages = [
      ...get().messages,
      ...(optimisticUser ? [optimisticUser] : []),
      optimisticAssistant
    ];
    const nextPath = [
      ...basePath,
      ...(optimisticUser ? [tempUserId] : []),
      tempAssistantId
    ];

    set({
      messages: nextMessages,
      activePathIds: nextPath,
      branches: buildBranchesMap(nextMessages),
      isStreaming: true,
      streamingAssistantId: tempAssistantId,
      streamId: localStreamId,
      quotedText: null,
      error: null
    });

    activeAbortController = new AbortController();
    let liveUserId = tempUserId;
    let liveAssistantId = tempAssistantId;
    let liveStreamId = localStreamId;

    const payload: Record<string, unknown> = {
      conversation_id: conversation.id,
      content,
      parent_id: parentId,
      model_id: opts.modelId ?? app.selectedModelId,
      mode: opts.mode ?? app.activeMode,
      thinking_effort: opts.thinkingEffort ?? app.thinkingEffort,
      quoted_text: opts.quotedText ?? optimisticUser?.quoted_text ?? undefined,
      attachment_ids: opts.attachmentIds ?? [],
      web_search: opts.webSearch ?? get().webSearch,
      use_rag: opts.useRag ?? get().useRag,
      use_mcp: opts.useMcp ?? get().useMcp,
      use_memory: opts.useMemory ?? get().useMemory,
      stream_id: localStreamId
    };
    if (opts.regenerateFromMessageId) {
      payload.regenerate_from_message_id = opts.regenerateFromMessageId;
    }
    if (opts.instructionOverride) {
      payload.instruction_override = opts.instructionOverride;
    }

    try {
      await streamSSE("/chat/stream", {
        method: "POST",
        body: payload,
        signal: activeAbortController.signal,
        onEvent: (event, data) => {
          if (event === "meta") {
            if (data.stream_id) liveStreamId = data.stream_id;
            const realUser = data.user_message as Message | undefined;
            const realAssistantId = data.assistant_message_id as string | undefined;

            set((state) => {
              let msgs = [...state.messages];
              let path = [...state.activePathIds];
              if (realUser?.id && !isRegen) {
                msgs = msgs.map((m) => (m.id === liveUserId ? realUser : m));
                msgs = msgs.map((m) => (m.parent_id === liveUserId ? { ...m, parent_id: realUser.id } : m));
                path = path.map((id) => (id === liveUserId ? realUser.id : id));
                liveUserId = realUser.id;
              }
              if (realAssistantId) {
                msgs = msgs.map((m) =>
                  m.id === liveAssistantId
                    ? { ...m, id: realAssistantId, model_id: data.model_id ?? m.model_id }
                    : m
                );
                path = path.map((id) => (id === liveAssistantId ? realAssistantId : id));
                liveAssistantId = realAssistantId;
              }
              return {
                messages: msgs,
                activePathIds: path,
                branches: buildBranchesMap(msgs),
                streamingAssistantId: liveAssistantId,
                streamId: liveStreamId,
                contextTokensUsed: data.context_tokens_used ?? state.contextTokensUsed,
                contextWindowLimit: data.context_window_limit ?? state.contextWindowLimit
              };
            });
          } else if (event === "thought") {
            const delta = String(data.delta ?? "");
            if (!delta) return;
            set((state) => ({
              messages: state.messages.map((m) =>
                m.id === liveAssistantId
                  ? { ...m, thought_process: (m.thought_process ?? "") + delta }
                  : m
              )
            }));
          } else if (event === "token") {
            const delta = String(data.delta ?? "");
            if (!delta) return;
            set((state) => ({
              messages: state.messages.map((m) =>
                m.id === liveAssistantId ? { ...m, content: m.content + delta } : m
              )
            }));
          } else if (event === "citation") {
            const cit = data as Citation;
            set((state) => ({
              messages: state.messages.map((m) => {
                if (m.id !== liveAssistantId) return m;
                const exists = m.citations.some((c) => String(c.id) === String(cit.id));
                return {
                  ...m,
                  citations: exists ? m.citations.map((c) => (String(c.id) === String(cit.id) ? cit : c)) : [...m.citations, cit]
                };
              })
            }));
          } else if (event === "tool_call") {
            const tc = data as ToolCall;
            set((state) => ({
              messages: state.messages.map((m) => {
                if (m.id !== liveAssistantId) return m;
                const exists = m.tool_calls.some((t) => t.id === tc.id);
                return {
                  ...m,
                  tool_calls: exists
                    ? m.tool_calls.map((t) => (t.id === tc.id ? { ...t, ...tc } : t))
                    : [...m.tool_calls, tc]
                };
              })
            }));
          } else if (event === "artifact") {
            const artifact = (data.artifact ?? data) as Artifact;
            if (artifact?.id) {
              set((state) => ({
                pendingArtifacts: [artifact, ...state.pendingArtifacts.filter((a) => a.id !== artifact.id)]
              }));
              useAppStore.getState().openCanvas(artifact);
            }
          } else if (event === "follow_ups") {
            const suggestions = Array.isArray(data.suggestions) ? (data.suggestions as string[]) : [];
            set((state) => ({
              messages: state.messages.map((m) =>
                m.id === liveAssistantId ? { ...m, follow_ups: suggestions } : m
              )
            }));
          } else if (event === "done") {
            const finalMsg = data.message as Message | undefined;
            const finalConv = data.conversation as Conversation | undefined;
            set((state) => {
              let msgs = state.messages;
              let path = state.activePathIds;
              if (finalMsg?.id) {
                const exists = msgs.some((m) => m.id === finalMsg.id || m.id === liveAssistantId);
                if (exists) {
                  msgs = msgs.map((m) =>
                    m.id === liveAssistantId || m.id === finalMsg.id ? { ...m, ...finalMsg } : m
                  );
                } else {
                  msgs = [...msgs, finalMsg];
                }
                path = path.map((id) => (id === liveAssistantId ? finalMsg.id : id));
                liveAssistantId = finalMsg.id;
              }
              const nextConvs = finalConv && !finalConv.is_temporary
                ? [finalConv, ...state.conversations.filter((c) => c.id !== finalConv.id)]
                : state.conversations;
              return {
                messages: msgs,
                activePathIds: path,
                branches: buildBranchesMap(msgs),
                activeConversation: finalConv ?? state.activeConversation,
                conversations: nextConvs,
                contextTokensUsed: data.context_tokens_used ?? finalConv?.context_tokens_used ?? state.contextTokensUsed,
                contextWindowLimit: data.context_window_limit ?? finalConv?.context_window_limit ?? state.contextWindowLimit,
                isStreaming: false,
                streamingAssistantId: null,
                streamId: null
              };
            });
          } else if (event === "error") {
            const errMsg = String(data.message ?? "Streaming failed");
            set({ error: errMsg, isStreaming: false, streamingAssistantId: null, streamId: null });
            useAppStore.getState().pushToast("Response error", errMsg, "error");
          }
        }
      });
    } catch (err) {
      if ((err as Error)?.name === "AbortError") {
        // User stopped generation
      } else {
        const msg = err instanceof Error ? err.message : "Failed to stream response";
        set({ error: msg });
        useAppStore.getState().pushToast("Chat error", msg, "error");
      }
    } finally {
      activeAbortController = null;
      set({ isStreaming: false, streamingAssistantId: null, streamId: null });
    }
  },

  stopGenerating: async () => {
    const sid = get().streamId;
    if (activeAbortController) {
      activeAbortController.abort();
      activeAbortController = null;
    }
    set({ isStreaming: false, streamingAssistantId: null, streamId: null });
    if (sid) {
      try {
        await api.post(`/chat/stop/${sid}`);
      } catch {
        // Ignore stop errors if stream already closed
      }
    }
  },

  editAndFork: async (msgId, newContent) => {
    const msg = get().messages.find((m) => m.id === msgId);
    if (!msg) return;
    await get().sendMessage({
      content: newContent,
      parentId: msg.parent_id ?? null,
      attachments: msg.attachments,
      attachmentIds: msg.attachments.map((a) => a.file_id || a.id || "").filter(Boolean)
    });
  },

  regenerate: async (assistantMsgId, modelId, instruction) => {
    const msgs = get().messages;
    const asst = msgs.find((m) => m.id === assistantMsgId);
    if (!asst) return;
    const parentUser = asst.parent_id ? msgs.find((m) => m.id === asst.parent_id) : undefined;
    const content = parentUser?.content ?? "";
    await get().sendMessage({
      content,
      parentId: asst.parent_id ?? null,
      modelId: modelId ?? asst.model_id ?? useAppStore.getState().selectedModelId,
      regenerateFromMessageId: assistantMsgId,
      instructionOverride: instruction
    });
  },

  submitFeedback: async (msgId, feedback, note) => {
    const conv = get().activeConversation;
    if (!conv) return;
    set((state) => ({
      messages: state.messages.map((m) =>
        m.id === msgId ? { ...m, feedback, feedback_note: note ?? m.feedback_note } : m
      )
    }));
    try {
      await api.post(`/conversations/${conv.id}/messages/${msgId}/feedback`, { feedback, note });
    } catch {
      // Keep optimistic state minimal
    }
  },

  compactConversation: async () => {
    const conv = get().activeConversation;
    if (!conv) return;
    try {
      const res = await api.post<{ summary: string; context_tokens_used: number }>(`/chat/compact/${conv.id}`);
      set((state) => ({
        contextTokensUsed: res.context_tokens_used,
        activeConversation: state.activeConversation
          ? { ...state.activeConversation, summary: res.summary, context_tokens_used: res.context_tokens_used }
          : null
      }));
      useAppStore.getState().pushToast("Context compacted", `Now using ~${res.context_tokens_used.toLocaleString()} tokens.`, "success");
    } catch (err) {
      useAppStore.getState().pushToast("Compact failed", err instanceof Error ? err.message : "Could not compact chat.", "error");
    }
  },

  enhancePrompt: async (prompt) => {
    if (!prompt.trim()) return null;
    try {
      return await api.post<{ enhanced_prompt: string; chips: string[] }>("/chat/enhance-prompt", {
        prompt,
        model_id: useAppStore.getState().selectedModelId
      });
    } catch (err) {
      useAppStore.getState().pushToast("Enhancer failed", err instanceof Error ? err.message : "Could not enhance prompt.", "error");
      return null;
    }
  }
}));
