from __future__ import annotations

import json
import logging
import re
import uuid
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.db.models import FileRecord, MediaItem
from app.providers.registry import complete_text
from app.services.media.service import serialize_media_item
from app.services.voice.tts import synthesize_edge_tts_bytes

logger = logging.getLogger(__name__)


def _parse_dialogue_turns(raw: str) -> list[dict[str, str]]:
    text = (raw or "").strip()
    fence = re.search(r"```(?:json)?\s*(\[.*?\])\s*```", text, re.DOTALL)
    json_candidate = fence.group(1) if fence else None
    if not json_candidate:
        start = text.find("[")
        end = text.rfind("]")
        if start != -1 and end > start:
            json_candidate = text[start : end + 1]

    if json_candidate:
        try:
            parsed = json.loads(json_candidate)
            if isinstance(parsed, list):
                turns: list[dict[str, str]] = []
                for item in parsed:
                    if not isinstance(item, dict):
                        continue
                    speaker = str(item.get("speaker", "HOST_A")).upper().strip()
                    speaker = "HOST_B" if "B" in speaker else "HOST_A"
                    line = str(item.get("text", "")).strip()
                    if line:
                        turns.append({"speaker": speaker, "text": line})
                if turns:
                    return turns
        except json.JSONDecodeError:
            pass

    # Fallback: parse plain lines like "HOST_A: ..." or "HOST_B: ..."
    turns = []
    for line in text.splitlines():
        m = re.match(r"^\s*\*{0,2}(HOST[_ ]?[AB]|ALEX|MAYA)\*{0,2}\s*:\s*(.+)$", line, re.IGNORECASE)
        if m:
            who = m.group(1).upper()
            speaker = "HOST_B" if ("B" in who or "MAYA" in who) else "HOST_A"
            turns.append({"speaker": speaker, "text": m.group(2).strip()})
    return turns


async def generate_podcast(
    db: AsyncSession,
    user_id: str,
    file_ids: list[str] | None = None,
    text: str | None = None,
    topic: str | None = None,
    host_a_voice: str | None = None,
    host_b_voice: str | None = None,
    model_id: str | None = None,
) -> dict[str, Any]:
    settings = get_settings()
    settings.ensure_dirs()
    voice_a = host_a_voice or settings.podcast_host_a_voice
    voice_b = host_b_voice or settings.podcast_host_b_voice
    chosen_model = model_id or settings.default_chat_model

    source_parts: list[str] = []
    used_file_names: list[str] = []
    if file_ids:
        res = await db.execute(
            select(FileRecord).where(FileRecord.user_id == user_id, FileRecord.id.in_(file_ids))
        )
        for rec in res.scalars().all():
            used_file_names.append(rec.filename)
            if rec.extracted_text:
                source_parts.append(f"--- Document: {rec.filename} ---\n{rec.extracted_text[:10_000]}")
    if text and text.strip():
        source_parts.append(text.strip()[:14_000])

    source_material = "\n\n".join(source_parts).strip()
    if not source_material and not (topic and topic.strip()):
        raise ValueError("Provide file_ids, text, or a topic to generate a podcast.")

    subject = (topic or "").strip() or (f"Overview of {', '.join(used_file_names)}" if used_file_names else "Audio Overview")

    prompt = (
        f"Topic: {subject}\n\n"
        + (f"Source material:\n{source_material[:16_000]}\n\n" if source_material else "")
        + "Write an engaging, natural, insightful 2-host audio overview podcast script between HOST_A (curious lead host) "
        "and HOST_B (analytical co-host).\n"
        "Aim for 10 to 16 crisp, conversational turns (each 1-3 sentences, no markdown formatting, no stage directions, no sound cues).\n"
        "Return ONLY a JSON array of objects:\n"
        '[{"speaker": "HOST_A", "text": "..."}, {"speaker": "HOST_B", "text": "..."}]'
    )
    sys_prompt = "You are a world-class podcast producer writing natural spoken dialogue for two TTS voices."

    raw_script = await complete_text(db, chosen_model, prompt, system=sys_prompt, temperature=0.75)
    turns = _parse_dialogue_turns(raw_script)
    if not turns:
        raise RuntimeError("Could not generate a structured two-host podcast script from the model response.")

    audio_segments: list[bytes] = []
    for turn in turns:
        voice = voice_a if turn["speaker"] == "HOST_A" else voice_b
        seg_bytes = await synthesize_edge_tts_bytes(turn["text"], voice=voice)
        if seg_bytes:
            audio_segments.append(seg_bytes)

    if not audio_segments:
        raise RuntimeError("edge-tts failed to synthesize podcast audio bytes.")

    combined_mp3 = b"".join(audio_segments)
    out_path = settings.media_dir / f"podcast_{uuid.uuid4().hex}.mp3"
    out_path.write_bytes(combined_mp3)

    item = MediaItem(
        user_id=user_id,
        media_type="podcast",
        prompt=subject,
        model_id=chosen_model,
        file_path=str(out_path),
        mime_type="audio/mpeg",
        status="completed",
        metadata_json={
            "topic": subject,
            "file_ids": list(file_ids or []),
            "filenames": used_file_names,
            "host_a_voice": voice_a,
            "host_b_voice": voice_b,
            "turn_count": len(turns),
            "transcript": turns,
        },
    )
    db.add(item)
    await db.commit()
    await db.refresh(item)
    return serialize_media_item(item)
