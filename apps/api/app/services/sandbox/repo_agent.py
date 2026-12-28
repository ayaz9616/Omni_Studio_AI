from __future__ import annotations

import asyncio
import difflib
import logging
import shutil
import subprocess
from pathlib import Path
from typing import Any

from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.core.events import approval_broker, event_bus, utcnow
from app.core.security import resolve_safe_path
from app.db.models import ApprovalRequest
from app.services.sandbox.interpreter import check_docker_status

logger = logging.getLogger(__name__)


def _get_workspace_root() -> Path:
    raw = get_settings().host_workspace_root.strip()
    if not raw:
        raise RuntimeError(
            "HOST_WORKSPACE_ROOT is not configured. Set HOST_WORKSPACE_ROOT in apps/api/.env to enable local workspace tools."
        )
    root = Path(raw).resolve()
    if not root.exists() or not root.is_dir():
        raise RuntimeError(f"HOST_WORKSPACE_ROOT does not exist or is not a directory: {root}")
    return root


async def get_workspace_status() -> dict[str, Any]:
    settings = get_settings()
    docker = await check_docker_status()
    node_available = shutil.which("node") is not None
    git_available = shutil.which("git") is not None
    ws_raw = settings.host_workspace_root.strip()
    ws_valid = False
    ws_message = "Set HOST_WORKSPACE_ROOT in apps/api/.env to jail workspace file/git/terminal operations."
    if ws_raw:
        root = Path(ws_raw).resolve()
        if root.exists() and root.is_dir():
            ws_valid = True
            ws_message = f"Workspace active at {root}"
        else:
            ws_message = f"Configured HOST_WORKSPACE_ROOT not found: {root}"

    return {
        "docker": docker,
        "node_available": node_available,
        "git_available": git_available,
        "python_available": True,
        "sandbox_use_docker": settings.sandbox_use_docker,
        "default_backend": "docker" if (settings.sandbox_use_docker and docker["available"]) else "subprocess",
        "workspace_configured": ws_valid,
        "workspace_root": str(Path(ws_raw).resolve()) if ws_valid else "",
        "workspace_message": ws_message,
    }


def list_workspace_files(rel_path: str = "", limit: int = 300) -> dict[str, Any]:
    root = _get_workspace_root()
    target = resolve_safe_path(root, rel_path or ".")
    if not target.exists():
        raise FileNotFoundError(f"Path not found: {rel_path}")
    if target.is_file():
        st = target.stat()
        return {
            "root": str(root),
            "path": target.relative_to(root).as_posix(),
            "entries": [{"name": target.name, "path": target.relative_to(root).as_posix(), "is_dir": False, "size_bytes": st.st_size}],
        }

    entries: list[dict[str, Any]] = []
    skip_dirs = {".git", "node_modules", ".venv", "__pycache__", ".next", "dist"}
    for child in sorted(target.iterdir(), key=lambda p: (not p.is_dir(), p.name.lower())):
        if child.name in skip_dirs:
            continue
        try:
            st = child.stat()
        except OSError:
            continue
        entries.append(
            {
                "name": child.name,
                "path": child.relative_to(root).as_posix(),
                "is_dir": child.is_dir(),
                "size_bytes": 0 if child.is_dir() else st.st_size,
            }
        )
        if len(entries) >= limit:
            break

    return {
        "root": str(root),
        "path": "" if target == root else target.relative_to(root).as_posix(),
        "entries": entries,
    }


def read_workspace_file(rel_path: str, max_bytes: int = 512_000) -> dict[str, Any]:
    root = _get_workspace_root()
    target = resolve_safe_path(root, rel_path)
    if not target.exists() or not target.is_file():
        raise FileNotFoundError(f"File not found: {rel_path}")
    size = target.stat().st_size
    truncated = size > max_bytes
    with target.open("rb") as fh:
        raw = fh.read(max_bytes)
    content = raw.decode("utf-8", errors="replace")
    return {
        "path": target.relative_to(root).as_posix(),
        "size_bytes": size,
        "truncated": truncated,
        "content": content,
    }


async def request_and_wait_approval(
    db: AsyncSession,
    user_id: str,
    action_type: str,
    title: str,
    payload: dict[str, Any],
    timeout: float = 300.0,
) -> tuple[ApprovalRequest, dict[str, Any]]:
    approval = ApprovalRequest(
        user_id=user_id,
        action_type=action_type,
        title=title[:240],
        payload=payload,
        status="pending",
    )
    db.add(approval)
    await db.commit()
    await db.refresh(approval)

    await event_bus.publish(
        f"jobs:{user_id}",
        "approval_required",
        {
            "id": approval.id,
            "action_type": approval.action_type,
            "title": approval.title,
            "payload": approval.payload,
            "status": approval.status,
            "created_at": approval.created_at.isoformat(),
        },
    )

    decision = await approval_broker.wait_for_decision(approval.id, timeout=timeout)
    status = decision.get("status", "rejected")
    reason = decision.get("reason", "")

    approval.status = status
    approval.decision_note = reason
    approval.resolved_at = utcnow()
    await db.commit()
    await db.refresh(approval)
    return approval, decision


async def write_workspace_file(
    db: AsyncSession,
    user_id: str,
    rel_path: str,
    content: str,
    note: str = "",
) -> dict[str, Any]:
    root = _get_workspace_root()
    target = resolve_safe_path(root, rel_path)
    display_path = target.relative_to(root).as_posix()

    existed = target.exists() and target.is_file()
    old_content = target.read_text(encoding="utf-8", errors="replace") if existed else ""
    diff_lines = list(
        difflib.unified_diff(
            old_content.splitlines(keepends=True),
            content.splitlines(keepends=True),
            fromfile=f"a/{display_path}",
            tofile=f"b/{display_path}",
            lineterm="\n",
        )
    )
    diff_text = "".join(diff_lines[:500])

    approval, decision = await request_and_wait_approval(
        db=db,
        user_id=user_id,
        action_type="file_write",
        title=f"{'Modify' if existed else 'Create'} {display_path}",
        payload={
            "path": display_path,
            "existed": existed,
            "note": note,
            "bytes": len(content.encode("utf-8")),
            "diff": diff_text,
        },
    )
    if decision.get("status") != "approved":
        return {
            "executed": False,
            "approval_id": approval.id,
            "approval_status": approval.status,
            "reason": decision.get("reason", "Rejected by user"),
            "path": display_path,
            "diff": diff_text,
        }

    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(content, encoding="utf-8")
    return {
        "executed": True,
        "approval_id": approval.id,
        "approval_status": "approved",
        "path": display_path,
        "bytes_written": len(content.encode("utf-8")),
        "diff": diff_text,
    }


async def delete_workspace_file(
    db: AsyncSession,
    user_id: str,
    rel_path: str,
    note: str = "",
) -> dict[str, Any]:
    root = _get_workspace_root()
    target = resolve_safe_path(root, rel_path)
    if target == root:
        raise PermissionError("Cannot delete workspace root directory.")
    if not target.exists():
        raise FileNotFoundError(f"Path not found: {rel_path}")
    display_path = target.relative_to(root).as_posix()

    approval, decision = await request_and_wait_approval(
        db=db,
        user_id=user_id,
        action_type="file_delete",
        title=f"Delete {display_path}",
        payload={"path": display_path, "is_dir": target.is_dir(), "note": note},
    )
    if decision.get("status") != "approved":
        return {
            "executed": False,
            "approval_id": approval.id,
            "approval_status": approval.status,
            "reason": decision.get("reason", "Rejected by user"),
            "path": display_path,
        }

    if target.is_dir():
        shutil.rmtree(target)
    else:
        target.unlink()
    return {
        "executed": True,
        "approval_id": approval.id,
        "approval_status": "approved",
        "path": display_path,
    }


def _run_shell_sync(command: str, cwd: Path, timeout: int = 60) -> tuple[int, str, str, bool]:
    try:
        proc = subprocess.run(
            command,
            shell=True,
            cwd=str(cwd),
            capture_output=True,
            text=True,
            timeout=timeout,
            encoding="utf-8",
            errors="replace",
        )
        return proc.returncode, proc.stdout[:32_000], proc.stderr[:32_000], False
    except subprocess.TimeoutExpired as exc:
        out = exc.stdout.decode("utf-8", "replace") if isinstance(exc.stdout, bytes) else (exc.stdout or "")
        err = exc.stderr.decode("utf-8", "replace") if isinstance(exc.stderr, bytes) else (exc.stderr or "")
        return -1, out[:32_000], f"{err}\nCommand timed out after {timeout}s.".strip()[:32_000], True


async def run_terminal_command(
    db: AsyncSession,
    user_id: str,
    command: str,
    cwd: str = "",
    timeout: int = 60,
) -> dict[str, Any]:
    root = _get_workspace_root()
    work_dir = resolve_safe_path(root, cwd or ".")
    if not work_dir.is_dir():
        raise NotADirectoryError(f"Working directory not found: {cwd}")

    rel_cwd = "." if work_dir == root else work_dir.relative_to(root).as_posix()
    approval, decision = await request_and_wait_approval(
        db=db,
        user_id=user_id,
        action_type="shell_command",
        title=f"Run command: {command[:100]}",
        payload={"command": command, "cwd": rel_cwd},
    )
    if decision.get("status") != "approved":
        return {
            "executed": False,
            "approval_id": approval.id,
            "approval_status": approval.status,
            "reason": decision.get("reason", "Rejected by user"),
            "command": command,
            "cwd": rel_cwd,
        }

    exit_code, stdout, stderr, timed_out = await asyncio.to_thread(
        _run_shell_sync, command, work_dir, max(1, min(timeout, 300))
    )
    return {
        "executed": True,
        "approval_id": approval.id,
        "approval_status": "approved",
        "command": command,
        "cwd": rel_cwd,
        "exit_code": exit_code,
        "stdout": stdout,
        "stderr": stderr,
        "timed_out": timed_out,
    }


def _run_git_sync(args: list[str], cwd: Path) -> tuple[int, str, str]:
    git_bin = shutil.which("git")
    if not git_bin:
        return -1, "", "git executable not found on PATH."
    proc = subprocess.run(
        [git_bin, *args],
        cwd=str(cwd),
        capture_output=True,
        text=True,
        timeout=30,
        encoding="utf-8",
        errors="replace",
    )
    return proc.returncode, proc.stdout[:64_000], proc.stderr[:32_000]


async def run_git_action(
    db: AsyncSession,
    user_id: str,
    action: str,
    message: str = "",
    cwd: str = "",
) -> dict[str, Any]:
    root = _get_workspace_root()
    work_dir = resolve_safe_path(root, cwd or ".")
    rel_cwd = "." if work_dir == root else work_dir.relative_to(root).as_posix()
    act = action.lower().strip()

    if act == "status":
        code, out, err = await asyncio.to_thread(_run_git_sync, ["status", "--short", "--branch"], work_dir)
        return {"action": "status", "executed": True, "exit_code": code, "stdout": out, "stderr": err, "cwd": rel_cwd}
    if act == "diff":
        code, out, err = await asyncio.to_thread(_run_git_sync, ["diff"], work_dir)
        return {"action": "diff", "executed": True, "exit_code": code, "stdout": out, "stderr": err, "cwd": rel_cwd}
    if act == "log":
        code, out, err = await asyncio.to_thread(
            _run_git_sync, ["log", "-n", "20", "--oneline", "--decorate"], work_dir
        )
        return {"action": "log", "executed": True, "exit_code": code, "stdout": out, "stderr": err, "cwd": rel_cwd}
    if act == "commit":
        commit_msg = (message or "").strip()
        if not commit_msg:
            raise ValueError("Commit message is required for git commit.")
        _, diff_out, _ = await asyncio.to_thread(_run_git_sync, ["diff", "--cached"], work_dir)
        if not diff_out:
            _, diff_out, _ = await asyncio.to_thread(_run_git_sync, ["diff", "--stat"], work_dir)
        approval, decision = await request_and_wait_approval(
            db=db,
            user_id=user_id,
            action_type="shell_command",
            title=f"Git commit: {commit_msg[:90]}",
            payload={"command": f'git commit -m "{commit_msg}"', "cwd": rel_cwd, "diff": diff_out[:12_000]},
        )
        if decision.get("status") != "approved":
            return {
                "action": "commit",
                "executed": False,
                "approval_id": approval.id,
                "approval_status": approval.status,
                "reason": decision.get("reason", "Rejected by user"),
                "cwd": rel_cwd,
            }
        code, out, err = await asyncio.to_thread(_run_git_sync, ["commit", "-m", commit_msg], work_dir)
        return {
            "action": "commit",
            "executed": True,
            "approval_id": approval.id,
            "approval_status": "approved",
            "exit_code": code,
            "stdout": out,
            "stderr": err,
            "cwd": rel_cwd,
        }

    raise ValueError("Unsupported git action. Use 'status', 'diff', 'log', or 'commit'.")
