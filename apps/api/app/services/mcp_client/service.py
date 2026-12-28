from __future__ import annotations

import json
import logging
import re
from contextlib import asynccontextmanager
from typing import Any, AsyncIterator

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.events import utcnow
from app.core.security import decrypt_secret, encrypt_secret
from app.db.models import McpServer

logger = logging.getLogger(__name__)


def encrypt_mapping(mapping: dict[str, Any] | None) -> str:
    if not mapping:
        return ""
    clean = {str(k): str(v) for k, v in mapping.items() if v is not None and str(v) != ""}
    if not clean:
        return ""
    return encrypt_secret(json.dumps(clean))


def decrypt_mapping(ciphertext: str) -> dict[str, str]:
    if not ciphertext:
        return {}
    raw = decrypt_secret(ciphertext)
    if not raw:
        return {}
    try:
        parsed = json.loads(raw)
        if isinstance(parsed, dict):
            return {str(k): str(v) for k, v in parsed.items()}
    except json.JSONDecodeError:
        logger.warning("Failed to decode decrypted MCP mapping JSON")
    return {}


def _slugify(name: str) -> str:
    slug = re.sub(r"[^a-zA-Z0-9_]+", "_", name.strip().lower()).strip("_")
    return slug[:24] or "server"


def make_qualified_tool_name(server: McpServer, tool_name: str) -> str:
    short_id = server.id.replace("-", "")[:8]
    safe_tool = re.sub(r"[^a-zA-Z0-9_-]+", "_", tool_name).strip("_") or "tool"
    return f"mcp__{short_id}__{safe_tool}"[:64]


def serialize_mcp_server(server: McpServer) -> dict[str, Any]:
    env_map = decrypt_mapping(server.env_encrypted)
    headers_map = decrypt_mapping(server.headers_encrypted)
    return {
        "id": server.id,
        "name": server.name,
        "transport": server.transport,
        "command": server.command,
        "args": list(server.args or []),
        "env_keys": sorted(env_map.keys()),
        "url": server.url,
        "header_keys": sorted(headers_map.keys()),
        "is_enabled": server.is_enabled,
        "status": server.status,
        "discovered_tools": list(server.discovered_tools or []),
        "last_error": server.last_error,
        "last_connected_at": server.last_connected_at.isoformat() if server.last_connected_at else None,
        "created_at": server.created_at.isoformat(),
    }


def _extract_tool_dict(server: McpServer, tool: Any) -> dict[str, Any]:
    name = str(getattr(tool, "name", "") or "")
    title = getattr(tool, "title", None) or name
    description = str(getattr(tool, "description", "") or "")
    input_schema = getattr(tool, "input_schema", None)
    if input_schema is None:
        input_schema = getattr(tool, "inputSchema", None)
    if not isinstance(input_schema, dict):
        input_schema = {"type": "object", "properties": {}}
    return {
        "name": name,
        "title": str(title),
        "description": description,
        "input_schema": input_schema,
        "qualified_name": make_qualified_tool_name(server, name),
        "server_id": server.id,
        "server_name": server.name,
    }


@asynccontextmanager
async def _open_mcp_session(server: McpServer) -> AsyncIterator[Any]:
    from mcp import ClientSession

    transport = (server.transport or "").lower().strip()
    env_map = decrypt_mapping(server.env_encrypted)
    headers_map = decrypt_mapping(server.headers_encrypted)

    if transport == "stdio":
        from mcp.client.stdio import StdioServerParameters, get_default_environment, stdio_client

        if not server.command:
            raise ValueError("stdio transport requires a command.")
        merged_env = get_default_environment()
        merged_env.update(env_map)
        params = StdioServerParameters(
            command=server.command,
            args=list(server.args or []),
            env=merged_env,
        )
        async with stdio_client(params) as streams:
            read_stream, write_stream = streams[0], streams[1]
            async with ClientSession(read_stream, write_stream) as session:
                await session.initialize()
                yield session
        return

    if transport == "sse":
        from mcp.client.sse import sse_client

        if not server.url:
            raise ValueError("sse transport requires a server URL.")
        async with sse_client(server.url, headers=headers_map or None, timeout=15.0) as streams:
            read_stream, write_stream = streams[0], streams[1]
            async with ClientSession(read_stream, write_stream) as session:
                await session.initialize()
                yield session
        return

    if transport in {"streamable_http", "http"}:
        try:
            from mcp.client.streamable_http import streamable_http_client
        except ImportError:
            from mcp.client.streamable_http import streamablehttp_client as streamable_http_client  # type: ignore[no-redef]

        if not server.url:
            raise ValueError("streamable_http transport requires a server URL.")

        if headers_map:
            try:
                import httpx2  # type: ignore[import-not-found]

                http_client = httpx2.AsyncClient(headers=headers_map, timeout=30.0)
                async with http_client:
                    async with streamable_http_client(server.url, http_client=http_client) as streams:
                        read_stream, write_stream = streams[0], streams[1]
                        async with ClientSession(read_stream, write_stream) as session:
                            await session.initialize()
                            yield session
                return
            except TypeError:
                pass

        async with streamable_http_client(server.url) as streams:
            read_stream, write_stream = streams[0], streams[1]
            async with ClientSession(read_stream, write_stream) as session:
                await session.initialize()
                yield session
        return

    raise ValueError(f"Unsupported MCP transport: {server.transport}. Use stdio, sse, or streamable_http.")


async def connect_and_discover(server: McpServer) -> list[dict[str, Any]]:
    async with _open_mcp_session(server) as session:
        result = await session.list_tools()
        raw_tools = getattr(result, "tools", None) or []
        return [_extract_tool_dict(server, tool) for tool in raw_tools]


def _serialize_tool_result(result: Any) -> dict[str, Any]:
    is_error = bool(getattr(result, "is_error", getattr(result, "isError", False)))
    structured = getattr(result, "structured_content", getattr(result, "structuredContent", None))
    raw_content = getattr(result, "content", None) or []

    content_blocks: list[dict[str, Any]] = []
    text_parts: list[str] = []
    for item in raw_content:
        ctype = str(getattr(item, "type", "text"))
        if hasattr(item, "text") and getattr(item, "text") is not None:
            txt = str(getattr(item, "text"))
            content_blocks.append({"type": ctype, "text": txt})
            text_parts.append(txt)
        elif hasattr(item, "data"):
            content_blocks.append(
                {
                    "type": ctype,
                    "mime_type": getattr(item, "mime_type", getattr(item, "mimeType", "application/octet-stream")),
                    "data": str(getattr(item, "data")),
                }
            )
        elif hasattr(item, "model_dump"):
            content_blocks.append(item.model_dump(mode="json"))
        else:
            content_blocks.append({"type": ctype, "value": str(item)})
            text_parts.append(str(item))

    if not text_parts and structured is not None:
        text_parts.append(json.dumps(structured, ensure_ascii=False, default=str))

    return {
        "ok": not is_error,
        "is_error": is_error,
        "text": "\n".join(text_parts),
        "content": content_blocks,
        "structured_content": structured,
    }


async def call_tool(server: McpServer, tool_name: str, arguments: dict[str, Any] | None = None) -> dict[str, Any]:
    async with _open_mcp_session(server) as session:
        result = await session.call_tool(tool_name, arguments=arguments or {})
        return _serialize_tool_result(result)


async def list_enabled_mcp_tools(db: AsyncSession, user_id: str) -> list[dict[str, Any]]:
    res = await db.execute(
        select(McpServer).where(
            McpServer.user_id == user_id,
            McpServer.is_enabled.is_(True),
        )
    )
    servers = res.scalars().all()
    tools: list[dict[str, Any]] = []
    for srv in servers:
        for t in (srv.discovered_tools or []):
            t_name = t.get("name", "")
            if not t_name:
                continue
            qname = t.get("qualified_name") or make_qualified_tool_name(srv, t_name)
            schema = t.get("input_schema") or {"type": "object", "properties": {}}
            desc = (t.get("description") or f"MCP tool {t_name} from {srv.name}").strip()
            tools.append(
                {
                    "qualified_name": qname,
                    "server_id": srv.id,
                    "server_name": srv.name,
                    "tool_name": t_name,
                    "title": t.get("title") or t_name,
                    "description": desc,
                    "input_schema": schema,
                    "openai_tool": {
                        "type": "function",
                        "function": {
                            "name": qname,
                            "description": f"[{srv.name}] {desc}"[:1000],
                            "parameters": schema,
                        },
                    },
                }
            )
    return tools


async def execute_mcp_tool(
    db: AsyncSession,
    user_id: str,
    qualified_name: str,
    arguments: dict[str, Any] | None = None,
) -> dict[str, Any]:
    res = await db.execute(
        select(McpServer).where(
            McpServer.user_id == user_id,
            McpServer.is_enabled.is_(True),
        )
    )
    servers = res.scalars().all()
    for srv in servers:
        slug = _slugify(srv.name)
        for t in (srv.discovered_tools or []):
            t_name = t.get("name", "")
            qname = t.get("qualified_name") or make_qualified_tool_name(srv, t_name)
            candidates = {
                qname,
                f"{srv.id}:{t_name}",
                f"mcp__{slug}__{t_name}",
                f"{srv.name}:{t_name}",
            }
            if qualified_name in candidates:
                return await call_tool(srv, t_name, arguments or {})
    raise ValueError(f"Enabled MCP tool not found: {qualified_name}")
