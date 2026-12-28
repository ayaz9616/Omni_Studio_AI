from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_user
from app.db.models import ConnectorConfig, User
from app.db.session import get_db
from app.services.connectors.registry import (
    get_connector_definition,
    list_connectors_for_user,
    save_connector_config,
    test_connector_for_user,
)

router = APIRouter(prefix="/connectors", tags=["connectors"])


class ConnectorSaveRequest(BaseModel):
    credentials: dict[str, Any] = Field(default_factory=dict)
    settings: dict[str, Any] = Field(default_factory=dict)


@router.get("")
async def get_connectors(
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> list[dict[str, Any]]:
    return await list_connectors_for_user(db, current_user.id)


@router.put("/{key}")
async def put_connector(
    key: str,
    body: ConnectorSaveRequest,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    if not get_connector_definition(key):
        raise HTTPException(status_code=404, detail=f"Unknown connector: {key}")
    try:
        return await save_connector_config(db, current_user.id, key, body.credentials, body.settings)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/{key}/test")
async def post_connector_test(
    key: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    if not get_connector_definition(key):
        raise HTTPException(status_code=404, detail=f"Unknown connector: {key}")
    return await test_connector_for_user(db, current_user.id, key)


@router.delete("/{key}")
async def delete_connector(
    key: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> dict[str, Any]:
    if not get_connector_definition(key):
        raise HTTPException(status_code=404, detail=f"Unknown connector: {key}")
    res = await db.execute(
        select(ConnectorConfig).where(
            ConnectorConfig.user_id == current_user.id,
            ConnectorConfig.connector_key == key,
        )
    )
    cfg = res.scalar_one_or_none()
    if cfg:
        await db.delete(cfg)
        await db.commit()
    return {"ok": True, "key": key}
