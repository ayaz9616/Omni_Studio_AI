from __future__ import annotations

import json
import logging
from typing import Any

import httpx
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.events import utcnow
from app.core.security import decrypt_secret, encrypt_secret
from app.db.models import ConnectorConfig

logger = logging.getLogger(__name__)


CONNECTOR_DEFINITIONS: dict[str, dict[str, Any]] = {
    "gmail": {
        "key": "gmail",
        "name": "Gmail",
        "category": "google",
        "auth_type": "oauth2",
        "description": "Search, read, draft, and triage emails in Gmail.",
        "docs_url": "https://developers.google.com/gmail/api/quickstart/python",
        "setup_instructions": (
            "1. Open Google Cloud Console → APIs & Services → Enable Gmail API.\n"
            "2. Create an OAuth 2.0 Client ID (Web application).\n"
            "3. Paste Client ID & Client Secret below, plus an OAuth access token to verify live access."
        ),
        "scopes": [
            "https://www.googleapis.com/auth/gmail.readonly",
            "https://www.googleapis.com/auth/gmail.compose",
        ],
        "fields": [
            {"name": "client_id", "label": "OAuth Client ID", "type": "text", "required": True, "placeholder": "123456.apps.googleusercontent.com"},
            {"name": "client_secret", "label": "OAuth Client Secret", "type": "password", "required": True, "placeholder": "GOCSPX-..."},
            {"name": "access_token", "label": "OAuth Access Token (optional for live test)", "type": "password", "required": False, "placeholder": "ya29...."},
        ],
    },
    "google_drive": {
        "key": "google_drive",
        "name": "Google Drive",
        "category": "google",
        "auth_type": "oauth2",
        "description": "Browse, search, and import files from Google Drive.",
        "docs_url": "https://developers.google.com/drive/api/guides/about-sdk",
        "setup_instructions": (
            "1. Enable Google Drive API in Google Cloud Console.\n"
            "2. Create OAuth 2.0 credentials and add your redirect URI.\n"
            "3. Save Client ID/Secret and an optional OAuth access token for live verification."
        ),
        "scopes": ["https://www.googleapis.com/auth/drive.readonly"],
        "fields": [
            {"name": "client_id", "label": "OAuth Client ID", "type": "text", "required": True, "placeholder": "123456.apps.googleusercontent.com"},
            {"name": "client_secret", "label": "OAuth Client Secret", "type": "password", "required": True, "placeholder": "GOCSPX-..."},
            {"name": "access_token", "label": "OAuth Access Token (optional for live test)", "type": "password", "required": False, "placeholder": "ya29...."},
        ],
    },
    "google_docs": {
        "key": "google_docs",
        "name": "Google Docs",
        "category": "google",
        "auth_type": "oauth2",
        "description": "Read and create Google Docs documents from conversations and artifacts.",
        "docs_url": "https://developers.google.com/docs/api/how-tos/overview",
        "setup_instructions": (
            "1. Enable Google Docs API in Google Cloud Console.\n"
            "2. Create OAuth 2.0 credentials.\n"
            "3. Save Client ID/Secret and an optional OAuth access token for live verification."
        ),
        "scopes": ["https://www.googleapis.com/auth/documents"],
        "fields": [
            {"name": "client_id", "label": "OAuth Client ID", "type": "text", "required": True, "placeholder": "123456.apps.googleusercontent.com"},
            {"name": "client_secret", "label": "OAuth Client Secret", "type": "password", "required": True, "placeholder": "GOCSPX-..."},
            {"name": "access_token", "label": "OAuth Access Token (optional for live test)", "type": "password", "required": False, "placeholder": "ya29...."},
        ],
    },
    "google_calendar": {
        "key": "google_calendar",
        "name": "Google Calendar",
        "category": "google",
        "auth_type": "oauth2",
        "description": "Read upcoming events and schedule calendar blocks.",
        "docs_url": "https://developers.google.com/calendar/api/guides/overview",
        "setup_instructions": (
            "1. Enable Google Calendar API in Google Cloud Console.\n"
            "2. Create OAuth 2.0 credentials.\n"
            "3. Save Client ID/Secret and an optional OAuth access token for live verification."
        ),
        "scopes": ["https://www.googleapis.com/auth/calendar.events"],
        "fields": [
            {"name": "client_id", "label": "OAuth Client ID", "type": "text", "required": True, "placeholder": "123456.apps.googleusercontent.com"},
            {"name": "client_secret", "label": "OAuth Client Secret", "type": "password", "required": True, "placeholder": "GOCSPX-..."},
            {"name": "access_token", "label": "OAuth Access Token (optional for live test)", "type": "password", "required": False, "placeholder": "ya29...."},
        ],
    },
    "google_maps": {
        "key": "google_maps",
        "name": "Google Maps",
        "category": "google",
        "auth_type": "api_key",
        "description": "Geocode addresses, search places, and compute routes.",
        "docs_url": "https://developers.google.com/maps/documentation/geocoding/get-api-key",
        "setup_instructions": (
            "1. Open Google Cloud Console → Google Maps Platform → Keys & Credentials.\n"
            "2. Enable Geocoding API and Places API.\n"
            "3. Paste the API key below and run Test Connection."
        ),
        "scopes": ["maps.geocoding", "maps.places"],
        "fields": [
            {"name": "api_key", "label": "Google Maps API Key", "type": "password", "required": True, "placeholder": "AIza..."},
        ],
    },
    "youtube": {
        "key": "youtube",
        "name": "YouTube",
        "category": "google",
        "auth_type": "api_key_or_oauth2",
        "description": "Search videos, fetch metadata, and inspect playlists via YouTube Data API v3.",
        "docs_url": "https://developers.google.com/youtube/v3/getting-started",
        "setup_instructions": (
            "1. Enable YouTube Data API v3 in Google Cloud Console.\n"
            "2. Create an API key (for public reads) or OAuth 2.0 credentials (for private playlists).\n"
            "Note: Public YouTube transcript import works in Files without an API key."
        ),
        "scopes": ["https://www.googleapis.com/auth/youtube.readonly"],
        "fields": [
            {"name": "api_key", "label": "YouTube Data API Key", "type": "password", "required": False, "placeholder": "AIza..."},
            {"name": "client_id", "label": "OAuth Client ID (optional)", "type": "text", "required": False, "placeholder": "123456.apps.googleusercontent.com"},
            {"name": "client_secret", "label": "OAuth Client Secret (optional)", "type": "password", "required": False, "placeholder": "GOCSPX-..."},
            {"name": "access_token", "label": "OAuth Access Token (optional)", "type": "password", "required": False, "placeholder": "ya29...."},
        ],
    },
    "microsoft_365": {
        "key": "microsoft_365",
        "name": "Microsoft 365",
        "category": "productivity",
        "auth_type": "oauth2",
        "description": "Access Outlook Mail, OneDrive, and Microsoft Graph calendar data.",
        "docs_url": "https://learn.microsoft.com/en-us/graph/auth-v2-user",
        "setup_instructions": (
            "1. Register an app in Microsoft Entra ID (Azure AD).\n"
            "2. Add Microsoft Graph delegated permissions (User.Read, Mail.Read, Files.Read).\n"
            "3. Paste Tenant ID, Client ID, Client Secret, and optional Graph Access Token."
        ),
        "scopes": ["User.Read", "Mail.Read", "Files.Read", "Calendars.Read"],
        "fields": [
            {"name": "tenant_id", "label": "Tenant ID", "type": "text", "required": False, "placeholder": "common"},
            {"name": "client_id", "label": "Application (Client) ID", "type": "text", "required": True, "placeholder": "00000000-0000-0000-0000-000000000000"},
            {"name": "client_secret", "label": "Client Secret", "type": "password", "required": True, "placeholder": "..."},
            {"name": "access_token", "label": "Graph Access Token (optional for live test)", "type": "password", "required": False, "placeholder": "eyJ..."},
        ],
    },
    "slack": {
        "key": "slack",
        "name": "Slack",
        "category": "communication",
        "auth_type": "token",
        "description": "Read channels, summarize threads, and post approved updates in Slack.",
        "docs_url": "https://api.slack.com/authentication/token-types",
        "setup_instructions": (
            "1. Create a Slack App at api.slack.com/apps.\n"
            "2. Under OAuth & Permissions, add scopes (channels:read, chat:write, users:read).\n"
            "3. Install the app to your workspace and paste the Bot User OAuth Token (xoxb-...)."
        ),
        "scopes": ["channels:read", "chat:write", "users:read"],
        "fields": [
            {"name": "bot_token", "label": "Bot User OAuth Token", "type": "password", "required": True, "placeholder": "xoxb-..."},
            {"name": "signing_secret", "label": "Signing Secret (optional)", "type": "password", "required": False, "placeholder": "..."},
        ],
    },
    "notion": {
        "key": "notion",
        "name": "Notion",
        "category": "productivity",
        "auth_type": "token",
        "description": "Query databases, read pages, and publish notes to Notion.",
        "docs_url": "https://developers.notion.com/docs/create-a-notion-integration",
        "setup_instructions": (
            "1. Visit notion.so/my-integrations and create an Internal Integration.\n"
            "2. Copy the Internal Integration Secret (ntn_... or secret_...).\n"
            "3. Share target Notion pages/databases with your integration."
        ),
        "scopes": ["read_content", "insert_content", "update_content"],
        "fields": [
            {"name": "api_key", "label": "Internal Integration Secret", "type": "password", "required": True, "placeholder": "ntn_..."},
        ],
    },
    "github": {
        "key": "github",
        "name": "GitHub",
        "category": "engineering",
        "auth_type": "token",
        "description": "Inspect repositories, issues, pull requests, and actions via GitHub REST API.",
        "docs_url": "https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens",
        "setup_instructions": (
            "1. Open GitHub → Settings → Developer settings → Personal access tokens.\n"
            "2. Create a Fine-grained token with repo/issues/pull_requests permissions.\n"
            "3. Paste the token below and click Test Connection."
        ),
        "scopes": ["repo", "read:user", "issues"],
        "fields": [
            {"name": "token", "label": "Personal Access Token", "type": "password", "required": True, "placeholder": "ghp_... or github_pat_..."},
        ],
    },
    "jira": {
        "key": "jira",
        "name": "Jira",
        "category": "engineering",
        "auth_type": "basic_token",
        "description": "Search Jira issues, inspect sprints, and draft ticket updates.",
        "docs_url": "https://support.atlassian.com/atlassian-account/docs/manage-api-tokens-for-your-atlassian-account/",
        "setup_instructions": (
            "1. Visit id.atlassian.com/manage-profile/security/api-tokens and create an API token.\n"
            "2. Enter your Jira Cloud subdomain (e.g. mycompany.atlassian.net), account email, and API token."
        ),
        "scopes": ["read:jira-work", "write:jira-work", "read:jira-user"],
        "fields": [
            {"name": "domain", "label": "Jira Cloud Domain", "type": "text", "required": True, "placeholder": "yourcompany.atlassian.net"},
            {"name": "email", "label": "Atlassian Account Email", "type": "text", "required": True, "placeholder": "you@company.com"},
            {"name": "api_token", "label": "API Token", "type": "password", "required": True, "placeholder": "ATATT3x..."},
        ],
    },
    "figma": {
        "key": "figma",
        "name": "Figma",
        "category": "design",
        "auth_type": "token",
        "description": "Fetch Figma file structure, design tokens, and comments.",
        "docs_url": "https://help.figma.com/hc/en-us/articles/8085703771159-Manage-personal-access-tokens",
        "setup_instructions": (
            "1. Open Figma → Account Settings → Security → Personal access tokens.\n"
            "2. Generate a new token with file_content:read scope.\n"
            "3. Paste the token below and click Test Connection."
        ),
        "scopes": ["files:read", "file_comments:read"],
        "fields": [
            {"name": "access_token", "label": "Personal Access Token", "type": "password", "required": True, "placeholder": "figd_..."},
        ],
    },
    "linear": {
        "key": "linear",
        "name": "Linear",
        "category": "engineering",
        "auth_type": "token",
        "description": "Query Linear issues, cycles, projects, and team roadmaps via GraphQL.",
        "docs_url": "https://developers.linear.app/docs/graphql/working-with-the-graphql-api",
        "setup_instructions": (
            "1. Open Linear → Settings → API → Personal API keys.\n"
            "2. Create a new key (lin_api_...).\n"
            "3. Paste the key below and click Test Connection."
        ),
        "scopes": ["read", "write"],
        "fields": [
            {"name": "api_key", "label": "Linear Personal API Key", "type": "password", "required": True, "placeholder": "lin_api_..."},
        ],
    },
}


def get_connector_definition(key: str) -> dict[str, Any] | None:
    return CONNECTOR_DEFINITIONS.get(key)


def _encrypt_credentials(credentials: dict[str, Any]) -> str:
    clean = {k: str(v) for k, v in (credentials or {}).items() if v is not None and str(v) != ""}
    if not clean:
        return ""
    return encrypt_secret(json.dumps(clean))


def _decrypt_credentials(encrypted: str) -> dict[str, str]:
    if not encrypted:
        return {}
    raw = decrypt_secret(encrypted)
    if not raw:
        return {}
    try:
        parsed = json.loads(raw)
        if isinstance(parsed, dict):
            return {str(k): str(v) for k, v in parsed.items()}
    except json.JSONDecodeError:
        logger.warning("Failed to parse decrypted connector credentials JSON")
    return {}


def _mask_secret(value: str) -> str:
    if not value:
        return ""
    if len(value) <= 6:
        return "••••••"
    return f"••••{value[-4:]}"


def serialize_connector(defn: dict[str, Any], cfg: ConnectorConfig | None) -> dict[str, Any]:
    creds = _decrypt_credentials(cfg.credentials_encrypted) if cfg else {}
    masked: dict[str, str] = {}
    for field in defn["fields"]:
        fname = field["name"]
        if fname in creds and creds[fname]:
            masked[fname] = _mask_secret(creds[fname]) if field["type"] == "password" else creds[fname]
    return {
        "key": defn["key"],
        "name": defn["name"],
        "category": defn["category"],
        "auth_type": defn["auth_type"],
        "description": defn["description"],
        "docs_url": defn["docs_url"],
        "setup_instructions": defn["setup_instructions"],
        "scopes": defn["scopes"],
        "fields": defn["fields"],
        "status": cfg.status if cfg else "not_configured",
        "configured_fields": sorted(creds.keys()),
        "masked_credentials": masked,
        "settings": (cfg.settings_json if cfg and cfg.settings_json else {}),
        "last_tested_at": cfg.last_tested_at.isoformat() if cfg and cfg.last_tested_at else None,
        "last_error": cfg.last_error if cfg else "",
        "updated_at": cfg.updated_at.isoformat() if cfg and cfg.updated_at else None,
    }


async def list_connectors_for_user(db: AsyncSession, user_id: str) -> list[dict[str, Any]]:
    res = await db.execute(select(ConnectorConfig).where(ConnectorConfig.user_id == user_id))
    existing = {row.connector_key: row for row in res.scalars().all()}
    return [serialize_connector(defn, existing.get(key)) for key, defn in CONNECTOR_DEFINITIONS.items()]


async def save_connector_config(
    db: AsyncSession,
    user_id: str,
    key: str,
    credentials: dict[str, Any] | None,
    settings_dict: dict[str, Any] | None,
) -> dict[str, Any]:
    defn = get_connector_definition(key)
    if not defn:
        raise ValueError(f"Unknown connector: {key}")

    res = await db.execute(
        select(ConnectorConfig).where(
            ConnectorConfig.user_id == user_id,
            ConnectorConfig.connector_key == key,
        )
    )
    cfg = res.scalar_one_or_none()
    if cfg is None:
        cfg = ConnectorConfig(user_id=user_id, connector_key=key)
        db.add(cfg)

    existing_creds = _decrypt_credentials(cfg.credentials_encrypted)
    merged_creds = dict(existing_creds)
    if credentials is not None:
        for fname, fval in credentials.items():
            # Allow keeping existing secret if UI sends empty/masked placeholder
            if isinstance(fval, str) and fval.startswith("••••"):
                continue
            if fval is None or str(fval) == "":
                merged_creds.pop(fname, None)
            else:
                merged_creds[fname] = str(fval).strip()

    cfg.credentials_encrypted = _encrypt_credentials(merged_creds)
    if settings_dict is not None:
        cfg.settings_json = dict(settings_dict)

    has_any = bool(merged_creds)
    cfg.status = "configured" if has_any else "not_configured"
    cfg.last_error = ""
    await db.commit()
    await db.refresh(cfg)
    return serialize_connector(defn, cfg)


async def _test_google_oauth_connector(
    client: httpx.AsyncClient,
    key: str,
    creds: dict[str, str],
) -> tuple[str, str, dict[str, Any]]:
    access_token = creds.get("access_token", "").strip()
    client_id = creds.get("client_id", "").strip()
    client_secret = creds.get("client_secret", "").strip()

    if not access_token:
        if client_id and client_secret:
            return (
                "configured",
                "OAuth client credentials saved. Complete OAuth sign-in to store an access_token and verify live API connectivity.",
                {"oauth_pending": True},
            )
        return ("error", "Missing OAuth Client ID and Client Secret.", {})

    headers = {"Authorization": f"Bearer {access_token}"}
    if key == "gmail":
        url = "https://gmail.googleapis.com/gmail/v1/users/me/profile"
    elif key == "google_drive":
        url = "https://www.googleapis.com/drive/v3/about?fields=user"
    elif key == "google_calendar":
        url = "https://www.googleapis.com/calendar/v3/users/me/calendarList?maxResults=1"
    else:  # google_docs
        url = "https://www.googleapis.com/oauth2/v3/userinfo"

    resp = await client.get(url, headers=headers)
    if resp.status_code == 200:
        data = resp.json()
        identity = (
            data.get("emailAddress")
            or data.get("email")
            or (data.get("user") or {}).get("emailAddress")
            or (data.get("items") or [{}])[0].get("summary")
            or "verified"
        )
        return ("connected", "", {"account": identity})
    return ("error", f"Google API returned HTTP {resp.status_code}: {resp.text[:240]}", {})


async def test_connector(
    key: str,
    credentials: dict[str, str],
    settings_dict: dict[str, Any] | None = None,
) -> dict[str, Any]:
    defn = get_connector_definition(key)
    if not defn:
        raise ValueError(f"Unknown connector: {key}")

    if not credentials:
        return {
            "ok": False,
            "status": "not_configured",
            "message": "No credentials saved yet for this connector.",
            "details": {},
        }

    try:
        async with httpx.AsyncClient(timeout=12.0) as client:
            if key == "github":
                token = credentials.get("token", "").strip()
                if not token:
                    return {"ok": False, "status": "error", "message": "Missing GitHub personal access token.", "details": {}}
                resp = await client.get(
                    "https://api.github.com/user",
                    headers={
                        "Authorization": f"Bearer {token}",
                        "Accept": "application/vnd.github+json",
                        "X-GitHub-Api-Version": "2022-11-28",
                    },
                )
                if resp.status_code == 200:
                    data = resp.json()
                    return {
                        "ok": True,
                        "status": "connected",
                        "message": f"Connected as GitHub user @{data.get('login', 'unknown')}.",
                        "details": {"login": data.get("login"), "name": data.get("name")},
                    }
                return {"ok": False, "status": "error", "message": f"GitHub HTTP {resp.status_code}: {resp.text[:200]}", "details": {}}

            if key == "notion":
                api_key = credentials.get("api_key", "").strip()
                if not api_key:
                    return {"ok": False, "status": "error", "message": "Missing Notion integration secret.", "details": {}}
                resp = await client.get(
                    "https://api.notion.com/v1/users/me",
                    headers={
                        "Authorization": f"Bearer {api_key}",
                        "Notion-Version": "2022-06-28",
                    },
                )
                if resp.status_code == 200:
                    data = resp.json()
                    return {
                        "ok": True,
                        "status": "connected",
                        "message": f"Connected to Notion as {data.get('name') or data.get('type', 'bot')}.",
                        "details": {"id": data.get("id"), "name": data.get("name"), "type": data.get("type")},
                    }
                return {"ok": False, "status": "error", "message": f"Notion HTTP {resp.status_code}: {resp.text[:200]}", "details": {}}

            if key == "slack":
                bot_token = credentials.get("bot_token", "").strip()
                if not bot_token:
                    return {"ok": False, "status": "error", "message": "Missing Slack bot token.", "details": {}}
                resp = await client.post(
                    "https://slack.com/api/auth.test",
                    headers={"Authorization": f"Bearer {bot_token}"},
                )
                if resp.status_code == 200:
                    data = resp.json()
                    if data.get("ok"):
                        return {
                            "ok": True,
                            "status": "connected",
                            "message": f"Connected to Slack workspace '{data.get('team')}' as @{data.get('user')}.",
                            "details": {"team": data.get("team"), "user": data.get("user"), "team_id": data.get("team_id")},
                        }
                    return {"ok": False, "status": "error", "message": f"Slack auth.test failed: {data.get('error', 'unknown_error')}", "details": {}}
                return {"ok": False, "status": "error", "message": f"Slack HTTP {resp.status_code}: {resp.text[:200]}", "details": {}}

            if key == "linear":
                api_key = credentials.get("api_key", "").strip()
                if not api_key:
                    return {"ok": False, "status": "error", "message": "Missing Linear API key.", "details": {}}
                query = {"query": "{ viewer { id name email } }"}
                resp = await client.post(
                    "https://api.linear.app/graphql",
                    headers={"Authorization": api_key, "Content-Type": "application/json"},
                    json=query,
                )
                if resp.status_code == 401 and not api_key.lower().startswith("bearer "):
                    resp = await client.post(
                        "https://api.linear.app/graphql",
                        headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"},
                        json=query,
                    )
                if resp.status_code == 200:
                    data = resp.json()
                    viewer = (data.get("data") or {}).get("viewer")
                    if viewer:
                        return {
                            "ok": True,
                            "status": "connected",
                            "message": f"Connected to Linear as {viewer.get('name') or viewer.get('email')}.",
                            "details": viewer,
                        }
                    errors = data.get("errors") or []
                    err_msg = errors[0].get("message") if errors else "No viewer returned"
                    return {"ok": False, "status": "error", "message": f"Linear GraphQL error: {err_msg}", "details": {}}
                return {"ok": False, "status": "error", "message": f"Linear HTTP {resp.status_code}: {resp.text[:200]}", "details": {}}

            if key == "figma":
                token = credentials.get("access_token", "").strip()
                if not token:
                    return {"ok": False, "status": "error", "message": "Missing Figma personal access token.", "details": {}}
                resp = await client.get(
                    "https://api.figma.com/v1/me",
                    headers={"X-Figma-Token": token},
                )
                if resp.status_code == 200:
                    data = resp.json()
                    return {
                        "ok": True,
                        "status": "connected",
                        "message": f"Connected to Figma as {data.get('handle') or data.get('email')}.",
                        "details": {"id": data.get("id"), "handle": data.get("handle"), "email": data.get("email")},
                    }
                return {"ok": False, "status": "error", "message": f"Figma HTTP {resp.status_code}: {resp.text[:200]}", "details": {}}

            if key == "jira":
                domain = credentials.get("domain", "").strip().removeprefix("https://").removeprefix("http://").rstrip("/")
                email = credentials.get("email", "").strip()
                api_token = credentials.get("api_token", "").strip()
                if not (domain and email and api_token):
                    return {"ok": False, "status": "error", "message": "Jira requires domain, email, and api_token.", "details": {}}
                resp = await client.get(
                    f"https://{domain}/rest/api/3/myself",
                    auth=(email, api_token),
                    headers={"Accept": "application/json"},
                )
                if resp.status_code == 200:
                    data = resp.json()
                    return {
                        "ok": True,
                        "status": "connected",
                        "message": f"Connected to Jira as {data.get('displayName') or data.get('emailAddress')}.",
                        "details": {"displayName": data.get("displayName"), "accountId": data.get("accountId")},
                    }
                return {"ok": False, "status": "error", "message": f"Jira HTTP {resp.status_code}: {resp.text[:200]}", "details": {}}

            if key == "google_maps":
                api_key = credentials.get("api_key", "").strip()
                if not api_key:
                    return {"ok": False, "status": "error", "message": "Missing Google Maps API key.", "details": {}}
                resp = await client.get(
                    "https://maps.googleapis.com/maps/api/geocode/json",
                    params={"address": "Mountain View, CA", "key": api_key},
                )
                if resp.status_code == 200:
                    data = resp.json()
                    g_status = data.get("status", "")
                    if g_status in {"OK", "ZERO_RESULTS"}:
                        return {"ok": True, "status": "connected", "message": "Google Maps Geocoding API verified.", "details": {"api_status": g_status}}
                    return {
                        "ok": False,
                        "status": "error",
                        "message": f"Google Maps API status {g_status}: {data.get('error_message', '')}",
                        "details": {},
                    }
                return {"ok": False, "status": "error", "message": f"Google Maps HTTP {resp.status_code}: {resp.text[:200]}", "details": {}}

            if key == "youtube":
                api_key = credentials.get("api_key", "").strip()
                access_token = credentials.get("access_token", "").strip()
                if api_key:
                    resp = await client.get(
                        "https://www.googleapis.com/youtube/v3/videos",
                        params={"part": "id", "id": "dQw4w9WgXcQ", "key": api_key},
                    )
                    if resp.status_code == 200:
                        return {"ok": True, "status": "connected", "message": "YouTube Data API v3 key verified.", "details": {"mode": "api_key"}}
                    return {"ok": False, "status": "error", "message": f"YouTube HTTP {resp.status_code}: {resp.text[:200]}", "details": {}}
                if access_token:
                    resp = await client.get(
                        "https://www.googleapis.com/youtube/v3/channels",
                        params={"part": "snippet", "mine": "true"},
                        headers={"Authorization": f"Bearer {access_token}"},
                    )
                    if resp.status_code == 200:
                        items = resp.json().get("items") or []
                        title = items[0].get("snippet", {}).get("title") if items else "authenticated"
                        return {"ok": True, "status": "connected", "message": f"Connected to YouTube channel '{title}'.", "details": {"channel": title}}
                    return {"ok": False, "status": "error", "message": f"YouTube OAuth HTTP {resp.status_code}: {resp.text[:200]}", "details": {}}
                if credentials.get("client_id") and credentials.get("client_secret"):
                    return {
                        "ok": False,
                        "status": "configured",
                        "message": "OAuth client credentials saved. Provide an API key or complete OAuth sign-in for live YouTube API calls.",
                        "details": {"oauth_pending": True},
                    }
                return {"ok": False, "status": "error", "message": "Provide a YouTube Data API key or OAuth credentials.", "details": {}}

            if key in {"gmail", "google_drive", "google_docs", "google_calendar"}:
                status, err, details = await _test_google_oauth_connector(client, key, credentials)
                return {
                    "ok": status == "connected",
                    "status": status,
                    "message": (
                        f"Connected to {defn['name']} ({details.get('account', 'verified')})."
                        if status == "connected"
                        else err
                    ),
                    "details": details,
                }

            if key == "microsoft_365":
                access_token = credentials.get("access_token", "").strip()
                if access_token:
                    resp = await client.get(
                        "https://graph.microsoft.com/v1.0/me",
                        headers={"Authorization": f"Bearer {access_token}"},
                    )
                    if resp.status_code == 200:
                        data = resp.json()
                        return {
                            "ok": True,
                            "status": "connected",
                            "message": f"Connected to Microsoft 365 as {data.get('userPrincipalName') or data.get('displayName')}.",
                            "details": {"displayName": data.get("displayName"), "mail": data.get("mail")},
                        }
                    return {"ok": False, "status": "error", "message": f"Microsoft Graph HTTP {resp.status_code}: {resp.text[:200]}", "details": {}}
                if credentials.get("client_id") and credentials.get("client_secret"):
                    return {
                        "ok": False,
                        "status": "configured",
                        "message": "Microsoft Entra client credentials saved. Complete OAuth sign-in to obtain a Graph access token for live access.",
                        "details": {"oauth_pending": True},
                    }
                return {"ok": False, "status": "error", "message": "Missing Microsoft Entra Client ID / Secret.", "details": {}}

    except httpx.TimeoutException:
        return {"ok": False, "status": "error", "message": f"Timed out connecting to {defn['name']} API.", "details": {}}
    except Exception as exc:
        return {"ok": False, "status": "error", "message": f"Connection check failed: {exc}", "details": {}}

    return {"ok": False, "status": "error", "message": f"No live test implemented for {key}.", "details": {}}


async def test_connector_for_user(db: AsyncSession, user_id: str, key: str) -> dict[str, Any]:
    defn = get_connector_definition(key)
    if not defn:
        raise ValueError(f"Unknown connector: {key}")

    res = await db.execute(
        select(ConnectorConfig).where(
            ConnectorConfig.user_id == user_id,
            ConnectorConfig.connector_key == key,
        )
    )
    cfg = res.scalar_one_or_none()
    if cfg is None:
        return {
            "ok": False,
            "status": "not_configured",
            "message": "No credentials saved yet for this connector.",
            "details": {},
            "connector": serialize_connector(defn, None),
        }

    creds = _decrypt_credentials(cfg.credentials_encrypted)
    result = await test_connector(key, creds, cfg.settings_json)
    cfg.status = result["status"]
    cfg.last_tested_at = utcnow()
    cfg.last_error = "" if result["ok"] else result["message"]
    await db.commit()
    await db.refresh(cfg)
    result["connector"] = serialize_connector(defn, cfg)
    return result
