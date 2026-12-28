from __future__ import annotations

import base64
import csv
import io
import json
import logging
import re
import uuid
from pathlib import Path
from typing import Any

import httpx
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.db.models import MediaItem
from app.providers.registry import complete_text

logger = logging.getLogger(__name__)

IMAGE_HINTS = ("image", "dall-e", "flux", "sdxl", "imagen", "ideogram", "recraft", "midjourney", "gpt-image")
VIDEO_HINTS = ("video", "veo", "sora", "kling", "runway", "luma", "pika", "minimax-video", "wan", "hunyuan")
AUDIO_HINTS = ("tts", "audio", "speech", "whisper", "music", "suno", "eleven", "kokoro", "playht")


def _freellm_headers() -> dict[str, str]:
    settings = get_settings()
    headers: dict[str, str] = {}
    if settings.freellmapi_api_key:
        headers["Authorization"] = f"Bearer {settings.freellmapi_api_key}"
    return headers


def _unavailable_message(kind_label: str, status_code: int | None = None, detail: str = "") -> str:
    prefix = f"HTTP {status_code}: " if status_code else ""
    extra = f" ({detail[:180]})" if detail else ""
    return (
        f"{prefix}{kind_label} generation is unavailable on FreeLLMAPI{extra}. "
        f"Enable an {kind_label} provider key inside your FreeLLMAPI dashboard under Models → Image/Video/Audio."
    )


def serialize_media_item(item: MediaItem) -> dict[str, Any]:
    return {
        "id": item.id,
        "media_type": item.media_type,
        "prompt": item.prompt,
        "model_id": item.model_id,
        "mime_type": item.mime_type,
        "status": item.status,
        "raw_url": f"/api/v1/media/{item.id}/raw" if item.file_path else "",
        "metadata": dict(item.metadata_json or {}),
        "created_at": item.created_at.isoformat(),
    }


async def get_media_capabilities() -> dict[str, Any]:
    settings = get_settings()
    base_url = settings.freellmapi_base_url.rstrip("/")
    image_models: list[str] = []
    video_models: list[str] = []
    audio_models: list[str] = []
    reachable = False
    error = ""

    try:
        async with httpx.AsyncClient(timeout=8.0) as client:
            resp = await client.get(f"{base_url}/models", headers=_freellm_headers())
        if resp.status_code == 200:
            reachable = True
            data = resp.json().get("data") or []
            for entry in data:
                mid = str(entry.get("id") or "")
                low = mid.lower()
                if not mid:
                    continue
                if any(h in low for h in IMAGE_HINTS):
                    image_models.append(mid)
                if any(h in low for h in VIDEO_HINTS):
                    video_models.append(mid)
                if any(h in low for h in AUDIO_HINTS):
                    audio_models.append(mid)
        else:
            error = f"FreeLLMAPI /models returned HTTP {resp.status_code}"
    except Exception as exc:
        error = f"Could not reach FreeLLMAPI at {base_url}: {exc}"

    return {
        "freellmapi_reachable": reachable,
        "freellmapi_url": base_url,
        "error": error,
        "image": {
            "available": bool(image_models),
            "models": image_models,
            "note": (
                f"{len(image_models)} image model(s) detected."
                if image_models
                else "No image provider models detected. Enable an Image provider key in FreeLLMAPI under Models → Image/Video/Audio."
            ),
        },
        "video": {
            "available": bool(video_models),
            "models": video_models,
            "note": (
                f"{len(video_models)} video model(s) detected."
                if video_models
                else "No video provider models detected. Enable a Video provider key in FreeLLMAPI under Models → Image/Video/Audio."
            ),
        },
        "audio": {
            "available": bool(audio_models),
            "models": audio_models,
            "edge_tts_available": True,
            "note": (
                f"{len(audio_models)} FreeLLMAPI audio model(s) detected; neural edge-tts is also ready locally."
                if audio_models
                else "Local neural edge-tts is ready for TTS and two-host podcasts. For FreeLLMAPI audio generation, enable an Audio provider key under Models → Image/Video/Audio."
            ),
        },
        "podcast": {"available": True, "engine": "edge-tts", "note": "Two-host neural podcast synthesis ready."},
        "chart": {"available": True, "note": "CSV/JSON to Recharts spec generation ready."},
    }


def _save_media_bytes(ext: str, content: bytes) -> Path:
    settings = get_settings()
    settings.ensure_dirs()
    out = settings.media_dir / f"{uuid.uuid4().hex}{ext}"
    out.write_bytes(content)
    return out


async def _record_media(
    db: AsyncSession,
    user_id: str,
    media_type: str,
    prompt: str,
    model_id: str,
    status: str,
    file_path: str = "",
    mime_type: str = "",
    metadata_json: dict[str, Any] | None = None,
) -> MediaItem:
    item = MediaItem(
        user_id=user_id,
        media_type=media_type,
        prompt=prompt,
        model_id=model_id,
        file_path=file_path,
        mime_type=mime_type,
        status=status,
        metadata_json=metadata_json or {},
    )
    db.add(item)
    await db.commit()
    await db.refresh(item)
    return item


async def _download_url_bytes(client: httpx.AsyncClient, url: str) -> tuple[bytes, str]:
    r = await client.get(url, follow_redirects=True, timeout=60.0)
    r.raise_for_status()
    return r.content, r.headers.get("content-type", "")


async def generate_image(
    db: AsyncSession,
    user_id: str,
    prompt: str,
    model: str | None = None,
    size: str = "1024x1024",
    style: str | None = None,
) -> dict[str, Any]:
    settings = get_settings()
    base_url = settings.freellmapi_base_url.rstrip("/")
    chosen_model = model or "auto"
    payload: dict[str, Any] = {"model": chosen_model, "prompt": prompt, "size": size}
    if style:
        payload["style"] = style

    try:
        async with httpx.AsyncClient(timeout=60.0) as client:
            resp = await client.post(
                f"{base_url}/images/generations",
                headers={**_freellm_headers(), "Content-Type": "application/json"},
                json=payload,
            )
            if resp.status_code in {401, 403, 404, 501}:
                msg = _unavailable_message("Image", resp.status_code, resp.text)
                item = await _record_media(
                    db, user_id, "image", prompt, chosen_model, "unavailable", metadata_json={"message": msg, "http_status": resp.status_code}
                )
                return {**serialize_media_item(item), "message": msg}
            if resp.status_code >= 400:
                text_low = resp.text.lower()
                is_key_missing = any(k in text_low for k in ("no_key", "api key", "not configured", "no provider", "unauthorized", "model not found"))
                status = "unavailable" if is_key_missing else "failed"
                msg = _unavailable_message("Image", resp.status_code, resp.text) if is_key_missing else f"Image generation failed (HTTP {resp.status_code}): {resp.text[:300]}"
                item = await _record_media(
                    db, user_id, "image", prompt, chosen_model, status, metadata_json={"message": msg, "http_status": resp.status_code}
                )
                return {**serialize_media_item(item), "message": msg}

            data = resp.json()
            entries = data.get("data") or []
            if not entries:
                msg = "Image endpoint returned no image payload."
                item = await _record_media(db, user_id, "image", prompt, chosen_model, "failed", metadata_json={"message": msg})
                return {**serialize_media_item(item), "message": msg}

            first = entries[0]
            mime = "image/png"
            ext = ".png"
            if first.get("b64_json"):
                raw = base64.b64decode(first["b64_json"])
            elif first.get("url"):
                raw, ct = await _download_url_bytes(client, first["url"])
                if "jpeg" in ct or "jpg" in ct:
                    mime, ext = "image/jpeg", ".jpg"
                elif "webp" in ct:
                    mime, ext = "image/webp", ".webp"
            else:
                msg = "Image response missing b64_json and url fields."
                item = await _record_media(db, user_id, "image", prompt, chosen_model, "failed", metadata_json={"message": msg})
                return {**serialize_media_item(item), "message": msg}

            saved = _save_media_bytes(ext, raw)
            item = await _record_media(
                db,
                user_id,
                "image",
                prompt,
                chosen_model,
                "completed",
                file_path=str(saved),
                mime_type=mime,
                metadata_json={"size": size, "style": style, "revised_prompt": first.get("revised_prompt", "")},
            )
            return serialize_media_item(item)
    except Exception as exc:
        msg = _unavailable_message("Image", None, str(exc))
        item = await _record_media(db, user_id, "image", prompt, chosen_model, "unavailable", metadata_json={"message": msg})
        return {**serialize_media_item(item), "message": msg}


def _normalize_mask_for_image(image_bytes: bytes, mask_bytes: bytes) -> bytes:
    """Convert mask to RGBA PNG matching base image dimensions via Pillow."""
    from PIL import Image

    with Image.open(io.BytesIO(image_bytes)) as base_img:
        base_size = base_img.size
    with Image.open(io.BytesIO(mask_bytes)) as mask_img:
        rgba = mask_img.convert("RGBA")
        if rgba.size != base_size:
            rgba = rgba.resize(base_size)
        buf = io.BytesIO()
        rgba.save(buf, format="PNG")
        return buf.getvalue()


async def edit_image(
    db: AsyncSession,
    user_id: str,
    image_bytes: bytes,
    prompt: str,
    mask_bytes: bytes | None = None,
    model: str | None = None,
    filename: str = "image.png",
) -> dict[str, Any]:
    settings = get_settings()
    base_url = settings.freellmapi_base_url.rstrip("/")
    chosen_model = model or "auto"

    try:
        from PIL import Image

        with Image.open(io.BytesIO(image_bytes)) as img:
            rgba_buf = io.BytesIO()
            img.convert("RGBA").save(rgba_buf, format="PNG")
            img_png = rgba_buf.getvalue()
    except Exception:
        img_png = image_bytes

    norm_mask: bytes | None = None
    if mask_bytes:
        try:
            norm_mask = _normalize_mask_for_image(img_png, mask_bytes)
        except Exception:
            norm_mask = mask_bytes

    files: dict[str, Any] = {"image": (Path(filename).stem + ".png", img_png, "image/png")}
    if norm_mask:
        files["mask"] = ("mask.png", norm_mask, "image/png")
    form_data: dict[str, str] = {"prompt": prompt, "n": "1", "response_format": "b64_json"}
    if model:
        form_data["model"] = model

    try:
        async with httpx.AsyncClient(timeout=120.0) as client:
            resp = await client.post(
                f"{base_url}/images/edits",
                headers=_freellm_headers(),
                files=files,
                data=form_data,
            )
            if resp.status_code in {401, 403, 404, 501}:
                msg = _unavailable_message("Image", resp.status_code, resp.text)
                item = await _record_media(
                    db, user_id, "image", prompt, chosen_model, "unavailable", metadata_json={"edit": True, "message": msg}
                )
                return {**serialize_media_item(item), "message": msg}
            if resp.status_code >= 400:
                text_low = resp.text.lower()
                is_key_missing = any(k in text_low for k in ("no_key", "api key", "not configured", "no provider", "model not found"))
                status = "unavailable" if is_key_missing else "failed"
                msg = _unavailable_message("Image", resp.status_code, resp.text) if is_key_missing else f"Image edit failed (HTTP {resp.status_code}): {resp.text[:300]}"
                item = await _record_media(
                    db, user_id, "image", prompt, chosen_model, status, metadata_json={"edit": True, "message": msg}
                )
                return {**serialize_media_item(item), "message": msg}

            entries = (resp.json().get("data") or [])
            if not entries:
                msg = "Image edit endpoint returned no image payload."
                item = await _record_media(db, user_id, "image", prompt, chosen_model, "failed", metadata_json={"edit": True, "message": msg})
                return {**serialize_media_item(item), "message": msg}
            first = entries[0]
            if first.get("b64_json"):
                raw = base64.b64decode(first["b64_json"])
            elif first.get("url"):
                raw, _ = await _download_url_bytes(client, first["url"])
            else:
                msg = "Image edit response missing image data."
                item = await _record_media(db, user_id, "image", prompt, chosen_model, "failed", metadata_json={"edit": True, "message": msg})
                return {**serialize_media_item(item), "message": msg}

            saved = _save_media_bytes(".png", raw)
            item = await _record_media(
                db, user_id, "image", prompt, chosen_model, "completed", file_path=str(saved), mime_type="image/png", metadata_json={"edit": True}
            )
            return serialize_media_item(item)
    except Exception as exc:
        msg = _unavailable_message("Image", None, str(exc))
        item = await _record_media(db, user_id, "image", prompt, chosen_model, "unavailable", metadata_json={"edit": True, "message": msg})
        return {**serialize_media_item(item), "message": msg}


async def generate_video(
    db: AsyncSession,
    user_id: str,
    prompt: str,
    model: str | None = None,
    image_base64: str | None = None,
    duration: int | None = None,
) -> dict[str, Any]:
    settings = get_settings()
    base_url = settings.freellmapi_base_url.rstrip("/")
    chosen_model = model or "auto"
    payload: dict[str, Any] = {"prompt": prompt}
    if model:
        payload["model"] = model
    if image_base64:
        payload["image"] = image_base64
    if duration:
        payload["duration"] = duration

    try:
        async with httpx.AsyncClient(timeout=180.0) as client:
            resp = await client.post(
                f"{base_url}/videos/generations",
                headers={**_freellm_headers(), "Content-Type": "application/json"},
                json=payload,
            )
            if resp.status_code in {401, 403, 404, 501}:
                msg = _unavailable_message("Video", resp.status_code, resp.text)
                item = await _record_media(
                    db, user_id, "video", prompt, chosen_model, "unavailable", metadata_json={"message": msg, "http_status": resp.status_code}
                )
                return {**serialize_media_item(item), "message": msg}
            if resp.status_code >= 400:
                text_low = resp.text.lower()
                is_key_missing = any(k in text_low for k in ("no_key", "api key", "not configured", "no provider", "model not found"))
                status = "unavailable" if is_key_missing else "failed"
                msg = _unavailable_message("Video", resp.status_code, resp.text) if is_key_missing else f"Video generation failed (HTTP {resp.status_code}): {resp.text[:300]}"
                item = await _record_media(db, user_id, "video", prompt, chosen_model, status, metadata_json={"message": msg})
                return {**serialize_media_item(item), "message": msg}

            ctype = resp.headers.get("content-type", "")
            if ctype.startswith("video/"):
                saved = _save_media_bytes(".mp4", resp.content)
                item = await _record_media(db, user_id, "video", prompt, chosen_model, "completed", str(saved), ctype)
                return serialize_media_item(item)

            data = resp.json()
            entries = data.get("data") or []
            video_url = data.get("url") or (entries[0].get("url") if entries else None)
            video_b64 = data.get("b64_json") or (entries[0].get("b64_json") if entries else None)
            if video_b64:
                saved = _save_media_bytes(".mp4", base64.b64decode(video_b64))
                item = await _record_media(db, user_id, "video", prompt, chosen_model, "completed", str(saved), "video/mp4")
                return serialize_media_item(item)
            if video_url:
                raw, ct = await _download_url_bytes(client, video_url)
                saved = _save_media_bytes(".mp4", raw)
                item = await _record_media(db, user_id, "video", prompt, chosen_model, "completed", str(saved), ct or "video/mp4")
                return serialize_media_item(item)

            msg = "Video generation endpoint did not return downloadable video bytes."
            item = await _record_media(db, user_id, "video", prompt, chosen_model, "failed", metadata_json={"message": msg, "upstream": data})
            return {**serialize_media_item(item), "message": msg}
    except Exception as exc:
        msg = _unavailable_message("Video", None, str(exc))
        item = await _record_media(db, user_id, "video", prompt, chosen_model, "unavailable", metadata_json={"message": msg})
        return {**serialize_media_item(item), "message": msg}


async def generate_audio(
    db: AsyncSession,
    user_id: str,
    prompt: str,
    model: str | None = None,
    duration: int | None = None,
    voice: str = "alloy",
) -> dict[str, Any]:
    settings = get_settings()
    base_url = settings.freellmapi_base_url.rstrip("/")
    chosen_model = model or "auto"
    payload: dict[str, Any] = {"model": chosen_model, "input": prompt, "voice": voice, "response_format": "wav"}
    if duration:
        payload["duration"] = duration

    try:
        async with httpx.AsyncClient(timeout=60.0) as client:
            resp = await client.post(
                f"{base_url}/audio/speech",
                headers={**_freellm_headers(), "Content-Type": "application/json"},
                json=payload,
            )
            if resp.status_code == 400 and "mp3" in resp.text.lower():
                payload["response_format"] = "mp3"
                resp = await client.post(
                    f"{base_url}/audio/speech",
                    headers={**_freellm_headers(), "Content-Type": "application/json"},
                    json=payload,
                )
            if resp.status_code in {401, 403, 404, 501}:
                msg = _unavailable_message("Audio", resp.status_code, resp.text)
                item = await _record_media(
                    db, user_id, "audio", prompt, chosen_model, "unavailable", metadata_json={"message": msg, "http_status": resp.status_code}
                )
                return {**serialize_media_item(item), "message": msg}
            if resp.status_code >= 400:
                text_low = resp.text.lower()
                is_key_missing = any(k in text_low for k in ("no_key", "api key", "not configured", "no provider", "model not found"))
                status = "unavailable" if is_key_missing else "failed"
                msg = _unavailable_message("Audio", resp.status_code, resp.text) if is_key_missing else f"Audio generation failed (HTTP {resp.status_code}): {resp.text[:300]}"
                item = await _record_media(db, user_id, "audio", prompt, chosen_model, status, metadata_json={"message": msg})
                return {**serialize_media_item(item), "message": msg}

            ctype = resp.headers.get("content-type", "audio/mpeg")
            ext = ".wav" if "wav" in ctype else ".mp3"
            saved = _save_media_bytes(ext, resp.content)
            item = await _record_media(db, user_id, "audio", prompt, chosen_model, "completed", str(saved), ctype)
            return serialize_media_item(item)
    except Exception as exc:
        msg = _unavailable_message("Audio", None, str(exc))
        item = await _record_media(db, user_id, "audio", prompt, chosen_model, "unavailable", metadata_json={"message": msg})
        return {**serialize_media_item(item), "message": msg}


def _coerce_value(val: Any) -> Any:
    if isinstance(val, (int, float, bool)) or val is None:
        return val
    s = str(val).strip()
    if s == "":
        return None
    cleaned = s.replace(",", "").replace("$", "").replace("%", "")
    try:
        return int(cleaned) if "." not in cleaned else float(cleaned)
    except ValueError:
        return s


def _parse_tabular_data(raw: str) -> list[dict[str, Any]]:
    stripped = (raw or "").strip()
    if not stripped:
        raise ValueError("Provide CSV or JSON data rows.")

    if stripped.startswith(("[", "{")):
        parsed = json.loads(stripped)
        if isinstance(parsed, list):
            rows = [r for r in parsed if isinstance(r, dict)]
        elif isinstance(parsed, dict):
            list_val = next((v for v in parsed.values() if isinstance(v, list) and v and isinstance(v[0], dict)), None)
            rows = list_val if list_val is not None else [parsed]
        else:
            raise ValueError("JSON data must be an array of objects.")
        return [{str(k): _coerce_value(v) for k, v in row.items()} for row in rows[:500]]

    reader = csv.DictReader(io.StringIO(stripped))
    rows = []
    for row in reader:
        if not row:
            continue
        rows.append({str(k).strip(): _coerce_value(v) for k, v in row.items() if k is not None})
        if len(rows) >= 500:
            break
    if not rows:
        raise ValueError("No valid data rows could be parsed from CSV input.")
    return rows


DEFAULT_PALETTE = ["#6366f1", "#10b981", "#f59e0b", "#ef4444", "#06b6d4", "#8b5cf6"]


async def generate_chart_spec(
    db: AsyncSession,
    data_csv_or_json: str,
    goal: str = "",
    model_id: str | None = None,
) -> dict[str, Any]:
    rows = _parse_tabular_data(data_csv_or_json)
    columns = list(rows[0].keys())
    numeric_cols = [c for c in columns if any(isinstance(r.get(c), (int, float)) for r in rows)]
    non_numeric_cols = [c for c in columns if c not in numeric_cols]

    default_x = non_numeric_cols[0] if non_numeric_cols else columns[0]
    default_series = [
        {"key": col, "name": col, "color": DEFAULT_PALETTE[i % len(DEFAULT_PALETTE)]}
        for i, col in enumerate((numeric_cols or [c for c in columns if c != default_x])[:4])
    ]

    settings = get_settings()
    chosen_model = model_id or settings.default_chat_model

    prompt = (
        f"Data columns: {json.dumps(columns)}\n"
        f"Sample rows (first 8 of {len(rows)}): {json.dumps(rows[:8], default=str)}\n"
        f"User goal: {goal or 'Visualize this dataset clearly.'}\n\n"
        "Return ONLY valid JSON with keys:\n"
        '{"type": "bar"|"line"|"area"|"pie"|"scatter", "title": "...", "xKey": "<exact column name>", '
        '"series": [{"key": "<exact numeric column name>", "name": "<display label>", "color": "#hex"}]}'
    )
    sys_prompt = "You are a data visualization architect producing validated Recharts JSON specs. Use ONLY exact column names from the input data."

    spec: dict[str, Any] = {
        "type": "bar",
        "title": goal or "Data Visualization",
        "xKey": default_x,
        "series": default_series,
    }
    try:
        raw_reply = await complete_text(db, chosen_model, prompt, system=sys_prompt, temperature=0.2)
        fence = re.search(r"```(?:json)?\s*(\{.*?\})\s*```", raw_reply, re.DOTALL)
        text = fence.group(1) if fence else raw_reply[raw_reply.find("{") : raw_reply.rfind("}") + 1]
        parsed = json.loads(text)
        if isinstance(parsed, dict):
            ctype = str(parsed.get("type", "bar")).lower()
            if ctype in {"bar", "line", "area", "pie", "scatter"}:
                spec["type"] = ctype
            if parsed.get("title"):
                spec["title"] = str(parsed["title"])[:160]
            if parsed.get("xKey") in columns:
                spec["xKey"] = parsed["xKey"]
            raw_series = parsed.get("series")
            if isinstance(raw_series, list):
                valid_series = []
                for idx, s in enumerate(raw_series):
                    if isinstance(s, dict) and s.get("key") in columns:
                        valid_series.append(
                            {
                                "key": s["key"],
                                "name": str(s.get("name") or s["key"]),
                                "color": str(s.get("color") or DEFAULT_PALETTE[idx % len(DEFAULT_PALETTE)]),
                            }
                        )
                if valid_series:
                    spec["series"] = valid_series
    except Exception as exc:
        logger.debug("Chart LLM spec fallback used: %s", exc)

    spec["data"] = rows
    spec["columns"] = columns
    return spec
