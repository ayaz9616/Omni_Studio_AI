from __future__ import annotations

import logging
import math
import re
from collections import Counter
from typing import Any

import numpy as np
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models import DocumentChunk, FileRecord
from app.providers.registry import embed_texts

logger = logging.getLogger(__name__)

_TOKEN_RE = re.compile(r"[a-zA-Z0-9_]+")
_STOPWORDS = {
    "the", "and", "for", "with", "that", "this", "from", "are", "was", "were",
    "have", "has", "had", "not", "but", "what", "when", "where", "which", "who",
    "how", "can", "could", "would", "should", "into", "about", "your", "their",
}


def _tokenize(text: str) -> list[str]:
    return [t for t in _TOKEN_RE.findall(text.lower()) if len(t) > 1 and t not in _STOPWORDS]


def chunk_pages(
    pages: list[dict[str, Any]],
    chunk_size: int = 1200,
    overlap: int = 200,
) -> list[dict[str, Any]]:
    chunks: list[dict[str, Any]] = []
    chunk_idx = 0
    step = max(100, chunk_size - overlap)

    for page in pages:
        page_num = page.get("page_number")
        text = (page.get("text") or "").strip()
        if not text:
            continue
        if len(text) <= chunk_size:
            chunks.append({"chunk_index": chunk_idx, "page_number": page_num, "content": text})
            chunk_idx += 1
            continue

        start = 0
        while start < len(text):
            end = min(len(text), start + chunk_size)
            # Prefer breaking near whitespace/newline
            if end < len(text):
                ws = max(text.rfind("\n", start + step // 2, end), text.rfind(" ", start + step // 2, end))
                if ws > start:
                    end = ws
            piece = text[start:end].strip()
            if piece:
                chunks.append({"chunk_index": chunk_idx, "page_number": page_num, "content": piece})
                chunk_idx += 1
            if end >= len(text):
                break
            start = max(start + 1, end - overlap)

    return chunks


async def index_file_chunks(
    db: AsyncSession,
    file_record: FileRecord,
    pages: list[dict[str, Any]] | None = None,
) -> int:
    await db.execute(delete(DocumentChunk).where(DocumentChunk.file_id == file_record.id))

    source_pages = pages if pages else [{"page_number": 1, "text": file_record.extracted_text or ""}]
    raw_chunks = chunk_pages(source_pages)
    if not raw_chunks:
        file_record.index_status = "indexed"
        await db.commit()
        return 0

    embeddings: list[list[float] | None] = [None] * len(raw_chunks)
    batch_size = 32
    for i in range(0, len(raw_chunks), batch_size):
        batch_texts = [c["content"] for c in raw_chunks[i : i + batch_size]]
        try:
            vecs = await embed_texts(db, batch_texts)
            if vecs and len(vecs) == len(batch_texts):
                for j, vec in enumerate(vecs):
                    embeddings[i + j] = vec
        except Exception as exc:
            logger.debug("Embedding batch skipped for file %s (%s); BM25 remains active.", file_record.id, exc)
            break

    for c, vec in zip(raw_chunks, embeddings):
        db.add(
            DocumentChunk(
                file_id=file_record.id,
                user_id=file_record.user_id,
                project_id=file_record.project_id,
                chunk_index=c["chunk_index"],
                page_number=c["page_number"],
                content=c["content"],
                embedding=vec,
                metadata_json={"filename": file_record.filename, "file_kind": file_record.file_kind},
            )
        )

    file_record.index_status = "indexed"
    await db.commit()
    return len(raw_chunks)


def _bm25_scores(query_tokens: list[str], docs_tokens: list[list[str]], k1: float = 1.5, b: float = 0.75) -> np.ndarray:
    n_docs = len(docs_tokens)
    scores = np.zeros(n_docs, dtype=np.float64)
    if n_docs == 0 or not query_tokens:
        return scores

    doc_lens = np.array([len(t) for t in docs_tokens], dtype=np.float64)
    avgdl = float(doc_lens.mean()) if doc_lens.mean() > 0 else 1.0

    df: Counter[str] = Counter()
    tfs: list[Counter[str]] = []
    q_set = set(query_tokens)
    for toks in docs_tokens:
        c = Counter(toks)
        tfs.append(c)
        for qt in q_set:
            if c.get(qt, 0) > 0:
                df[qt] += 1

    for qt in query_tokens:
        freq_docs = df.get(qt, 0)
        if freq_docs == 0:
            continue
        idf = math.log((n_docs - freq_docs + 0.5) / (freq_docs + 0.5) + 1.0)
        for idx, c in enumerate(tfs):
            tf = c.get(qt, 0)
            if tf == 0:
                continue
            denom = tf + k1 * (1.0 - b + b * (doc_lens[idx] / avgdl))
            scores[idx] += idf * ((tf * (k1 + 1.0)) / denom)
    return scores


async def retrieve_relevant_chunks(
    db: AsyncSession,
    user_id: str,
    query: str,
    project_id: str | None = None,
    file_ids: list[str] | None = None,
    top_k: int = 6,
) -> list[dict[str, Any]]:
    stmt = (
        select(DocumentChunk, FileRecord.filename, FileRecord.file_kind)
        .join(FileRecord, DocumentChunk.file_id == FileRecord.id)
        .where(DocumentChunk.user_id == user_id)
    )
    if project_id:
        stmt = stmt.where(DocumentChunk.project_id == project_id)
    if file_ids:
        stmt = stmt.where(DocumentChunk.file_id.in_(file_ids))

    res = await db.execute(stmt)
    rows = res.all()
    if not rows:
        return []

    chunks = [r[0] for r in rows]
    filenames = [r[1] for r in rows]
    kinds = [r[2] for r in rows]

    q_tokens = _tokenize(query)
    docs_tokens = [_tokenize(c.content) for c in chunks]
    bm25 = _bm25_scores(q_tokens, docs_tokens)
    bm25_max = float(bm25.max()) if bm25.size else 0.0
    bm25_norm = (bm25 / bm25_max) if bm25_max > 0 else np.zeros(len(chunks), dtype=np.float64)

    vec_scores = np.zeros(len(chunks), dtype=np.float64)
    has_vectors = False
    embedded_indices = [i for i, c in enumerate(chunks) if isinstance(c.embedding, list) and len(c.embedding) > 0]
    if embedded_indices:
        try:
            q_vecs = await embed_texts(db, [query])
            if q_vecs and len(q_vecs) == 1 and len(q_vecs[0]) > 0:
                q_arr = np.asarray(q_vecs[0], dtype=np.float64)
                q_norm = float(np.linalg.norm(q_arr))
                if q_norm > 0:
                    dim = len(q_arr)
                    valid_idx = [i for i in embedded_indices if len(chunks[i].embedding or []) == dim]
                    if valid_idx:
                        mat = np.asarray([chunks[i].embedding for i in valid_idx], dtype=np.float64)
                        norms = np.linalg.norm(mat, axis=1)
                        safe_norms = np.where(norms == 0, 1.0, norms)
                        cos = (mat @ q_arr) / (safe_norms * q_norm)
                        cos = np.clip(cos, 0.0, 1.0)
                        for pos, orig_idx in enumerate(valid_idx):
                            vec_scores[orig_idx] = float(cos[pos])
                        has_vectors = True
        except Exception as exc:
            logger.debug("Query embedding skipped (%s); falling back to BM25.", exc)

    if has_vectors:
        combined = 0.65 * vec_scores + 0.35 * bm25_norm
    else:
        combined = bm25_norm

    # Fallback: if query matched nothing lexically/vector-wise, return top_k most recent chunks only when file_ids explicitly passed
    ranked_indices = np.argsort(-combined)
    results: list[dict[str, Any]] = []
    for idx in ranked_indices:
        score = float(combined[idx])
        if score <= 0.0 and not file_ids:
            continue
        c = chunks[int(idx)]
        results.append(
            {
                "chunk_id": c.id,
                "file_id": c.file_id,
                "filename": filenames[int(idx)],
                "file_kind": kinds[int(idx)],
                "page_number": c.page_number,
                "chunk_index": c.chunk_index,
                "content": c.content,
                "snippet": c.content[:320],
                "score": round(score, 4),
                "vector_score": round(float(vec_scores[int(idx)]), 4),
                "keyword_score": round(float(bm25_norm[int(idx)]), 4),
            }
        )
        if len(results) >= max(1, min(int(top_k), 25)):
            break

    return results
