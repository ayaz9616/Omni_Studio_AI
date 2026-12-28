import React, { Suspense, lazy, useEffect, useState } from "react";
import { Loader2, Sparkles } from "lucide-react";
import { AppShell } from "./components/layout/AppShell";
import { VoiceLiveModal } from "./components/voice/VoiceLiveModal";
import { AuthPage } from "./pages/AuthPage";
import { ChatPage } from "./pages/ChatPage";
import { SharePage } from "./pages/SharePage";
import { useAppStore } from "./store/appStore";
import { useAuthStore } from "./store/authStore";
import { useChatStore } from "./store/chatStore";

// Code-split heavier workspace & studio pages for snappy initial load
const ProjectsPage = lazy(() =>
  import("./pages/ProjectsPage").then((m) => ({ default: m.ProjectsPage }))
);
const AssistantsPage = lazy(() =>
  import("./pages/AssistantsPage").then((m) => ({ default: m.AssistantsPage }))
);
const SwarmPage = lazy(() =>
  import("./pages/studio/SwarmPage").then((m) => ({ default: m.SwarmPage }))
);
const ResearchPage = lazy(() =>
  import("./pages/studio/ResearchPage").then((m) => ({ default: m.ResearchPage }))
);
const MediaStudioPage = lazy(() =>
  import("./pages/studio/MediaStudioPage").then((m) => ({ default: m.MediaStudioPage }))
);
const McpConnectorsPage = lazy(() =>
  import("./pages/studio/McpConnectorsPage").then((m) => ({ default: m.McpConnectorsPage }))
);
const SandboxPage = lazy(() =>
  import("./pages/studio/SandboxPage").then((m) => ({ default: m.SandboxPage }))
);
const SchedulerPage = lazy(() =>
  import("./pages/studio/SchedulerPage").then((m) => ({ default: m.SchedulerPage }))
);
const MemorySettingsPage = lazy(() =>
  import("./pages/studio/MemorySettingsPage").then((m) => ({ default: m.MemorySettingsPage }))
);

function PageFallback() {
  return (
    <div className="flex h-full min-h-[300px] items-center justify-center text-[var(--text-muted)]">
      <Loader2 className="h-5 w-5 animate-spin mr-2 text-indigo-400" />
      <span className="text-sm">Loading module…</span>
    </div>
  );
}

export default function App() {
  const [pathname, setPathname] = useState(() =>
    typeof window !== "undefined" ? window.location.pathname : "/"
  );
  const shareMatch = pathname.match(/^\/share\/([^/?#]+)/);

  const user = useAuthStore((s) => s.user);
  const isLoading = useAuthStore((s) => s.isLoading);
  const refreshMe = useAuthStore((s) => s.refreshMe);

  const theme = useAppStore((s) => s.theme);
  const activeNav = useAppStore((s) => s.activeNav);
  const loadModels = useAppStore((s) => s.loadModels);
  const setVoiceMode = useAppStore((s) => s.setVoiceMode);
  const setVoiceModalOpen = useAppStore((s) => s.setVoiceModalOpen);
  const loadConversations = useChatStore((s) => s.loadConversations);

  useEffect(() => {
    const onPop = () => setPathname(window.location.pathname);
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  useEffect(() => {
    const root = document.documentElement;
    if (theme === "dark") {
      root.classList.add("dark");
    } else {
      root.classList.remove("dark");
    }
    root.style.colorScheme = theme;
  }, [theme]);

  useEffect(() => {
    if (shareMatch) return;
    void refreshMe();
  }, [refreshMe, Boolean(shareMatch)]);

  useEffect(() => {
    if (!user || shareMatch) return;
    void loadModels();
    void loadConversations();
  }, [user, Boolean(shareMatch), loadModels, loadConversations]);

  // Listen for desktop tray "Start Voice" trigger when running inside Electron
  useEffect(() => {
    const desktop = (window as unknown as {
      omnistudioDesktop?: { onStartVoice?: (cb: () => void) => () => void };
    }).omnistudioDesktop;
    if (!desktop?.onStartVoice) return;
    return desktop.onStartVoice(() => {
      setVoiceMode("duplex");
      setVoiceModalOpen(true);
    });
  }, [setVoiceMode, setVoiceModalOpen]);

  // Public unauthenticated share route
  if (shareMatch) {
    return <SharePage token={decodeURIComponent(shareMatch[1])} />;
  }

  if (isLoading) {
    return (
      <div className="min-h-screen bg-[var(--bg-base)] text-[var(--text-primary)] flex flex-col items-center justify-center gap-3">
        <div className="w-12 h-12 rounded-2xl omni-gradient-bg flex items-center justify-center shadow-lg shadow-indigo-500/25">
          <Sparkles className="w-6 h-6 text-white animate-pulse" />
        </div>
        <div className="flex items-center gap-2 text-sm text-[var(--text-muted)]">
          <Loader2 className="w-4 h-4 animate-spin text-indigo-400" />
          <span>Starting OmniStudio AI…</span>
        </div>
      </div>
    );
  }

  if (!user) {
    return <AuthPage />;
  }

  let page: React.ReactNode;
  switch (activeNav) {
    case "swarm":
      page = <SwarmPage />;
      break;
    case "research":
      page = <ResearchPage />;
      break;
    case "media":
      page = <MediaStudioPage />;
      break;
    case "projects":
      page = <ProjectsPage />;
      break;
    case "assistants":
      page = <AssistantsPage />;
      break;
    case "mcp":
      page = <McpConnectorsPage />;
      break;
    case "sandbox":
      page = <SandboxPage />;
      break;
    case "scheduler":
      page = <SchedulerPage />;
      break;
    case "memory":
      page = <MemorySettingsPage initialTab="memory" />;
      break;
    case "settings":
      page = <MemorySettingsPage initialTab="instructions" />;
      break;
    case "chat":
    default:
      page = <ChatPage />;
      break;
  }

  return (
    <>
      <AppShell>
        <Suspense fallback={<PageFallback />}>{page}</Suspense>
      </AppShell>
      <VoiceLiveModal />
    </>
  );
}
