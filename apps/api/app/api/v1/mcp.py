from __future__ import annotations

from typing import Any, Literal

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import desc, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_user
from app.core.events import utcnow
from app.db.models import McpServer, User
from app.db.session import get_db
from app.services.mcp_client import (
    call_tool,
    connect_and_discover,
    encrypt_mapping,
    list_enabled_mcp_tools,
    serialize_mcp_server,
)

router = APIRouter(prefix="/mcp", tags=["mcp"])


class McpServerCreate(BaseModel):
    name: str = Field(..., min_length=1, max_length=120)
    transport: Literal["stdio", "sse", "streamable_http"]
    command: str = ""
    args: list[str] = Field(default_factory=list)
    env: dict[str, str] = Field(default_factory=dict)
    url: str = ""
    headers: dict[str, str] = Field(default_factory=dict)
    is_enabled: bool = True


class McpServerPatch(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=120)
    transport: Literal["stdio", "sse", "streamable_http"] | None = None
    command: str | None = None
    args: list[str] | None = None
    env: dict[str, str] | None = None
    url: str | None = None
    headers: dict[str, str] | None = None
    is_enabled: bool | None = None


class McpCallRequest(BaseModel):
    tool_name: str = Field(..., min_length=1)
    arguments: dict[str, Any] = Field(default_factory=dict)


@router.get("/servers")
async def list_mcp_servers(
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> list[dict[str, Any]]:
    res = await db.execute(
        select(McpServer).where(McpServer.user_id == current_user.id).order_by(desc(McpServer.created_at))
    )
    return [serialize_mcp_server(s) for s in res.scalars().all()]


@router.post("/servers", status_code=201)
async def create_mcp_server(
    body: McpServerCreate,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    if body.transport == "stdio" and not body.command.strip():
        raise HTTPException(status_code=400, detail="stdio transport requires 'command'.")
    if body.transport in {"sse", "streamable_http"} and not body.url.strip():
        raise HTTPException(status_code=400, detail=f"{body.transport} transport requires 'url'.")

    srv = McpServer(
        user_id=current_user.id,
        name=body.name.strip(),
        transport=body.transport,
        command=body.command.strip(),
        args=list(body.args),
        env_encrypted=encrypt_mapping(body.env),
        url=body.url.strip(),
        headers_encrypted=encrypt_mapping(body.headers),
        is_enabled=body.is_enabled,
        status="disconnected",
    )
    db.add(srv)
    await db.commit()
    await db.refresh(srv)
    return serialize_mcp_server(srv)


@router.patch("/servers/{server_id}")
async def patch_mcp_server(
    server_id: str,
    body: McpServerPatch,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    res = await db.execute(
        select(McpServer).where(McpServer.id == server_id, McpServer.user_id == current_user.id)
    )
    srv = res.scalar_one_or_none()
    if not srv:
        raise HTTPException(status_code=404, detail="MCP server not found.")

    if body.name is not None:
        srv.name = body.name.strip()
    if body.transport is not None:
        srv.transport = body.transport
    if body.command is not None:
        srv.command = body.command.strip()
    if body.args is not None:
        srv.args = list(body.args)
    if body.env is not None:
        srv.env_encrypted = encrypt_mapping(body.env)
    if body.url is not None:
        srv.url = body.url.strip()
    if body.headers is not None:
        srv.headers_encrypted = encrypt_mapping(body.headers)
    if body.is_enabled is not None:
        srv.is_enabled = body.is_enabled

    await db.commit()
    await db.refresh(srv)
    return serialize_mcp_server(srv)


@router.delete("/servers/{server_id}")
async def delete_mcp_server(
    server_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    res = await db.execute(
        select(McpServer).where(McpServer.id == server_id, McpServer.user_id == current_user.id)
    )
    srv = res.scalar_one_or_none()
    if not srv:
        raise HTTPException(status_code=404, detail="MCP server not found.")
    await db.delete(srv)
    await db.commit()
    return {"ok": True, "id": server_id}


@router.post("/servers/{server_id}/connect")
async def connect_mcp_server(
    server_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    res = await db.execute(
        select(McpServer).where(McpServer.id == server_id, McpServer.user_id == current_user.id)
    )
    srv = res.scalar_one_or_none()
    if not srv:
        raise HTTPException(status_code=404, detail="MCP server not found.")

    try:
        tools = await connect_and_discover(srv)
        srv.discovered_tools = tools
        srv.status = "connected"
        srv.last_error = ""
        srv.last_connected_at = utcnow()
        await db.commit()
        await db.refresh(srv)
        return {"ok": True, "server": serialize_mcp_server(srv), "tools": tools}
    except Exception as exc:
        srv.status = "error"
        srv.last_error = str(exc)[:1000]
        await db.commit()
        await db.refresh(srv)
        return {"ok": False, "error": srv.last_error, "server": serialize_mcp_server(srv), "tools": []}


@router.post("/servers/{server_id}/call")
async def call_mcp_server_tool(
    server_id: str,
    body: McpCallRequest,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    res = await db.execute(
        select(McpServer).where(McpServer.id == server_id, McpServer.user_id == current_user.id)
    )
    srv = res.scalar_one_or_none()
    if not srv:
        raise HTTPException(status_code=404, detail="MCP server not found.")

    try:
        return await call_tool(srv, body.tool_name, body.arguments)
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"MCP tool call failed: {exc}") from exc


@router.get("/tools")
async def get_all_mcp_tools(
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> list[dict[str, Any]]:
    return await list_enabled_mcp_tools(db, current_user.id)
