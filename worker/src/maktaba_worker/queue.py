"""Bounded async queues for GPU work ("max 3 concurrent embedding jobs", "parse concurrency 2")."""
from __future__ import annotations

import asyncio
import logging
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Callable

from .errors import WorkerError

log = logging.getLogger("maktaba_worker.queue")


class JobQueue:
    """Runs blocking callables on ``concurrency`` worker threads; callers await the result.

    ``queued`` counts callers waiting for a slot, ``running`` counts callables on a thread.
    """

    def __init__(self, name: str, concurrency: int, timeout_s: float = 600.0) -> None:
        self.name = name
        self.concurrency = max(1, concurrency)
        self.timeout_s = timeout_s
        self._sem = asyncio.Semaphore(self.concurrency)
        self._executor = ThreadPoolExecutor(max_workers=self.concurrency, thread_name_prefix=f"mw-{name}")
        self._lock = threading.Lock()
        self._queued = 0
        self._running = 0

    def stats(self) -> dict[str, int]:
        with self._lock:
            return {"queued": self._queued, "running": self._running}

    async def run(self, fn: Callable[..., Any], *args: Any) -> Any:
        loop = asyncio.get_running_loop()
        with self._lock:
            self._queued += 1
        try:
            try:
                await asyncio.wait_for(self._sem.acquire(), self.timeout_s)
            except asyncio.TimeoutError:
                raise WorkerError(503, "overloaded", f"{self.name} queue is saturated") from None
        finally:
            with self._lock:
                self._queued -= 1
        with self._lock:
            self._running += 1
        started = time.perf_counter()
        try:
            return await loop.run_in_executor(self._executor, fn, *args)
        finally:
            self._sem.release()
            with self._lock:
                self._running -= 1
            log.debug("%s job finished in %.0f ms", self.name, (time.perf_counter() - started) * 1000)

    def shutdown(self) -> None:
        self._executor.shutdown(wait=False, cancel_futures=True)
