from __future__ import annotations

from functools import lru_cache
from pathlib import Path
from typing import List

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict

API_ROOT = Path(__file__).resolve().parents[2]


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=str(API_ROOT / ".env"),
        env_file_encoding="utf-8",
        extra="ignore",
    )

    app_name: str = "OmniStudio AI"
    app_env: str = "development"
    debug: bool = True
    host: str = "127.0.0.1"
    port: int = 8000
    frontend_origin: str = "http://localhost:5173"
    extra_cors_origins: str = "http://127.0.0.1:5173,http://localhost:4173,http://127.0.0.1:4173,app://."
    public_base_url: str = "http://localhost:5173"

    # Auth & Encryption
    jwt_secret: str = "dev-insecure-change-me-in-production-0123456789abcdef"
    fernet_key: str = ""
    access_token_expire_minutes: int = 120
    refresh_token_expire_days: int = 14
    allow_open_registration: bool = True

    # Database & Cache
    database_url: str = f"sqlite+aiosqlite:///{(API_ROOT / 'data' / 'omnistudio.db').as_posix()}"
    redis_url: str = "redis://127.0.0.1:6379/0"

    # Model Gateways
    freellmapi_base_url: str = "http://127.0.0.1:31415/v1"
    freellmapi_api_key: str = ""
    agy_byom_base_url: str = "http://127.0.0.1:24180"
    agy_byom_enabled: bool = True

    # Default Models
    default_chat_model: str = "auto"
    default_fast_model: str = "auto:fast"
    default_vision_model: str = "qwen2.5-vl-72b"
    default_reasoning_model: str = "auto/reasoning:free"
    default_embedding_model: str = "auto"

    # Files & Storage
    data_dir: Path = Field(default_factory=lambda: API_ROOT / "data")
    upload_dir: Path = Field(default_factory=lambda: API_ROOT / "data" / "uploads")
    export_dir: Path = Field(default_factory=lambda: API_ROOT / "data" / "exports")
    media_dir: Path = Field(default_factory=lambda: API_ROOT / "data" / "media")
    max_upload_mb: int = 100

    # Sandbox & Local Agent
    sandbox_use_docker: bool = True
    sandbox_timeout_sec: int = 30
    host_workspace_root: str = ""

    # Voice & Media
    default_tts_engine: str = "edge-tts"
    default_tts_voice: str = "en-IN-NeerjaExpressiveNeural"
    podcast_host_a_voice: str = "en-IN-NeerjaExpressiveNeural"
    podcast_host_b_voice: str = "en-IN-PrabhatNeural"
    enable_local_whisper: bool = False

    # Web Search
    search_engine: str = "duckduckgo"
    searxng_url: str = ""
    tavily_api_key: str = ""
    brave_search_api_key: str = ""

    # Browser Agent
    playwright_headless: bool = True

    # Optional OAuth Connectors
    google_client_id: str = ""
    google_client_secret: str = ""
    github_client_id: str = ""
    github_client_secret: str = ""
    microsoft_client_id: str = ""
    microsoft_client_secret: str = ""
    slack_client_id: str = ""
    slack_client_secret: str = ""
    notion_client_id: str = ""
    notion_client_secret: str = ""
    jira_client_id: str = ""
    jira_client_secret: str = ""
    figma_client_id: str = ""
    figma_client_secret: str = ""
    linear_client_id: str = ""
    linear_client_secret: str = ""

    @property
    def cors_origins(self) -> List[str]:
        items = [self.frontend_origin] + [o.strip() for o in self.extra_cors_origins.split(",") if o.strip()]
        seen: list[str] = []
        for item in items:
            if item not in seen:
                seen.append(item)
        return seen

    def ensure_dirs(self) -> None:
        for d in (self.data_dir, self.upload_dir, self.export_dir, self.media_dir):
            Path(d).mkdir(parents=True, exist_ok=True)


@lru_cache
def get_settings() -> Settings:
    s = Settings()
    s.ensure_dirs()
    return s
