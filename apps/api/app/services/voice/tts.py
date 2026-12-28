from __future__ import annotations

import logging
import time
from typing import Any

import httpx

from app.core.config import get_settings

logger = logging.getLogger(__name__)

_VOICES_CACHE: tuple[float, list[dict[str, Any]]] | None = None
_CACHE_TTL_SEC = 600.0

FALLBACK_VOICES: list[dict[str, Any]] = [
    {"ShortName": "en-IN-NeerjaExpressiveNeural", "FriendlyName": "Microsoft Neerja Expressive (Natural) - English (India)", "Locale": "en-IN", "Gender": "Female"},
    {"ShortName": "en-IN-NeerjaNeural", "FriendlyName": "Microsoft Neerja Online (Natural) - English (India)", "Locale": "en-IN", "Gender": "Female"},
    {"ShortName": "en-IN-PrabhatNeural", "FriendlyName": "Microsoft Prabhat Online (Natural) - English (India)", "Locale": "en-IN", "Gender": "Male"},
    {"ShortName": "hi-IN-SwaraNeural", "FriendlyName": "Microsoft Swara Online (Natural) - Hindi (India)", "Locale": "hi-IN", "Gender": "Female"},
    {"ShortName": "hi-IN-MadhurNeural", "FriendlyName": "Microsoft Madhur Online (Natural) - Hindi (India)", "Locale": "hi-IN", "Gender": "Male"},
    {"ShortName": "en-US-AriaNeural", "FriendlyName": "Microsoft Aria Online (Natural) - English (United States)", "Locale": "en-US", "Gender": "Female"},
    {"ShortName": "en-US-GuyNeural", "FriendlyName": "Microsoft Guy Online (Natural) - English (United States)", "Locale": "en-US", "Gender": "Male"},
    {"ShortName": "en-US-JennyNeural", "FriendlyName": "Microsoft Jenny Online (Natural) - English (United States)", "Locale": "en-US", "Gender": "Female"},
    {"ShortName": "en-GB-SoniaNeural", "FriendlyName": "Microsoft Sonia Online (Natural) - English (United Kingdom)", "Locale": "en-GB", "Gender": "Female"},
    {"ShortName": "en-GB-RyanNeural", "FriendlyName": "Microsoft Ryan Online (Natural) - English (United Kingdom)", "Locale": "en-GB", "Gender": "Male"},
]


async def list_voices(locale_prefix: str | None = None) -> list[dict[str, Any]]:
    global _VOICES_CACHE
    now = time.monotonic()
    voices: list[dict[str, Any]]
    if _VOICES_CACHE and (now - _VOICES_CACHE[0]) < _CACHE_TTL_SEC:
        voices = _VOICES_CACHE[1]
    else:
        try:
            import edge_tts

            raw = await edge_tts.list_voices()
            voices = [
                {
                    "id": v.get("ShortName", ""),
                    "name": v.get("FriendlyName", v.get("ShortName", "")),
                    "locale": v.get("Locale", ""),
                    "gender": v.get("Gender", ""),
                    "engine": "edge-tts",
                }
                for v in raw
                if v.get("ShortName")
            ]
            _VOICES_CACHE = (now, voices)
        except Exception as exc:
            logger.warning("edge-tts list_voices failed (%s); returning curated neural voices.", exc)
            voices = [
                {
                    "id": v["ShortName"],
                    "name": v["FriendlyName"],
                    "locale": v["Locale"],
                    "gender": v["Gender"],
                    "engine": "edge-tts",
                }
                for v in FALLBACK_VOICES
            ]

    if locale_prefix:
        lp = locale_prefix.lower()
        return [v for v in voices if str(v.get("locale", "")).lower().startswith(lp)]

    def _voice_rank(v: dict[str, Any]) -> tuple[int, str]:
        vid = str(v.get("id", ""))
        if vid == "en-IN-NeerjaExpressiveNeural":
            return (0, vid)
        if vid.startswith("en-IN-"):
            return (1, vid)
        if vid.startswith("hi-IN-"):
            return (2, vid)
        if "-IN-" in vid:
            return (3, vid)
        if vid.startswith("en-US-") or vid.startswith("en-GB-"):
            return (4, vid)
        return (5, vid)

    return sorted(voices, key=_voice_rank)


async def synthesize_edge_tts_bytes(
    text: str,
    voice: str | None = None,
    rate: str = "+0%",
    pitch: str = "+0Hz",
) -> bytes:
    import edge_tts

    settings = get_settings()
    selected_voice = voice or settings.default_tts_voice
    clean_text = (text or "").strip()
    if not clean_text:
        return b""

    communicate = edge_tts.Communicate(clean_text, selected_voice, rate=rate, pitch=pitch)
    chunks: list[bytes] = []
    async for chunk in communicate.stream():
        if chunk.get("type") == "audio":
            data = chunk.get("data")
            if data:
                chunks.append(data)
    return b"".join(chunks)


async def synthesize_freellmapi_tts_bytes(text: str, voice: str = "alloy", model: str = "tts-1") -> bytes:
    settings = get_settings()
    base_url = settings.freellmapi_base_url.rstrip("/")
    headers = {"Content-Type": "application/json"}
    if settings.freellmapi_api_key:
        headers["Authorization"] = f"Bearer {settings.freellmapi_api_key}"

    async with httpx.AsyncClient(timeout=90.0) as client:
        resp = await client.post(
            f"{base_url}/audio/speech",
            headers=headers,
            json={"model": model, "input": text, "voice": voice, "response_format": "mp3"},
        )
    if resp.status_code != 200:
        raise RuntimeError(
            f"FreeLLMAPI TTS returned HTTP {resp.status_code}: {resp.text[:220]}. "
            "Enable an Audio/TTS provider key in FreeLLMAPI or use engine='edge-tts'."
        )
    return resp.content


async def synthesize_speech(
    text: str,
    voice: str | None = None,
    engine: str | None = None,
) -> tuple[bytes, str]:
    settings = get_settings()
    chosen_engine = (engine or settings.default_tts_engine or "edge-tts").lower().strip()
    if chosen_engine == "freellmapi":
        audio = await synthesize_freellmapi_tts_bytes(text, voice=voice or "alloy")
        return audio, "audio/mpeg"
    audio = await synthesize_edge_tts_bytes(text, voice=voice or settings.default_tts_voice)
    return audio, "audio/mpeg"
