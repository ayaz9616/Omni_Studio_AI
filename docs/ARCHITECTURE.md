# OmniStudio AI — System Architecture

OmniStudio AI is a multimodal, multi-agent AI operating system combining a React 19 web workspace, an Electron Windows desktop shell, and a FastAPI + LangGraph + MCP backend backed by either PostgreSQL 17 (+ `pgvector`) or standalone SQLite.

## High-Level System Architecture

```mermaid
flowchart TB
    subgraph Clients["Clients"]
        Web["React 19 Web UI (Vite / Nginx)"]
        Desktop["Electron Windows Desktop (.exe)"]
    end

    subgraph Edge["Edge / Reverse Proxy"]
        Proxy["Nginx (:80 / :3000) or Electron Loopback (:4173)"]
    end

    subgraph API["FastAPI Backend (apps/api :8000)"]
        Routers["REST + SSE + WebSocket Routers (/api/v1)"]
        Events["EventBus / StreamRegistry / ApprovalBroker"]
        Swarm["LangGraph Multi-Agent Swarm"]
        Research["Deep Research Pipeline"]
        MCP["MCP Client (stdio / SSE / Streamable HTTP)"]
        Sandbox["Hybrid Sandbox & Local Workspace Agent"]
        Scheduler["APScheduler Background Tasks"]
        RAG["RAG Ingestion & Hybrid Retriever"]
        Media["Voice / TTS / STT / Media Studio"]
    end

    subgraph Gateways["Model Gateways"]
        FreeLLM["FreeLLMAPI (127.0.0.1:31415/v1)"]
        Agy["agy-byom (127.0.0.1:24180)"]
        BYOK["Custom OpenAI / Gemini / Anthropic / Ollama"]
    end

    subgraph Data["Persistence & Storage"]
        PG["PostgreSQL 17 + pgvector (primary)"]
        SQLite["SQLite WAL (standalone desktop fallback)"]
        Redis["Redis 7 (optional pub/sub fan-out)"]
        FS["Local Volumes (uploads / exports / media)"]
    end

    Web --> Proxy
    Desktop --> Proxy
    Proxy -->|"HTTP / SSE (unbuffered) / WS"| Routers
    Routers --> Events
    Routers --> Swarm
    Routers --> Research
    Routers --> MCP
    Routers --> Sandbox
    Routers --> Scheduler
    Routers --> RAG
    Routers --> Media
    Routers --> FreeLLM
    Routers --> Agy
    Routers --> BYOK
    Swarm --> FreeLLM
    Swarm --> Agy
    Research --> FreeLLM
    RAG --> PG
    RAG --> SQLite
    Routers --> PG
    Routers --> SQLite
    Events --> Redis
    Media --> FS
    RAG --> FS
```

## Monorepo Layout

| Path | Responsibility |
| --- | --- |
| `apps/api/` | FastAPI async backend, SQLAlchemy 2 ORM, Alembic migrations, LangGraph Swarm & Research, MCP client, voice/media pipelines, sandbox, scheduler. |
| `apps/web/` | React 19 + TypeScript + Vite frontend (chat, branching tree, Canvas editor, document viewers, media studio, swarm graph, MCP/connector settings). |
| `apps/desktop/` | Electron 33 + TypeScript Windows wrapper (`nsis` installer & `portable` `.exe`) with tray, native notifications, single-instance lock, and embedded `web-dist` proxy server. |
| `docker/` | Production `Dockerfile.api`, multi-stage `Dockerfile.web`, unbuffered SSE/WebSocket `nginx.conf`, and `docker-compose.yml` (`pgvector/pgvector:pg17`, `redis:7-alpine`, `api`, `web`). |
| `scripts/` | Windows PowerShell automation (`init-env.ps1`, `start-dev.ps1`, `setup-postgres.ps1`, `build-desktop.ps1`). |
| `docs/` | Architecture, setup, MCP/connectors, desktop packaging, and API contract documentation. |

## Streaming & Real-Time Data Flows

OmniStudio AI uses unbuffered Server-Sent Events (SSE) for unidirectional token/progress streaming and a WebSocket channel for full-duplex voice:

| Channel | Protocol | Purpose |
| --- | --- | --- |
| `POST /api/v1/chat/stream` | SSE | Emits `meta`, `thought`, `token`, `citation`, `tool_call`, `artifact`, `follow_ups`, `done`, `error`. |
| `POST /api/v1/chat/stop/{stream_id}` | REST | Signals `StreamRegistry` `asyncio.Event` to cancel generation immediately. |
| `GET /api/v1/swarm/runs/{id}/stream` | SSE | Streams per-agent state transitions, handoffs, tool calls, and synthesized output. |
| `GET /api/v1/research/runs/{id}/stream` | SSE | Streams search queries, page fetches, verification notes, and report synthesis. |
| `GET /api/v1/jobs/stream` | SSE | Live background job progress and completion notifications. |
| `WS /api/v1/voice/duplex` | WebSocket | Bidirectional voice (`audio_text`, `frame`, `barge_in`, `config` -> `state`, `transcript`, `thought`, `token`, `audio_chunk`, `done`, `error`). |

Both `docker/nginx.conf` (`proxy_buffering off`, `X-Accel-Buffering: no`) and the Electron embedded loopback server stream chunks directly without buffering.

## Branching Conversation Tree Model

Rather than storing a flat message list, conversations form a parent-linked tree in the `messages` table (`parent_id` indexed alongside `conversation_id`), while `conversations.active_leaf_id` tracks the currently viewed branch leaf.

```mermaid
flowchart LR
    U1["User M1 (parent: null)"] --> A1["Assistant M2 (parent: M1)"]
    U1 --> A1B["Assistant M2b - Regenerated (parent: M1)"]
    A1 --> U2["User M3 (parent: M2)"]
    A1 --> U2B["User M3b - Edited (parent: M2)"]
    U2 --> A2["Assistant M4 (active_leaf_id)"]
    U2B --> A2B["Assistant M4b"]
```

When `GET /api/v1/conversations/{id}` is called, the API returns:
- `messages`: all nodes belonging to the conversation.
- `active_path_ids`: ordered root-to-`active_leaf_id` message IDs rendered in the linear chat view.
- `branches`: `Record<parent_id_or_root, string[]>` mapping each parent ID (or root key) to ordered sibling IDs so the UI renders `< 1/2 >` branch switchers.

Editing a user message or regenerating an assistant reply appends a new sibling node sharing the same `parent_id`, preserving history non-destructively.

## LangGraph Multi-Agent Swarm

```mermaid
flowchart TD
    Task["User Task (POST /api/v1/swarm/runs)"] --> Sup["Supervisor Node (plans & routes)"]
    Sup --> Res["Researcher Agent"]
    Sup --> Cod["Coder Agent"]
    Sup --> Ana["Analyst Agent"]
    Sup --> Cri["Critic Agent"]
    Res --> Sup
    Cod --> Sup
    Ana --> Sup
    Cri -->|"Critique / Gaps"| Sup
    Sup -->|"HITL gate when sensitive"| Approval["ApprovalBroker (pending decision)"]
    Approval --> Sup
    Sup -->|"Converged or max_rounds"| Syn["Synthesizer Node"]
    Syn --> Out["Final Output + Persisted SwarmRun + SSE done"]
```

Each run persists its `agent_config`, `steps`, `sources`, `status`, and `final_output` in `swarm_runs`, and emits live updates through `EventBus` so browser reloads can reattach without losing state.

## Deep Research Pipeline

```mermaid
flowchart LR
    Q["Research Query"] --> Plan["Query Decomposition (multi-angle subqueries)"]
    Plan --> Search["Web Search (DuckDuckGo / SearXNG / Tavily / Brave)"]
    Search --> Fetch["Page Fetch & Clean Extraction (BeautifulSoup)"]
    Fetch --> Verify["Cross-Check & Source Deduplication"]
    Verify --> Gaps{"Coverage Sufficient?"}
    Gaps -->|"No (depth budget left)"| Plan
    Gaps -->|"Yes"| Report["Synthesized Cited Report + Sources"]
```

## Hybrid Database Strategy (PostgreSQL 17 + `pgvector` vs SQLite)

`apps/api/app/db/session.py` detects database capabilities automatically at startup inside `init_db()` and exposes them via `get_db_capabilities()` (and `GET /api/v1/auth/status`):

| Capability | PostgreSQL 17 + `pgvector` | PostgreSQL 17 (no `pgvector`) | SQLite (default standalone) |
| --- | --- | --- | --- |
| `dialect` | `"postgresql"` | `"postgresql"` | `"sqlite"` |
| `pgvector` | `true` (`CREATE EXTENSION IF NOT EXISTS vector`) | `false` | `false` |
| `fts_postgres` | `true` (`tsvector` FTS) | `true` (`tsvector` FTS) | `false` |
| Embeddings fallback | Native vector extension available | JSON embeddings + NumPy cosine similarity | JSON embeddings + NumPy cosine similarity |
| Concurrency | Async connection pool (`pool_size=10`, `max_overflow=20`, `pool_pre_ping=True`) | Async connection pool | `PRAGMA journal_mode=WAL` + `PRAGMA foreign_keys=ON` |

All ORM tables use portable SQLAlchemy 2 types (`String(36)` UUID keys, timezone-aware `DateTime`, `JSON`) so schema migrations work cleanly on both PostgreSQL and SQLite (with Alembic `render_as_batch=True` enabled automatically on SQLite).

## Security & Encryption Model

- **Authentication**: `HS256` JWT access tokens (`ACCESS_TOKEN_EXPIRE_MINUTES`) plus opaque random refresh tokens stored as SHA-256 hashes in `refresh_tokens`. First registered user automatically receives role `admin`.
- **Passwords**: `bcrypt` with cost factor 12.
- **Secrets at rest**: Provider API keys, MCP `env`/`headers`, and SaaS connector credentials are encrypted using `cryptography.fernet.Fernet` (`FERNET_KEY` when set, otherwise a key derived via SHA-256 from `JWT_SECRET`). Decrypted secrets are never returned by API list/read endpoints.
- **Workspace jailing**: Local file agent paths pass through `resolve_safe_path()` to prevent path traversal outside `HOST_WORKSPACE_ROOT`.
- **Human-in-the-loop (HITL)**: Sensitive actions (`shell_command`, `file_write`, `file_delete`, `browser_submit`, `mcp_tool`) wait on `ApprovalBroker` until approved or rejected via `POST /api/v1/approvals/{id}/decision`.
