from __future__ import annotations

import json
import logging
from typing import Any, AsyncIterator, Optional

import httpx
from langchain_openai import ChatOpenAI

from app.core.config import get_settings
from app.providers.capabilities import ThinkStreamParser, detect_capabilities

logger = logging.getLogger(__name__)


def _normalize_base_url(base_url: Optional[str] = None) -> str:
    url = (base_url or get_settings().freellmapi_base_url).strip().rstrip("/")
    return url


def _build_headers(api_key: Optional[str] = None, extra_headers: Optional[dict[str, Any]] = None) -> dict[str, str]:
    headers: dict[str, str] = {"Content-Type": "application/json"}
    key = api_key if api_key is not None else get_settings().freellmapi_api_key
    if key:
        headers["Authorization"] = f"Bearer {key}"
    if extra_headers:
        for k, v in extra_headers.items():
            if v is not None:
                headers[str(k)] = str(v)
    return headers


async def fetch_models(
    base_url: Optional[str] = None,
    api_key: Optional[str] = None,
    extra_headers: Optional[dict[str, Any]] = None,
    source: str = "freellmapi",
    include_auto_aliases: bool = True,
    timeout: float = 10.0,
) -> dict[str, Any]:
    """Fetch OpenAI-compatible /models list, filtering unavailable entries while exposing counts."""
    url = f"{_normalize_base_url(base_url)}/models"
    headers = _build_headers(api_key, extra_headers)
    try:
        async with httpx.AsyncClient(timeout=timeout) as client:
            resp = await client.get(url, headers=headers)
            resp.raise_for_status()
            payload = resp.json()
    except Exception as exc:
        logger.warning("Failed to fetch models from %s (%s): %s", source, url, exc)
        return {
            "ok": False,
            "error": str(exc),
            "models": [],
            "total_count": 0,
            "available_count": 0,
            "unavailable_count": 0,
        }

    raw_items = payload.get("data") if isinstance(payload, dict) else (payload if isinstance(payload, list) else [])
    if not isinstance(raw_items, list):
        raw_items = []

    available_models: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    unavailable_count = 0
    explicitly_unavailable_ids: set[str] = set()

    for item in raw_items:
        if not isinstance(item, dict):
            continue
        model_id = str(item.get("id") or "").strip()
        if not model_id:
            continue
        is_available = item.get("available")
        if is_available is False:
            unavailable_count += 1
            explicitly_unavailable_ids.add(model_id)
            continue

        caps = detect_capabilities(model_id, metadata=item, source=source)
        available_models.append(
            {
                "id": model_id,
                "api_model": model_id,
                "owned_by": str(item.get("owned_by") or source),
                "available": True,
                "source": source,
                **caps,
            }
        )
        seen_ids.add(model_id)

    if include_auto_aliases and source == "freellmapi":
        for alias in ("auto", "auto:fast"):
            if alias not in seen_ids and alias not in explicitly_unavailable_ids:
                caps = detect_capabilities(alias, source=source)
                available_models.insert(
                    0 if alias == "auto" else min(1, len(available_models)),
                    {
                        "id": alias,
                        "api_model": alias,
                        "owned_by": "freellmapi",
                        "available": True,
                        "source": source,
                        **caps,
                    },
                )
                seen_ids.add(alias)

    total_count = len(raw_items)
    if total_count < len(available_models) + unavailable_count:
        total_count = len(available_models) + unavailable_count

    return {
        "ok": True,
        "error": "",
        "models": available_models,
        "total_count": total_count,
        "available_count": len(available_models),
        "unavailable_count": unavailable_count,
    }


def get_chat_model(
    model_id: str,
    streaming: bool = True,
    temperature: float = 0.7,
    max_tokens: Optional[int] = None,
    base_url: Optional[str] = None,
    api_key: Optional[str] = None,
    extra_headers: Optional[dict[str, Any]] = None,
    timeout: float = 120.0,
) -> ChatOpenAI:
    """Return a LangChain ChatOpenAI instance pointed at FreeLLMAPI or another OpenAI-compatible URL."""
    resolved_base = _normalize_base_url(base_url)
    resolved_key = (api_key if api_key is not None else get_settings().freellmapi_api_key) or "no-key-required"
    kwargs: dict[str, Any] = {
        "model": model_id,
        "base_url": resolved_base,
        "api_key": resolved_key,
        "streaming": streaming,
        "temperature": temperature,
        "timeout": timeout,
        "max_retries": 1,
    }
    if max_tokens is not None:
        kwargs["max_tokens"] = max_tokens
    if extra_headers:
        kwargs["default_headers"] = {str(k): str(v) for k, v in extra_headers.items() if v is not None}
    return ChatOpenAI(**kwargs)


async def embed_texts(
    texts: list[str],
    model: Optional[str] = None,
    base_url: Optional[str] = None,
    api_key: Optional[str] = None,
    extra_headers: Optional[dict[str, Any]] = None,
    timeout: float = 15.0,
) -> Optional[list[list[float]]]:
    """Call /v1/embeddings gracefully; returns None on failure so callers fall back to keyword search."""
    if not texts:
        return []
    settings = get_settings()
    url = f"{_normalize_base_url(base_url)}/embeddings"
    headers = _build_headers(api_key, extra_headers)
    payload = {
        "input": texts,
        "model": model or settings.default_embedding_model,
    }
    try:
        async with httpx.AsyncClient(timeout=timeout) as client:
            resp = await client.post(url, headers=headers, json=payload)
            if resp.status_code >= 400:
                logger.debug("Embeddings endpoint returned %s from %s", resp.status_code, url)
                return None
            data = resp.json()
        items = data.get("data")
        if not isinstance(items, list) or len(items) != len(texts):
            return None
        items_sorted = sorted(items, key=lambda x: x.get("index", 0))
        vectors: list[list[float]] = []
        for entry in items_sorted:
            emb = entry.get("embedding")
            if not isinstance(emb, list) or not emb:
                return None
            vectors.append([float(v) for v in emb])
        return vectors
    except Exception as exc:
        logger.debug("Embeddings unavailable at %s: %s", url, exc)
        return None


def _normalize_openai_messages(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    normalized: list[dict[str, Any]] = []
    for msg in messages:
        role = msg.get("role", "user")
        content = msg.get("content", "")
        entry: dict[str, Any] = {"role": role, "content": content}
        if msg.get("name"):
            entry["name"] = msg["name"]
        if msg.get("tool_calls"):
            entry["tool_calls"] = msg["tool_calls"]
        if msg.get("tool_call_id"):
            entry["tool_call_id"] = msg["tool_call_id"]
        normalized.append(entry)
    return normalized


def _format_gateway_error(status_code: int, raw_body: str) -> str:
    """Extract a clean human-readable message from JSON gateway errors."""
    text = (raw_body or "").strip()
    try:
        parsed = json.loads(text)
        err = parsed.get("error") if isinstance(parsed, dict) else None
        if isinstance(err, dict) and err.get("message"):
            return f"Gateway HTTP {status_code}: {err['message']}"
        if isinstance(parsed, dict) and parsed.get("message"):
            return f"Gateway HTTP {status_code}: {parsed['message']}"
    except Exception:
        pass
    return f"Gateway HTTP {status_code}: {text[:320]}"


async def stream_openai_chat(
    model_id: str,
    messages: list[dict[str, Any]],
    temperature: float = 0.7,
    max_tokens: Optional[int] = None,
    tools: Optional[list[dict[str, Any]]] = None,
    thinking_effort: Optional[str] = None,
    base_url: Optional[str] = None,
    api_key: Optional[str] = None,
    extra_headers: Optional[dict[str, Any]] = None,
    timeout: float = 90.0,
) -> AsyncIterator[dict[str, Any]]:
    """Stream OpenAI-compatible chat completions, yielding normalized token/thought/tool_calls/usage events."""
    url = f"{_normalize_base_url(base_url)}/chat/completions"
    headers = _build_headers(api_key, extra_headers)
    body: dict[str, Any] = {
        "model": model_id,
        "messages": _normalize_openai_messages(messages),
        "temperature": temperature,
        "stream": True,
        "stream_options": {"include_usage": True},
    }
    if max_tokens is not None:
        body["max_tokens"] = max_tokens
    if tools:
        body["tools"] = tools
    if thinking_effort and thinking_effort in ("low", "medium", "high"):
        body["reasoning_effort"] = thinking_effort

    parser = ThinkStreamParser()
    tool_call_acc: dict[int, dict[str, Any]] = {}

    async with httpx.AsyncClient(timeout=httpx.Timeout(timeout, connect=15.0)) as client:
        async with client.stream("POST", url, headers=headers, json=body) as resp:
            if resp.status_code >= 400:
                err_body = (await resp.aread()).decode("utf-8", errors="replace")[:500]
                # Some OpenAI-compat backends reject stream_options or reasoning_effort; retry cleanly once.
                if resp.status_code in (400, 422) and ("stream_options" in body or "reasoning_effort" in body):
                    body.pop("stream_options", None)
                    body.pop("reasoning_effort", None)
                    async with client.stream("POST", url, headers=headers, json=body) as retry_resp:
                        if retry_resp.status_code >= 400:
                            retry_err = (await retry_resp.aread()).decode("utf-8", errors="replace")[:800]
                            raise RuntimeError(_format_gateway_error(retry_resp.status_code, retry_err))
                        async for ev in _consume_openai_sse(retry_resp, parser, tool_call_acc):
                            yield ev
                        return
                raise RuntimeError(_format_gateway_error(resp.status_code, err_body))

            async for ev in _consume_openai_sse(resp, parser, tool_call_acc):
                yield ev


async def _consume_openai_sse(
    resp: httpx.Response,
    parser: ThinkStreamParser,
    tool_call_acc: dict[int, dict[str, Any]],
) -> AsyncIterator[dict[str, Any]]:
    async for raw_line in resp.aiter_lines():
        line = raw_line.strip()
        if not line or line.startswith(":"):
            continue
        if not line.startswith("data:"):
            continue
        data_str = line[5:].strip()
        if data_str == "[DONE]":
            break
        try:
            chunk = json.loads(data_str)
        except json.JSONDecodeError:
            continue

        usage = chunk.get("usage")
        if isinstance(usage, dict):
            yield {
                "type": "usage",
                "prompt_tokens": int(usage.get("prompt_tokens") or 0),
                "completion_tokens": int(usage.get("completion_tokens") or 0),
                "total_tokens": int(usage.get("total_tokens") or 0),
            }

        choices = chunk.get("choices") or []
        if not choices:
            continue
        delta = choices[0].get("delta") or {}

        reasoning_delta = delta.get("reasoning_content") or delta.get("reasoning") or ""
        if isinstance(reasoning_delta, str) and reasoning_delta:
            yield {"type": "thought", "delta": reasoning_delta}

        content_delta = delta.get("content")
        if isinstance(content_delta, str) and content_delta:
            for ev in parser.feed(content_delta):
                yield ev

        raw_tcs = delta.get("tool_calls") or []
        for tc in raw_tcs:
            if not isinstance(tc, dict):
                continue
            idx = int(tc.get("index", 0))
            slot = tool_call_acc.setdefault(
                idx,
                {"id": tc.get("id") or f"call_{idx}", "type": "function", "function": {"name": "", "arguments": ""}},
            )
            if tc.get("id"):
                slot["id"] = tc["id"]
            fn = tc.get("function") or {}
            if fn.get("name"):
                slot["function"]["name"] += str(fn["name"])
            if fn.get("arguments"):
                slot["function"]["arguments"] += str(fn["arguments"])

    for ev in parser.flush():
        yield ev

    if tool_call_acc:
        ordered = [tool_call_acc[i] for i in sorted(tool_call_acc.keys())]
        yield {"type": "tool_calls", "tool_calls": ordered}
