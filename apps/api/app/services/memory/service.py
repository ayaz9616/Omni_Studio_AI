from __future__ import annotations

import json
import logging
import re
from typing import Any, Optional

import numpy as np
from sqlalchemy import desc, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.db.models import MemoryItem
from app.providers import registry

logger = logging.getLogger(__name__)

_STOPWORDS = {
    "a", "an", "the", "and", "or", "but", "in", "on", "at", "to", "for", "of",
    "with", "by", "from", "is", "are", "was", "were", "be", "been", "being",
    "have", "has", "had", "do", "does", "did", "i", "me", "my", "you", "your",
    "we", "our", "it", "its", "this", "that", "these", "those", "what", "how",
}

_VALID_CATEGORIES = {"preference", "fact", "tech_stack", "style", "general"}


def _tokenize(text: str) -> set[str]:
    tokens = re.findall(r"[a-z0-9_+#.-]{2,}", text.lower())
    return {t for t in tokens if t not in _STOPWORDS}


def _keyword_score(query: str, content: str) -> float:
    q_clean = query.strip().lower()
    c_clean = content.strip().lower()
    if not q_clean or not c_clean:
        return 0.0
    q_tokens = _tokenize(q_clean)
    c_tokens = _tokenize(c_clean)
    if not q_tokens:
        return 1.0 if q_clean in c_clean else 0.0
    overlap = len(q_tokens & c_tokens) / max(1, len(q_tokens))
    substring_boost = 0.25 if q_clean in c_clean else 0.0
    return min(1.0, overlap + substring_boost)


def _cosine_similarity(vec_a: list[float], vec_b: list[float]) -> float:
    try:
        a = np.asarray(vec_a, dtype=np.float32)
        b = np.asarray(vec_b, dtype=np.float32)
        if a.shape != b.shape or a.size == 0:
            return 0.0
        denom = float(np.linalg.norm(a) * np.linalg.norm(b))
        if denom == 0.0:
            return 0.0
        return float(np.dot(a, b) / denom)
    except Exception:
        return 0.0


def _is_duplicate(candidate: str, existing_contents: list[str]) -> bool:
    cand_norm = re.sub(r"\s+", " ", candidate.strip().lower())
    cand_tokens = _tokenize(cand_norm)
    for ex in existing_contents:
        ex_norm = re.sub(r"\s+", " ", ex.strip().lower())
        if not ex_norm:
            continue
        if cand_norm == ex_norm or cand_norm in ex_norm or ex_norm in cand_norm:
            return True
        ex_tokens = _tokenize(ex_norm)
        if cand_tokens and ex_tokens:
            union = len(cand_tokens | ex_tokens)
            jaccard = len(cand_tokens & ex_tokens) / union if union else 0.0
            if jaccard >= 0.8:
                return True
    return False


async def list_memories(
    db: AsyncSession,
    user_id: str,
    category: Optional[str] = None,
    q: Optional[str] = None,
    active_only: bool = False,
) -> list[MemoryItem]:
    stmt = select(MemoryItem).where(MemoryItem.user_id == user_id)
    if category:
        stmt = stmt.where(MemoryItem.category == category)
    if active_only:
        stmt = stmt.where(MemoryItem.is_active.is_(True))
    if q and q.strip():
        pattern = f"%{q.strip()}%"
        stmt = stmt.where(MemoryItem.content.ilike(pattern))
    stmt = stmt.order_by(desc(MemoryItem.updated_at))
    res = await db.execute(stmt)
    return list(res.scalars().all())


async def recall_memories(
    db: AsyncSession,
    user_id: str,
    query: str,
    top_k: int = 8,
    min_score: float = 0.05,
) -> list[MemoryItem]:
    """Hybrid semantic (NumPy cosine on stored embeddings) + keyword recall over active user memories."""
    stmt = (
        select(MemoryItem)
        .where(MemoryItem.user_id == user_id, MemoryItem.is_active.is_(True))
        .order_by(desc(MemoryItem.updated_at))
    )
    res = await db.execute(stmt)
    items = list(res.scalars().all())
    if not items:
        return []
    if not query or not query.strip():
        return items[:top_k]

    query_vec: Optional[list[float]] = None
    has_embeddings = any(isinstance(m.embedding, list) and len(m.embedding) > 0 for m in items)
    if has_embeddings:
        embedded = await registry.embed_texts(db, [query], user_id=user_id)
        if embedded and len(embedded) == 1:
            query_vec = embedded[0]

    scored: list[tuple[float, MemoryItem]] = []
    for item in items:
        kw = _keyword_score(query, item.content)
        if query_vec is not None and isinstance(item.embedding, list) and item.embedding:
            sem = max(0.0, _cosine_similarity(query_vec, item.embedding))
            score = 0.65 * sem + 0.35 * kw
        else:
            score = kw
        if score >= min_score:
            scored.append((score, item))

    if not scored:
        # Always provide a few recent core preferences if nothing matched strictly.
        return items[: min(3, top_k)]

    scored.sort(key=lambda pair: pair[0], reverse=True)
    return [item for _, item in scored[:top_k]]


def format_memories_for_prompt(memories: list[MemoryItem]) -> str:
    if not memories:
        return ""
    lines = ["Known user preferences and persistent memories:"]
    for m in memories:
        lines.append(f"- [{m.category}] {m.content}")
    return "\n".join(lines)


async def create_memory(
    db: AsyncSession,
    user_id: str,
    content: str,
    category: str = "general",
    source_conversation_id: Optional[str] = None,
    compute_embedding: bool = True,
) -> MemoryItem:
    cleaned = content.strip()
    cat = category.strip().lower() if category else "general"
    if cat not in _VALID_CATEGORIES:
        cat = "general"

    embedding: Optional[list[float]] = None
    if compute_embedding and cleaned:
        vecs = await registry.embed_texts(db, [cleaned], user_id=user_id)
        if vecs and len(vecs) == 1:
            embedding = vecs[0]

    item = MemoryItem(
        user_id=user_id,
        category=cat,
        content=cleaned,
        source_conversation_id=source_conversation_id,
        embedding=embedding,
        is_active=True,
    )
    db.add(item)
    await db.commit()
    await db.refresh(item)
    return item


async def update_memory(
    db: AsyncSession,
    user_id: str,
    memory_id: str,
    content: Optional[str] = None,
    category: Optional[str] = None,
    is_active: Optional[bool] = None,
) -> Optional[MemoryItem]:
    res = await db.execute(
        select(MemoryItem).where(MemoryItem.id == memory_id, MemoryItem.user_id == user_id)
    )
    item = res.scalar_one_or_none()
    if item is None:
        return None
    if content is not None and content.strip():
        item.content = content.strip()
        vecs = await registry.embed_texts(db, [item.content], user_id=user_id)
        item.embedding = vecs[0] if (vecs and len(vecs) == 1) else None
    if category is not None:
        cat = category.strip().lower()
        item.category = cat if cat in _VALID_CATEGORIES else "general"
    if is_active is not None:
        item.is_active = bool(is_active)
    await db.commit()
    await db.refresh(item)
    return item


async def delete_memory(db: AsyncSession, user_id: str, memory_id: str) -> bool:
    res = await db.execute(
        select(MemoryItem).where(MemoryItem.id == memory_id, MemoryItem.user_id == user_id)
    )
    item = res.scalar_one_or_none()
    if item is None:
        return False
    await db.delete(item)
    await db.commit()
    return True


def _parse_memory_json(raw: str) -> list[dict[str, str]]:
    text = raw.strip()
    if not text:
        return []
    fenced = re.search(r"```(?:json)?\s*([\s\S]*?)```", text)
    if fenced:
        text = fenced.group(1).strip()
    bracket_start = text.find("[")
    bracket_end = text.rfind("]")
    if bracket_start != -1 and bracket_end > bracket_start:
        text = text[bracket_start : bracket_end + 1]
    try:
        data = json.loads(text)
    except json.JSONDecodeError:
        return []
    if not isinstance(data, list):
        return []
    cleaned: list[dict[str, str]] = []
    for entry in data:
        if not isinstance(entry, dict):
            continue
        content = str(entry.get("content") or "").strip()
        category = str(entry.get("category") or "general").strip().lower()
        if category not in _VALID_CATEGORIES:
            category = "general"
        if content and 5 <= len(content) <= 500:
            cleaned.append({"category": category, "content": content})
    return cleaned


async def extract_memories_from_turn(
    db: AsyncSession,
    user_id: str,
    conversation_id: Optional[str],
    transcript: str | list[dict[str, Any]],
    model_id: Optional[str] = None,
) -> list[MemoryItem]:
    """Use a fast LLM to extract durable user facts/preferences from a turn or conversation."""
    if isinstance(transcript, list):
        lines: list[str] = []
        for msg in transcript[-20:]:
            role = str(msg.get("role") or "user").upper()
            content = str(msg.get("content") or "").strip()
            if content:
                lines.append(f"{role}: {content[:1500]}")
        convo_text = "\n\n".join(lines)
    else:
        convo_text = str(transcript or "").strip()

    if len(convo_text) < 20:
        return []

    existing = await list_memories(db, user_id=user_id, active_only=True)
    existing_contents = [m.content for m in existing]

    system_prompt = (
        "You extract durable, reusable user memories from conversations. "
        "Capture ONLY lasting facts about the user, their tech stack, projects, communication preferences, "
        "or style instructions. Do NOT store one-off questions, transient tasks, secrets, or passwords. "
        "Return strictly a JSON array of objects with keys \"category\" "
        "(one of: \"preference\", \"fact\", \"tech_stack\", \"style\") and \"content\" "
        "(a concise third-person or factual sentence). Return [] if nothing worth remembering."
    )
    existing_preview = "\n".join(f"- {c}" for c in existing_contents[:30]) or "(none)"
    user_prompt = (
        f"Already remembered:\n{existing_preview}\n\n"
        f"Conversation excerpt:\n{convo_text[:6000]}\n\n"
        "Output ONLY the JSON array of NEW memories not already covered above:"
    )

    chosen_model = model_id or get_settings().default_fast_model
    try:
        raw = await registry.complete_text(
            db,
            model_id=chosen_model,
            prompt=user_prompt,
            system=system_prompt,
            temperature=0.1,
            max_tokens=768,
            user_id=user_id,
        )
    except Exception as exc:
        logger.warning("Memory extraction LLM call failed: %s", exc)
        return []

    candidates = _parse_memory_json(raw)
    new_candidates: list[dict[str, str]] = []
    for cand in candidates[:8]:
        if not _is_duplicate(cand["content"], existing_contents):
            new_candidates.append(cand)
            existing_contents.append(cand["content"])

    if not new_candidates:
        return []

    vectors = await registry.embed_texts(
        db,
        [c["content"] for c in new_candidates],
        user_id=user_id,
    )

    created: list[MemoryItem] = []
    for idx, cand in enumerate(new_candidates):
        emb = vectors[idx] if (vectors and idx < len(vectors)) else None
        item = MemoryItem(
            user_id=user_id,
            category=cand["category"],
            content=cand["content"],
            source_conversation_id=conversation_id,
            embedding=emb,
            is_active=True,
        )
        db.add(item)
        created.append(item)

    await db.commit()
    for item in created:
        await db.refresh(item)
    return created
