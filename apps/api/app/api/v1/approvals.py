from __future__ import annotations

from datetime import datetime, timezone
from typing import Any, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, status
from pydantic import BaseModel, Field
from sqlalchemy import desc, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_user
from app.core.events import approval_broker, event_bus
from app.db.models import ApprovalRequest, User
from app.db.session import get_db

router = APIRouter(prefix="/approvals", tags=["approvals"])


def serialize_approval(a: ApprovalRequest) -> dict[str, Any]:
    return {
        "id": a.id,
        "user_id": a.user_id,
        "action_type": a.action_type,
        "title": a.title,
        "payload": a.payload or {},
        "status": a.status,
        "decision_note": a.decision_note,
        "created_at": a.created_at.isoformat() if a.created_at else None,
        "resolved_at": a.resolved_at.isoformat() if a.resolved_at else None,
    }


class ApprovalDecisionRequest(BaseModel):
    status: str = Field(pattern="^(approved|rejected)$")
    note: str = Field(default="", max_length=2000)


@router.get("")
async def list_approvals(
    status_filter: Optional[str] = Query(default=None, alias="status"),
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> list[dict[str, Any]]:
    stmt = select(ApprovalRequest).where(ApprovalRequest.user_id == user.id)
    if status_filter and status_filter != "all":
        stmt = stmt.where(ApprovalRequest.status == status_filter)
    stmt = stmt.order_by(desc(ApprovalRequest.created_at))
    res = await db.execute(stmt)
    return [serialize_approval(a) for a in res.scalars().all()]


@router.post("/{approval_id}/decision")
async def decide_approval(
    approval_id: str,
    body: ApprovalDecisionRequest,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    approval = (
        await db.execute(
            select(ApprovalRequest).where(
                ApprovalRequest.id == approval_id,
                ApprovalRequest.user_id == user.id,
            )
        )
    ).scalar_one_or_none()
    if approval is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Approval request not found")

    if approval.status != "pending":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Approval request already resolved as '{approval.status}'",
        )

    approval.status = body.status
    approval.decision_note = body.note or ""
    approval.resolved_at = datetime.now(timezone.utc)
    await db.commit()
    await db.refresh(approval)

    broker_notified = approval_broker.resolve(approval.id, status=body.status, reason=approval.decision_note)
    serialized = serialize_approval(approval)
    await event_bus.publish(
        f"jobs:{user.id}",
        "approval_resolved",
        {"approval": serialized, "broker_notified": broker_notified},
    )
    return {**serialized, "broker_notified": broker_notified}
