from __future__ import annotations

import os
import tempfile
from pathlib import Path

import httpx
import pytest
import pytest_asyncio

_TMP_DIR = tempfile.mkdtemp(prefix="omnistudio-test-")
os.environ["DATABASE_URL"] = f"sqlite+aiosqlite:///{Path(_TMP_DIR, 'test.db').as_posix()}"

from app.core.config import get_settings  # noqa: E402

get_settings.cache_clear()

from app.db.session import close_db, init_db  # noqa: E402
from app.main import app  # noqa: E402


@pytest_asyncio.fixture(scope="module")
async def client():
    await close_db()
    await init_db()
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app),
        base_url="http://test",
    ) as ac:
        yield ac
    await close_db()


def test_no_duplicate_routes():
    schema = app.openapi()
    paths = schema.get("paths", {})
    seen_ops: set[tuple[str, str]] = set()
    dups: list[tuple[str, str]] = []
    op_ids: set[str] = set()
    dup_op_ids: list[str] = []
    for path, methods_map in paths.items():
        for method, op in methods_map.items():
            if method.lower() in ("head", "options", "parameters"):
                continue
            key = (method.upper(), path)
            if key in seen_ops:
                dups.append(key)
            seen_ops.add(key)
            op_id = op.get("operationId") if isinstance(op, dict) else None
            if op_id:
                if op_id in op_ids:
                    dup_op_ids.append(op_id)
                op_ids.add(op_id)
    assert dups == [], f"Duplicate routes detected: {dups}"
    assert dup_op_ids == [], f"Duplicate operationIds detected: {dup_op_ids}"
    assert len(paths) >= 95
    assert len(seen_ops) >= 120


@pytest.mark.asyncio
async def test_health_auth_models_and_core_flows(client: httpx.AsyncClient):
    # Health
    h = await client.get("/health")
    assert h.status_code == 200
    assert h.json()["status"] == "ok"

    # First user becomes admin
    reg = await client.post(
        "/api/v1/auth/register",
        json={"email": "admin@local.dev", "password": "Password123!", "name": "Admin"},
    )
    assert reg.status_code in (200, 201), reg.text
    reg_data = reg.json()
    assert reg_data["user"]["role"] == "admin"
    token = reg_data["access_token"]
    headers = {"Authorization": f"Bearer {token}"}

    # Second user becomes member
    reg2 = await client.post(
        "/api/v1/auth/register",
        json={"email": "member@local.dev", "password": "Password123!", "name": "Member"},
    )
    assert reg2.status_code in (200, 201), reg2.text
    assert reg2.json()["user"]["role"] == "member"

    # Models sync against real FreeLLMAPI + agy-byom (tolerates offline if unavailable)
    sync = await client.post("/api/v1/models/sync", headers=headers)
    assert sync.status_code == 200, sync.text
    sync_data = sync.json()
    assert isinstance(sync_data.get("models"), list)

    # Connectors registry (13 real entries, zero fake connected status)
    con = await client.get("/api/v1/connectors", headers=headers)
    assert con.status_code == 200
    con_list = con.json() if isinstance(con.json(), list) else con.json().get("connectors", [])
    assert len(con_list) == 13
    assert all(c["status"] == "not_configured" for c in con_list)

    # Sandbox Python execution
    sb = await client.post(
        "/api/v1/sandbox/execute",
        headers=headers,
        json={"language": "python", "code": "print(6 * 7)"},
    )
    assert sb.status_code == 200, sb.text
    assert "42" in sb.json().get("stdout", "")

    # Conversation + public share link (no auth)
    cv = await client.post(
        "/api/v1/conversations",
        headers=headers,
        json={"title": "Smoke Test", "model_id": "auto:fast"},
    )
    assert cv.status_code in (200, 201), cv.text
    cid = cv.json()["id"]

    sh = await client.post(
        "/api/v1/shares",
        headers=headers,
        json={"resource_type": "conversation", "resource_id": cid, "title": "Shared Smoke"},
    )
    assert sh.status_code in (200, 201), sh.text
    share_token = sh.json()["token"]
    pub = await client.get(f"/api/v1/shares/public/{share_token}")
    assert pub.status_code == 200, pub.text
    assert pub.json()["title"] == "Shared Smoke"

    # Artifact CRUD + version + real XLSX export
    art = await client.post(
        "/api/v1/artifacts",
        headers=headers,
        json={
            "title": "Budget Sheet",
            "kind": "table",
            "language": "csv",
            "content": "Item,Cost,Double\nCPU,100,=B2*2\nRAM,50,=B3*2\n",
        },
    )
    assert art.status_code in (200, 201), art.text
    aid = art.json()["id"]
    exp = await client.get(f"/api/v1/artifacts/{aid}/export?format=xlsx", headers=headers)
    assert exp.status_code == 200
    assert len(exp.content) > 500

    # Browser & media capabilities endpoints
    br = await client.get("/api/v1/browser/status", headers=headers)
    assert br.status_code == 200
    mc = await client.get("/api/v1/media/capabilities", headers=headers)
    assert mc.status_code == 200

    # File upload + inline raw + search
    up = await client.post(
        "/api/v1/files/upload",
        headers=headers,
        files={"file": ("notes.txt", b"Quantum entanglement is a physical phenomenon.", "text/plain")},
    )
    assert up.status_code in (200, 201), up.text
    fid = up.json()["id"]
    raw = await client.get(f"/api/v1/files/{fid}/raw", headers=headers)
    assert raw.status_code == 200
    assert b"Quantum entanglement" in raw.content
    srch = await client.post("/api/v1/files/search", headers=headers, json={"query": "entanglement"})
    assert srch.status_code == 200
