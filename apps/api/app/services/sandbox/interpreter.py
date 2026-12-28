from __future__ import annotations

import asyncio
import logging
import mimetypes
import os
import shutil
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path
from typing import Any

from app.core.config import get_settings

logger = logging.getLogger(__name__)

EXPORT_EXTENSIONS = {".png", ".jpg", ".jpeg", ".svg", ".pdf", ".csv", ".json", ".txt", ".html", ".xlsx"}
MAX_OUTPUT_CHARS = 32_000


def _run_subprocess_sync(
    cmd: list[str],
    cwd: str,
    timeout: int,
    env: dict[str, str] | None = None,
) -> tuple[int, str, str, bool]:
    try:
        proc = subprocess.run(
            cmd,
            cwd=cwd,
            env=env,
            capture_output=True,
            text=True,
            timeout=timeout,
            encoding="utf-8",
            errors="replace",
        )
        return proc.returncode, proc.stdout, proc.stderr, False
    except subprocess.TimeoutExpired as exc:
        out = exc.stdout.decode("utf-8", "replace") if isinstance(exc.stdout, bytes) else (exc.stdout or "")
        err = exc.stderr.decode("utf-8", "replace") if isinstance(exc.stderr, bytes) else (exc.stderr or "")
        return -1, out, f"{err}\nExecution timed out after {timeout}s.".strip(), True
    except FileNotFoundError as exc:
        return -1, "", f"Runtime not found: {exc}", False
    except Exception as exc:
        return -1, "", f"Execution error: {exc}", False


async def check_docker_status() -> dict[str, Any]:
    docker_bin = shutil.which("docker")
    if not docker_bin:
        return {"available": False, "docker_cli": False, "reason": "Docker CLI not found on PATH."}
    code, out, err, timed_out = await asyncio.to_thread(_run_subprocess_sync, [docker_bin, "info"], ".", 5)
    if timed_out:
        return {"available": False, "docker_cli": True, "reason": "Docker info timed out."}
    if code == 0:
        return {"available": True, "docker_cli": True, "reason": "Docker daemon reachable."}
    return {"available": False, "docker_cli": True, "reason": (err or out or "Docker daemon unreachable").strip()[:240]}


def _collect_exports(workdir: Path, script_name: str, run_id: str) -> list[dict[str, Any]]:
    settings = get_settings()
    export_root = settings.export_dir / "sandbox" / run_id
    exports: list[dict[str, Any]] = []
    for item in sorted(workdir.rglob("*")):
        if not item.is_file():
            continue
        if item.name == script_name and item.parent == workdir:
            continue
        if item.suffix.lower() not in EXPORT_EXTENSIONS:
            continue
        try:
            size = item.stat().st_size
            if size > 25 * 1024 * 1024:
                continue
        except OSError:
            continue
        export_root.mkdir(parents=True, exist_ok=True)
        safe_name = f"{item.stem}_{uuid.uuid4().hex[:6]}{item.suffix}" if (export_root / item.name).exists() else item.name
        dest = export_root / safe_name
        shutil.copy2(item, dest)
        mime, _ = mimetypes.guess_type(safe_name)
        exports.append(
            {
                "filename": safe_name,
                "mime_type": mime or "application/octet-stream",
                "size_bytes": size,
                "url": f"/api/v1/sandbox/exports/{run_id}/{safe_name}",
            }
        )
    return exports


async def execute_code(
    language: str,
    code: str,
    timeout: int | None = None,
) -> dict[str, Any]:
    settings = get_settings()
    lang = language.lower().strip()
    if lang not in {"python", "node"}:
        raise ValueError("Unsupported language. Use 'python' or 'node'.")

    effective_timeout = max(1, min(int(timeout or settings.sandbox_timeout_sec), 120))
    run_id = uuid.uuid4().hex
    script_name = "main.py" if lang == "python" else "main.js"
    docker_image = "python:3.11-slim" if lang == "python" else "node:20-slim"
    note = ""

    with tempfile.TemporaryDirectory(prefix="omnistudio_sbx_") as tmpdir:
        workdir = Path(tmpdir)
        script_path = workdir / script_name
        script_path.write_text(code, encoding="utf-8")

        backend = "subprocess"
        use_docker = False
        if settings.sandbox_use_docker:
            d_status = await check_docker_status()
            if d_status["available"]:
                docker_bin = shutil.which("docker") or "docker"
                img_code, _, _, _ = await asyncio.to_thread(
                    _run_subprocess_sync, [docker_bin, "image", "inspect", docker_image], tmpdir, 5
                )
                if img_code == 0:
                    use_docker = True
                else:
                    note = f"Docker reachable, but image '{docker_image}' is not pulled locally; ran in isolated temp subprocess."
            else:
                note = f"Docker unavailable ({d_status['reason']}); ran in isolated temp subprocess."

        started = time.perf_counter()
        if use_docker:
            backend = "docker"
            docker_bin = shutil.which("docker") or "docker"
            inner_cmd = ["python", script_name] if lang == "python" else ["node", script_name]
            cmd = [
                docker_bin,
                "run",
                "--rm",
                "--network=none",
                "--memory=256m",
                "--cpus=1.0",
                "--pids-limit=64",
                "-v",
                f"{tmpdir}:/work",
                "-w",
                "/work",
                docker_image,
                *inner_cmd,
            ]
            exit_code, stdout, stderr, timed_out = await asyncio.to_thread(
                _run_subprocess_sync, cmd, tmpdir, effective_timeout
            )
        else:
            if lang == "python":
                cmd = [sys.executable, "-I", str(script_path)]
            else:
                node_bin = shutil.which("node")
                if not node_bin:
                    return {
                        "run_id": run_id,
                        "backend": "subprocess",
                        "language": lang,
                        "exit_code": -1,
                        "stdout": "",
                        "stderr": "Node.js binary not found on PATH.",
                        "duration_ms": 0,
                        "timed_out": False,
                        "exports": [],
                        "note": note,
                    }
                cmd = [node_bin, str(script_path)]
            clean_env = {
                "PATH": os.environ.get("PATH", ""),
                "SYSTEMROOT": os.environ.get("SYSTEMROOT", ""),
                "TEMP": tmpdir,
                "TMP": tmpdir,
                "MPLBACKEND": "Agg",
                "PYTHONIOENCODING": "utf-8",
            }
            exit_code, stdout, stderr, timed_out = await asyncio.to_thread(
                _run_subprocess_sync, cmd, tmpdir, effective_timeout, clean_env
            )

        duration_ms = int((time.perf_counter() - started) * 1000)
        exports = _collect_exports(workdir, script_name, run_id)

    return {
        "run_id": run_id,
        "backend": backend,
        "language": lang,
        "exit_code": exit_code,
        "stdout": stdout[:MAX_OUTPUT_CHARS],
        "stderr": stderr[:MAX_OUTPUT_CHARS],
        "duration_ms": duration_ms,
        "timed_out": timed_out,
        "exports": exports,
        "note": note,
    }
