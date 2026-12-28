from __future__ import annotations

from datetime import datetime, timezone
from typing import Any, Optional

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, EmailStr, Field
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_user, require_admin
from app.core.config import get_settings
from app.core.security import (
    create_access_token,
    create_refresh_token,
    hash_password,
    hash_token,
    verify_password,
)
from app.db.models import RefreshToken, User
from app.db.session import get_db, get_db_capabilities

router = APIRouter(prefix="/auth", tags=["auth"])


def _serialize_user(user: User) -> dict[str, Any]:
    return {
        "id": user.id,
        "email": user.email,
        "name": user.name,
        "role": user.role,
        "avatar_url": user.avatar_url,
        "is_active": user.is_active,
        "about_user": user.about_user,
        "response_style": user.response_style,
        "memory_enabled": user.memory_enabled,
        "preferences": user.preferences or {},
        "created_at": user.created_at.isoformat() if user.created_at else None,
        "updated_at": user.updated_at.isoformat() if user.updated_at else None,
    }


def _as_utc(dt: datetime) -> datetime:
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


async def _issue_tokens(db: AsyncSession, user: User) -> tuple[str, str]:
    access_token = create_access_token(subject=user.id, role=user.role, email=user.email)
    raw_refresh, token_hash, expires_at = create_refresh_token(subject=user.id)
    db.add(
        RefreshToken(
            user_id=user.id,
            token_hash=token_hash,
            expires_at=expires_at,
            revoked=False,
        )
    )
    await db.commit()
    return access_token, raw_refresh


class RegisterRequest(BaseModel):
    email: EmailStr
    password: str = Field(min_length=6, max_length=128)
    name: str = Field(default="User", min_length=1, max_length=120)


class LoginRequest(BaseModel):
    email: EmailStr
    password: str = Field(min_length=1, max_length=128)


class RefreshRequest(BaseModel):
    refresh_token: str = Field(min_length=10)


class LogoutRequest(BaseModel):
    refresh_token: Optional[str] = None


class UpdateMeRequest(BaseModel):
    name: Optional[str] = Field(default=None, min_length=1, max_length=120)
    avatar_url: Optional[str] = Field(default=None, max_length=500)
    about_user: Optional[str] = None
    response_style: Optional[str] = None
    memory_enabled: Optional[bool] = None
    preferences: Optional[dict[str, Any]] = None


class UpdateRoleRequest(BaseModel):
    role: str = Field(pattern="^(admin|member)$")


@router.get("/status")
async def auth_status(db: AsyncSession = Depends(get_db)) -> dict[str, Any]:
    settings = get_settings()
    count = (await db.execute(select(func.count(User.id)))).scalar_one()
    return {
        "has_users": bool(count > 0),
        "allow_open_registration": settings.allow_open_registration,
        "db_capabilities": get_db_capabilities(),
        "freellmapi_url": settings.freellmapi_base_url,
        "agy_byom_enabled": settings.agy_byom_enabled,
    }


@router.post("/register", status_code=status.HTTP_201_CREATED)
async def register(body: RegisterRequest, db: AsyncSession = Depends(get_db)) -> dict[str, Any]:
    settings = get_settings()
    email = body.email.strip().lower()

    existing_count = (await db.execute(select(func.count(User.id)))).scalar_one()
    if existing_count > 0 and not settings.allow_open_registration:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Open registration is disabled",
        )

    dup = (await db.execute(select(User).where(User.email == email))).scalar_one_or_none()
    if dup is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="An account with this email already exists",
        )

    user = User(
        email=email,
        name=body.name.strip() or "User",
        password_hash=hash_password(body.password),
        role="admin" if existing_count == 0 else "member",
        is_active=True,
        about_user="",
        response_style="",
        memory_enabled=True,
        preferences={},
    )
    db.add(user)
    await db.flush()

    access_token, refresh_token = await _issue_tokens(db, user)
    await db.refresh(user)
    return {
        "access_token": access_token,
        "refresh_token": refresh_token,
        "token_type": "bearer",
        "user": _serialize_user(user),
    }


@router.post("/login")
async def login(body: LoginRequest, db: AsyncSession = Depends(get_db)) -> dict[str, Any]:
    email = body.email.strip().lower()
    user = (await db.execute(select(User).where(User.email == email))).scalar_one_or_none()
    if user is None or not verify_password(body.password, user.password_hash):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid email or password",
        )
    if not user.is_active:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Account is deactivated",
        )
    access_token, refresh_token = await _issue_tokens(db, user)
    return {
        "access_token": access_token,
        "refresh_token": refresh_token,
        "token_type": "bearer",
        "user": _serialize_user(user),
    }


@router.post("/refresh")
async def refresh(body: RefreshRequest, db: AsyncSession = Depends(get_db)) -> dict[str, Any]:
    token_hash = hash_token(body.refresh_token.strip())
    record = (
        await db.execute(select(RefreshToken).where(RefreshToken.token_hash == token_hash))
    ).scalar_one_or_none()

    if record is None or record.revoked:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid or revoked refresh token",
        )
    if _as_utc(record.expires_at) <= datetime.now(timezone.utc):
        record.revoked = True
        await db.commit()
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Refresh token expired",
        )

    user = (await db.execute(select(User).where(User.id == record.user_id))).scalar_one_or_none()
    if user is None or not user.is_active:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="User not found or inactive",
        )

    # Rotate refresh token immediately
    record.revoked = True
    access_token, new_refresh = await _issue_tokens(db, user)
    return {
        "access_token": access_token,
        "refresh_token": new_refresh,
        "token_type": "bearer",
        "user": _serialize_user(user),
    }


@router.post("/logout")
async def logout(body: Optional[LogoutRequest] = None, db: AsyncSession = Depends(get_db)) -> dict[str, Any]:
    if body and body.refresh_token:
        token_hash = hash_token(body.refresh_token.strip())
        record = (
            await db.execute(select(RefreshToken).where(RefreshToken.token_hash == token_hash))
        ).scalar_one_or_none()
        if record and not record.revoked:
            record.revoked = True
            await db.commit()
    return {"ok": True}


@router.get("/me")
async def get_me(user: User = Depends(get_current_user)) -> dict[str, Any]:
    return _serialize_user(user)


@router.patch("/me")
async def update_me(
    body: UpdateMeRequest,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    if body.name is not None:
        user.name = body.name.strip() or user.name
    if body.avatar_url is not None:
        user.avatar_url = body.avatar_url
    if body.about_user is not None:
        user.about_user = body.about_user
    if body.response_style is not None:
        user.response_style = body.response_style
    if body.memory_enabled is not None:
        user.memory_enabled = body.memory_enabled
    if body.preferences is not None:
        merged = dict(user.preferences or {})
        merged.update(body.preferences)
        user.preferences = merged
    await db.commit()
    await db.refresh(user)
    return _serialize_user(user)


@router.get("/users")
async def list_users(
    admin: User = Depends(require_admin),
    db: AsyncSession = Depends(get_db),
) -> list[dict[str, Any]]:
    del admin
    res = await db.execute(select(User).order_by(User.created_at.asc()))
    return [_serialize_user(u) for u in res.scalars().all()]


@router.patch("/users/{user_id}/role")
async def update_user_role(
    user_id: str,
    body: UpdateRoleRequest,
    admin: User = Depends(require_admin),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    target = (await db.execute(select(User).where(User.id == user_id))).scalar_one_or_none()
    if target is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="User not found")

    if target.id == admin.id and body.role != "admin":
        admin_count = (
            await db.execute(select(func.count(User.id)).where(User.role == "admin"))
        ).scalar_one()
        if admin_count <= 1:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Cannot demote the last remaining administrator",
            )

    target.role = body.role
    await db.commit()
    await db.refresh(target)
    return _serialize_user(target)
