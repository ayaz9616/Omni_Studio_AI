import React, { useEffect, useState } from "react";
import { ArrowLeft, Bot, Code2, Loader2, Sparkles } from "lucide-react";
import { api } from "../api/client";
import { MarkdownRenderer } from "../components/chat/MarkdownRenderer";
import type { SharePublicResponse } from "../types";

interface SharePageProps {
  token?: string;
}

export const SharePage: React.FC<SharePageProps> = ({ token: propToken }) => {
  const token =
    propToken ||
    (typeof window !== "undefined"
      ? window.location.pathname.match(/\/share\/([^/?#]+)/)?.[1] ?? ""
      : "");

  const [data, setData] = useState<SharePublicResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!token) {
      setError("Invalid share link.");
      setLoading(false);
      return;
    }
    setLoading(true);
    api
      .get<SharePublicResponse>(`/shares/public/${encodeURIComponent(token)}`)
      .then((res) => {
        setData(res);
        setError(null);
      })
      .catch((err) => setError(err instanceof Error ? err.message : "Share link not found or expired."))
      .finally(() => setLoading(false));
  }, [token]);

  return (
    <div className="min-h-screen bg-[var(--bg-base)] text-[var(--text-primary)] flex flex-col">
      <header className="h-14 px-4 sm:px-6 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/90 backdrop-blur-md flex items-center justify-between sticky top-0 z-20">
        <div className="flex items-center gap-2.5">
          <div className="w-8 h-8 rounded-xl omni-gradient-bg flex items-center justify-center">
            <Sparkles className="w-4 h-4 text-white" />
          </div>
          <div className="leading-tight">
            <div className="text-sm font-semibold">
              OmniStudio <span className="omni-gradient-text">AI</span>
            </div>
            <div className="text-[10px] text-[var(--text-muted)]">Shared snapshot · Read-only</div>
          </div>
        </div>
        <a
          href="/"
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-[var(--border-default)] bg-[var(--bg-elevated)] text-xs font-medium hover:border-indigo-400 transition-colors"
        >
          <ArrowLeft className="w-3.5 h-3.5" />
          <span>Open OmniStudio</span>
        </a>
      </header>

      <main className="flex-1 max-w-3xl w-full mx-auto px-4 py-8">
        {loading ? (
          <div className="py-20 flex items-center justify-center gap-2 text-sm text-[var(--text-muted)]">
            <Loader2 className="w-5 h-5 animate-spin text-indigo-400" /> Loading shared item...
          </div>
        ) : error || !data ? (
          <div className="py-20 text-center space-y-2">
            <p className="text-sm font-semibold text-rose-400">{error || "Unavailable"}</p>
            <p className="text-xs text-[var(--text-muted)]">This share link may have been revoked or expired.</p>
          </div>
        ) : data.resource_type === "conversation" ? (
          <div className="space-y-6">
            <div className="space-y-1 border-b border-[var(--border-subtle)] pb-4">
              <h1 className="text-xl font-bold">{data.share?.title || data.conversation?.title || "Shared Conversation"}</h1>
              {data.conversation?.model_id && (
                <p className="text-xs font-mono text-[var(--text-muted)]">Model: {data.conversation.model_id}</p>
              )}
            </div>
            <div className="space-y-6">
              {(data.messages ?? []).map((m) =>
                m.role === "user" ? (
                  <div key={m.id} className="flex justify-end">
                    <div className="max-w-[80%] rounded-2xl rounded-tr-sm border border-[var(--border-default)] bg-[var(--bg-elevated)] px-4 py-2.5 text-sm whitespace-pre-wrap">
                      {m.content}
                    </div>
                  </div>
                ) : (
                  <div key={m.id} className="flex items-start gap-3">
                    <div className="w-7 h-7 rounded-xl omni-gradient-bg flex items-center justify-center shrink-0 mt-0.5">
                      <Sparkles className="w-3.5 h-3.5 text-white" />
                    </div>
                    <div className="flex-1 min-w-0">
                      <MarkdownRenderer content={m.content} citations={m.citations} />
                    </div>
                  </div>
                )
              )}
            </div>
          </div>
        ) : data.resource_type === "artifact" && data.artifact ? (
          <div className="space-y-4">
            <div className="flex items-center gap-3 border-b border-[var(--border-subtle)] pb-4">
              <div className="w-10 h-10 rounded-xl bg-indigo-500/15 text-indigo-400 flex items-center justify-center">
                <Code2 className="w-5 h-5" />
              </div>
              <div>
                <h1 className="text-xl font-bold">{data.artifact.title}</h1>
                <p className="text-xs font-mono text-[var(--text-muted)] uppercase">
                  {data.artifact.kind} · v{data.artifact.current_version}
                </p>
              </div>
            </div>
            {data.artifact.kind === "html" ? (
              <iframe
                title={data.artifact.title}
                sandbox="allow-scripts"
                srcDoc={data.artifact.current_content}
                className="w-full h-[580px] rounded-2xl border border-[var(--border-default)] bg-[#0f1117]"
              />
            ) : data.artifact.kind === "markdown" || data.artifact.kind === "document" ? (
              <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6">
                <MarkdownRenderer content={data.artifact.current_content} />
              </div>
            ) : (
              <MarkdownRenderer
                content={`\`\`\`${data.artifact.language || "text"}\n${data.artifact.current_content}\n\`\`\``}
              />
            )}
          </div>
        ) : data.resource_type === "assistant" && data.assistant ? (
          <div className="rounded-2xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-6 space-y-4">
            <div className="flex items-center gap-3">
              <div className="w-12 h-12 rounded-2xl omni-gradient-bg flex items-center justify-center">
                <Bot className="w-6 h-6 text-white" />
              </div>
              <div>
                <h1 className="text-xl font-bold">{data.assistant.name}</h1>
                <p className="text-xs text-[var(--text-secondary)]">{data.assistant.description}</p>
              </div>
            </div>
            {data.assistant.system_prompt && (
              <div className="rounded-xl bg-[var(--bg-elevated)] border border-[var(--border-subtle)] p-4">
                <div className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)] mb-1">
                  Instructions
                </div>
                <p className="text-xs whitespace-pre-wrap text-[var(--text-secondary)]">
                  {data.assistant.system_prompt}
                </p>
              </div>
            )}
            {data.assistant.starter_prompts?.length > 0 && (
              <div className="space-y-1.5">
                <div className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  Starter Prompts
                </div>
                <div className="flex flex-wrap gap-2">
                  {data.assistant.starter_prompts.map((p, i) => (
                    <span key={i} className="px-3 py-1.5 rounded-xl bg-[var(--bg-elevated)] border border-[var(--border-subtle)] text-xs">
                      {p}
                    </span>
                  ))}
                </div>
              </div>
            )}
          </div>
        ) : (
          <pre className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-default)] p-4 text-xs font-mono overflow-auto">
            {JSON.stringify(data, null, 2)}
          </pre>
        )}
      </main>
    </div>
  );
};

export default SharePage;
