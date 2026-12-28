import React from "react";
import { Code2, FileSearch, Globe, Network, Sparkles } from "lucide-react";
import { useAppStore } from "../../store/appStore";
import { useChatStore } from "../../store/chatStore";
import type { ChatMode } from "../../types";

interface Starter {
  title: string;
  subtitle: string;
  prompt: string;
  mode: ChatMode;
  icon: React.ComponentType<{ className?: string }>;
  accent: string;
}

const STARTERS: Starter[] = [
  {
    title: "Build an interactive Canvas app",
    subtitle: "Live React, HTML/CSS, SVG, or Mermaid preview",
    prompt: "Create a sleek interactive Pomodoro timer and habit tracker as a single self-contained HTML artifact with dark glass styling and progress ring.",
    mode: "code",
    icon: Code2,
    accent: "from-indigo-500/20 to-violet-500/10 border-indigo-500/25 text-indigo-400"
  },
  {
    title: "Run a multi-agent Swarm",
    subtitle: "Planner, Coder, Critic & Synthesizer collaborate",
    prompt: "Design a production-ready architecture for a realtime collaborative whiteboard app with CRDT sync, auth, rate limiting, and horizontal scaling.",
    mode: "swarm",
    icon: Network,
    accent: "from-violet-500/20 to-fuchsia-500/10 border-violet-500/25 text-violet-400"
  },
  {
    title: "Deep Research report",
    subtitle: "Multi-source synthesis with inline citations",
    prompt: "Compare modern local LLM inference engines (vLLM, SGLang, llama.cpp, TensorRT-LLM) across throughput, quantization, and hardware requirements.",
    mode: "research",
    icon: Globe,
    accent: "from-cyan-500/20 to-blue-500/10 border-cyan-500/25 text-cyan-400"
  },
  {
    title: "Analyze documents & data",
    subtitle: "Drop PDF, DOCX, XLSX, PPTX, or code files",
    prompt: "Help me extract key insights, anomalies, and executive takeaways from a report or spreadsheet I'll upload next.",
    mode: "chat",
    icon: FileSearch,
    accent: "from-emerald-500/20 to-cyan-500/10 border-emerald-500/25 text-emerald-400"
  }
];

export const ChatEmptyState: React.FC = () => {
  const setActiveMode = useAppStore((s) => s.setActiveMode);
  const sendMessage = useChatStore((s) => s.sendMessage);

  const handleStarter = (s: Starter) => {
    setActiveMode(s.mode);
    void sendMessage({ content: s.prompt, mode: s.mode });
  };

  return (
    <div className="flex-1 flex flex-col items-center justify-center px-4 py-10 relative overflow-hidden">
      {/* Subtle ambient glow */}
      <div className="pointer-events-none absolute -top-24 left-1/2 -translate-x-1/2 w-[520px] h-[280px] rounded-full bg-gradient-to-r from-indigo-500/15 via-violet-500/15 to-cyan-500/15 blur-3xl" />

      <div className="relative z-10 max-w-2xl w-full text-center space-y-6 animate-fade-up">
        <div className="inline-flex items-center justify-center w-14 h-14 rounded-2xl omni-gradient-bg shadow-[var(--shadow-glow)] mx-auto">
          <Sparkles className="w-7 h-7 text-white" />
        </div>

        <div className="space-y-2">
          <h1 className="text-3xl sm:text-4xl font-semibold tracking-tight">
            Where should we <span className="omni-gradient-text">build</span> today?
          </h1>
          <p className="text-sm text-[var(--text-secondary)] max-w-lg mx-auto">
            Chat across FreeLLMAPI, agy-byom &amp; custom models with live Canvas artifacts, inline document viewing, multi-agent swarms, and voice vision.
          </p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-left pt-2">
          {STARTERS.map((s) => {
            const Icon = s.icon;
            return (
              <button
                key={s.title}
                type="button"
                onClick={() => handleStarter(s)}
                className="group rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-elevated)] hover:border-[var(--border-strong)] p-4 transition-all duration-150 shadow-sm"
              >
                <div className={`w-9 h-9 rounded-xl bg-gradient-to-br ${s.accent} border flex items-center justify-center mb-3`}>
                  <Icon className="w-4 h-4" />
                </div>
                <div className="text-sm font-semibold text-[var(--text-primary)] group-hover:text-indigo-300 transition-colors">
                  {s.title}
                </div>
                <div className="text-xs text-[var(--text-muted)] mt-0.5 leading-snug">
                  {s.subtitle}
                </div>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
};
