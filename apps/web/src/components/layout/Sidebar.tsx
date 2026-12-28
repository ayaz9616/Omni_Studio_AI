import React, { useEffect, useMemo, useState } from "react";
import {
  Archive,
  Bot,
  Brain,
  CalendarClock,
  FolderKanban,
  Ghost,
  Globe,
  LogOut,
  MessageSquare,
  Moon,
  Network,
  Pin,
  PinOff,
  Plug,
  Plus,
  Search,
  Settings,
  Sparkles,
  Sun,
  Terminal,
  Trash2,
  Wand2,
  X
} from "lucide-react";
import { api } from "../../api/client";
import { useAppStore } from "../../store/appStore";
import { useAuthStore } from "../../store/authStore";
import { useChatStore } from "../../store/chatStore";
import type { ActiveNav, Conversation, Project } from "../../types";

const NAV_ITEMS: Array<{ id: ActiveNav; label: string; icon: React.ComponentType<{ className?: string }> }> = [
  { id: "chat", label: "Chat", icon: MessageSquare },
  { id: "swarm", label: "Swarm", icon: Network },
  { id: "research", label: "Research", icon: Globe },
  { id: "media", label: "Media Studio", icon: Wand2 },
  { id: "projects", label: "Projects", icon: FolderKanban },
  { id: "assistants", label: "Bots", icon: Bot },
  { id: "mcp", label: "MCP & Connectors", icon: Plug },
  { id: "sandbox", label: "Sandbox", icon: Terminal },
  { id: "scheduler", label: "Scheduler", icon: CalendarClock },
  { id: "memory", label: "Memory", icon: Brain },
  { id: "settings", label: "Settings", icon: Settings }
];

export const Sidebar: React.FC = () => {
  const theme = useAppStore((s) => s.theme);
  const toggleTheme = useAppStore((s) => s.toggleTheme);
  const activeNav = useAppStore((s) => s.activeNav);
  const setActiveNav = useAppStore((s) => s.setActiveNav);
  const sidebarOpen = useAppStore((s) => s.sidebarOpen);
  const setSidebarOpen = useAppStore((s) => s.setSidebarOpen);
  const activeConversationId = useAppStore((s) => s.activeConversationId);
  const setActiveProjectId = useAppStore((s) => s.setActiveProjectId);
  const activeProjectId = useAppStore((s) => s.activeProjectId);

  const user = useAuthStore((s) => s.user);
  const logout = useAuthStore((s) => s.logout);

  const conversations = useChatStore((s) => s.conversations);
  const loadConversations = useChatStore((s) => s.loadConversations);
  const loadConversation = useChatStore((s) => s.loadConversation);
  const updateConversation = useChatStore((s) => s.updateConversation);
  const deleteConversation = useChatStore((s) => s.deleteConversation);
  const resetDraftChat = useChatStore((s) => s.resetDraftChat);
  const openTemporaryChat = useChatStore((s) => s.openTemporaryChat);
  const isTemporaryMode = useChatStore((s) => s.isTemporaryMode);

  const [search, setSearch] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const [projects, setProjects] = useState<Project[]>([]);

  useEffect(() => {
    void loadConversations({ archived: showArchived });
  }, [showArchived, loadConversations]);

  useEffect(() => {
    const timer = setTimeout(() => {
      void loadConversations({ q: search.trim() || undefined, archived: showArchived });
    }, 220);
    return () => clearTimeout(timer);
  }, [search, showArchived, loadConversations]);

  useEffect(() => {
    let alive = true;
    api
      .get<Project[]>("/projects")
      .then((list) => {
        if (alive && Array.isArray(list)) setProjects(list.slice(0, 6));
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [activeNav]);

  const { pinned, recent } = useMemo(() => {
    const p: Conversation[] = [];
    const r: Conversation[] = [];
    for (const c of conversations) {
      if (c.is_temporary) continue;
      if (c.is_pinned) p.push(c);
      else r.push(c);
    }
    return { pinned: p, recent: r };
  }, [conversations]);

  const closeMobileSidebar = () => {
    if (window.innerWidth < 1024) setSidebarOpen(false);
  };

  const handleSelectChat = (conv: Conversation) => {
    setActiveNav("chat");
    void loadConversation(conv.id);
    closeMobileSidebar();
  };

  const renderConvItem = (conv: Conversation) => {
    const isActive = activeNav === "chat" && activeConversationId === conv.id;
    return (
      <div
        key={conv.id}
        onClick={() => handleSelectChat(conv)}
        className={`group flex items-center gap-2 px-2.5 py-2 rounded-xl cursor-pointer transition-colors ${
          isActive
            ? "bg-[var(--bg-active)] text-[var(--text-primary)] border border-indigo-500/25"
            : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] border border-transparent"
        }`}
      >
        <MessageSquare className="w-3.5 h-3.5 shrink-0 opacity-65" />
        <span className="flex-1 truncate text-xs font-medium">{conv.title || "Untitled chat"}</span>
        <div className="hidden group-hover:flex items-center gap-0.5 shrink-0" onClick={(e) => e.stopPropagation()}>
          <button
            type="button"
            title={conv.is_pinned ? "Unpin" : "Pin"}
            onClick={() => void updateConversation(conv.id, { is_pinned: !conv.is_pinned })}
            className="p-1 rounded-md hover:bg-[var(--bg-elevated)] text-[var(--text-muted)] hover:text-indigo-400"
          >
            {conv.is_pinned ? <PinOff className="w-3 h-3" /> : <Pin className="w-3 h-3" />}
          </button>
          <button
            type="button"
            title={conv.is_archived ? "Unarchive" : "Archive"}
            onClick={() => void updateConversation(conv.id, { is_archived: !conv.is_archived })}
            className="p-1 rounded-md hover:bg-[var(--bg-elevated)] text-[var(--text-muted)] hover:text-amber-400"
          >
            <Archive className="w-3 h-3" />
          </button>
          <button
            type="button"
            title="Delete"
            onClick={() => void deleteConversation(conv.id)}
            className="p-1 rounded-md hover:bg-[var(--bg-elevated)] text-[var(--text-muted)] hover:text-rose-400"
          >
            <Trash2 className="w-3 h-3" />
          </button>
        </div>
      </div>
    );
  };

  if (!sidebarOpen) return null;

  return (
    <>
      <div
        className="fixed inset-0 z-30 bg-black/55 backdrop-blur-[2px] lg:hidden"
        onClick={() => setSidebarOpen(false)}
      />
      <aside className="fixed lg:static inset-y-0 left-0 z-40 w-[272px] shrink-0 flex flex-col border-r border-[var(--border-subtle)] bg-[var(--bg-surface)] transition-transform">
        {/* Brand header */}
        <div className="h-14 px-3.5 flex items-center justify-between border-b border-[var(--border-subtle)] shrink-0">
          <button
            type="button"
            onClick={() => {
              resetDraftChat();
              closeMobileSidebar();
            }}
            className="flex items-center gap-2.5 group"
          >
            <div className="w-8 h-8 rounded-xl omni-gradient-bg flex items-center justify-center shadow-[var(--shadow-glow)]">
              <Sparkles className="w-4 h-4 text-white" />
            </div>
            <div className="text-left leading-tight">
              <div className="text-sm font-semibold tracking-tight text-[var(--text-primary)]">
                OmniStudio <span className="omni-gradient-text font-bold">AI</span>
              </div>
              <div className="text-[10px] text-[var(--text-muted)]">Multimodal OS</div>
            </div>
          </button>
          <button
            type="button"
            onClick={() => setSidebarOpen(false)}
            className="p-1.5 rounded-lg text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] lg:hidden"
            aria-label="Close sidebar"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* New chat & temporary chat */}
        <div className="p-3 space-y-2 shrink-0">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                setActiveProjectId(null);
                resetDraftChat();
                closeMobileSidebar();
              }}
              className="flex-1 flex items-center justify-center gap-2 px-3 py-2 rounded-xl text-xs font-semibold text-white omni-gradient-bg hover:opacity-95 shadow-sm transition-opacity"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>New chat</span>
            </button>
            <button
              type="button"
              onClick={() => {
                openTemporaryChat();
                closeMobileSidebar();
              }}
              title="Temporary (incognito) chat"
              className={`p-2 rounded-xl border transition-colors ${
                isTemporaryMode
                  ? "border-violet-500/50 bg-violet-500/15 text-violet-300"
                  : "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              <Ghost className="w-4 h-4" />
            </button>
          </div>

          <div className="flex items-center gap-2 rounded-xl bg-[var(--bg-elevated)] border border-[var(--border-subtle)] px-2.5 py-1.5 focus-within:border-[var(--border-strong)]">
            <Search className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search conversations..."
              className="w-full bg-transparent text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none"
            />
            {search && (
              <button onClick={() => setSearch("")} className="text-[var(--text-muted)] hover:text-[var(--text-primary)]">
                <X className="w-3 h-3" />
              </button>
            )}
          </div>
        </div>

        {/* Scrollable body */}
        <div className="flex-1 overflow-y-auto px-2.5 pb-3 space-y-4">
          {/* Primary workspace navigation */}
          <nav className="grid grid-cols-1 gap-0.5">
            {NAV_ITEMS.map(({ id, label, icon: Icon }) => {
              const active = activeNav === id;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => {
                    setActiveNav(id);
                    closeMobileSidebar();
                  }}
                  className={`flex items-center gap-2.5 px-2.5 py-1.5 rounded-xl text-xs font-medium transition-colors ${
                    active
                      ? "bg-[var(--bg-active)] text-indigo-400"
                      : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  <Icon className="w-4 h-4 shrink-0" />
                  <span className="truncate">{label}</span>
                </button>
              );
            })}
          </nav>

          {/* Projects quick links */}
          {projects.length > 0 && (
            <div className="space-y-1">
              <div className="px-2 flex items-center justify-between text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                <span>Projects</span>
                <button
                  type="button"
                  onClick={() => {
                    setActiveNav("projects");
                    closeMobileSidebar();
                  }}
                  className="hover:text-indigo-400 transition-colors"
                >
                  View all
                </button>
              </div>
              {projects.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => {
                    setActiveProjectId(p.id);
                    setActiveNav("projects");
                    closeMobileSidebar();
                  }}
                  className={`w-full flex items-center gap-2 px-2.5 py-1.5 rounded-xl text-xs transition-colors ${
                    activeProjectId === p.id && activeNav === "projects"
                      ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                      : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  <span
                    className="w-2 h-2 rounded-full shrink-0"
                    style={{ backgroundColor: p.color || "#6366f1" }}
                  />
                  <span className="truncate">{p.name}</span>
                </button>
              ))}
            </div>
          )}

          {/* Pinned chats */}
          {pinned.length > 0 && (
            <div className="space-y-0.5">
              <div className="px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                Pinned
              </div>
              {pinned.map(renderConvItem)}
            </div>
          )}

          {/* Recent / Archived */}
          <div className="space-y-0.5">
            <div className="px-2 py-0.5 flex items-center justify-between text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
              <span>{showArchived ? "Archived" : "Recent"}</span>
              <button
                type="button"
                onClick={() => setShowArchived((v) => !v)}
                className={`px-1.5 py-0.5 rounded-md transition-colors ${
                  showArchived
                    ? "bg-amber-500/15 text-amber-400"
                    : "hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                }`}
              >
                {showArchived ? "Show active" : "Archived"}
              </button>
            </div>
            {recent.length > 0 ? (
              recent.map(renderConvItem)
            ) : (
              <div className="px-2.5 py-4 text-[11px] text-[var(--text-muted)] text-center">
                {search ? "No matching chats." : showArchived ? "No archived chats." : "Start a conversation above."}
              </div>
            )}
          </div>
        </div>

        {/* User footer + Theme toggle */}
        <div className="p-2.5 border-t border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 shrink-0 flex items-center gap-2">
          <div className="w-8 h-8 rounded-full omni-gradient-bg flex items-center justify-center text-xs font-bold text-white shrink-0">
            {(user?.name || user?.email || "U").slice(0, 1).toUpperCase()}
          </div>
          <div className="min-w-0 flex-1 leading-tight">
            <div className="text-xs font-semibold text-[var(--text-primary)] truncate">
              {user?.name || "OmniStudio User"}
            </div>
            <div className="text-[10px] text-[var(--text-muted)] truncate">{user?.email || ""}</div>
          </div>
          <button
            type="button"
            onClick={toggleTheme}
            title={`Switch to ${theme === "dark" ? "light" : "dark"} mode`}
            className="p-1.5 rounded-lg text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors"
          >
            {theme === "dark" ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
          </button>
          <button
            type="button"
            onClick={() => void logout()}
            title="Sign out"
            className="p-1.5 rounded-lg text-[var(--text-muted)] hover:text-rose-400 hover:bg-rose-500/10 transition-colors"
          >
            <LogOut className="w-4 h-4" />
          </button>
        </div>
      </aside>
    </>
  );
};
