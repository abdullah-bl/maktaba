"""Arabic text rules from docs/WORKER_API.md §4 (reference implementation).

The backend re-implements the same rules in TypeScript. Golden vectors live in
``tests/test_text.py`` and are published in ``docs/MODELS.md`` so both sides can be
checked against each other.
"""
from __future__ import annotations

import re
import unicodedata

# --- language detection -------------------------------------------------------
_ARABIC_RE = re.compile(
    "[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF\u0870-\u089F]"
)
_LATIN_RE = re.compile("[A-Za-z\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u02AF\u1E00-\u1EFF\u2C60-\u2C7F"
                       "\uA720-\uA7FF\uFF21-\uFF3A\uFF41-\uFF5A]")

# Mixed = the minor script holds at least this share of the Arabic+Latin letters.
_MIXED_SHARE = 0.10
# Below this share of (Arabic + Latin) among all letters the document is "other".
_DOMINANT_SHARE = 0.50


def script_counts(text: str) -> tuple[int, int, int]:
    """Return (arabic_letters, latin_letters, other_letters) of *text*."""
    ar = la = 0
    for c in text:
        if _ARABIC_RE.match(c):
            ar += 1
        elif _LATIN_RE.match(c):
            la += 1
    letters = sum(1 for c in text if c.isalpha())
    return ar, la, max(letters - ar - la, 0)


def language_of(text: str) -> tuple[str, float]:
    """Classify *text* as ``ar | en | mixed | other`` and return ``(language, arRatio)``.

    ``arRatio`` is the share of Arabic letters among Arabic + Latin letters (0 when neither
    script occurs).
    """
    ar, la, other = script_counts(text)
    total = ar + la
    ratio = (ar / total) if total else 0.0
    if total == 0 or total < _DOMINANT_SHARE * (total + other):
        return "other", ratio
    if ratio >= 1 - _MIXED_SHARE:
        return "ar", ratio
    if ratio <= _MIXED_SHARE:
        return "en", ratio
    return "mixed", ratio


# --- normalization (lexical search and matching) ------------------------------
# Order matters and follows WORKER_API §4 step by step.
_ARABIC_DIGITS = str.maketrans(
    {**{chr(0x0660 + i): str(i) for i in range(10)}, **{chr(0x06F0 + i): str(i) for i in range(10)}}
)
_REMOVED = {
    *range(0x064B, 0x0653),  # tashkeel U+064B–U+0652
    0x0670,                  # superscript alef
    *range(0x06D6, 0x06EE),  # Quranic annotation marks
    0x0640,                  # tatweel
    *range(0x200B, 0x2010),  # zero-width and bidi marks U+200B–U+200F
    0x061C,                  # Arabic letter mark
    *range(0x202A, 0x202F),  # bidi embedding controls
    *range(0x2066, 0x206A),  # bidi isolates
}
_REMOVE_TABLE = {cp: None for cp in _REMOVED}
_UNIFY = {
    0x0623: "ا",  # أ
    0x0625: "ا",  # إ
    0x0622: "ا",  # آ
    0x0671: "ا",  # ٱ
    0x0624: "و",  # ؤ
    0x0626: "ي",  # ئ
    0x0629: "ه",  # ة
    0x0649: "ي",  # ى
    0x06A9: "ك",  # Persian keheh
}


def normalize(text: str) -> str:
    """Normalise *text* for lexical search and matching (WORKER_API §4)."""
    # 1. NFKC, Arabic-Indic and Extended Arabic-Indic digits to ASCII.
    out = unicodedata.normalize("NFKC", text).translate(_ARABIC_DIGITS)
    # 2. tashkeel, Quranic marks, tatweel, zero-width and bidi controls.
    out = out.translate(_REMOVE_TABLE)
    # 3. letter unification.
    out = out.translate(_UNIFY)
    # 4. lowercase Latin; everything that is not a letter or digit separates words; collapse.
    out = out.lower()
    out = "".join(c if (c.isalnum() or c.isspace()) else " " for c in out)
    return " ".join(out.split())


# --- query rewriting (lexical search only) ------------------------------------
# Clitic prefixes, longest first so وال beats ال beats و, each with the minimum number of
# letters that must remain. At most one prefix is stripped. Article forms need >= 3 letters
# left; a bare one-letter clitic needs >= 4, because many 3-letter roots start with
# و ف ك ب ل (كتاب must not become تاب). Keep identical to onebase/lib/arabic.ts.
_CLITICS: tuple[tuple[str, int], ...] = (
    ("وال", 3), ("بال", 3), ("فال", 3), ("كال", 3), ("لل", 3), ("ال", 3),
    ("و", 4), ("ف", 4), ("ك", 4), ("ب", 4), ("ل", 4),
)

# The FTS query limit: at most this many terms reach the lexical index.
MAX_LEXICAL_TERMS = 16


def strip_clitic(term: str) -> str | None:
    """Return *term* without its clitic prefix, or ``None`` when no prefix applies."""
    for prefix, min_rest in _CLITICS:
        if term.startswith(prefix) and len(term) - len(prefix) >= min_rest:
            return term[len(prefix):]
    return None


def lexical_terms(query: str) -> list[str]:
    """Expand a *query* with its clitic-stripped Arabic variants (WORKER_API §4).

    Normalised terms under 3 characters are dropped; each kept term is followed by its
    stripped variant, if any. Deduplicated, at most ``MAX_LEXICAL_TERMS``.
    """
    out: list[str] = []
    for term in normalize(query).split():
        if len(term) < 3:
            continue
        for t in (term, strip_clitic(term)):
            if t and t not in out:
                out.append(t)
    return out[:MAX_LEXICAL_TERMS]
