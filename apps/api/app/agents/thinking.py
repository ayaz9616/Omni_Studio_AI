from __future__ import annotations

import re
from functools import lru_cache
from typing import Any

_OPEN_TAGS = ("<think>", "<thinking>")
_CLOSE_TAGS = ("</think>", "</thinking>")
_FULL_THINK_RE = re.compile(r"<think(?:ing)?>(.*?)</think(?:ing)?>", re.IGNORECASE | re.DOTALL)


def _find_earliest_tag(lower_text: str, tags: tuple[str, ...]) -> tuple[int, str]:
    best_idx = -1
    best_tag = ""
    for tag in tags:
        idx = lower_text.find(tag)
        if idx != -1 and (best_idx == -1 or idx < best_idx):
            best_idx = idx
            best_tag = tag
    return best_idx, best_tag


def _partial_tag_suffix_len(lower_text: str, tags: tuple[str, ...]) -> int:
    max_len = 0
    text_len = len(lower_text)
    for tag in tags:
        upper = min(len(tag) - 1, text_len)
        for length in range(upper, 0, -1):
            if lower_text.endswith(tag[:length]):
                if length > max_len:
                    max_len = length
                break
    return max_len


class ThinkTagParser:
    """Incremental parser separating `<think>...</think>` reasoning traces from visible tokens."""

    def __init__(self) -> None:
        self._buffer = ""
        self._in_think = False
        self._active_close = "</think>"

    def feed(self, chunk: str) -> list[tuple[str, str]]:
        if not chunk:
            return []
        self._buffer += chunk
        events: list[tuple[str, str]] = []

        while self._buffer:
            lower = self._buffer.lower()
            if self._in_think:
                close_idx = lower.find(self._active_close)
                if close_idx != -1:
                    if close_idx > 0:
                        events.append(("thought", self._buffer[:close_idx]))
                    self._buffer = self._buffer[close_idx + len(self._active_close) :]
                    self._in_think = False
                    continue

                hold = _partial_tag_suffix_len(lower, (self._active_close,))
                if hold:
                    emit_len = len(self._buffer) - hold
                    if emit_len > 0:
                        events.append(("thought", self._buffer[:emit_len]))
                        self._buffer = self._buffer[emit_len:]
                    break

                events.append(("thought", self._buffer))
                self._buffer = ""
            else:
                open_idx, open_tag = _find_earliest_tag(lower, _OPEN_TAGS)
                if open_idx != -1:
                    if open_idx > 0:
                        events.append(("token", self._buffer[:open_idx]))
                    self._buffer = self._buffer[open_idx + len(open_tag) :]
                    self._in_think = True
                    self._active_close = "</thinking>" if open_tag == "<thinking>" else "</think>"
                    continue

                hold = _partial_tag_suffix_len(lower, _OPEN_TAGS)
                if hold:
                    emit_len = len(self._buffer) - hold
                    if emit_len > 0:
                        events.append(("token", self._buffer[:emit_len]))
                        self._buffer = self._buffer[emit_len:]
                    break

                events.append(("token", self._buffer))
                self._buffer = ""

        return [(kind, text) for kind, text in events if text]

    def flush(self) -> list[tuple[str, str]]:
        if not self._buffer:
            return []
        kind = "thought" if self._in_think else "token"
        leftover = self._buffer
        self._buffer = ""
        self._in_think = False
        return [(kind, leftover)]


def strip_think_tags(text: str) -> tuple[str, str]:
    """Return `(visible_answer, extracted_thoughts)` from a complete string."""
    if not text:
        return "", ""
    thoughts: list[str] = []

    def _collect(match: re.Match[str]) -> str:
        inner = (match.group(1) or "").strip()
        if inner:
            thoughts.append(inner)
        return ""

    cleaned = _FULL_THINK_RE.sub(_collect, text)
    return cleaned.strip(), "\n\n".join(thoughts).strip()


@lru_cache(maxsize=4)
def _get_encoding(encoding_name: str = "cl100k_base") -> Any:
    try:
        import tiktoken

        return tiktoken.get_encoding(encoding_name)
    except Exception:
        return None


def count_tokens(text: str, encoding_name: str = "cl100k_base") -> int:
    if not text:
        return 0
    enc = _get_encoding(encoding_name)
    if enc is not None:
        try:
            return len(enc.encode(text, disallowed_special=()))
        except Exception:
            pass
    return max(1, len(text) // 4)


def count_messages_tokens(messages: list[dict[str, Any]]) -> int:
    total = 0
    for msg in messages:
        total += 4  # per-message framing overhead
        content = msg.get("content")
        if isinstance(content, str):
            total += count_tokens(content)
        elif isinstance(content, list):
            for part in content:
                if not isinstance(part, dict):
                    continue
                if part.get("type") == "text":
                    total += count_tokens(str(part.get("text") or ""))
                elif part.get("type") == "image_url":
                    total += 256
        for tc in msg.get("tool_calls") or []:
            total += count_tokens(str(tc))
    return total


def thinking_effort_to_prompt(effort: str) -> str:
    key = (effort or "medium").strip().lower()
    mapping = {
        "none": "Answer directly and concisely without prolonged step-by-step deliberation.",
        "off": "Answer directly and concisely without prolonged step-by-step deliberation.",
        "low": "Use brief, focused reasoning before responding directly.",
        "medium": "Think through key constraints and edge cases carefully, then give a clear, structured answer.",
        "high": (
            "Reason deeply and methodically: verify assumptions, compare alternatives, "
            "check calculations or code logic step by step, and deliver a thorough, accurate answer."
        ),
        "max": (
            "Apply exhaustive multi-step reasoning: examine edge cases, counterarguments, failure modes, "
            "and verification checks thoroughly before producing the final answer."
        ),
        "xhigh": (
            "Apply exhaustive multi-step reasoning: examine edge cases, counterarguments, failure modes, "
            "and verification checks thoroughly before producing the final answer."
        ),
    }
    return mapping.get(key, mapping["medium"])
