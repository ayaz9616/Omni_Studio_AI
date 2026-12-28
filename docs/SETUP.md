# OmniStudio AI — Setup Guide

This guide covers local development (SQLite or PostgreSQL 17), full Docker Compose deployment with `pgvector`, FreeLLMAPI media provider unlocks, and optional Playwright/Whisper extras.

## Prerequisites

- **Python** 3.10+ (3.11 recommended; `uv` speeds up installs)
- **Node.js** 20+ (22 LTS recommended) with `npm`
- **Optional — Docker Desktop** (for PostgreSQL 17 + `pgvector`, Redis, sandboxed execution, or full-stack Compose)
- **Model gateways** (running on the host):
  - **FreeLLMAPI** at `http://127.0.0.1:31415/v1` (unified gateway for chat/vision/reasoning/media models)
  - **`agy-byom`** at `http://127.0.0.1:24180` (optional local `freeai` gateway)

## 1. Local Development (SQLite — Fastest Start)

### Step 1: Generate environment secrets

```powershell
powershell -ExecutionPolicy Bypass -File scripts/init-env.ps1
```

This creates `apps/api/.env` from `.env.example` with fresh cryptographically random `JWT_SECRET` and `FERNET_KEY` values. Edit `FREELLMAPI_API_KEY` (and any optional provider keys) in `apps/api/.env`.

### Step 2: Install backend and frontend dependencies

```powershell
# Backend virtual environment (uv recommended)
uv venv apps/api/.venv
uv pip install --python apps/api/.venv/Scripts/python.exe -e "apps/api[dev]"

# Frontend & workspace dependencies
npm install
```

### Step 3: Launch API + Web UI

```powershell
powershell -ExecutionPolicy Bypass -File scripts/start-dev.ps1
```

Pass `-NewWindows` to launch FastAPI and Vite in separate console windows.

URLs once running:
- **Web UI**: `http://localhost:5173`
- **API Docs (Swagger)**: `http://127.0.0.1:8000/docs`
- **Health Check**: `http://127.0.0.1:8000/health`

The script checks whether FreeLLMAPI (`31415`) and `agy-byom` (`24180`) are reachable and warns (without aborting) if either is offline.

## 2. Switching to PostgreSQL 17 (+ `pgvector`) & Alembic

### Option A: Docker PostgreSQL 17 with `pgvector` (Recommended)

```powershell
powershell -ExecutionPolicy Bypass -File scripts/setup-postgres.ps1 -Mode docker
```

This starts `pgvector/pgvector:pg17` from `docker/docker-compose.yml`, waits for `pg_isready`, updates `DATABASE_URL` in `apps/api/.env`, and runs `alembic upgrade head` if revision files exist.

### Option B: Existing Local PostgreSQL 17 Service

```powershell
powershell -ExecutionPolicy Bypass -File scripts/setup-postgres.ps1 `
  -Mode local `
  -HostName 127.0.0.1 `
  -Port 5432 `
  -User postgres `
  -Password "YOUR_PASSWORD" `
  -Database omnistudio
```

If `pgvector` is not installed on your local PostgreSQL instance, OmniStudio AI automatically falls back to JSON embeddings with NumPy cosine similarity and PostgreSQL `tsvector` full-text search.

### Running Alembic Migrations

```powershell
cd apps/api

# Generate a new migration after editing app/db/models.py
.\.venv\Scripts\alembic.exe revision --autogenerate -m "initial schema"

# Apply migrations to the database configured in apps/api/.env
.\.venv\Scripts\alembic.exe upgrade head

# Check current revision
.\.venv\Scripts\alembic.exe current
```

`apps/api/alembic/env.py` reads `DATABASE_URL` dynamically from `app.core.config.get_settings().database_url` and enables `render_as_batch=True` automatically when targeting SQLite.

## 3. Full Stack via Docker Compose

```powershell
# Optional: set JWT_SECRET, FERNET_KEY, FREELLMAPI_API_KEY, POSTGRES_PASSWORD in shell or docker/.env
docker compose -f docker/docker-compose.yml up --build -d
```

Services started:
- **`db`** (`pgvector/pgvector:pg17`) — port `${POSTGRES_PORT:-5432}`, named volume `pgdata`
- **`redis`** (`redis:7-alpine`, AOF enabled) — port `${REDIS_PORT:-6379}`, named volume `redisdata`
- **`api`** (`docker/Dockerfile.api`) — port `${API_PORT:-8000}`, named volume `apidata` (`/app/data`)
- **`web`** (`docker/Dockerfile.web`, Nginx Alpine) — port `${WEB_PORT:-3000}` (proxies `/api/` with SSE `proxy_buffering off` and WebSocket upgrade for `/api/v1/voice/duplex`)

### Host Model Gateways from Inside Docker

`docker-compose.yml` configures `extra_hosts: ["host.docker.internal:host-gateway"]` so the `api` container reaches host services on Windows, macOS, and Linux:
- `FREELLMAPI_BASE_URL=http://host.docker.internal:31415/v1`
- `AGY_BYOM_BASE_URL=http://host.docker.internal:24180`

Ensure FreeLLMAPI and `agy-byom` bind to `0.0.0.0` (or allow Docker bridge traffic) if running on Linux hosts.

### Optional Docker API Extras

Build `api` with optional extras (`whisper`, `browser`, or `whisper,browser`):

```powershell
$env:API_EXTRAS = "whisper"
docker compose -f docker/docker-compose.yml up --build -d api
```

## 4. FreeLLMAPI Media Provider Unlocks

Chat, reasoning, vision, and TTS (`edge-tts`) work out of the box once FreeLLMAPI or `agy-byom` is reachable. Generative media endpoints in `/api/v1/media` depend on what upstream providers are unlocked in your FreeLLMAPI instance:

| Feature | Endpoint | Upstream Requirement |
| --- | --- | --- |
| Read Aloud & Two-Host Podcast | `POST /api/v1/voice/tts`, `/api/v1/media/podcast` | Works locally via `edge-tts` (no API key required) or FreeLLMAPI `/v1/audio/speech` |
| Text-to-Image / Image Edit | `POST /api/v1/media/image`, `/image/edit` | FreeLLMAPI upstream image provider key unlocked |
| Text/Image-to-Video | `POST /api/v1/media/video` | FreeLLMAPI upstream video provider key unlocked |
| Music / SFX Audio | `POST /api/v1/media/audio` | FreeLLMAPI upstream audio provider key unlocked |

Query `GET /api/v1/media/capabilities` at runtime to see which modalities are currently enabled. Unconfigured modalities report an honest `unavailable` status rather than returning mock media.

## 5. Optional Extras

### Playwright Browser Agent

```powershell
uv pip install --python apps/api/.venv/Scripts/python.exe -e "apps/api[browser]"
.\apps\api\.venv\Scripts\playwright.exe install chromium
```

Set `PLAYWRIGHT_HEADLESS=true` (default) or `false` in `apps/api/.env` to watch the browser live.

### Local Whisper STT (`faster-whisper`)

```powershell
uv pip install --python apps/api/.venv/Scripts/python.exe -e "apps/api[whisper]"
```

Set `ENABLE_LOCAL_WHISPER=true` in `apps/api/.env`.

### Web Search Providers

Set `SEARCH_ENGINE` in `apps/api/.env`:
- `duckduckgo` (default, zero key required)
- `searxng` (set `SEARXNG_URL`)
- `tavily` (set `TAVILY_API_KEY`)
- `brave` (set `BRAVE_SEARCH_API_KEY`)

## 6. Troubleshooting

- **`uvicorn.exe not found`**: Create `apps/api/.venv` and install `-e apps/api` as shown in Step 2.
- **No models listed**: Verify FreeLLMAPI (`http://127.0.0.1:31415/v1/models`) or `agy-byom` (`http://127.0.0.1:24180/v1beta/models`) responds, then call `POST /api/v1/models/sync` (or click Sync in Settings).
- **PostgreSQL password special characters**: `setup-postgres.ps1` URL-encodes user/password/db automatically, and `alembic/env.py` escapes `%` for ConfigParser safety.
- **Docker `web` returns 502 on `/api/`**: Check `docker compose -f docker/docker-compose.yml logs api` and ensure `api` healthcheck is green.
