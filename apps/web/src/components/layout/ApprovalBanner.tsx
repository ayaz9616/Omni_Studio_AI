import React, { useState } from "react";
import { Check, ChevronDown, ChevronUp, ShieldAlert, Terminal, X } from "lucide-react";
import { useAppStore } from "../../store/appStore";

export const ApprovalBanner: React.FC = () => {
  const approvals = useAppStore((s) => s.approvals);
  const decideApproval = useAppStore((s) => s.decideApproval);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const pending = approvals.filter((a) => a.status === "pending");
  if (pending.length === 0) return null;

  const current = pending[0];
  const isExpanded = expandedId === current.id;

  const handleDecision = async (status: "approved" | "rejected") => {
    setBusyId(current.id);
    await decideApproval(current.id, status);
    setBusyId(null);
  };

  const payloadPreview =
    typeof current.payload?.command === "string"
      ? current.payload.command
      : typeof current.payload?.content === "string"
        ? current.payload.content
        : typeof current.payload?.diff === "string"
          ? current.payload.diff
          : JSON.stringify(current.payload, null, 2);

  return (
    <div className="shrink-0 border-b border-amber-500/35 bg-amber-500/10 px-4 py-2.5 animate-fade-in">
      <div className="max-w-5xl mx-auto flex flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-7 h-7 rounded-lg bg-amber-500/20 text-amber-400 flex items-center justify-center shrink-0">
              <ShieldAlert className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-xs font-semibold text-amber-200 dark:text-amber-300">
                  Approval required
                </span>
                <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-400">
                  {current.action_type}
                </span>
                {pending.length > 1 && (
                  <span className="text-[10px] text-amber-400/90">+{pending.length - 1} more</span>
                )}
              </div>
              <p className="text-xs text-[var(--text-primary)] truncate">{current.title}</p>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => setExpandedId(isExpanded ? null : current.id)}
              className="flex items-center gap-1 px-2 py-1 rounded-lg text-xs text-[var(--text-secondary)] hover:bg-black/10 dark:hover:bg-white/10"
            >
              <Terminal className="w-3.5 h-3.5" />
              <span>Preview</span>
              {isExpanded ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
            </button>
            <button
              type="button"
              disabled={busyId === current.id}
              onClick={() => void handleDecision("rejected")}
              className="flex items-center gap-1 px-2.5 py-1 rounded-lg border border-rose-500/40 bg-rose-500/15 hover:bg-rose-500/25 text-xs font-medium text-rose-400 disabled:opacity-50"
            >
              <X className="w-3.5 h-3.5" />
              <span>Reject</span>
            </button>
            <button
              type="button"
              disabled={busyId === current.id}
              onClick={() => void handleDecision("approved")}
              className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-xs font-medium text-white disabled:opacity-50"
            >
              <Check className="w-3.5 h-3.5" />
              <span>Approve</span>
            </button>
          </div>
        </div>

        {isExpanded && (
          <pre className="rounded-xl border border-amber-500/25 bg-[var(--code-bg)] text-[var(--code-fg)] p-3 text-xs font-mono overflow-x-auto max-h-56 whitespace-pre-wrap">
            {payloadPreview}
          </pre>
        )}
      </div>
    </div>
  );
};
