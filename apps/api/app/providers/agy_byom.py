from __future__ import annotations

import json
import logging
import re
from typing import Any, AsyncIterator, Optional

import httpx

from app.core.config import get_settings
from app.providers.capabilities import ThinkStreamParser, detect_capabilities

logger = logging.getLogger(__name__)


def _normalize_base_url(base_url: Optional[str] = None) -> str:
    url = (base_url or get_settings().agy_byom_base_url).strip().rstrip("/")
    if url.endswith("/v1beta"):
        url = url[:-7]
    return url


def _clean_display_id(display_name: str, api_model: str) -> str:
    if display_name:
        cleaned = re.sub(r"\s*\[[^\]]+\]\s*$", "", display_name).strip()
        if cleaned:
            return cleaned
    return api_model


async def fetch_models(
    base_url: Optional[str] = None,
    api_key: Optional[str] = None,
    exclude_ids: Optional[set[str]] = None,
    only_freeai: bool = True,
    source: str = "agy-byom",
    timeout: float = 10.0,
) -> dict[str, Any]:
    """Fetch Gemini-protocol /v1beta/models from agy-byom, selecting FreeAI models without duplicating FreeLLMAPI."""
    root = _normalize_base_url(base_url)
    url = f"{root}/v1beta/models"
    params = {"key": api_key} if api_key else None
    try:
        async with httpx.AsyncClient(timeout=timeout) as client:
            resp = await client.get(url, params=params)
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

    raw_models = payload.get("models") if isinstance(payload, dict) else []
    if not isinstance(raw_models, list):
        raw_models = []

    excluded = {m.lower() for m in (exclude_ids or set())}
    results: list[dict[str, Any]] = []
    skipped = 0

    for item in raw_models:
        if not isinstance(item, dict):
            continue
        raw_name = str(item.get("name") or "").strip()
        api_model = raw_name[7:] if raw_name.startswith("models/") else raw_name
        if not api_model:
            continue

        display_name = str(item.get("displayName") or "")
        description = str(item.get("description") or "")
        desc_lower = description.lower()
        disp_lower = display_name.lower()

        if only_freeai:
            is_freeai = "[freeai]" in disp_lower or "via freeai" in desc_lower
            is_freellmapi_mirror = "[freellmapi]" in disp_lower or "via freellmapi" in desc_lower
            if is_freellmapi_mirror or (not is_freeai and ("via " in desc_lower or "[" in display_name)):
                skipped += 1
                continue

        clean_id = _clean_display_id(display_name, api_model)
        if clean_id.lower() in excluded or api_model.lower() in excluded:
            skipped += 1
            continue

        caps = detect_capabilities(clean_id, metadata=item, source=source)
        results.append(
            {
                "id": clean_id,
                "api_model": api_model,
                "owned_by": "freeai" if only_freeai else source,
                "available": True,
                "source": source,
                **caps,
            }
        )

    return {
        "ok": True,
        "error": "",
        "models": results,
        "total_count": len(raw_models),
        "available_count": len(results),
        "unavailable_count": skipped,
    }


def _parse_data_url(url: str) -> Optional[dict[str, str]]:
    if not url.startswith("data:"):
        return None
    header, _, data = url.partition(",")
    if not data:
        return None
    mime = header[5:].split(";", 1)[0] or "image/png"
    return {"mimeType": mime, "data": data}


def _convert_content_to_parts(content: Any) -> list[dict[str, Any]]:
    if isinstance(content, str):
        return [{"text": content}] if content else []
    parts: list[dict[str, Any]] = []
    if isinstance(content, list):
        for item in content:
            if isinstance(item, str):
                if item:
                    parts.append({"text": item})
            elif isinstance(item, dict):
                itype = item.get("type")
                if itype == "text" and item.get("text"):
                    parts.append({"text": str(item["text"])})
                elif itype == "image_url":
                    img = item.get("image_url") or {}
                    url = img.get("url") if isinstance(img, dict) else str(img)
                    inline = _parse_data_url(str(url or ""))
                    if inline:
                        parts.append({"inlineData": inline})
    return parts


def _convert_messages_to_gemini(messages: list[dict[str, Any]]) -> tuple[Optional[dict[str, Any]], list[dict[str, Any]]]:
    system_chunks: list[str] = []
    contents: list[dict[str, Any]] = []

    for msg in messages:
        role = str(msg.get("role") or "user").lower()
        content = msg.get("content")
        if role == "system":
            if isinstance(content, str) and content.strip():
                system_chunks.append(content.strip())
            elif isinstance(content, list):
                for item in content:
                    if isinstance(item, dict) and item.get("text"):
                        system_chunks.append(str(item["text"]).strip())
            continue

        parts = _convert_content_to_parts(content)

        if role == "assistant":
            gemini_role = "model"
            for tc in msg.get("tool_calls") or []:
                fn = tc.get("function") or {}
                fn_name = fn.get("name") or ""
                raw_args = fn.get("arguments") or "{}"
                try:
                    parsed_args = json.loads(raw_args) if isinstance(raw_args, str) else dict(raw_args)
                except Exception:
                    parsed_args = {"raw": str(raw_args)}
                if fn_name:
                    parts.append({"functionCall": {"name": fn_name, "args": parsed_args}})
        elif role == "tool":
            gemini_role = "user"
            fn_name = str(msg.get("name") or "tool")
            resp_payload = content if isinstance(content, dict) else {"result": str(content or "")}
            parts = [{"functionResponse": {"name": fn_name, "response": resp_payload}}]
        else:
            gemini_role = "user"

        if not parts:
            parts = [{"text": " "}]

        # Merge consecutive turns with the same role for strict Gemini API compatibility.
        if contents and contents[-1]["role"] == gemini_role:
            contents[-1]["parts"].extend(parts)
        else:
            contents.append({"role": gemini_role, "parts": parts})

    system_instruction = {"parts": [{"text": "\n\n".join(system_chunks)}]} if system_chunks else None
    if not contents:
        contents = [{"role": "user", "parts": [{"text": "Hello"}]}]
    return system_instruction, contents


def _convert_tools_to_gemini(tools: Optional[list[dict[str, Any]]]) -> Optional[list[dict[str, Any]]]:
    if not tools:
        return None
    decls: list[dict[str, Any]] = []
    for t in tools:
        if not isinstance(t, dict):
            continue
        fn = t.get("function") if t.get("type") == "function" else t
        if not isinstance(fn, dict) or not fn.get("name"):
            continue
        decl: dict[str, Any] = {
            "name": str(fn["name"]),
            "description": str(fn.get("description") or ""),
        }
        params = fn.get("parameters")
        if isinstance(params, dict):
            decl["parameters"] = params
        decls.append(decl)
    return [{"functionDeclarations": decls}] if decls else None


def _build_payload(
    messages: list[dict[str, Any]],
    temperature: float,
    max_tokens: Optional[int],
    tools: Optional[list[dict[str, Any]]],
) -> dict[str, Any]:
    system_instruction, contents = _convert_messages_to_gemini(messages)
    gen_config: dict[str, Any] = {"temperature": temperature}
    if max_tokens is not None:
        gen_config["maxOutputTokens"] = max_tokens

    payload: dict[str, Any] = {
        "contents": contents,
        "generationConfig": gen_config,
    }
    if system_instruction:
        payload["systemInstruction"] = system_instruction
    gemini_tools = _convert_tools_to_gemini(tools)
    if gemini_tools:
        payload["tools"] = gemini_tools
    return payload


def _extract_gemini_parts(
    candidate: dict[str, Any],
    parser: ThinkStreamParser,
    tool_calls_out: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    events: list[dict[str, Any]] = []
    content = candidate.get("content") or {}
    for part in content.get("parts") or []:
        if not isinstance(part, dict):
            continue
        if part.get("thought") is True and part.get("text"):
            events.append({"type": "thought", "delta": str(part["text"])})
        elif part.get("text"):
            events.extend(parser.feed(str(part["text"])))
        elif part.get("functionCall"):
            fc = part["functionCall"]
            name = str(fc.get("name") or "")
            args = fc.get("args") if isinstance(fc.get("args"), dict) else {}
            tool_calls_out.append(
                {
                    "id": f"call_{len(tool_calls_out)}_{name}",
                    "type": "function",
                    "function": {"name": name, "arguments": json.dumps(args, ensure_ascii=False)},
                }
            )
    return events


async def stream_gemini_chat(
    api_model: str,
    messages: list[dict[str, Any]],
    temperature: float = 0.7,
    max_tokens: Optional[int] = None,
    tools: Optional[list[dict[str, Any]]] = None,
    thinking_effort: Optional[str] = None,
    base_url: Optional[str] = None,
    api_key: Optional[str] = None,
    timeout: float = 180.0,
) -> AsyncIterator[dict[str, Any]]:
    """Stream Gemini-wire /v1beta/models/{api_model}:streamGenerateContent?alt=sse."""
    del thinking_effort  # agy-byom BYOM endpoints emit <think>/thought parts automatically
    root = _normalize_base_url(base_url)
    url = f"{root}/v1beta/models/{api_model}:streamGenerateContent"
    params: dict[str, str] = {"alt": "sse"}
    if api_key:
        params["key"] = api_key

    payload = _build_payload(messages, temperature, max_tokens, tools)
    parser = ThinkStreamParser()
    tool_calls_out: list[dict[str, Any]] = []

    async with httpx.AsyncClient(timeout=httpx.Timeout(timeout, connect=15.0)) as client:
        async with client.stream("POST", url, params=params, json=payload) as resp:
            if resp.status_code >= 400:
                err_body = (await resp.aread()).decode("utf-8", errors="replace")[:500]
                raise RuntimeError(f"Gemini gateway error {resp.status_code} ({api_model}): {err_body}")

            async for raw_line in resp.aiter_lines():
                line = raw_line.strip()
                if not line or line.startswith(":"):
                    continue
                if not line.startswith("data:"):
                    continue
                data_str = line[5:].strip()
                if not data_str or data_str == "[DONE]":
                    continue
                try:
                    chunk = json.loads(data_str)
                except json.JSONDecodeError:
                    continue

                candidates = chunk.get("candidates") or []
                if candidates:
                    for ev in _extract_gemini_parts(candidates[0], parser, tool_calls_out):
                        yield ev

                usage = chunk.get("usageMetadata")
                if isinstance(usage, dict):
                    prompt_t = int(usage.get("promptTokenCount") or 0)
                    comp_t = int(usage.get("candidatesTokenCount") or 0)
                    total_t = int(usage.get("totalTokenCount") or (prompt_t + comp_t))
                    yield {
                        "type": "usage",
                        "prompt_tokens": prompt_t,
                        "completion_tokens": comp_t,
                        "total_tokens": total_t,
                    }

    for ev in parser.flush():
        yield ev
    if tool_calls_out:
        yield {"type": "tool_calls", "tool_calls": tool_calls_out}


async def invoke_gemini_chat(
    api_model: str,
    messages: list[dict[str, Any]],
    temperature: float = 0.7,
    max_tokens: Optional[int] = None,
    tools: Optional[list[dict[str, Any]]] = None,
    base_url: Optional[str] = None,
    api_key: Optional[str] = None,
    timeout: float = 120.0,
) -> dict[str, Any]:
    """Non-streaming Gemini-wire /v1beta/models/{api_model}:generateContent."""
    root = _normalize_base_url(base_url)
    url = f"{root}/v1beta/models/{api_model}:generateContent"
    params = {"key": api_key} if api_key else None
    payload = _build_payload(messages, temperature, max_tokens, tools)

    async with httpx.AsyncClient(timeout=timeout) as client:
        resp = await client.post(url, params=params, json=payload)
        if resp.status_code >= 400:
            raise RuntimeError(f"Gemini gateway error {resp.status_code} ({api_model}): {resp.text[:500]}")
        data = resp.json()

    parser = ThinkStreamParser()
    tool_calls_out: list[dict[str, Any]] = []
    content_parts: list[str] = []
    thought_parts: list[str] = []

    candidates = data.get("candidates") or []
    if candidates:
        events = _extract_gemini_parts(candidates[0], parser, tool_calls_out)
        events.extend(parser.flush())
        for ev in events:
            if ev["type"] == "thought":
                thought_parts.append(ev["delta"])
            elif ev["type"] == "token":
                content_parts.append(ev["delta"])

    usage_raw = data.get("usageMetadata") or {}
    prompt_t = int(usage_raw.get("promptTokenCount") or 0)
    comp_t = int(usage_raw.get("candidatesTokenCount") or 0)
    total_t = int(usage_raw.get("totalTokenCount") or (prompt_t + comp_t))

    return {
        "content": "".join(content_parts),
        "thought": "".join(thought_parts),
        "tool_calls": tool_calls_out,
        "usage": {
            "prompt_tokens": prompt_t,
            "completion_tokens": comp_t,
            "total_tokens": total_t,
        },
    }
