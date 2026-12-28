# OmniStudio AI

A full-fledged, multi-user-ready, multimodal **AI Operating System** (Gemini / ChatGPT / Claude class) powered by **FreeLLMAPI**, **agy-byom**, **LangChain / LangGraph**, **MCP**, **FastAPI**, **React 19**, **PostgreSQL + pgvector**, and an **Electron Windows Desktop `.exe`**.

## Key Capabilities

1. **Core Chat & Messaging UI** — Token-by-token streaming + Stop, message editing/branching (`< 1/2 >`), regenerate with model switch/instruction, copy/Markdown/code copy, per-message Read Aloud, feedback, quote-and-reply, prompt enhancer & follow-up chips, rich GFM Markdown, LaTeX (KaTeX), Shiki syntax highlighting, inline citation badges.
2. **Workspace & Organization** — Full-text chat search, pin/rename/archive, Projects/Folders with system instructions & persistent RAG knowledge bases, Temporary/Incognito chats, Custom Assistants (GPTs/Gems), persistent read-only Shareable Links (`/share/:token`), bulk JSON/HTML export & wipe.
3. **Canvas & Inline Document Viewer** — Split-screen editable Canvas with revision history (undo/redo), targeted inline rewrite/comment, live sandboxed preview (HTML/CSS/JS, React JSX, SVG, Mermaid), inline PDF viewer (page jump, zoom, citation highlights), inline DOCX/XLSX/PPTX/CSV/code viewers, and one-click exports (PDF, DOCX, XLSX with live formulas, PPTX, CSV, Markdown).
4. **Multimodal Perception** — Vision image upload/OCR/debugging, PDF/DOCX/XLSX/PPTX/TXT/MD/JSON/ZIP ingestion, YouTube transcript & video frame Q&A, audio upload transcription, Live Camera & Live Screen Sharing streamed as frames to selectable vision models.
5. **Voice, Audio & Speech** — Dictation (STT), neural Read Aloud (`edge-tts` + FreeLLMAPI `/v1/audio/speech`), **Real-Time Duplex Voice Mode** (WebSocket VAD + barge-in interruption + selectable voices), **Two-Host Audio Overview / Podcast Generator**, and voice translation.
6. **Generative Media Studio** — Text-to-image, conversational image editing / inpaint mask editor, text-to-video / image-to-video (FreeLLMAPI media endpoints with honest status if upstream key isn't unlocked), music/SFX, and interactive Recharts data visualizations.
7. **Agentic Workflows, Swarm & Research** — **LangGraph Multi-Agent Swarm** (Supervisor + parallel Researcher, Coder, Analyst, Critic, Synthesizer with live SSE event graph), **Deep Research Mode** (multi-step DuckDuckGo search + page extraction + cross-checked cited report), **Playwright Browser Agent** (live screenshots + HITL approvals), **Scheduled Tasks (APScheduler)**, and persistent async background jobs with notifications.
8. **MCP, Connectors, Sandbox & Coding Agent** — Real **MCP client** (stdio / SSE / Streamable HTTP), **Connector Registry** (encrypted OAuth/API-key vault for Google Workspace, M365, Slack, Notion, GitHub, Jira, Figma, Linear — honest setup UI, zero fake data), **Hybrid Code Interpreter** (Docker when daemon active, isolated Python/Node subprocess fallback), and workspace-jailed **Local File & Terminal Agent** with mandatory HITL diff/command approvals.
9. **Memory, Personalization & Controls** — Cross-chat persistent memory (auto-extract + manage/edit/delete/toggle), split Custom Instructions, unified Model Picker across FreeLLMAPI (`88+` live models) & `agy-byom` (`8` `freeai` models) + custom BYOK providers, Reasoning/Thinking effort control + collapsible Thought Trace, and context window token meter with auto-compaction.

## Quick Start (Windows)

```powershell
# 1. Start both API (port 8000) and Web UI (port 5173)
powershell -ExecutionPolicy Bypass -File scripts/start-dev.ps1

# 2. Or build the Windows desktop .exe (NSIS installer + portable)
npm run dist:win

# 3. Or run the full stack with PostgreSQL + pgvector + Redis in Docker
docker compose -f docker/docker-compose.yml up --build
```

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and [docs/SETUP.md](docs/SETUP.md) for full details.
