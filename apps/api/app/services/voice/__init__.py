from app.services.voice.duplex import handle_duplex_voice
from app.services.voice.podcast import generate_podcast
from app.services.voice.tts import list_voices, synthesize_edge_tts_bytes, synthesize_speech

__all__ = [
    "list_voices",
    "synthesize_edge_tts_bytes",
    "synthesize_speech",
    "generate_podcast",
    "handle_duplex_voice",
]
