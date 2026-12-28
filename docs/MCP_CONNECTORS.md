# OmniStudio AI — MCP Servers & SaaS Connectors

OmniStudio AI connects agents to real external tools and data sources through two complementary systems:

1. **Model Context Protocol (MCP) Client** (`/api/v1/mcp`) — Supports `stdio`, `sse`, and `streamable_http` transports.
2. **SaaS Connector Registry** (`/api/v1/connectors`) — Encrypted OAuth / API-key credential vault for third-party integrations with honest connection status and live health tests.

> [!IMPORTANT]
> All MCP `env` maps, MCP HTTP `headers`, and Connector `credentials` are encrypted at rest with Fernet (`FERNET_KEY` or a SHA-256-derived key from `JWT_SECRET` in `apps/api/.env`). Never commit API keys or client secrets to source control.

## Part 1: MCP Servers

### Supported Transports

| Transport | When to Use | Required Fields |
| --- | --- | --- |
| `stdio` | Local CLI MCP servers spawned as child processes (Node `npx`, Python `uvx`, binaries) | `name`, `transport: "stdio"`, `command`, `args`, optional `env` |
| `sse` | Remote HTTP Server-Sent Events MCP servers | `name`, `transport: "sse"`, `url`, optional `headers` |
| `streamable_http` | Modern Streamable HTTP MCP endpoints | `name`, `transport: "streamable_http"`, `url`, optional `headers` |

### Registering & Connecting via API

All endpoints require `Authorization: Bearer <access_token>`.

#### Example 1: Local Filesystem (`stdio`)

```json
POST /api/v1/mcp/servers
{
  "name": "Local Filesystem",
  "transport": "stdio",
  "command": "npx",
  "args": ["-y", "@modelcontextprotocol/server-filesystem", "D:/Projects/my-workspace"],
  "env": {},
  "is_enabled": true
}
```

#### Example 2: GitHub MCP Server (`stdio` with encrypted token)

```json
POST /api/v1/mcp/servers
{
  "name": "GitHub",
  "transport": "stdio",
  "command": "npx",
  "args": ["-y", "@modelcontextprotocol/server-github"],
  "env": {
    "GITHUB_PERSONAL_ACCESS_TOKEN": "ghp_your_token_here"
  },
  "is_enabled": true
}
```

#### Example 3: Remote SSE / Streamable HTTP Server

```json
POST /api/v1/mcp/servers
{
  "name": "Internal Analytics MCP",
  "transport": "streamable_http",
  "url": "https://mcp.internal.example.com/mcp",
  "headers": {
    "Authorization": "Bearer your-mcp-api-token"
  },
  "is_enabled": true
}
```

### Discovering & Calling Tools

1. **Connect & discover tools**: `POST /api/v1/mcp/servers/{id}/connect`
   Populates `discovered_tools`, updates `status` (`connected` / `error`), and stores `last_connected_at` or `last_error`.
2. **List all discovered tools**: `GET /api/v1/mcp/tools`
3. **Invoke a tool manually**:
   ```json
   POST /api/v1/mcp/servers/{id}/call
   {
     "tool_name": "search_repositories",
     "arguments": { "query": "omnistudio" }
   }
   ```
4. **Use inside chat**: Set `"use_mcp": true` in `POST /api/v1/chat/stream` (or enable the MCP toggle in the chat composer).

### Security & Human-in-the-Loop Approvals

- Tool calls flagged as sensitive (`mcp_tool`) can pause on `ApprovalBroker` for explicit approval via `POST /api/v1/approvals/{id}/decision`.
- For `stdio` servers on Windows, ensure commands like `npx` or `uvx` are installed on `PATH` (or supply the absolute path to the executable).
- Avoid pointing filesystem MCP servers at system directories or secrets folders.

### Docker Note for `stdio` MCP Servers

Inside `docker/Dockerfile.api`, Node.js is not installed by default. When running the API in Docker, prefer remote `sse` / `streamable_http` MCP servers or Python-based `stdio` servers installed in the container image.

## Part 2: SaaS Connectors

The Connector Registry (`/api/v1/connectors`) provides a unified, honest setup experience — unconfigured connectors display `not_configured` with exact setup instructions rather than mock data.

### Connector Status Lifecycle

- `not_configured` — No credentials saved yet.
- `configured` — Credentials saved (encrypted in `connectors.credentials_encrypted`), not yet verified.
- `connected` — `POST /api/v1/connectors/{key}/test` succeeded.
- `error` — Last connection test failed; see `last_error`.

### Supported Connectors & Env Variables

Optional OAuth app credentials can be configured globally in `apps/api/.env` (matching `apps/api/app/core/config.py`) or per-user through the UI / API:

| Connector Key | Service | Environment Variables (`apps/api/.env`) |
| --- | --- | --- |
| `google` | Google Workspace (Drive, Gmail, Calendar) | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` |
| `github` | GitHub | `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` |
| `microsoft` | Microsoft 365 (Graph) | `MICROSOFT_CLIENT_ID`, `MICROSOFT_CLIENT_SECRET` |
| `slack` | Slack | `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET` |
| `notion` | Notion | `NOTION_CLIENT_ID`, `NOTION_CLIENT_SECRET` |
| `jira` | Atlassian Jira | `JIRA_CLIENT_ID`, `JIRA_CLIENT_SECRET` |
| `figma` | Figma | `FIGMA_CLIENT_ID`, `FIGMA_CLIENT_SECRET` |
| `linear` | Linear | `LINEAR_CLIENT_ID`, `LINEAR_CLIENT_SECRET` |

### Configuring a Connector via API

```json
PUT /api/v1/connectors/github
{
  "credentials": {
    "token": "ghp_your_personal_access_token"
  },
  "settings": {
    "default_org": "your-org"
  }
}
```

Test connectivity immediately:

```text
POST /api/v1/connectors/github/test
```

Remove stored credentials at any time:

```text
DELETE /api/v1/connectors/github
```

## Key Vault Best Practice

Generate a dedicated `FERNET_KEY` once with `scripts/init-env.ps1` and keep it stable across restarts. Rotating `FERNET_KEY` (or `JWT_SECRET` when `FERNET_KEY` is blank) prevents decryption of previously stored MCP secrets, provider keys, and connector credentials.
