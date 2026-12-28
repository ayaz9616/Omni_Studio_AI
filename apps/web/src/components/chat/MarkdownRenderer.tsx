import React, { useMemo, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import hljs from "highlight.js";
import { Check, Copy, ExternalLink, PanelRightOpen } from "lucide-react";
import type { Citation } from "../../types";

interface MarkdownRendererProps {
  content: string;
  citations?: Citation[];
  streaming?: boolean;
  onCitationClick?: (citation: Citation) => void;
  onOpenCodeInCanvas?: (code: string, language: string) => void;
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function normalizeMathDelimiters(markdown: string): string {
  // Split out fenced code blocks and inline code so literal backslashes in code stay untouched
  const segments = markdown.split(/(```[\s\S]*?```|`[^`\n]+`)/g);
  return segments
    .map((seg, idx) => {
      if (idx % 2 === 1) return seg;
      return seg
        .replace(/\\\[([\s\S]+?)\\\]/g, (_, expr: string) => `\n$$\n${expr.trim()}\n$$\n`)
        .replace(/\\\((.+?)\\\)/g, (_, expr: string) => `$${expr.trim()}$`);
    })
    .join("");
}

function injectCitationLinks(markdown: string, citations?: Citation[]): string {
  const normalized = normalizeMathDelimiters(markdown);
  if (!citations || citations.length === 0) return normalized;
  const validIds = new Set(citations.map((c) => String(c.id)));
  // Split out fenced code blocks and inline code so we never rewrite array indexing
  const segments = normalized.split(/(```[\s\S]*?```|`[^`\n]+`)/g);
  return segments
    .map((seg, idx) => {
      if (idx % 2 === 1) return seg;
      return seg.replace(/\[(\d{1,3})\](?!\()/g, (match, id) => {
        if (!validIds.has(id)) return match;
        return `[${id}](cite:${id})`;
      });
    })
    .join("");
}

const CodeBlock: React.FC<{
  language: string;
  code: string;
  onOpenInCanvas?: (code: string, language: string) => void;
}> = ({ language, code, onOpenInCanvas }) => {
  const [copied, setCopied] = useState(false);

  const highlighted = useMemo(() => {
    try {
      if (language && hljs.getLanguage(language)) {
        return hljs.highlight(code, { language, ignoreIllegals: true }).value;
      }
      if (code.length < 20_000) {
        return hljs.highlightAuto(code).value;
      }
    } catch {
      // Fallback to escaped raw text
    }
    return escapeHtml(code);
  }, [code, language]);

  const handleCopy = () => {
    void navigator.clipboard.writeText(code);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div className="my-3 rounded-xl border border-[var(--border-default)] bg-[var(--code-bg)] overflow-hidden">
      <div className="flex items-center justify-between gap-2 px-3 py-1.5 border-b border-white/[0.08] bg-white/[0.03] text-[11px]">
        <span className="font-mono text-zinc-400 uppercase tracking-wide">
          {language || "text"}
        </span>
        <div className="flex items-center gap-1">
          {onOpenInCanvas && (
            <button
              type="button"
              onClick={() => onOpenInCanvas(code, language || "text")}
              className="flex items-center gap-1 px-2 py-0.5 rounded-md text-zinc-300 hover:text-indigo-300 hover:bg-indigo-500/15 transition-colors"
              title="Open live preview in Canvas"
            >
              <PanelRightOpen className="w-3 h-3" />
              <span>
                {["html", "htm", "react", "jsx", "tsx", "svg", "mermaid", "latex", "tex"].includes(
                  (language || "").toLowerCase()
                )
                  ? "Preview"
                  : "Canvas"}
              </span>
            </button>
          )}
          <button
            type="button"
            onClick={handleCopy}
            className="flex items-center gap-1 px-2 py-0.5 rounded-md text-zinc-300 hover:text-white hover:bg-white/10 transition-colors"
          >
            {copied ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
            <span>{copied ? "Copied" : "Copy"}</span>
          </button>
        </div>
      </div>
      <div className="overflow-x-auto p-3.5">
        <pre className="m-0 bg-transparent text-[12.5px] leading-relaxed font-mono">
          <code
            className="hljs"
            dangerouslySetInnerHTML={{ __html: highlighted }}
          />
        </pre>
      </div>
    </div>
  );
};

export const MarkdownRenderer: React.FC<MarkdownRendererProps> = ({
  content,
  citations,
  streaming = false,
  onCitationClick,
  onOpenCodeInCanvas
}) => {
  const processed = useMemo(
    () => injectCitationLinks(content || "", citations),
    [content, citations]
  );

  const citationMap = useMemo(() => {
    const map = new Map<string, Citation>();
    for (const c of citations ?? []) map.set(String(c.id), c);
    return map;
  }, [citations]);

  return (
    <div className={`omni-markdown ${streaming ? "streaming-cursor" : ""}`}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkMath]}
        rehypePlugins={[rehypeKatex]}
        components={{
          pre({ children }) {
            return <>{children}</>;
          },
          code({ className, children, ...rest }) {
            const raw = String(children ?? "").replace(/\n$/, "");
            const match = /language-([\w-+#]+)/.exec(className || "");
            const isBlock = Boolean(match) || raw.includes("\n");
            if (isBlock) {
              return (
                <CodeBlock
                  language={match?.[1] ?? "text"}
                  code={raw}
                  onOpenInCanvas={onOpenCodeInCanvas}
                />
              );
            }
            return (
              <code
                {...rest}
                className="px-1.5 py-0.5 rounded-md bg-[var(--bg-elevated)] border border-[var(--border-subtle)] text-[0.86em] font-mono text-indigo-400"
              >
                {children}
              </code>
            );
          },
          a({ href, children }) {
            if (href && href.startsWith("cite:")) {
              const id = href.slice(5);
              const cit = citationMap.get(id);
              return (
                <button
                  type="button"
                  onClick={() => cit && onCitationClick?.(cit)}
                  title={cit ? `${cit.title}${cit.page_number ? ` (p. ${cit.page_number})` : ""}` : `Citation ${id}`}
                  className="inline-flex items-center justify-center align-super min-w-[18px] h-[18px] px-1 mx-0.5 rounded-full text-[10px] font-semibold bg-indigo-500/20 text-indigo-300 border border-indigo-500/35 hover:bg-indigo-500/35 transition-colors cursor-pointer"
                >
                  {children}
                </button>
              );
            }
            return (
              <a href={href} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-0.5">
                <span>{children}</span>
                <ExternalLink className="w-3 h-3 inline opacity-70" />
              </a>
            );
          },
          table({ children }) {
            return (
              <div className="overflow-x-auto my-3 rounded-xl border border-[var(--border-default)]">
                <table className="m-0">{children}</table>
              </div>
            );
          }
        }}
      >
        {processed}
      </ReactMarkdown>
    </div>
  );
};
