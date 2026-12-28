import React, { useEffect, useState } from "react";
import { AlertCircle, ArrowRight, Loader2, ShieldCheck, Sparkles } from "lucide-react";
import { useAuthStore } from "../store/authStore";

export const AuthPage: React.FC = () => {
  const login = useAuthStore((s) => s.login);
  const register = useAuthStore((s) => s.register);
  const loadStatus = useAuthStore((s) => s.loadStatus);
  const status = useAuthStore((s) => s.status);
  const isLoading = useAuthStore((s) => s.isLoading);
  const error = useAuthStore((s) => s.error);
  const clearError = useAuthStore((s) => s.clearError);

  const [mode, setMode] = useState<"login" | "register">("login");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");

  useEffect(() => {
    void loadStatus().then((st) => {
      if (st && !st.has_users) {
        setMode("register");
      }
    });
  }, [loadStatus]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!email.trim() || !password) return;
    try {
      if (mode === "register") {
        await register(email.trim(), password, name.trim() || email.split("@")[0]);
      } else {
        await login(email.trim(), password);
      }
    } catch {
      // Error displayed via store state
    }
  };

  const canRegister = !status || !status.has_users || status.allow_open_registration;

  return (
    <div className="min-h-screen w-full flex items-center justify-center bg-[var(--bg-base)] text-[var(--text-primary)] p-4 relative overflow-hidden">
      {/* Ambient gradient backdrop */}
      <div className="pointer-events-none absolute -top-32 left-1/2 -translate-x-1/2 w-[680px] h-[360px] rounded-full bg-gradient-to-r from-indigo-600/20 via-violet-600/20 to-cyan-500/20 blur-3xl" />
      <div className="pointer-events-none absolute -bottom-32 right-1/4 w-[480px] h-[280px] rounded-full bg-cyan-500/10 blur-3xl" />

      <div className="relative z-10 w-full max-w-md space-y-6 animate-fade-up">
        <div className="text-center space-y-2">
          <div className="w-14 h-14 mx-auto rounded-2xl omni-gradient-bg flex items-center justify-center shadow-[var(--shadow-glow)]">
            <Sparkles className="w-7 h-7 text-white" />
          </div>
          <h1 className="text-2xl font-bold tracking-tight">
            OmniStudio <span className="omni-gradient-text">AI</span>
          </h1>
          <p className="text-xs text-[var(--text-secondary)]">
            Multimodal workspace · FreeLLMAPI · agy-byom · Multi-agent Swarms · MCP
          </p>
        </div>

        <div className="rounded-3xl border border-[var(--border-default)] bg-[var(--bg-surface)]/95 backdrop-blur-xl p-6 shadow-[var(--shadow-soft)] space-y-5">
          {status && !status.has_users && (
            <div className="flex items-start gap-2.5 rounded-2xl border border-indigo-500/30 bg-indigo-500/10 px-3.5 py-2.5 text-xs text-indigo-200">
              <ShieldCheck className="w-4 h-4 text-indigo-400 shrink-0 mt-0.5" />
              <span>
                <strong>First-run setup:</strong> Create the first account to become workspace{" "}
                <code className="px-1 py-0.5 rounded bg-indigo-500/20 font-mono">admin</code>.
              </span>
            </div>
          )}

          <div className="grid grid-cols-2 gap-1 p-1 rounded-xl bg-[var(--bg-elevated)] border border-[var(--border-subtle)]">
            <button
              type="button"
              onClick={() => {
                clearError();
                setMode("login");
              }}
              className={`py-1.5 rounded-lg text-xs font-semibold transition-all ${
                mode === "login"
                  ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-sm"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              Sign in
            </button>
            <button
              type="button"
              disabled={!canRegister}
              onClick={() => {
                clearError();
                setMode("register");
              }}
              className={`py-1.5 rounded-lg text-xs font-semibold transition-all disabled:opacity-40 ${
                mode === "register"
                  ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-sm"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              Create account
            </button>
          </div>

          {error && (
            <div className="flex items-center gap-2 rounded-xl border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-400">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3.5">
            {mode === "register" && (
              <div className="space-y-1">
                <label className="text-xs font-medium text-[var(--text-secondary)]">Name</label>
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Alex Rivera"
                  required
                  className="w-full rounded-xl bg-[var(--bg-elevated)] border border-[var(--border-default)] px-3.5 py-2.5 text-sm text-[var(--text-primary)] outline-none focus:border-[var(--border-strong)] transition-colors"
                />
              </div>
            )}

            <div className="space-y-1">
              <label className="text-xs font-medium text-[var(--text-secondary)]">Email</label>
              <input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="you@domain.com"
                required
                autoComplete="email"
                className="w-full rounded-xl bg-[var(--bg-elevated)] border border-[var(--border-default)] px-3.5 py-2.5 text-sm text-[var(--text-primary)] outline-none focus:border-[var(--border-strong)] transition-colors"
              />
            </div>

            <div className="space-y-1">
              <label className="text-xs font-medium text-[var(--text-secondary)]">Password</label>
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••"
                required
                minLength={mode === "register" ? 6 : 1}
                autoComplete={mode === "register" ? "new-password" : "current-password"}
                className="w-full rounded-xl bg-[var(--bg-elevated)] border border-[var(--border-default)] px-3.5 py-2.5 text-sm text-[var(--text-primary)] outline-none focus:border-[var(--border-strong)] transition-colors"
              />
            </div>

            <button
              type="submit"
              disabled={isLoading}
              className="w-full flex items-center justify-center gap-2 py-2.5 rounded-xl omni-gradient-bg text-sm font-semibold text-white hover:opacity-95 transition-opacity shadow-[var(--shadow-glow)] disabled:opacity-60"
            >
              {isLoading ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <>
                  <span>{mode === "register" ? "Create workspace account" : "Sign in"}</span>
                  <ArrowRight className="w-4 h-4" />
                </>
              )}
            </button>
          </form>

          {status && (
            <div className="pt-2 border-t border-[var(--border-subtle)] flex items-center justify-between text-[10px] font-mono text-[var(--text-muted)]">
              <span>FreeLLMAPI: {status.freellmapi_url ? "configured" : "default"}</span>
              <span>agy-byom: {status.agy_byom_enabled ? "enabled" : "off"}</span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default AuthPage;
