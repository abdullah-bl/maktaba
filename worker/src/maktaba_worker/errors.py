"""Error envelope: every failure is ``{"error": {"code": "...", "message": "..."}}``.

The codes are the ones the backend's ``WorkerCode`` union knows (onebase/lib/workerClient.ts):
``unauthorized | invalid_request | too_large | unsupported_type | parse_failed | model_not_found |
overloaded | unavailable | timeout | bad_response``. The backend retries on any 5xx / 429 and on
``overloaded`` / ``timeout``; never emit a 5xx for a client mistake.
"""
from __future__ import annotations

from typing import Any


class WorkerError(Exception):
    """An error that is reported to the client with the contract's error envelope."""

    def __init__(self, status: int, code: str, message: str, **details: Any) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message
        self.details = dict(details)

    def envelope(self) -> dict[str, Any]:
        err: dict[str, Any] = {"code": self.code, "message": self.message}
        if self.details:
            err["details"] = self.details
        return {"error": err}


def unauthorized() -> WorkerError:
    return WorkerError(401, "unauthorized", "missing or invalid X-Worker-Token")


def not_configured() -> WorkerError:
    return WorkerError(503, "unavailable", "worker has no WORKER_TOKEN configured")


def model_not_found(model: str, kind: str = "embedding") -> WorkerError:
    return WorkerError(404, "model_not_found", f"unknown {kind} model {model!r}")


def unavailable(model: str, reason: str) -> WorkerError:
    return WorkerError(503, "unavailable", f"model {model!r} is unavailable: {reason}")


def overloaded(what: str) -> WorkerError:
    return WorkerError(503, "overloaded", f"{what} queue is saturated")


def invalid_request(message: str, status: int = 422, **details: Any) -> WorkerError:
    return WorkerError(status, "invalid_request", message, **details)


def too_large(limit_bytes: int) -> WorkerError:
    return WorkerError(413, "too_large", f"file exceeds the {limit_bytes} byte upload limit", limit=limit_bytes)


def unsupported_type(message: str) -> WorkerError:
    return WorkerError(415, "unsupported_type", message)


def parse_failed(message: str, **details: Any) -> WorkerError:
    return WorkerError(422, "parse_failed", message, **details)


def timed_out(stage: str, seconds: float) -> WorkerError:
    return WorkerError(504, "timeout", f"{stage} did not finish within {seconds:.0f}s")


def bad_response(message: str) -> WorkerError:
    return WorkerError(502, "bad_response", message)
