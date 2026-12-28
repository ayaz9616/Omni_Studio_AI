import React, { useCallback, useEffect, useRef, useState } from "react";
import { useAppStore } from "../../store/appStore";
import { CanvasPane } from "../canvas/CanvasPane";
import { ToastContainer } from "../common/ToastContainer";
import { InlineFileViewer } from "../viewers/InlineFileViewer";
import { ApprovalBanner } from "./ApprovalBanner";
import { JobsDrawer } from "./JobsDrawer";
import { Sidebar } from "./Sidebar";
import { TopBar } from "./TopBar";

interface AppShellProps {
  children: React.ReactNode;
}

export const AppShell: React.FC<AppShellProps> = ({ children }) => {
  const activeCanvasArtifact = useAppStore((s) => s.activeCanvasArtifact);
  const activeViewerFile = useAppStore((s) => s.activeViewerFile);
  const loadApprovals = useAppStore((s) => s.loadApprovals);
  const loadJobs = useAppStore((s) => s.loadJobs);
  const subscribeJobsStream = useAppStore((s) => s.subscribeJobsStream);
  const unsubscribeJobsStream = useAppStore((s) => s.unsubscribeJobsStream);

  const hasSidePane = Boolean(activeCanvasArtifact || activeViewerFile);
  const [paneWidthPct, setPaneWidthPct] = useState(46);
  const [isDesktop, setIsDesktop] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth >= 1024 : true
  );
  const draggingRef = useRef(false);
  const mainRowRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onResize = () => setIsDesktop(window.innerWidth >= 1024);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useEffect(() => {
    void loadApprovals();
    void loadJobs();
    subscribeJobsStream();
    const interval = setInterval(() => {
      void loadApprovals();
    }, 15_000);
    return () => {
      clearInterval(interval);
      unsubscribeJobsStream();
    };
  }, [loadApprovals, loadJobs, subscribeJobsStream, unsubscribeJobsStream]);

  const startResize = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    draggingRef.current = true;
    const onMove = (ev: MouseEvent) => {
      if (!draggingRef.current || !mainRowRef.current) return;
      const rect = mainRowRef.current.getBoundingClientRect();
      const rightWidth = rect.right - ev.clientX;
      const pct = (rightWidth / rect.width) * 100;
      setPaneWidthPct(Math.max(28, Math.min(72, pct)));
    };
    const onUp = () => {
      draggingRef.current = false;
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  }, []);

  return (
    <div className="h-screen w-screen overflow-hidden flex bg-[var(--bg-base)] text-[var(--text-primary)]">
      <Sidebar />

      <div className="flex-1 flex flex-col min-w-0 h-full overflow-hidden">
        <TopBar />
        <ApprovalBanner />

        <div ref={mainRowRef} className="flex-1 flex min-h-0 overflow-hidden relative">
          <main className="flex-1 min-w-0 h-full overflow-hidden flex flex-col">{children}</main>

          {hasSidePane && (
            <>
              <div
                onMouseDown={startResize}
                className="hidden lg:flex w-1.5 cursor-col-resize items-center justify-center bg-transparent hover:bg-indigo-500/25 transition-colors shrink-0 group"
                title="Drag to resize"
              >
                <div className="w-px h-10 bg-[var(--border-default)] group-hover:bg-indigo-400" />
              </div>

              <div
                className="fixed inset-0 z-30 lg:static lg:z-auto h-full border-l border-[var(--border-subtle)] bg-[var(--bg-surface)] flex flex-col min-w-0 shrink-0"
                style={isDesktop ? { width: `${paneWidthPct}%` } : undefined}
              >
                {activeCanvasArtifact && <CanvasPane artifact={activeCanvasArtifact} />}
                {!activeCanvasArtifact && activeViewerFile && <InlineFileViewer file={activeViewerFile} />}
              </div>
            </>
          )}
        </div>
      </div>

      <JobsDrawer />
      <ToastContainer />
    </div>
  );
};
