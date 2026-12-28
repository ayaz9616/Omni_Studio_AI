import { create } from "zustand";
import { api, streamSSE } from "../api/client";
import type {
  ActiveNav,
  ApprovalRequest,
  Artifact,
  BackgroundJob,
  ChatMode,
  FileRecord,
  ModelInfo,
  ModelsResponse,
  ProviderSummary,
  ThemeMode,
  ThinkingEffort,
  ToastItem,
  VoiceMode
} from "../types";

const THEME_KEY = "omnistudio_theme";
const MODEL_KEY = "omnistudio_selected_model";
const EFFORT_KEY = "omnistudio_thinking_effort";

function getInitialTheme(): ThemeMode {
  try {
    const stored = localStorage.getItem(THEME_KEY);
    if (stored === "light" || stored === "dark") return stored;
  } catch {
    // ignore
  }
  return "dark";
}

function applyThemeToDom(theme: ThemeMode) {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (theme === "dark") {
    root.classList.add("dark");
  } else {
    root.classList.remove("dark");
  }
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", theme === "dark" ? "#09090b" : "#f7f7fb");
}

const initialTheme = getInitialTheme();
applyThemeToDom(initialTheme);

let jobsStreamAbort: AbortController | null = null;

interface AppState {
  theme: ThemeMode;
  toggleTheme: () => void;
  setTheme: (theme: ThemeMode) => void;

  activeNav: ActiveNav;
  setActiveNav: (nav: ActiveNav) => void;

  sidebarOpen: boolean;
  setSidebarOpen: (open: boolean) => void;
  jobsDrawerOpen: boolean;
  setJobsDrawerOpen: (open: boolean) => void;

  models: ModelInfo[];
  providers: ProviderSummary[];
  modelsSyncedAt: string | null;
  modelsLoading: boolean;
  selectedModelId: string;
  setSelectedModelId: (id: string) => void;
  loadModels: () => Promise<void>;
  syncModels: () => Promise<void>;

  activeMode: ChatMode;
  setActiveMode: (mode: ChatMode) => void;

  thinkingEffort: ThinkingEffort;
  setThinkingEffort: (e: ThinkingEffort) => void;

  approvals: ApprovalRequest[];
  jobs: BackgroundJob[];
  loadApprovals: () => Promise<void>;
  loadJobs: () => Promise<void>;
  decideApproval: (id: string, status: "approved" | "rejected", note?: string) => Promise<void>;
  cancelJob: (id: string) => Promise<void>;
  subscribeJobsStream: () => void;
  unsubscribeJobsStream: () => void;

  activeCanvasArtifact: Artifact | null;
  activeViewerFile: FileRecord | null;
  activeViewerPage: number | null;
  activeViewerHighlight: string | null;
  openCanvas: (artifact: Artifact) => void;
  setActiveCanvasArtifact: (artifact: Artifact | null) => void;
  openFileViewer: (file: FileRecord, page?: number | null, highlight?: string | null) => void;
  closeSidePane: () => void;

  voiceModalOpen: boolean;
  setVoiceModalOpen: (open: boolean) => void;
  voiceMode: VoiceMode;
  setVoiceMode: (m: VoiceMode) => void;

  toasts: ToastItem[];
  pushToast: (title: string, description?: string, variant?: ToastItem["variant"]) => void;
  dismissToast: (id: string) => void;

  activeConversationId: string | null;
  setActiveConversationId: (id: string | null) => void;
  activeProjectId: string | null;
  setActiveProjectId: (id: string | null) => void;
  activeAssistantId: string | null;
  setActiveAssistantId: (id: string | null) => void;

  chatPrefill: string | null;
  setChatPrefill: (text: string | null) => void;
}

export const useAppStore = create<AppState>((set, get) => ({
  theme: initialTheme,
  toggleTheme: () => {
    const next: ThemeMode = get().theme === "dark" ? "light" : "dark";
    try {
      localStorage.setItem(THEME_KEY, next);
    } catch {
      // ignore
    }
    applyThemeToDom(next);
    set({ theme: next });
  },
  setTheme: (theme) => {
    try {
      localStorage.setItem(THEME_KEY, theme);
    } catch {
      // ignore
    }
    applyThemeToDom(theme);
    set({ theme });
  },

  activeNav: "chat",
  setActiveNav: (activeNav) => set({ activeNav }),

  sidebarOpen: typeof window !== "undefined" ? window.innerWidth >= 1024 : true,
  setSidebarOpen: (sidebarOpen) => set({ sidebarOpen }),
  jobsDrawerOpen: false,
  setJobsDrawerOpen: (jobsDrawerOpen) => set({ jobsDrawerOpen }),

  models: [],
  providers: [],
  modelsSyncedAt: null,
  modelsLoading: false,
  selectedModelId: (() => {
    try {
      return localStorage.getItem(MODEL_KEY) || "auto";
    } catch {
      return "auto";
    }
  })(),
  setSelectedModelId: (id) => {
    try {
      localStorage.setItem(MODEL_KEY, id);
    } catch {
      // ignore
    }
    set({ selectedModelId: id });
  },

  loadModels: async () => {
    set({ modelsLoading: true });
    try {
      const data = await api.get<ModelsResponse>("/models");
      const models = Array.isArray(data.models) ? data.models : [];
      const current = get().selectedModelId;
      const hasCurrent = current === "auto" || models.some((m) => m.id === current);
      const nextSelected = hasCurrent ? current : models[0]?.id ?? "auto";
      set({
        models,
        providers: Array.isArray(data.providers) ? data.providers : [],
        modelsSyncedAt: data.synced_at ?? null,
        selectedModelId: nextSelected,
        modelsLoading: false
      });
    } catch {
      set({ modelsLoading: false });
    }
  },

  syncModels: async () => {
    set({ modelsLoading: true });
    try {
      const data = await api.post<ModelsResponse>("/models/sync");
      const models = Array.isArray(data.models) ? data.models : [];
      set({
        models,
        providers: Array.isArray(data.providers) ? data.providers : [],
        modelsSyncedAt: data.synced_at ?? new Date().toISOString(),
        modelsLoading: false
      });
      get().pushToast("Models synced", `Discovered ${models.length} models across providers.`, "success");
    } catch (err) {
      set({ modelsLoading: false });
      get().pushToast("Sync failed", err instanceof Error ? err.message : "Could not sync models.", "error");
    }
  },

  activeMode: "chat",
  setActiveMode: (activeMode) => set({ activeMode }),

  thinkingEffort: (() => {
    try {
      const v = localStorage.getItem(EFFORT_KEY);
      if (v === "low" || v === "medium" || v === "high" || v === "max") return v;
    } catch {
      // ignore
    }
    return "medium";
  })(),
  setThinkingEffort: (e) => {
    try {
      localStorage.setItem(EFFORT_KEY, e);
    } catch {
      // ignore
    }
    set({ thinkingEffort: e });
  },

  approvals: [],
  jobs: [],
  loadApprovals: async () => {
    try {
      const list = await api.get<ApprovalRequest[]>("/approvals?status=pending");
      set({ approvals: Array.isArray(list) ? list : [] });
    } catch {
      // ignore
    }
  },
  loadJobs: async () => {
    try {
      const list = await api.get<BackgroundJob[]>("/jobs");
      set({ jobs: Array.isArray(list) ? list : [] });
    } catch {
      // ignore
    }
  },
  decideApproval: async (id, status, note) => {
    try {
      await api.post(`/approvals/${id}/decision`, { status, note });
      set((state) => ({
        approvals: state.approvals.filter((a) => a.id !== id)
      }));
      get().pushToast(
        status === "approved" ? "Action approved" : "Action rejected",
        note || undefined,
        status === "approved" ? "success" : "info"
      );
    } catch (err) {
      get().pushToast("Approval error", err instanceof Error ? err.message : "Failed to submit decision.", "error");
    }
  },
  cancelJob: async (id) => {
    try {
      await api.post(`/jobs/${id}/cancel`);
      await get().loadJobs();
      get().pushToast("Job cancelled", undefined, "info");
    } catch (err) {
      get().pushToast("Cancel failed", err instanceof Error ? err.message : "Could not cancel job.", "error");
    }
  },
  subscribeJobsStream: () => {
    if (jobsStreamAbort) return;
    jobsStreamAbort = new AbortController();
    const signal = jobsStreamAbort.signal;
    void streamSSE("/jobs/stream", {
      method: "GET",
      signal,
      onEvent: (event, data) => {
        if (event === "job" || event === "job_update" || data?.id) {
          const job = (data?.job ?? data) as BackgroundJob;
          if (!job?.id) return;
          set((state) => {
            const exists = state.jobs.some((j) => j.id === job.id);
            const next = exists ? state.jobs.map((j) => (j.id === job.id ? job : j)) : [job, ...state.jobs];
            return { jobs: next };
          });
        } else if (event === "approval" || data?.action_type) {
          void get().loadApprovals();
        }
      }
    }).catch(() => {
      // Silently stop when closed/aborted
    }).finally(() => {
      if (jobsStreamAbort?.signal === signal) {
        jobsStreamAbort = null;
      }
    });
  },
  unsubscribeJobsStream: () => {
    if (jobsStreamAbort) {
      jobsStreamAbort.abort();
      jobsStreamAbort = null;
    }
  },

  activeCanvasArtifact: null,
  activeViewerFile: null,
  activeViewerPage: null,
  activeViewerHighlight: null,
  openCanvas: (artifact) =>
    set({
      activeCanvasArtifact: artifact,
      activeViewerFile: null,
      activeViewerPage: null,
      activeViewerHighlight: null
    }),
  setActiveCanvasArtifact: (artifact) => set({ activeCanvasArtifact: artifact }),
  openFileViewer: (file, page = null, highlight = null) =>
    set({
      activeViewerFile: file,
      activeViewerPage: page,
      activeViewerHighlight: highlight,
      activeCanvasArtifact: null
    }),
  closeSidePane: () =>
    set({
      activeCanvasArtifact: null,
      activeViewerFile: null,
      activeViewerPage: null,
      activeViewerHighlight: null
    }),

  voiceModalOpen: false,
  setVoiceModalOpen: (voiceModalOpen) => set({ voiceModalOpen }),
  voiceMode: "duplex",
  setVoiceMode: (voiceMode) => set({ voiceMode }),

  toasts: [],
  pushToast: (title, description, variant = "info") => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    set((state) => ({
      toasts: [...state.toasts.slice(-4), { id, title, description, variant }]
    }));
    setTimeout(() => {
      get().dismissToast(id);
    }, 4500);
  },
  dismissToast: (id) =>
    set((state) => ({
      toasts: state.toasts.filter((t) => t.id !== id)
    })),

  activeConversationId: null,
  setActiveConversationId: (activeConversationId) => set({ activeConversationId }),
  activeProjectId: null,
  setActiveProjectId: (activeProjectId) => set({ activeProjectId }),
  activeAssistantId: null,
  setActiveAssistantId: (activeAssistantId) => set({ activeAssistantId }),

  chatPrefill: null,
  setChatPrefill: (chatPrefill) => set({ chatPrefill })
}));
