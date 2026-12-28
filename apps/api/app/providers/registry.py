from __future__ import annotations

import logging
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, AsyncIterator, Optional

from langchain_openai import ChatOpenAI
from sqlalchemy import or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.core.security import decrypt_secret, encrypt_secret
from app.db.models import Provider
from app.providers import agy_byom, freellmapi
from app.providers.capabilities import detect_capabilities

logger = logging.getLogger(__name__)


@dataclass
class ResolvedModel:
    model_id: str
    api_model: str
    provider_id: Optional[str]
    provider_name: str
    provider_kind: str
    source: str  # "freellmapi" | "agy-byom" | "custom"
    base_url: str
    api_key: str
    extra_headers: dict[str, Any] = field(default_factory=dict)
    capabilities: dict[str, Any] = field(default_factory=dict)


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def _provider_to_summary(p: Provider) -> dict[str, Any]:
    cached = p.cached_models if isinstance(p.cached_models, list) else []
    meta = p.extra_headers if isinstance(p.extra_headers, dict) else {}
    return {
        "id": p.id,
        "name": p.name,
        "kind": p.kind,
        "base_url": p.base_url,
        "is_system": p.is_system,
        "is_enabled": p.is_enabled,
        "model_count": len(cached),
        "last_synced_at": p.last_synced_at.isoformat() if p.last_synced_at else None,
        "sync_status": meta.get("_sync_status", "idle"),
    }


def _clean_headers(extra_headers: Any) -> dict[str, Any]:
    if not isinstance(extra_headers, dict):
        return {}
    return {k: v for k, v in extra_headers.items() if not str(k).startswith("_")}


async def ensure_system_providers(db: AsyncSession) -> list[Provider]:
    """Ensure FreeLLMAPI and agy-byom system provider rows exist and stay aligned with settings."""
    settings = get_settings()
    result = await db.execute(select(Provider).where(Provider.is_system.is_(True)))
    existing = {p.kind: p for p in result.scalars().all()}
    changed = False

    if "freellmapi" not in existing:
        p = Provider(
            user_id=None,
            name="FreeLLMAPI",
            kind="freellmapi",
            base_url=settings.freellmapi_base_url.rstrip("/"),
            api_key_encrypted=encrypt_secret(settings.freellmapi_api_key) if settings.freellmapi_api_key else "",
            is_system=True,
            is_enabled=True,
            extra_headers={},
            cached_models=[],
        )
        db.add(p)
        existing["freellmapi"] = p
        changed = True
    else:
        p = existing["freellmapi"]
        desired_url = settings.freellmapi_base_url.rstrip("/")
        if p.base_url != desired_url:
            p.base_url = desired_url
            changed = True
        if settings.freellmapi_api_key and not p.api_key_encrypted:
            p.api_key_encrypted = encrypt_secret(settings.freellmapi_api_key)
            changed = True

    if "agy-byom" not in existing:
        p = Provider(
            user_id=None,
            name="AGY BYOM (FreeAI)",
            kind="agy-byom",
            base_url=settings.agy_byom_base_url.rstrip("/"),
            api_key_encrypted="",
            is_system=True,
            is_enabled=settings.agy_byom_enabled,
            extra_headers={},
            cached_models=[],
        )
        db.add(p)
        existing["agy-byom"] = p
        changed = True
    else:
        p = existing["agy-byom"]
        desired_url = settings.agy_byom_base_url.rstrip("/")
        if p.base_url != desired_url:
            p.base_url = desired_url
            changed = True
        if p.is_enabled != settings.agy_byom_enabled:
            p.is_enabled = settings.agy_byom_enabled
            changed = True

    if changed:
        await db.commit()
        for p in existing.values():
            await db.refresh(p)

    return list(existing.values())


async def _load_visible_providers(db: AsyncSession, user_id: Optional[str] = None) -> list[Provider]:
    await ensure_system_providers(db)
    stmt = select(Provider)
    if user_id:
        stmt = stmt.where(or_(Provider.is_system.is_(True), Provider.user_id == user_id))
    else:
        stmt = stmt.where(Provider.is_system.is_(True))
    stmt = stmt.order_by(Provider.is_system.desc(), Provider.created_at.asc())
    res = await db.execute(stmt)
    return list(res.scalars().all())


def _format_model_info(entry: dict[str, Any], provider: Provider) -> dict[str, Any]:
    source = "freellmapi" if provider.kind == "freellmapi" else ("agy-byom" if provider.kind == "agy-byom" else "custom")
    return {
        "id": str(entry["id"]),
        "label": str(entry.get("label") or entry["id"]),
        "provider_id": provider.id,
        "provider_name": provider.name,
        "provider_kind": provider.kind,
        "available": bool(entry.get("available", True)),
        "supports_vision": bool(entry.get("supports_vision", False)),
        "supports_tools": bool(entry.get("supports_tools", True)),
        "supports_reasoning": bool(entry.get("supports_reasoning", False)),
        "is_fast": bool(entry.get("is_fast", False)),
        "context_window": int(entry.get("context_window", 65536)),
        "owned_by": str(entry.get("owned_by") or provider.kind),
        "source": source,
    }


async def sync_all_models(db: AsyncSession, user_id: Optional[str] = None) -> dict[str, Any]:
    """Refresh models from FreeLLMAPI, agy-byom, and any enabled custom providers."""
    providers = await _load_visible_providers(db, user_id=user_id)
    now = _utcnow()
    freellmapi_ids: set[str] = set()
    stats: dict[str, Any] = {}

    # Sync FreeLLMAPI first so agy-byom can exclude duplicates.
    ordered = sorted(providers, key=lambda p: (0 if p.kind == "freellmapi" else 1 if p.kind == "agy-byom" else 2))

    for p in ordered:
        if not p.is_enabled:
            continue
        api_key = decrypt_secret(p.api_key_encrypted)
        headers = _clean_headers(p.extra_headers)
        meta_headers = dict(p.extra_headers) if isinstance(p.extra_headers, dict) else {}

        if p.kind == "freellmapi":
            effective_key = api_key or get_settings().freellmapi_api_key
            res = await freellmapi.fetch_models(
                base_url=p.base_url,
                api_key=effective_key,
                extra_headers=headers,
                source="freellmapi",
                include_auto_aliases=True,
            )
            if res["ok"]:
                p.cached_models = res["models"]
                p.last_synced_at = now
                freellmapi_ids.update(m["id"].lower() for m in res["models"])
                meta_headers["_sync_status"] = "ok"
                meta_headers["_total_count"] = res["total_count"]
                meta_headers["_unavailable_count"] = res["unavailable_count"]
                meta_headers.pop("_sync_error", None)
            else:
                meta_headers["_sync_status"] = "error"
                meta_headers["_sync_error"] = res["error"]
            p.extra_headers = meta_headers
            stats[p.name] = {
                "ok": res["ok"],
                "available_count": res["available_count"],
                "unavailable_count": res["unavailable_count"],
                "total_count": res["total_count"],
                "error": res["error"],
            }

        elif p.kind == "agy-byom":
            res = await agy_byom.fetch_models(
                base_url=p.base_url,
                api_key=api_key or None,
                exclude_ids=freellmapi_ids,
                only_freeai=True,
                source="agy-byom",
            )
            if res["ok"]:
                p.cached_models = res["models"]
                p.last_synced_at = now
                meta_headers["_sync_status"] = "ok"
                meta_headers["_total_count"] = res["total_count"]
                meta_headers["_unavailable_count"] = res["unavailable_count"]
                meta_headers.pop("_sync_error", None)
            else:
                meta_headers["_sync_status"] = "error"
                meta_headers["_sync_error"] = res["error"]
            p.extra_headers = meta_headers
            stats[p.name] = {
                "ok": res["ok"],
                "available_count": res["available_count"],
                "unavailable_count": res["unavailable_count"],
                "total_count": res["total_count"],
                "error": res["error"],
            }

        elif p.kind == "gemini":
            res = await agy_byom.fetch_models(
                base_url=p.base_url,
                api_key=api_key or None,
                exclude_ids=None,
                only_freeai=False,
                source="custom",
            )
            if res["ok"]:
                p.cached_models = res["models"]
                p.last_synced_at = now
                meta_headers["_sync_status"] = "ok"
                meta_headers.pop("_sync_error", None)
            else:
                meta_headers["_sync_status"] = "error"
                meta_headers["_sync_error"] = res["error"]
            p.extra_headers = meta_headers
            stats[p.name] = {"ok": res["ok"], "available_count": res["available_count"], "error": res["error"]}

        else:
            # openai | ollama | anthropic (OpenAI-compatible /models)
            res = await freellmapi.fetch_models(
                base_url=p.base_url,
                api_key=api_key,
                extra_headers=headers,
                source="custom",
                include_auto_aliases=False,
            )
            if res["ok"]:
                p.cached_models = res["models"]
                p.last_synced_at = now
                meta_headers["_sync_status"] = "ok"
                meta_headers.pop("_sync_error", None)
            else:
                meta_headers["_sync_status"] = "error"
                meta_headers["_sync_error"] = res["error"]
            p.extra_headers = meta_headers
            stats[p.name] = {"ok": res["ok"], "available_count": res["available_count"], "error": res["error"]}

    await db.commit()
    listing = await list_models(db, user_id=user_id, auto_sync=False)
    listing["sync_stats"] = stats
    return listing


async def list_models(
    db: AsyncSession,
    user_id: Optional[str] = None,
    auto_sync: bool = True,
) -> dict[str, Any]:
    """Return unified list of available models and provider summaries."""
    providers = await _load_visible_providers(db, user_id=user_id)
    has_any_cached = any(bool(p.cached_models) for p in providers if p.is_enabled)
    if auto_sync and not has_any_cached:
        return await sync_all_models(db, user_id=user_id)

    models_out: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    latest_sync: Optional[datetime] = None

    for p in providers:
        if p.last_synced_at and (latest_sync is None or p.last_synced_at > latest_sync):
            latest_sync = p.last_synced_at
        if not p.is_enabled:
            continue
        cached = p.cached_models if isinstance(p.cached_models, list) else []
        for entry in cached:
            if not isinstance(entry, dict) or not entry.get("id"):
                continue
            mid = str(entry["id"])
            if p.is_system and mid.lower() in seen_ids:
                continue
            models_out.append(_format_model_info(entry, p))
            seen_ids.add(mid.lower())

    return {
        "models": models_out,
        "providers": [_provider_to_summary(p) for p in providers],
        "synced_at": latest_sync.isoformat() if latest_sync else None,
    }


async def resolve_model(
    db: AsyncSession,
    model_id: Optional[str] = None,
    user_id: Optional[str] = None,
) -> ResolvedModel:
    """Resolve a model ID to its provider endpoint, credentials, source, and wire api_model."""
    settings = get_settings()
    target_id = (model_id or settings.default_chat_model).strip()
    providers = await _load_visible_providers(db, user_id=user_id)

    # 1. Exact match in enabled providers' cached models (prefer custom user providers if ID collides).
    search_order = sorted(providers, key=lambda p: (0 if not p.is_system else 1))
    for p in search_order:
        if not p.is_enabled:
            continue
        for entry in p.cached_models or []:
            if not isinstance(entry, dict):
                continue
            if str(entry.get("id")) == target_id or str(entry.get("api_model")) == target_id:
                api_key = decrypt_secret(p.api_key_encrypted)
                if p.kind == "freellmapi" and not api_key:
                    api_key = settings.freellmapi_api_key
                source = "freellmapi" if p.kind == "freellmapi" else ("agy-byom" if p.kind == "agy-byom" else "custom")
                return ResolvedModel(
                    model_id=target_id,
                    api_model=str(entry.get("api_model") or target_id),
                    provider_id=p.id,
                    provider_name=p.name,
                    provider_kind=p.kind,
                    source=source,
                    base_url=p.base_url,
                    api_key=api_key,
                    extra_headers=_clean_headers(p.extra_headers),
                    capabilities=detect_capabilities(target_id, metadata=entry, source=source),
                )

    # 2. Heuristic fallback for well-known FreeAI/agy-byom IDs if cache hasn't been synced yet.
    if target_id.startswith(("auto/", "cheaperinference/")) or target_id in (
        "auto-chat:free",
        "auto-coding:free",
        "auto-reasoning:free",
    ):
        agy_provider = next((p for p in providers if p.kind == "agy-byom" and p.is_enabled), None)
        api_model = target_id.replace("/", "-")
        return ResolvedModel(
            model_id=target_id,
            api_model=api_model,
            provider_id=agy_provider.id if agy_provider else None,
            provider_name=agy_provider.name if agy_provider else "AGY BYOM (FreeAI)",
            provider_kind="agy-byom",
            source="agy-byom",
            base_url=agy_provider.base_url if agy_provider else settings.agy_byom_base_url,
            api_key=decrypt_secret(agy_provider.api_key_encrypted) if agy_provider else "",
            extra_headers=_clean_headers(agy_provider.extra_headers) if agy_provider else {},
            capabilities=detect_capabilities(target_id, source="agy-byom"),
        )

    # 3. Default fallback to FreeLLMAPI gateway.
    flm_provider = next((p for p in providers if p.kind == "freellmapi"), None)
    flm_key = (decrypt_secret(flm_provider.api_key_encrypted) if flm_provider else "") or settings.freellmapi_api_key
    return ResolvedModel(
        model_id=target_id,
        api_model=target_id,
        provider_id=flm_provider.id if flm_provider else None,
        provider_name=flm_provider.name if flm_provider else "FreeLLMAPI",
        provider_kind="freellmapi",
        source="freellmapi",
        base_url=flm_provider.base_url if flm_provider else settings.freellmapi_base_url,
        api_key=flm_key,
        extra_headers=_clean_headers(flm_provider.extra_headers) if flm_provider else {},
        capabilities=detect_capabilities(target_id, source="freellmapi"),
    )


async def stream_chat_completion(
    db: AsyncSession,
    model_id: str,
    messages: list[dict[str, Any]],
    temperature: float = 0.7,
    max_tokens: Optional[int] = None,
    tools: Optional[list[dict[str, Any]]] = None,
    thinking_effort: Optional[str] = None,
    user_id: Optional[str] = None,
) -> AsyncIterator[dict[str, Any]]:
    """Unified streaming chat completion yielding {type: token|thought|tool_calls|usage, ...}."""
    resolved = await resolve_model(db, model_id=model_id, user_id=user_id)

    if resolved.provider_kind in ("agy-byom", "gemini"):
        async for ev in agy_byom.stream_gemini_chat(
            api_model=resolved.api_model,
            messages=messages,
            temperature=temperature,
            max_tokens=max_tokens,
            tools=tools,
            thinking_effort=thinking_effort,
            base_url=resolved.base_url,
            api_key=resolved.api_key or None,
        ):
            yield ev
    else:
        async for ev in freellmapi.stream_openai_chat(
            model_id=resolved.api_model,
            messages=messages,
            temperature=temperature,
            max_tokens=max_tokens,
            tools=tools,
            thinking_effort=thinking_effort,
            base_url=resolved.base_url,
            api_key=resolved.api_key,
            extra_headers=resolved.extra_headers,
        ):
            yield ev


async def complete_text(
    db: AsyncSession,
    model_id: Optional[str],
    prompt: str,
    system: str = "",
    temperature: float = 0.3,
    max_tokens: Optional[int] = 2048,
    user_id: Optional[str] = None,
) -> str:
    """Convenience non-streaming text completion across any registered provider."""
    messages: list[dict[str, Any]] = []
    if system:
        messages.append({"role": "system", "content": system})
    messages.append({"role": "user", "content": prompt})

    resolved = await resolve_model(db, model_id=model_id, user_id=user_id)
    if resolved.provider_kind in ("agy-byom", "gemini"):
        res = await agy_byom.invoke_gemini_chat(
            api_model=resolved.api_model,
            messages=messages,
            temperature=temperature,
            max_tokens=max_tokens,
            base_url=resolved.base_url,
            api_key=resolved.api_key or None,
        )
        return str(res.get("content") or "")

    chunks: list[str] = []
    async for ev in freellmapi.stream_openai_chat(
        model_id=resolved.api_model,
        messages=messages,
        temperature=temperature,
        max_tokens=max_tokens,
        base_url=resolved.base_url,
        api_key=resolved.api_key,
        extra_headers=resolved.extra_headers,
    ):
        if ev.get("type") == "token":
            chunks.append(str(ev.get("delta") or ""))
    return "".join(chunks)


async def embed_texts(
    db: AsyncSession,
    texts: list[str],
    model: Optional[str] = None,
    user_id: Optional[str] = None,
) -> Optional[list[list[float]]]:
    """Generate embeddings via FreeLLMAPI (or return None cleanly for keyword fallback)."""
    if not texts:
        return []
    providers = await _load_visible_providers(db, user_id=user_id)
    flm = next((p for p in providers if p.kind == "freellmapi" and p.is_enabled), None)
    settings = get_settings()
    base_url = flm.base_url if flm else settings.freellmapi_base_url
    api_key = (decrypt_secret(flm.api_key_encrypted) if flm else "") or settings.freellmapi_api_key
    extra_headers = _clean_headers(flm.extra_headers) if flm else {}
    return await freellmapi.embed_texts(
        texts=texts,
        model=model or settings.default_embedding_model,
        base_url=base_url,
        api_key=api_key,
        extra_headers=extra_headers,
    )


async def get_langchain_model(
    db: AsyncSession,
    model_id: Optional[str] = None,
    streaming: bool = True,
    temperature: float = 0.7,
    max_tokens: Optional[int] = None,
    user_id: Optional[str] = None,
) -> ChatOpenAI:
    """Return a LangChain ChatOpenAI instance wired to the resolved OpenAI-compatible provider."""
    resolved = await resolve_model(db, model_id=model_id, user_id=user_id)
    if resolved.provider_kind in ("agy-byom", "gemini"):
        # Route LangChain callers cleanly to FreeLLMAPI default chat model when a Gemini-only model is chosen.
        settings = get_settings()
        logger.info("Model %s uses Gemini wire protocol; using FreeLLMAPI fallback for LangChain ChatOpenAI.", resolved.model_id)
        flm = await resolve_model(db, model_id=settings.default_chat_model, user_id=user_id)
        return freellmapi.get_chat_model(
            model_id=flm.api_model,
            streaming=streaming,
            temperature=temperature,
            max_tokens=max_tokens,
            base_url=flm.base_url,
            api_key=flm.api_key,
            extra_headers=flm.extra_headers,
        )
    return freellmapi.get_chat_model(
        model_id=resolved.api_model,
        streaming=streaming,
        temperature=temperature,
        max_tokens=max_tokens,
        base_url=resolved.base_url,
        api_key=resolved.api_key,
        extra_headers=resolved.extra_headers,
    )
