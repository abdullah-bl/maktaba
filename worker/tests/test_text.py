"""Golden cases shared with tests/arabic.test.ts: the worker's Arabic rules must match the
backend's exactly (docs/WORKER_API.md §4)."""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from maktaba_worker.text import MAX_LEXICAL_TERMS, language_of, lexical_terms, normalize

GOLDEN = json.loads((Path(__file__).resolve().parents[2] / "tests" / "arabic-golden.json").read_text("utf-8"))

# The backend has no "other" class: with neither script present it answers "ar".
_BACKEND_DEFAULT = {"other": "ar"}


@pytest.mark.parametrize(("text", "want"), GOLDEN["normalize"])
def test_normalize(text: str, want: str) -> None:
    assert normalize(text) == want


@pytest.mark.parametrize(("query", "want"), GOLDEN["lexical"])
def test_lexical_terms(query: str, want: list[str]) -> None:
    assert lexical_terms(query) == want


def test_lexical_terms_cap() -> None:
    many = " ".join(f"كلمة{i}" for i in range(30))
    assert len(lexical_terms(many)) == MAX_LEXICAL_TERMS


@pytest.mark.parametrize(("text", "want"), GOLDEN["language"])
def test_language(text: str, want: str) -> None:
    lang, _ = language_of(text)
    assert _BACKEND_DEFAULT.get(lang, lang) == want
