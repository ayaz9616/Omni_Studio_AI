from __future__ import annotations

from typing import Any, Optional

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field
from sqlalchemy import or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_user
from app.core.security import decrypt_secret, encrypt_secret
from app.db.models import Provider, User
from app.db.session import get_db
from app.providers import registry

router = APIRouter(tags=["models"])

_ALLOWED_KINDS = {"openai", "freellmapi", "gemini", "agy-byom", "anthropic", "ollama"}


def _mask_api_key(encrypted: str) -> tuple[bool, str]:
    plain = decrypt_secret(encrypted)
    if not plain:
        return False, ""
    if len(plain) <= 8:
        return True, "*" * len(plain)
    return True, f"{plain[:4]}...{plain[-4:]}"


def _serialize_provider(p: Provider) -> dict[str, Any]:
    has_key, masked = _mask_api_key(p.api_key_encrypted)
    meta = p.extra_headers if isinstance(p.extra_headers, dict) else {}
    clean_headers = {k: v for k, v in meta.items() if not str(k).startswith("_")}
    return {
        "id": p.id,
        "name": p.name,
        "kind": p.kind,
        "base_url": p.base_url,
        "has_api_key": has_key,
        "api_key_masked": masked,
        "is_system": p.is_system,
        "is_enabled": p.is_enabled,
        "extra_headers": clean_headers,
        "model_count": len(p.cached_models) if isinstance(p.cached_models, list) else 0,
        "last_synced_at": p.last_synced_at.isoformat() if p.last_synced_at else None,
        "sync_status": meta.get("_sync_status", "idle"),
        "sync_error": meta.get("_sync_error", ""),
        "created_at": p.created_at.isoformat() if p.created_at else None,
    }


class CreateProviderRequest(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    kind: str = Field(default="openai", max_length=40)
    base_url: str = Field(min_length=4, max_length=500)
    api_key: Optional[str] = None
    is_enabled: bool = True
    extra_headers: Optional[dict[str, Any]] = None


class UpdateProviderRequest(BaseModel):
    name: Optional[str] = Field(default=None, min_length=1, max_length=120)
    base_url: Optional[str] = Field(default=None, min_length=4, max_length=500)
    api_key: Optional[str] = None
    is_enabled: Optional[bool] = None
    extra_headers: Optional[dict[str, Any]] = None


@router.get("/models")
async def get_models(
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    return await registry.list_models(db, user_id=user.id, auto_sync=True)


@router.post("/models/sync")
async def sync_models(
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    return await registry.sync_all_models(db, user_id=user.id)


@router.get("/providers")
async def list_providers(
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> list[dict[str, Any]]:
    await registry.ensure_system_providers(db)
    stmt = (
        select(Provider)
        .where(or_(Provider.is_system.is_(True), Provider.user_id == user.id))
        .order_by(Provider.is_system.desc(), Provider.created_at.asc())
    )
    res = await db.execute(stmt)
    return [_serialize_provider(p) for p in res.scalars().all()]


@router.post("/providers", status_code=status.HTTP_201_CREATED)
async def create_provider(
    body: CreateProviderRequest,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    kind = body.kind.strip().lower()
    if kind not in _ALLOWED_KINDS:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Unsupported provider kind. Allowed: {sorted(_ALLOWED_KINDS)}",
        )
    provider = Provider(
        user_id=user.id,
        name=body.name.strip(),
        kind=kind,
        base_url=body.base_url.strip().rstrip("/"),
        api_key_encrypted=encrypt_secret(body.api_key.strip()) if body.api_key else "",
        is_system=False,
        is_enabled=body.is_enabled,
        extra_headers={k: v for k, v in (body.extra_headers or {}).items() if not str(k).startswith("_")},
        cached_models=[],
    )
    db.add(provider)
    await db.commit()
    await db.refresh(provider)
    return _serialize_provider(provider)


@router.patch("/providers/{provider_id}")
async def update_provider(
    provider_id: str,
    body: UpdateProviderRequest,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    res = await db.execute(select(Provider).where(Provider.id == provider_id))
    provider = res.scalar_one_or_none()
    if provider is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Provider not found")
    if provider.is_system and user.role != "admin":
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Admin access required for system providers")
    if not provider.is_system and provider.user_id != user.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Provider not found")

    if body.name is not None:
        provider.name = body.name.strip()
    if body.base_url is not None:
        provider.base_url = body.base_url.strip().rstrip("/")
    if body.api_key is not None:
        provider.api_key_encrypted = encrypt_secret(body.api_key.strip()) if body.api_key.strip() else ""
    if body.is_enabled is not None:
        provider.is_enabled = body.is_enabled
    if body.extra_headers is not None:
        meta_preserved = {k: v for k, v in (provider.extra_headers or {}).items() if str(k).startswith("_")}
        clean_new = {k: v for k, v in body.extra_headers.items() if not str(k).startswith("_")}
        provider.extra_headers = {**meta_preserved, **clean_new}

    await db.commit()
    await db.refresh(provider)
    return _serialize_provider(provider)


@router.delete("/providers/{provider_id}")
async def delete_provider(
    provider_id: str,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    res = await db.execute(select(Provider).where(Provider.id == provider_id))
    provider = res.scalar_one_or_none()
    if provider is None or (not provider.is_system and provider.user_id != user.id):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Provider not found")
    if provider.is_system:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="System providers cannot be deleted")
    await db.delete(provider)
    await db.commit()
    return {"ok": True}
