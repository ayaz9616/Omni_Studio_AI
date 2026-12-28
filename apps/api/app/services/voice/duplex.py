from __future__ import annotations

import asyncio
import base64
import json
import logging
import re
from typing import Any

from fastapi import WebSocket, WebSocketDisconnect
from sqlalchemy import select

from app.core.config import get_settings
from app.core.security import decode_access_token
from app.db.models import User
from app.db.session import get_session_factory
from app.providers.registry import stream_chat_completion
from app.services.voice.tts import synthesize_edge_tts_bytes

logger = logging.getLogger(__name__)

_SENTENCE_END_RE = re.compile(r"([.!?]+(?:\s+|$)|\n+)")


async def _send_json(ws: WebSocket, payload: dict[str, Any]) -> None:
    await ws.send_text(json.dumps(payload, ensure_ascii=False))


async def _synthesize_and_send(ws: WebSocket, sentence: str, voice: str, cancel_event: asyncio.Event) -> None:
    clean = sentence.strip()
    if not clean or cancel_event.is_set():
        return
    try:
        audio = await synthesize_edge_tts_bytes(clean, voice=voice)
        if audio and not cancel_event.is_set():
            await _send_json(
                ws,
                {
                    "type": "audio_chunk",
                    "mime_type": "audio/mpeg",
                    "text": clean,
                    "audio_base64": base64.b64encode(audio).decode("ascii"),
                },
            )
    except Exception as exc:
        logger.warning("Duplex TTS sentence error: %s", exc)


async def handle_duplex_voice(ws: WebSocket) -> None:
    token = ws.query_params.get("token", "").strip()
    payload = decode_access_token(token) if token else None
    if not payload or not payload.get("sub"):
        await ws.close(code=4401, reason="Unauthorized")
        return

    user_id = str(payload["sub"])
    factory = get_session_factory()
    async with factory() as auth_db:
        res = await auth_db.execute(select(User).where(User.id == user_id, User.is_active.is_(True)))
        user = res.scalar_one_or_none()
    if not user:
        await ws.close(code=4401, reason="Unauthorized")
        return

    await ws.accept()
    settings = get_settings()
    config: dict[str, Any] = {
        "voice": settings.default_tts_voice,
        "model_id": settings.default_chat_model,
        "vision_model_id": settings.default_vision_model,
        "translate_to": "",
        "system_prompt": (
            "You are OmniStudio Live Voice, a concise, natural conversational assistant. "
            "Respond warmly in spoken-style sentences without heavy markdown formatting."
        ),
    }
    history: list[dict[str, Any]] = []
    latest_frame: str | None = None
    active_task: asyncio.Task[None] | None = None
    active_cancel: asyncio.Event | None = None

    await _send_json(ws, {"type": "state", "state": "listening", "config": {k: config[k] for k in ("voice", "model_id", "vision_model_id", "translate_to")}})

    async def _cancel_active() -> None:
        nonlocal active_task, active_cancel
        if active_cancel:
            active_cancel.set()
        if active_task and not active_task.done():
            active_task.cancel()
            try:
                await active_task
            except (asyncio.CancelledError, Exception):
                pass
        active_task = None
        active_cancel = None

    async def _run_turn(user_text: str, cancel_event: asyncio.Event) -> None:
        nonlocal latest_frame
        try:
            await _send_json(ws, {"type": "state", "state": "thinking"})
            await _send_json(ws, {"type": "transcript", "role": "user", "text": user_text})

            sys_prompt = config["system_prompt"]
            if config["translate_to"]:
                sys_prompt += (
                    f" REAL-TIME TRANSLATION MODE: Translate what the user says accurately and naturally into "
                    f"{config['translate_to']}. Output only the translation unless clarification is requested."
                )

            messages: list[dict[str, Any]] = [{"role": "system", "content": sys_prompt}]
            messages.extend(history[-14:])

            if latest_frame:
                user_content: Any = [
                    {"type": "text", "text": user_text},
                    {"type": "image_url", "image_url": {"url": latest_frame}},
                ]
                chosen_model = config["vision_model_id"] or settings.default_vision_model
                # Consume frame for this turn
                latest_frame = None
            else:
                user_content = user_text
                chosen_model = config["model_id"] or settings.default_chat_model

            messages.append({"role": "user", "content": user_content})

            assistant_text = ""
            sentence_buf = ""
            speaking_sent = False

            async with factory() as db:
                async for event in stream_chat_completion(
                    db=db,
                    model_id=chosen_model,
                    messages=messages,
                    temperature=0.6,
                    thinking_effort="low",
                ):
                    if cancel_event.is_set():
                        return
                    etype = event.get("type")
                    delta = str(event.get("delta") or "")
                    if etype == "thought" and delta:
                        await _send_json(ws, {"type": "thought", "delta": delta})
                    elif etype == "token" and delta:
                        if not speaking_sent:
                            speaking_sent = True
                            await _send_json(ws, {"type": "state", "state": "speaking"})
                        assistant_text += delta
                        sentence_buf += delta
                        await _send_json(ws, {"type": "token", "delta": delta})

                        parts = _SENTENCE_END_RE.split(sentence_buf)
                        if len(parts) >= 3:
                            completed = "".join(parts[:-1])
                            sentence_buf = parts[-1]
                            await _synthesize_and_send(ws, completed, config["voice"], cancel_event)

            if sentence_buf.strip() and not cancel_event.is_set():
                await _synthesize_and_send(ws, sentence_buf, config["voice"], cancel_event)

            if not cancel_event.is_set():
                history.append({"role": "user", "content": user_text})
                history.append({"role": "assistant", "content": assistant_text})
                await _send_json(ws, {"type": "done", "text": assistant_text})
                await _send_json(ws, {"type": "state", "state": "listening"})
        except asyncio.CancelledError:
            pass
        except Exception as exc:
            logger.exception("Duplex voice turn failed")
            if not cancel_event.is_set():
                await _send_json(ws, {"type": "error", "message": str(exc)})
                await _send_json(ws, {"type": "state", "state": "listening"})

    try:
        while True:
            raw_msg = await ws.receive_text()
            try:
                msg = json.loads(raw_msg)
            except json.JSONDecodeError:
                await _send_json(ws, {"type": "error", "message": "Invalid JSON frame."})
                continue

            mtype = str(msg.get("type", "")).lower().strip()
            if mtype == "config":
                for key in ("voice", "model_id", "vision_model_id", "translate_to", "system_prompt"):
                    if key in msg and msg[key] is not None:
                        config[key] = str(msg[key])
                await _send_json(ws, {"type": "state", "state": "listening", "config_updated": True})
            elif mtype == "frame":
                img = str(msg.get("image_base64") or "").strip()
                if img:
                    latest_frame = img if img.startswith("data:") else f"data:image/jpeg;base64,{img}"
            elif mtype == "barge_in":
                await _cancel_active()
                await _send_json(ws, {"type": "state", "state": "listening", "barge_in": True})
            elif mtype == "audio_text":
                text = str(msg.get("text") or "").strip()
                if not text:
                    continue
                if msg.get("image_base64"):
                    img = str(msg["image_base64"]).strip()
                    latest_frame = img if img.startswith("data:") else f"data:image/jpeg;base64,{img}"
                await _cancel_active()
                active_cancel = asyncio.Event()
                active_task = asyncio.create_task(_run_turn(text, active_cancel))
            else:
                await _send_json(ws, {"type": "error", "message": f"Unknown duplex message type: {mtype}"})
    except WebSocketDisconnect:
        await _cancel_active()
    except Exception:
        await _cancel_active()
