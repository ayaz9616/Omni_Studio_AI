import React from "react";
import { Activity, Ban, CheckCircle2, Clock, Loader2, RefreshCw, X, XCircle } from "lucide-react";
import { useAppStore } from "../../store/appStore";

export const JobsDrawer: React.FC = () => {
  const open = useAppStore((s) => s.jobsDrawerOpen);
  const setOpen = useAppStore((s) => s.setJobsDrawerOpen);
  const jobs = useAppStore((s) => s.jobs);
  const loadJobs = useAppStore((s) => s.loadJobs);
  const cancelJob = useAppStore((s) => s.cancelJob);

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex justify-end animate-fade-in">
      <div className="absolute inset-0 bg-black/50 backdrop-blur-[2px]" onClick={() => setOpen(false)} />
      <aside className="relative z-10 w-full max-w-sm h-full flex flex-col border-l border-[var(--border-default)] bg-[var(--bg-surface)] shadow-2xl">
        <div className="h-14 px-4 flex items-center justify-between border-b border-[var(--border-subtle)]">
          <div className="flex items-center gap-2">
            <Activity className="w-4 h-4 text-indigo-400" />
            <h3 className="text-sm font-semibold text-[var(--text-primary)]">Background Jobs</h3>
            <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-[var(--bg-elevated)] text-[var(--text-muted)]">
              {jobs.length}
            </span>
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => void loadJobs()}
              className="p-1.5 rounded-lg text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
              title="Refresh jobs"
            >
              <RefreshCw className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="p-1.5 rounded-lg text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
              aria-label="Close jobs drawer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-3 space-y-2.5">
          {jobs.length === 0 ? (
            <div className="py-12 text-center text-xs text-[var(--text-muted)]">
              No background tasks yet. Swarm runs, deep research, podcasts, and ingestion jobs appear here.
            </div>
          ) : (
            jobs.map((job) => {
              const isRunning = job.status === "running" || job.status === "queued";
              const icon =
                job.status === "completed" ? (
                  <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                ) : job.status === "failed" ? (
                  <XCircle className="w-4 h-4 text-rose-400 shrink-0" />
                ) : job.status === "cancelled" ? (
                  <Ban className="w-4 h-4 text-[var(--text-muted)] shrink-0" />
                ) : job.status === "queued" ? (
                  <Clock className="w-4 h-4 text-amber-400 shrink-0" />
                ) : (
                  <Loader2 className="w-4 h-4 text-indigo-400 animate-spin shrink-0" />
                );
              const progressPct = Math.round(Math.max(0, Math.min(1, job.progress > 1 ? job.progress / 100 : job.progress)) * 100);

              return (
                <div
                  key={job.id}
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3 space-y-2"
                >
                  <div className="flex items-start gap-2.5">
                    {icon}
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-[var(--text-primary)] truncate">
                          {job.title}
                        </span>
                        <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-[var(--bg-surface)] text-[var(--text-muted)] uppercase">
                          {job.job_type}
                        </span>
                      </div>
                      {job.status_message && (
                        <p className="text-[11px] text-[var(--text-secondary)] mt-0.5">{job.status_message}</p>
                      )}
                      {job.error && (
                        <p className="text-[11px] text-rose-400 mt-1 break-words">{job.error}</p>
                      )}
                    </div>
                  </div>
                  {isRunning && (
                    <div className="space-y-1.5">
                      <div className="w-full h-1.5 rounded-full bg-black/20 dark:bg-white/10 overflow-hidden">
                        <div
                          className="h-full omni-gradient-bg transition-all duration-300"
                          style={{ width: `${Math.max(5, progressPct)}%` }}
                        />
                      </div>
                      <div className="flex items-center justify-between text-[10px] text-[var(--text-muted)]">
                        <span className="font-mono">{progressPct}%</span>
                        <button
                          type="button"
                          onClick={() => void cancelJob(job.id)}
                          className="text-rose-400 hover:underline font-medium"
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </aside>
    </div>
  );
};
