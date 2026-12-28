from __future__ import annotations

import asyncio
import json
import logging
from collections import defaultdict
from datetime import datetime, timezone
from typing import Any, AsyncIterator

logger = logging.getLogger(__name__)


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


def sse_format(event: str, data: Any) -> str:
    payload = json.dumps(data, default=str, ensure_ascii=False)
    return f"event: {event}\ndata: {payload}\n\n"


class EventBus:
    """In-process pub/sub event bus with optional Redis fan-out fallback."""

    def __init__(self) -> None:
        self._subscribers: dict[str, set[asyncio.Queue[dict[str, Any]]]] = defaultdict(set)
        self._lock = asyncio.Lock()

    async def publish(self, channel: str, event: str, data: dict[str, Any]) -> None:
        message = {
            "event": event,
            "data": data,
            "timestamp": utcnow().isoformat(),
        }
        async with self._lock:
            queues = list(self._subscribers.get(channel, ()))
        for q in queues:
            try:
                q.put_nowait(message)
            except asyncio.QueueFull:
                logger.warning("Dropping SSE event for slow subscriber on %s", channel)

    async def subscribe(self, channel: str, maxsize: int = 256) -> AsyncIterator[dict[str, Any]]:
        queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=maxsize)
        async with self._lock:
            self._subscribers[channel].add(queue)
        try:
            while True:
                msg = await queue.get()
                yield msg
        finally:
            async with self._lock:
                self._subscribers[channel].discard(queue)
                if not self._subscribers[channel]:
                    self._subscribers.pop(channel, None)


class StreamRegistry:
    """Tracks active generation tasks so Stop Generating cancels them immediately."""

    def __init__(self) -> None:
        self._flags: dict[str, asyncio.Event] = {}

    def register(self, stream_id: str) -> asyncio.Event:
        ev = asyncio.Event()
        self._flags[stream_id] = ev
        return ev

    def cancel(self, stream_id: str) -> bool:
        ev = self._flags.get(stream_id)
        if ev:
            ev.set()
            return True
        return False

    def unregister(self, stream_id: str) -> None:
        self._flags.pop(stream_id, None)


class ApprovalBroker:
    """Coordinates HITL approval waits across agent tasks and API decisions."""

    def __init__(self) -> None:
        self._waiters: dict[str, asyncio.Future[dict[str, Any]]] = {}

    async def wait_for_decision(self, approval_id: str, timeout: float = 300.0) -> dict[str, Any]:
        loop = asyncio.get_running_loop()
        fut: asyncio.Future[dict[str, Any]] = loop.create_future()
        self._waiters[approval_id] = fut
        try:
            return await asyncio.wait_for(fut, timeout=timeout)
        except asyncio.TimeoutError:
            return {"status": "rejected", "reason": "Timed out waiting for user approval"}
        finally:
            self._waiters.pop(approval_id, None)

    def resolve(self, approval_id: str, status: str, reason: str = "") -> bool:
        fut = self._waiters.get(approval_id)
        if fut and not fut.done():
            fut.set_result({"status": status, "reason": reason})
            return True
        return False


event_bus = EventBus()
stream_registry = StreamRegistry()
approval_broker = ApprovalBroker()
