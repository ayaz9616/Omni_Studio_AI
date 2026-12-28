import React, { useEffect, useRef, useState } from "react";
import {
  Eye,
  FileText,
  FolderKanban,
  Loader2,
  MessageSquarePlus,
  Pencil,
  Plus,
  Trash2,
  Upload
} from "lucide-react";
import { api } from "../api/client";
import { Modal } from "../components/common/Modal";
import { useAppStore } from "../store/appStore";
import { useChatStore } from "../store/chatStore";
import type { Conversation, FileRecord, Project } from "../types";

const COLORS = ["#6366f1", "#8b5cf6", "#06b6d4", "#10b981", "#f59e0b", "#ec4899"];

export const ProjectsPage: React.FC = () => {
  const activeProjectId = useAppStore((s) => s.activeProjectId);
  const setActiveProjectId = useAppStore((s) => s.setActiveProjectId);
  const setActiveNav = useAppStore((s) => s.setActiveNav);
  const openFileViewer = useAppStore((s) => s.openFileViewer);
  const pushToast = useAppStore((s) => s.pushToast);

  const createConversation = useChatStore((s) => s.createConversation);
  const loadConversation = useChatStore((s) => s.loadConversation);

  const [projects, setProjects] = useState<Project[]>([]);
  const [loading, setLoading] = useState(true);
  const [files, setFiles] = useState<FileRecord[]>([]);
  const [chats, setChats] = useState<Conversation[]>([]);
  const [uploading, setUploading] = useState(false);

  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<Project | null>(null);
  const [formName, setFormName] = useState("");
  const [formDesc, setFormDesc] = useState("");
  const [formInstr, setFormInstr] = useState("");
  const [formColor, setFormColor] = useState(COLORS[0]);
  const [saving, setSaving] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);

  const loadProjects = async () => {
    setLoading(true);
    try {
      const list = await api.get<Project[]>("/projects");
      const arr = Array.isArray(list) ? list : [];
      setProjects(arr);
      if (!activeProjectId && arr.length > 0) setActiveProjectId(arr[0].id);
    } catch {
      setProjects([]);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadProjects();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const selectedProject = projects.find((p) => p.id === activeProjectId) ?? null;

  const loadProjectDetails = async (pid: string) => {
    try {
      const [fl, cl] = await Promise.all([
        api.get<FileRecord[]>(`/projects/${pid}/files`),
        api.get<Conversation[]>(`/conversations?project_id=${encodeURIComponent(pid)}`)
      ]);
      setFiles(Array.isArray(fl) ? fl : []);
      setChats(Array.isArray(cl) ? cl : []);
    } catch {
      setFiles([]);
      setChats([]);
    }
  };

  useEffect(() => {
    if (selectedProject) {
      void loadProjectDetails(selectedProject.id);
    } else {
      setFiles([]);
      setChats([]);
    }
  }, [selectedProject?.id]);

  const openCreate = () => {
    setEditing(null);
    setFormName("");
    setFormDesc("");
    setFormInstr("");
    setFormColor(COLORS[0]);
    setModalOpen(true);
  };

  const openEdit = (p: Project) => {
    setEditing(p);
    setFormName(p.name);
    setFormDesc(p.description);
    setFormInstr(p.system_instructions);
    setFormColor(p.color || COLORS[0]);
    setModalOpen(true);
  };

  const handleSave = async () => {
    if (!formName.trim() || saving) return;
    setSaving(true);
    try {
      if (editing) {
        const updated = await api.patch<Project>(`/projects/${editing.id}`, {
          name: formName.trim(),
          description: formDesc,
          system_instructions: formInstr,
          color: formColor
        });
        setProjects((prev) => prev.map((p) => (p.id === updated.id ? updated : p)));
        pushToast("Project updated", updated.name, "success");
      } else {
        const created = await api.post<Project>("/projects", {
          name: formName.trim(),
          description: formDesc,
          system_instructions: formInstr,
          color: formColor
        });
        setProjects((prev) => [created, ...prev]);
        setActiveProjectId(created.id);
        pushToast("Project created", created.name, "success");
      }
      setModalOpen(false);
    } catch (err) {
      pushToast("Error", err instanceof Error ? err.message : "Could not save project.", "error");
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (p: Project) => {
    if (!confirm(`Delete project "${p.name}"?`)) return;
    try {
      await api.delete(`/projects/${p.id}`);
      setProjects((prev) => prev.filter((item) => item.id !== p.id));
      if (activeProjectId === p.id) setActiveProjectId(null);
      pushToast("Project deleted", undefined, "info");
    } catch (err) {
      pushToast("Delete failed", err instanceof Error ? err.message : "Could not delete project.", "error");
    }
  };

  const handleUploadFiles = async (fileList: FileList) => {
    if (!selectedProject) return;
    setUploading(true);
    try {
      for (const file of Array.from(fileList)) {
        const fd = new FormData();
        fd.append("file", file);
        fd.append("project_id", selectedProject.id);
        await api.upload("/files/upload", fd);
      }
      await loadProjectDetails(selectedProject.id);
      pushToast("Knowledge base updated", `Uploaded ${fileList.length} file(s).`, "success");
    } catch (err) {
      pushToast("Upload failed", err instanceof Error ? err.message : "Could not upload file.", "error");
    } finally {
      setUploading(false);
    }
  };

  const handleDeleteFile = async (fileId: string) => {
    try {
      await api.delete(`/files/${fileId}`);
      setFiles((prev) => prev.filter((f) => f.id !== fileId));
    } catch (err) {
      pushToast("Error", err instanceof Error ? err.message : "Could not remove file.", "error");
    }
  };

  const handleNewProjectChat = async () => {
    if (!selectedProject) return;
    await createConversation({ project_id: selectedProject.id, title: `${selectedProject.name} chat` });
    setActiveNav("chat");
  };

  return (
    <div className="flex-1 min-h-0 overflow-y-auto p-4 sm:p-6">
      <div className="max-w-6xl mx-auto space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-xl font-bold flex items-center gap-2">
              <FolderKanban className="w-5 h-5 text-indigo-400" />
              <span>Projects</span>
            </h1>
            <p className="text-xs text-[var(--text-secondary)] mt-0.5">
              Organize chats with persistent RAG knowledge bases and custom system instructions.
            </p>
          </div>
          <button
            type="button"
            onClick={openCreate}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl omni-gradient-bg text-xs font-semibold text-white shadow-sm"
          >
            <Plus className="w-4 h-4" />
            <span>New project</span>
          </button>
        </div>

        {loading ? (
          <div className="py-16 flex items-center justify-center gap-2 text-xs text-[var(--text-muted)]">
            <Loader2 className="w-4 h-4 animate-spin text-indigo-400" /> Loading projects...
          </div>
        ) : projects.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-[var(--border-default)] bg-[var(--bg-surface)] py-16 text-center space-y-3">
            <FolderKanban className="w-8 h-8 mx-auto text-[var(--text-muted)]" />
            <p className="text-sm font-medium">No projects yet</p>
            <p className="text-xs text-[var(--text-muted)] max-w-sm mx-auto">
              Create a project to keep related conversations, documents, and instructions together.
            </p>
            <button
              type="button"
              onClick={openCreate}
              className="px-4 py-2 rounded-xl omni-gradient-bg text-xs font-semibold text-white"
            >
              Create your first project
            </button>
          </div>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
            {/* Project list */}
            <div className="space-y-2">
              {projects.map((p) => {
                const active = selectedProject?.id === p.id;
                return (
                  <div
                    key={p.id}
                    onClick={() => setActiveProjectId(p.id)}
                    className={`rounded-2xl border p-3.5 cursor-pointer transition-all ${
                      active
                        ? "border-indigo-500/45 bg-[var(--bg-active)]"
                        : "border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-elevated)]"
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex items-center gap-2.5 min-w-0">
                        <span
                          className="w-3 h-3 rounded-full shrink-0"
                          style={{ backgroundColor: p.color || "#6366f1" }}
                        />
                        <span className="text-sm font-semibold truncate">{p.name}</span>
                      </div>
                      <div className="flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
                        <button
                          onClick={() => openEdit(p)}
                          className="p-1 rounded-lg text-[var(--text-muted)] hover:text-indigo-400"
                        >
                          <Pencil className="w-3.5 h-3.5" />
                        </button>
                        <button
                          onClick={() => void handleDelete(p)}
                          className="p-1 rounded-lg text-[var(--text-muted)] hover:text-rose-400"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                    {p.description && (
                      <p className="text-xs text-[var(--text-secondary)] mt-1 line-clamp-2">{p.description}</p>
                    )}
                  </div>
                );
              })}
            </div>

            {/* Project detail */}
            {selectedProject && (
              <div className="lg:col-span-2 space-y-5">
                <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2.5">
                      <span
                        className="w-3.5 h-3.5 rounded-full"
                        style={{ backgroundColor: selectedProject.color || "#6366f1" }}
                      />
                      <h2 className="text-lg font-bold">{selectedProject.name}</h2>
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleNewProjectChat()}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl omni-gradient-bg text-xs font-semibold text-white"
                    >
                      <MessageSquarePlus className="w-3.5 h-3.5" />
                      <span>New chat in project</span>
                    </button>
                  </div>
                  {selectedProject.system_instructions && (
                    <div className="rounded-xl bg-[var(--bg-elevated)] border border-[var(--border-subtle)] p-3">
                      <div className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)] mb-1">
                        System Instructions
                      </div>
                      <p className="text-xs text-[var(--text-secondary)] whitespace-pre-wrap">
                        {selectedProject.system_instructions}
                      </p>
                    </div>
                  )}
                </div>

                {/* RAG Knowledge base */}
                <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <h3 className="text-sm font-semibold">Knowledge Base (RAG)</h3>
                      <p className="text-[11px] text-[var(--text-muted)]">
                        PDF, DOCX, XLSX, PPTX, TXT, MD, or Code files indexed for this project.
                      </p>
                    </div>
                    <input
                      ref={fileInputRef}
                      type="file"
                      multiple
                      className="hidden"
                      onChange={(e) => {
                        if (e.target.files?.length) void handleUploadFiles(e.target.files);
                        e.target.value = "";
                      }}
                    />
                    <button
                      type="button"
                      disabled={uploading}
                      onClick={() => fileInputRef.current?.click()}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-[var(--border-default)] bg-[var(--bg-elevated)] hover:border-indigo-400 text-xs font-medium disabled:opacity-50"
                    >
                      {uploading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Upload className="w-3.5 h-3.5" />}
                      <span>Upload</span>
                    </button>
                  </div>

                  {files.length === 0 ? (
                    <p className="text-xs text-[var(--text-muted)] py-4 text-center">
                      No knowledge base files uploaded yet.
                    </p>
                  ) : (
                    <div className="space-y-1.5">
                      {files.map((f) => (
                        <div
                          key={f.id}
                          className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]"
                        >
                          <div className="flex items-center gap-2 min-w-0">
                            <FileText className="w-4 h-4 text-cyan-400 shrink-0" />
                            <div className="min-w-0">
                              <div className="text-xs font-medium truncate">{f.filename}</div>
                              <div className="text-[10px] font-mono text-[var(--text-muted)]">
                                {f.file_kind.toUpperCase()} · {(f.size_bytes / 1024).toFixed(1)} KB · {f.index_status}
                              </div>
                            </div>
                          </div>
                          <div className="flex items-center gap-1 shrink-0">
                            <button
                              type="button"
                              onClick={() => openFileViewer(f)}
                              className="p-1.5 rounded-lg text-[var(--text-muted)] hover:text-indigo-400 hover:bg-[var(--bg-hover)]"
                              title="Preview inline"
                            >
                              <Eye className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleDeleteFile(f.id)}
                              className="p-1.5 rounded-lg text-[var(--text-muted)] hover:text-rose-400 hover:bg-[var(--bg-hover)]"
                              title="Delete"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Project conversations */}
                <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-3">
                  <h3 className="text-sm font-semibold">Project Chats</h3>
                  {chats.length === 0 ? (
                    <p className="text-xs text-[var(--text-muted)] py-3 text-center">No chats in this project yet.</p>
                  ) : (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      {chats.map((c) => (
                        <button
                          key={c.id}
                          type="button"
                          onClick={() => {
                            setActiveNav("chat");
                            void loadConversation(c.id);
                          }}
                          className="text-left rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] hover:border-indigo-400 px-3 py-2.5 transition-colors"
                        >
                          <div className="text-xs font-medium truncate">{c.title}</div>
                          <div className="text-[10px] text-[var(--text-muted)] mt-0.5">
                            {new Date(c.updated_at).toLocaleDateString()}
                          </div>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      <Modal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        title={editing ? "Edit project" : "Create project"}
        footer={
          <>
            <button
              type="button"
              onClick={() => setModalOpen(false)}
              className="px-3.5 py-1.5 rounded-xl text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={saving || !formName.trim()}
              onClick={() => void handleSave()}
              className="px-4 py-1.5 rounded-xl omni-gradient-bg text-xs font-semibold text-white disabled:opacity-50"
            >
              {saving ? "Saving..." : editing ? "Save changes" : "Create project"}
            </button>
          </>
        }
      >
        <div className="space-y-3.5">
          <div className="space-y-1">
            <label className="text-xs font-medium text-[var(--text-secondary)]">Name</label>
            <input
              value={formName}
              onChange={(e) => setFormName(e.target.value)}
              placeholder="Q4 Product Launch"
              className="w-full rounded-xl bg-[var(--bg-elevated)] border border-[var(--border-default)] px-3 py-2 text-sm outline-none focus:border-[var(--border-strong)]"
            />
          </div>
          <div className="space-y-1">
            <label className="text-xs font-medium text-[var(--text-secondary)]">Description</label>
            <input
              value={formDesc}
              onChange={(e) => setFormDesc(e.target.value)}
              placeholder="Specs, research docs, and launch copy"
              className="w-full rounded-xl bg-[var(--bg-elevated)] border border-[var(--border-default)] px-3 py-2 text-sm outline-none focus:border-[var(--border-strong)]"
            />
          </div>
          <div className="space-y-1">
            <label className="text-xs font-medium text-[var(--text-secondary)]">System Instructions</label>
            <textarea
              value={formInstr}
              onChange={(e) => setFormInstr(e.target.value)}
              rows={4}
              placeholder="Always cite attached project specs and write concisely..."
              className="w-full rounded-xl bg-[var(--bg-elevated)] border border-[var(--border-default)] px-3 py-2 text-xs outline-none focus:border-[var(--border-strong)] resize-y"
            />
          </div>
          <div className="space-y-1">
            <label className="text-xs font-medium text-[var(--text-secondary)]">Accent Color</label>
            <div className="flex items-center gap-2">
              {COLORS.map((c) => (
                <button
                  key={c}
                  type="button"
                  onClick={() => setFormColor(c)}
                  className={`w-6 h-6 rounded-full transition-transform ${
                    formColor === c ? "ring-2 ring-offset-2 ring-offset-[var(--bg-surface)] ring-white scale-110" : ""
                  }`}
                  style={{ backgroundColor: c }}
                />
              ))}
            </div>
          </div>
        </div>
      </Modal>
    </div>
  );
};

export default ProjectsPage;
