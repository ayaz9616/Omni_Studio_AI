from __future__ import annotations

import re
from typing import Any

KNOWN_VISION_MODELS: tuple[str, ...] = (
    "qwen3.8-27b",
    "gemma-4-26b-a4b",
    "free-router",
    "nemotron-3-nano-omni-reasoning",
    "qwen2.5-vl-72b",
    "nemotron-3.5-super-vl",
    "qwen3-vl-30b-a3b",
    "nemotron3-omni-30b",
)

REASONING_MARKERS: tuple[str, ...] = (
    "auto/reasoning:free",
    "auto-reasoning:free",
    "deepseek",
    "reasoning",
    "thinking",
    "qwen3.8",
    "qwen3.6",
    "qwen3.5-397b",
    "nemotron-3-ultra",
    "gpt-oss-120b",
    "claude-opus-4-5",
    "fusion",
)

FAST_MARKERS: tuple[str, ...] = (
    "auto:fast",
    "flash",
    "mini",
    "0.6b",
    "0.8b",
    "1b",
    "1.7b",
    "3b",
    "haiku",
    "lightning",
)

NO_TOOLS_MARKERS: tuple[str, ...] = (
    "0.6b",
    "0.8b",
    "1b-unsloth",
    "pythia-70m",
    "cerebras-gpt-111m",
    "embedding",
    "embed-",
    "koboldcpp",
)

VISION_GENERIC_MARKERS: tuple[str, ...] = (
    "-vl",
    "_vl",
    "vision",
    "omni",
    "multimodal",
    "gpt-4o",
    "gemini-",
    "claude-opus-4",
    "claude-sonnet-4",
)


def _normalize_id(model_id: str) -> str:
    return model_id.strip().lower()


def _infer_context_window(model_id: str, metadata: dict[str, Any] | None, source: str) -> int:
    if metadata:
        for key in ("context_window", "context_length", "max_context_length", "inputTokenLimit", "input_token_limit"):
            val = metadata.get(key)
            if isinstance(val, (int, float)) and val >= 512:
                return int(val)

    norm = _normalize_id(model_id)
    if "claude" in norm or norm.startswith("auto/") or source == "agy-byom":
        return 200000
    if any(m in norm for m in ("pythia-70m", "cerebras-gpt-111m")):
        return 2048
    if any(m in norm for m in ("gemini", "qwen3.8", "qwen3.6", "qwen3.5", "nemotron-3", "deepseek-v4")):
        return 128000
    if any(m in norm for m in ("llama-3.3", "llama-3.2", "gemma-4", "qwen2.5", "gpt-oss", "mistral")):
        return 128000
    if "free-router" in norm or norm in ("auto", "auto:fast", "fusion"):
        return 128000
    if "1b" in norm or "0.6b" in norm or "0.8b" in norm:
        return 16384
    if "3b" in norm or "1.7b" in norm:
        return 32768
    return 65536


def _infer_output_limit(metadata: dict[str, Any] | None, context_window: int) -> int:
    if metadata:
        for key in ("outputTokenLimit", "output_token_limit", "max_output_tokens", "max_completion_tokens"):
            val = metadata.get(key)
            if isinstance(val, (int, float)) and val >= 128:
                return int(val)
    return min(32768, max(2048, context_window // 4))


def humanize_model_label(model_id: str, display_name: str | None = None) -> str:
    if display_name:
        cleaned = re.sub(r"\s*\[[^\]]+\]\s*$", "", display_name).strip()
        if cleaned:
            return cleaned
    if model_id == "auto":
        return "Auto (Best Available)"
    if model_id == "auto:fast":
        return "Auto Fast"
    return model_id


def detect_capabilities(
    model_id: str,
    metadata: dict[str, Any] | None = None,
    source: str = "freellmapi",
) -> dict[str, Any]:
    """Infer model capabilities from curated known sets, model naming, and gateway metadata."""
    meta = metadata or {}
    norm = _normalize_id(model_id)
    desc = str(meta.get("description") or "").lower()
    raw_caps = meta.get("capabilities") if isinstance(meta.get("capabilities"), dict) else {}
    modalities = meta.get("input_modalities") or meta.get("modalities") or []
    modalities_lower = {str(m).lower() for m in modalities} if isinstance(modalities, list) else set()

    supports_vision = (
        any(norm == k or norm.endswith(f"/{k}") or k in norm for k in KNOWN_VISION_MODELS)
        or any(m in norm for m in VISION_GENERIC_MARKERS)
        or bool(meta.get("supports_vision") or meta.get("vision") or raw_caps.get("vision"))
        or "image" in modalities_lower
        or "inputs: text, image" in desc
        or ("image" in desc.split("inputs:")[-1] if "inputs:" in desc else False)
    )

    supports_reasoning = (
        any(m in norm for m in REASONING_MARKERS)
        or bool(meta.get("supports_reasoning") or meta.get("reasoning") or raw_caps.get("reasoning"))
    )

    is_fast = (
        any(m in norm for m in FAST_MARKERS)
        or bool(meta.get("is_fast") or raw_caps.get("fast"))
    )

    if "supports_tools" in meta:
        supports_tools = bool(meta["supports_tools"])
    elif "tools" in raw_caps:
        supports_tools = bool(raw_caps["tools"])
    elif "function_calling" in raw_caps:
        supports_tools = bool(raw_caps["function_calling"])
    else:
        supports_tools = not any(m in norm for m in NO_TOOLS_MARKERS)

    context_window = _infer_context_window(model_id, meta, source)
    output_limit = _infer_output_limit(meta, context_window)
    label = humanize_model_label(model_id, meta.get("displayName") or meta.get("label"))

    return {
        "label": label,
        "supports_vision": supports_vision,
        "supports_tools": supports_tools,
        "supports_reasoning": supports_reasoning,
        "is_fast": is_fast,
        "context_window": context_window,
        "output_limit": output_limit,
    }


def estimate_tokens(text: str) -> int:
    if not text:
        return 0
    return max(1, (len(text) + 3) // 4)


class ThinkStreamParser:
    """Incrementally splits inline <think>...</think> reasoning blocks from streamed text."""

    OPEN_TAG = "<think>"
    CLOSE_TAG = "</think>"

    def __init__(self) -> None:
        self._buffer = ""
        self._in_think = False

    def feed(self, chunk: str) -> list[dict[str, str]]:
        if not chunk:
            return []
        self._buffer += chunk
        events: list[dict[str, str]] = []

        while self._buffer:
            tag = self.CLOSE_TAG if self._in_think else self.OPEN_TAG
            kind = "thought" if self._in_think else "token"
            idx = self._buffer.find(tag)
            if idx != -1:
                if idx > 0:
                    events.append({"type": kind, "delta": self._buffer[:idx]})
                self._buffer = self._buffer[idx + len(tag):]
                self._in_think = not self._in_think
                continue

            # Keep a tail if it could be a partial prefix of the target tag.
            keep = 0
            max_check = min(len(tag) - 1, len(self._buffer))
            for k in range(max_check, 0, -1):
                if self._buffer.endswith(tag[:k]):
                    keep = k
                    break

            emit_len = len(self._buffer) - keep
            if emit_len > 0:
                events.append({"type": kind, "delta": self._buffer[:emit_len]})
                self._buffer = self._buffer[emit_len:]
            break

        return events

    def flush(self) -> list[dict[str, str]]:
        if not self._buffer:
            return []
        kind = "thought" if self._in_think else "token"
        out = [{"type": kind, "delta": self._buffer}]
        self._buffer = ""
        return out
