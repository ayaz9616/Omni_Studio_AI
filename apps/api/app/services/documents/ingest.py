from __future__ import annotations

import asyncio
import base64
import csv
import importlib.util
import io
import json
import logging
import mimetypes
import re
import zipfile
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlparse

import httpx

from app.core.config import get_settings

logger = logging.getLogger(__name__)

CODE_EXTENSIONS = {
    ".py": "python",
    ".js": "javascript",
    ".jsx": "jsx",
    ".ts": "typescript",
    ".tsx": "tsx",
    ".java": "java",
    ".go": "go",
    ".rs": "rust",
    ".cpp": "cpp",
    ".c": "c",
    ".h": "c",
    ".cs": "csharp",
    ".rb": "ruby",
    ".php": "php",
    ".sql": "sql",
    ".sh": "bash",
    ".ps1": "powershell",
    ".html": "html",
    ".css": "css",
    ".scss": "scss",
    ".yaml": "yaml",
    ".yml": "yaml",
    ".toml": "toml",
    ".ini": "ini",
    ".xml": "xml",
    ".json": "json",
    ".md": "markdown",
    ".txt": "text",
    ".log": "text",
    ".env": "text",
}

IMAGE_EXTENSIONS = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".tiff"}
AUDIO_EXTENSIONS = {".mp3", ".wav", ".m4a", ".ogg", ".flac", ".aac", ".webm", ".opus"}
VIDEO_EXTENSIONS = {".mp4", ".mov", ".avi", ".mkv", ".wmv", ".m4v"}


def _detect_file_kind(filename: str, mime_type: str) -> str:
    ext = Path(filename).suffix.lower()
    if ext == ".pdf" or mime_type == "application/pdf":
        return "pdf"
    if ext in {".docx", ".doc"} or "wordprocessingml" in mime_type:
        return "docx"
    if ext in {".xlsx", ".xlsm", ".xls"} or "spreadsheetml" in mime_type:
        return "xlsx"
    if ext in {".csv", ".tsv"} or mime_type in {"text/csv", "text/tab-separated-values"}:
        return "csv"
    if ext in {".pptx", ".ppt"} or "presentationml" in mime_type:
        return "pptx"
    if ext == ".zip" or mime_type in {"application/zip", "application/x-zip-compressed"}:
        return "archive"
    if ext in IMAGE_EXTENSIONS or mime_type.startswith("image/"):
        return "image"
    if ext in AUDIO_EXTENSIONS or mime_type.startswith("audio/"):
        return "audio"
    if ext in VIDEO_EXTENSIONS or mime_type.startswith("video/"):
        return "video"
    if ext in {".md", ".txt", ".log"} or mime_type == "text/plain":
        return "text"
    if ext in CODE_EXTENSIONS or mime_type.startswith("text/") or mime_type == "application/json":
        return "code"
    return "document"


def _extract_pdf(path: Path) -> dict[str, Any]:
    from pypdf import PdfReader

    reader = PdfReader(str(path))
    pages: list[dict[str, Any]] = []
    full_parts: list[str] = []
    for idx, page in enumerate(reader.pages, start=1):
        try:
            text = (page.extract_text() or "").strip()
        except Exception as exc:
            logger.warning("PDF page %d extract error on %s: %s", idx, path.name, exc)
            text = ""
        pages.append({"page_number": idx, "text": text})
        if text:
            full_parts.append(f"[Page {idx}]\n{text}")

    meta = {}
    if reader.metadata:
        for k in ("/Title", "/Author", "/Subject", "/Creator"):
            val = reader.metadata.get(k)
            if val:
                meta[k.lstrip("/").lower()] = str(val)

    return {
        "extracted_text": "\n\n".join(full_parts),
        "page_count": len(reader.pages),
        "pages": pages,
        "preview_data": {
            "kind": "pdf",
            "page_count": len(reader.pages),
            "pages_preview": [{"page_number": p["page_number"], "snippet": p["text"][:400]} for p in pages[:50]],
        },
        "file_kind": "pdf",
        "metadata": meta,
    }


def _extract_docx(path: Path) -> dict[str, Any]:
    from docx import Document

    doc = Document(str(path))
    paragraphs: list[dict[str, str]] = []
    text_parts: list[str] = []
    for p in doc.paragraphs:
        txt = p.text.strip()
        if not txt:
            continue
        style = p.style.name if p.style else "Normal"
        paragraphs.append({"style": style, "text": txt})
        text_parts.append(txt)

    tables_preview: list[dict[str, Any]] = []
    for t_idx, table in enumerate(doc.tables, start=1):
        rows: list[list[str]] = []
        for row in table.rows[:100]:
            cells = [cell.text.strip().replace("\n", " ") for cell in row.cells]
            rows.append(cells)
            text_parts.append(" | ".join(cells))
        tables_preview.append({"index": t_idx, "rows": rows})

    full_text = "\n\n".join(text_parts)
    # Chunk roughly by ~3000 chars into logical pages for citations
    pages: list[dict[str, Any]] = []
    if full_text:
        for i in range(0, len(full_text), 3000):
            pages.append({"page_number": (i // 3000) + 1, "text": full_text[i : i + 3000]})
    else:
        pages.append({"page_number": 1, "text": ""})

    return {
        "extracted_text": full_text,
        "page_count": len(pages),
        "pages": pages,
        "preview_data": {
            "kind": "docx",
            "paragraph_count": len(paragraphs),
            "paragraphs": paragraphs[:400],
            "tables": tables_preview[:20],
        },
        "file_kind": "docx",
        "metadata": {"paragraph_count": len(paragraphs), "table_count": len(doc.tables)},
    }


def _extract_xlsx(path: Path) -> dict[str, Any]:
    from openpyxl import load_workbook

    wb = load_workbook(str(path), read_only=True, data_only=True)
    sheets_preview: list[dict[str, Any]] = []
    pages: list[dict[str, Any]] = []
    all_parts: list[str] = []

    try:
        for s_idx, sheet_name in enumerate(wb.sheetnames, start=1):
            ws = wb[sheet_name]
            rows_data: list[list[str]] = []
            headers: list[str] = []
            sheet_lines: list[str] = [f"Sheet: {sheet_name}"]
            for r_idx, row in enumerate(ws.iter_rows(values_only=True)):
                if r_idx >= 500:
                    break
                vals = ["" if v is None else str(v) for v in row]
                if not any(vals):
                    continue
                if not headers:
                    headers = vals
                if len(rows_data) < 200:
                    rows_data.append(vals)
                sheet_lines.append(" | ".join(vals))

            sheet_text = "\n".join(sheet_lines)
            pages.append({"page_number": s_idx, "text": sheet_text})
            all_parts.append(sheet_text)
            sheets_preview.append(
                {
                    "name": sheet_name,
                    "headers": headers,
                    "rows": rows_data,
                    "row_count": len(rows_data),
                }
            )
    finally:
        wb.close()

    return {
        "extracted_text": "\n\n".join(all_parts),
        "page_count": len(sheets_preview) or 1,
        "pages": pages or [{"page_number": 1, "text": ""}],
        "preview_data": {"kind": "xlsx", "sheets": sheets_preview},
        "file_kind": "xlsx",
        "metadata": {"sheet_names": [s["name"] for s in sheets_preview], "sheet_count": len(sheets_preview)},
    }


def _extract_csv(path: Path) -> dict[str, Any]:
    raw = path.read_text(encoding="utf-8", errors="replace")
    delim = "\t" if path.suffix.lower() == ".tsv" else ","
    reader = csv.reader(io.StringIO(raw), delimiter=delim)
    rows: list[list[str]] = []
    headers: list[str] = []
    lines: list[str] = []
    for idx, row in enumerate(reader):
        if idx >= 1000:
            break
        if idx == 0:
            headers = row
        if idx < 250:
            rows.append(row)
        lines.append(" | ".join(row))
    full_text = "\n".join(lines)
    return {
        "extracted_text": full_text,
        "page_count": 1,
        "pages": [{"page_number": 1, "text": full_text}],
        "preview_data": {
            "kind": "csv",
            "headers": headers,
            "rows": rows,
            "row_count": len(rows),
        },
        "file_kind": "csv",
        "metadata": {"columns": headers, "preview_rows": len(rows)},
    }


def _extract_pptx(path: Path) -> dict[str, Any]:
    from pptx import Presentation

    prs = Presentation(str(path))
    slides_preview: list[dict[str, Any]] = []
    pages: list[dict[str, Any]] = []
    all_parts: list[str] = []

    for idx, slide in enumerate(prs.slides, start=1):
        title = ""
        texts: list[str] = []
        if slide.shapes.title and slide.shapes.title.text:
            title = slide.shapes.title.text.strip()
        for shape in slide.shapes:
            if shape.has_text_frame:
                for p in shape.text_frame.paragraphs:
                    t = p.text.strip()
                    if t and t != title:
                        texts.append(t)
            if shape.has_table:
                for row in shape.table.rows:
                    cells = [c.text.strip().replace("\n", " ") for c in row.cells]
                    texts.append(" | ".join(cells))
        notes = ""
        try:
            if slide.has_notes_slide and slide.notes_slide.notes_text_frame:
                notes = slide.notes_slide.notes_text_frame.text.strip()
        except Exception:
            notes = ""

        slide_lines = [f"[Slide {idx}] {title}".strip()]
        slide_lines.extend(texts)
        if notes:
            slide_lines.append(f"Notes: {notes}")
        slide_text = "\n".join(slide_lines).strip()
        pages.append({"page_number": idx, "text": slide_text})
        all_parts.append(slide_text)
        slides_preview.append(
            {
                "slide_number": idx,
                "title": title or f"Slide {idx}",
                "bullets": texts[:100],
                "notes": notes,
            }
        )

    return {
        "extracted_text": "\n\n".join(all_parts),
        "page_count": len(slides_preview) or 1,
        "pages": pages or [{"page_number": 1, "text": ""}],
        "preview_data": {"kind": "pptx", "slide_count": len(slides_preview), "slides": slides_preview},
        "file_kind": "pptx",
        "metadata": {"slide_count": len(slides_preview)},
    }


def _extract_text_or_code(path: Path, filename: str, file_kind: str) -> dict[str, Any]:
    raw_bytes = path.read_bytes()
    try:
        text = raw_bytes.decode("utf-8")
    except UnicodeDecodeError:
        text = raw_bytes.decode("latin-1", errors="replace")

    ext = Path(filename).suffix.lower()
    language = CODE_EXTENSIONS.get(ext, "text")
    lines_count = text.count("\n") + 1
    return {
        "extracted_text": text[:500_000],
        "page_count": 1,
        "pages": [{"page_number": 1, "text": text[:500_000]}],
        "preview_data": {
            "kind": file_kind,
            "language": language,
            "line_count": lines_count,
            "content": text[:100_000],
            "truncated": len(text) > 100_000,
        },
        "file_kind": file_kind,
        "metadata": {"language": language, "line_count": lines_count},
    }


def _is_safe_zip_member(name: str) -> bool:
    if not name or name.startswith(("/", "\\")):
        return False
    p = Path(name)
    if p.is_absolute():
        return False
    if ".." in p.parts:
        return False
    if ":" in (p.parts[0] if p.parts else ""):
        return False
    return True


def _extract_zip(path: Path) -> dict[str, Any]:
    tree: list[dict[str, Any]] = []
    extracted_parts: list[str] = []
    total_read = 0
    max_total_read = 2 * 1024 * 1024
    max_files_read = 50
    files_read = 0

    with zipfile.ZipFile(str(path), "r") as zf:
        for info in zf.infolist():
            member_name = info.filename
            safe = _is_safe_zip_member(member_name)
            tree.append(
                {
                    "path": member_name,
                    "size_bytes": info.file_size,
                    "is_dir": info.is_dir(),
                    "safe": safe,
                }
            )
            if not safe or info.is_dir() or files_read >= max_files_read or total_read >= max_total_read:
                continue
            ext = Path(member_name).suffix.lower()
            if ext in CODE_EXTENSIONS or ext in {".csv", ".tsv"}:
                if info.file_size > 250_000:
                    continue
                try:
                    with zf.open(info, "r") as member_fh:
                        data = member_fh.read(min(200_000, max_total_read - total_read))
                    total_read += len(data)
                    files_read += 1
                    txt = data.decode("utf-8", errors="replace")
                    extracted_parts.append(f"=== {member_name} ===\n{txt}")
                except Exception as exc:
                    logger.warning("Skipping ZIP member %s: %s", member_name, exc)

    summary_lines = [f"ZIP Archive contents ({len(tree)} entries):"]
    for item in tree[:200]:
        if not item["is_dir"]:
            summary_lines.append(f"- {item['path']} ({item['size_bytes']} bytes)")
    full_text = "\n".join(summary_lines)
    if extracted_parts:
        full_text += "\n\n" + "\n\n".join(extracted_parts)

    return {
        "extracted_text": full_text,
        "page_count": 1,
        "pages": [{"page_number": 1, "text": full_text}],
        "preview_data": {
            "kind": "archive",
            "entry_count": len(tree),
            "files": tree[:500],
            "extracted_file_count": files_read,
        },
        "file_kind": "archive",
        "metadata": {"entry_count": len(tree), "extracted_file_count": files_read},
    }


def _extract_image(path: Path, mime_type: str) -> dict[str, Any]:
    from PIL import Image

    with Image.open(path) as img:
        width, height = img.size
        img_format = img.format or ""
        mode = img.mode

    size = path.stat().st_size
    data_uri = ""
    resolved_mime = mime_type if mime_type.startswith("image/") else (mimetypes.guess_type(path.name)[0] or "image/png")
    if size <= 6 * 1024 * 1024:
        b64 = base64.b64encode(path.read_bytes()).decode("ascii")
        data_uri = f"data:{resolved_mime};base64,{b64}"

    desc = f"Image file ({width}×{height}, format={img_format or resolved_mime}, mode={mode}, {size} bytes)."
    return {
        "extracted_text": desc,
        "page_count": 1,
        "pages": [{"page_number": 1, "text": desc}],
        "preview_data": {
            "kind": "image",
            "width": width,
            "height": height,
            "format": img_format,
            "mode": mode,
            "mime_type": resolved_mime,
            "data_uri": data_uri,
        },
        "file_kind": "image",
        "metadata": {"width": width, "height": height, "format": img_format, "mode": mode, "has_data_uri": bool(data_uri)},
    }


async def _transcribe_audio_bytes(file_path: Path, mime_type: str) -> tuple[str, str]:
    """Return (transcript, engine_or_note). Uses FreeLLMAPI /audio/transcriptions or optional faster-whisper."""
    settings = get_settings()
    base_url = settings.freellmapi_base_url.rstrip("/")
    headers = {}
    if settings.freellmapi_api_key:
        headers["Authorization"] = f"Bearer {settings.freellmapi_api_key}"

    try:
        async with httpx.AsyncClient(timeout=90.0) as client:
            with file_path.open("rb") as fh:
                files = {"file": (file_path.name, fh, mime_type or "audio/mpeg")}
                data = {"model": "whisper-1"}
                resp = await client.post(f"{base_url}/audio/transcriptions", headers=headers, files=files, data=data)
            if resp.status_code == 200:
                payload = resp.json()
                text = (payload.get("text") or "").strip()
                if text:
                    return text, "freellmapi"
    except Exception as exc:
        logger.debug("FreeLLMAPI audio transcription unavailable: %s", exc)

    if settings.enable_local_whisper and importlib.util.find_spec("faster_whisper") is not None:
        def _run_whisper() -> str:
            from faster_whisper import WhisperModel  # type: ignore[import-not-found]

            model = WhisperModel("base", device="cpu", compute_type="int8")
            segments, _ = model.transcribe(str(file_path))
            return " ".join(seg.text.strip() for seg in segments if seg.text.strip())

        try:
            text = await asyncio.to_thread(_run_whisper)
            if text:
                return text, "faster-whisper"
        except Exception as exc:
            logger.warning("Local faster-whisper transcription failed: %s", exc)

    return (
        "",
        "Audio saved. Enable an Audio/Whisper provider key inside your FreeLLMAPI dashboard (Models → Audio) "
        "or install faster-whisper and set ENABLE_LOCAL_WHISPER=true for automatic transcription.",
    )


async def _extract_audio(path: Path, mime_type: str) -> dict[str, Any]:
    transcript, engine_or_note = await _transcribe_audio_bytes(path, mime_type)
    text = transcript or engine_or_note
    return {
        "extracted_text": text,
        "page_count": 1,
        "pages": [{"page_number": 1, "text": text}],
        "preview_data": {
            "kind": "audio",
            "mime_type": mime_type,
            "transcribed": bool(transcript),
            "engine": engine_or_note if transcript else "unavailable",
            "transcript": transcript,
            "note": "" if transcript else engine_or_note,
        },
        "file_kind": "audio",
        "metadata": {"transcribed": bool(transcript), "engine": engine_or_note if transcript else "none"},
    }


def _extract_video(path: Path, mime_type: str) -> dict[str, Any]:
    size = path.stat().st_size
    meta: dict[str, Any] = {"size_bytes": size, "mime_type": mime_type, "frames_extracted": False}
    frames: list[str] = []

    if importlib.util.find_spec("cv2") is not None:
        try:
            import cv2  # type: ignore[import-not-found]

            cap = cv2.VideoCapture(str(path))
            if cap.isOpened():
                fps = float(cap.get(cv2.CAP_PROP_FPS) or 0.0)
                frame_count = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
                width = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH) or 0)
                height = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT) or 0)
                duration_sec = round(frame_count / fps, 2) if fps > 0 else 0.0
                meta.update({"fps": round(fps, 2), "frame_count": frame_count, "width": width, "height": height, "duration_sec": duration_sec})
                for frac in (0.1, 0.5, 0.85):
                    target = int(frame_count * frac)
                    cap.set(cv2.CAP_PROP_POS_FRAMES, target)
                    ok, frame = cap.read()
                    if ok:
                        ok_jpg, buf = cv2.imencode(".jpg", frame)
                        if ok_jpg:
                            frames.append("data:image/jpeg;base64," + base64.b64encode(buf.tobytes()).decode("ascii"))
                meta["frames_extracted"] = bool(frames)
            cap.release()
        except Exception as exc:
            logger.warning("OpenCV video metadata extraction failed: %s", exc)

    desc = (
        f"Video file ({mime_type}, {size} bytes"
        + (f", {meta['width']}×{meta['height']}, {meta['duration_sec']}s" if meta.get("duration_sec") else "")
        + ")."
    )
    return {
        "extracted_text": desc,
        "page_count": 1,
        "pages": [{"page_number": 1, "text": desc}],
        "preview_data": {"kind": "video", **meta, "sample_frames": frames},
        "file_kind": "video",
        "metadata": meta,
    }


async def extract_file_content(file_path: str | Path, filename: str, mime_type: str = "") -> dict[str, Any]:
    path = Path(file_path)
    resolved_mime = mime_type or mimetypes.guess_type(filename)[0] or "application/octet-stream"
    file_kind = _detect_file_kind(filename, resolved_mime)

    try:
        if file_kind == "pdf":
            return await asyncio.to_thread(_extract_pdf, path)
        if file_kind == "docx":
            return await asyncio.to_thread(_extract_docx, path)
        if file_kind == "xlsx":
            return await asyncio.to_thread(_extract_xlsx, path)
        if file_kind == "csv":
            return await asyncio.to_thread(_extract_csv, path)
        if file_kind == "pptx":
            return await asyncio.to_thread(_extract_pptx, path)
        if file_kind == "archive":
            return await asyncio.to_thread(_extract_zip, path)
        if file_kind == "image":
            return await asyncio.to_thread(_extract_image, path, resolved_mime)
        if file_kind == "audio":
            return await _extract_audio(path, resolved_mime)
        if file_kind == "video":
            return await asyncio.to_thread(_extract_video, path, resolved_mime)
        return await asyncio.to_thread(_extract_text_or_code, path, filename, file_kind)
    except Exception as exc:
        logger.exception("Failed extracting content from %s (%s)", filename, file_kind)
        return {
            "extracted_text": "",
            "page_count": 1,
            "pages": [],
            "preview_data": {"kind": file_kind, "error": str(exc)},
            "file_kind": file_kind,
            "metadata": {"extraction_error": str(exc)},
        }


def extract_youtube_video_id(url: str) -> str | None:
    raw = (url or "").strip()
    if re.fullmatch(r"[A-Za-z0-9_-]{11}", raw):
        return raw
    parsed = urlparse(raw)
    host = (parsed.hostname or "").lower()
    if host in {"youtu.be", "www.youtu.be"}:
        vid = parsed.path.strip("/").split("/")[0]
        return vid if re.fullmatch(r"[A-Za-z0-9_-]{11}", vid) else None
    if "youtube.com" in host:
        qs = parse_qs(parsed.query)
        if "v" in qs and qs["v"]:
            vid = qs["v"][0]
            if re.fullmatch(r"[A-Za-z0-9_-]{11}", vid):
                return vid
        parts = [p for p in parsed.path.split("/") if p]
        for idx, part in enumerate(parts):
            if part in {"embed", "shorts", "live", "v"} and idx + 1 < len(parts):
                vid = parts[idx + 1]
                if re.fullmatch(r"[A-Za-z0-9_-]{11}", vid):
                    return vid
    return None


def _format_timestamp(seconds: float) -> str:
    total = int(seconds)
    mins, secs = divmod(total, 60)
    hrs, mins = divmod(mins, 60)
    if hrs:
        return f"{hrs:02d}:{mins:02d}:{secs:02d}"
    return f"{mins:02d}:{secs:02d}"


def _fetch_youtube_transcript_sync(video_id: str) -> tuple[list[dict[str, Any]], str]:
    from youtube_transcript_api import YouTubeTranscriptApi

    # v1.x API: instance methods fetch() / list()
    if hasattr(YouTubeTranscriptApi, "fetch") and not hasattr(YouTubeTranscriptApi, "get_transcript"):
        api = YouTubeTranscriptApi()
        language = "en"
        try:
            fetched = api.fetch(video_id, languages=("en", "en-US", "en-GB"))
            language = getattr(fetched, "language_code", "en")
            raw = fetched.to_raw_data()
            return raw, language
        except Exception:
            transcript_list = api.list(video_id)
            chosen = next(iter(transcript_list), None)
            if chosen is None:
                raise RuntimeError("No transcripts available for this YouTube video.")
            fetched = chosen.fetch()
            language = getattr(chosen, "language_code", "unknown")
            return fetched.to_raw_data(), language

    # v0.6.x compatibility fallback
    raw = YouTubeTranscriptApi.get_transcript(video_id, languages=["en", "en-US", "en-GB"])  # type: ignore[attr-defined]
    return raw, "en"


async def fetch_youtube_transcript(url: str) -> dict[str, Any]:
    video_id = extract_youtube_video_id(url)
    if not video_id:
        raise ValueError("Invalid YouTube URL or video ID.")

    raw_segments, language = await asyncio.to_thread(_fetch_youtube_transcript_sync, video_id)
    segments: list[dict[str, Any]] = []
    lines: list[str] = []
    for seg in raw_segments:
        text = str(seg.get("text", "")).replace("\n", " ").strip()
        if not text:
            continue
        start = float(seg.get("start", 0.0))
        duration = float(seg.get("duration", 0.0))
        segments.append({"start": round(start, 2), "duration": round(duration, 2), "text": text})
        lines.append(f"[{_format_timestamp(start)}] {text}")

    full_text = "\n".join(lines)
    # Chunk transcript by 3-minute windows into pages for citations
    pages: list[dict[str, Any]] = []
    bucket: list[str] = []
    bucket_idx = 1
    current_start = 0.0
    for seg in segments:
        if bucket and (seg["start"] - current_start) >= 180.0:
            pages.append({"page_number": bucket_idx, "text": "\n".join(bucket)})
            bucket = []
            bucket_idx += 1
            current_start = seg["start"]
        bucket.append(f"[{_format_timestamp(seg['start'])}] {seg['text']}")
    if bucket:
        pages.append({"page_number": bucket_idx, "text": "\n".join(bucket)})

    canonical_url = f"https://www.youtube.com/watch?v={video_id}"
    return {
        "video_id": video_id,
        "url": canonical_url,
        "language": language,
        "extracted_text": full_text,
        "page_count": len(pages) or 1,
        "pages": pages or [{"page_number": 1, "text": full_text}],
        "preview_data": {
            "kind": "youtube",
            "video_id": video_id,
            "url": canonical_url,
            "language": language,
            "segment_count": len(segments),
            "segments": segments[:800],
        },
        "file_kind": "youtube",
        "metadata": {
            "video_id": video_id,
            "url": canonical_url,
            "language": language,
            "segment_count": len(segments),
        },
    }
