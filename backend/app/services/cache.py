import asyncio
import time
from collections.abc import Callable, Coroutine
from dataclasses import dataclass
from typing import Any, TypeVar


@dataclass
class CacheItem:
    value: Any
    expires_at: float


class TTLCache:
    """Small process-local cache suitable for the MVP and unit tests."""

    def __init__(self) -> None:
        self._items: dict[str, CacheItem] = {}

    def get(self, key: str) -> Any | None:
        item = self._items.get(key)
        if item is None:
            return None
        if item.expires_at <= time.monotonic():
            self._items.pop(key, None)
            return None
        return item.value

    def set(self, key: str, value: Any, ttl_seconds: int) -> None:
        self._items[key] = CacheItem(
            value=value,
            expires_at=time.monotonic() + ttl_seconds,
        )

    def clear(self) -> None:
        self._items.clear()


cache = TTLCache()


_T = TypeVar("_T")
_inflight: dict[tuple[asyncio.AbstractEventLoop, str], asyncio.Task[Any]] = {}


async def shared_read(key: str, fetch: Callable[[], Coroutine[Any, Any, _T]]) -> _T:
    """Share public reads across request-scoped clients on the same event loop."""
    identity = (asyncio.get_running_loop(), key)
    task = _inflight.get(identity)
    if task is None or task.done():
        task = asyncio.create_task(fetch())
        _inflight[identity] = task

        def finished(done: asyncio.Task[Any]) -> None:
            if _inflight.get(identity) is done:
                del _inflight[identity]
            if not done.cancelled():
                done.exception()  # Consume failures even when all callers have disconnected.

        task.add_done_callback(finished)
    return await asyncio.shield(task)

