"""Local message catalogues. Request context is copied into FastAPI worker threads."""
from __future__ import annotations

import json
import re
from contextvars import ContextVar
from functools import lru_cache
from pathlib import Path

DEFAULT = "zh-CN"
LANGUAGES = (DEFAULT, "zh-TW", "en", "ja", "ko", "es", "fr", "de", "ru")
language = ContextVar("encore_language", default=DEFAULT)
_ROOT = Path(__file__).resolve().parents[2] / "frontend" / "locales"
_SLOT = re.compile(r"\{(\d+)\}")


@lru_cache(maxsize=len(LANGUAGES))
def messages(locale: str) -> dict[str, str]:
    if locale not in LANGUAGES:
        return messages(DEFAULT)
    result = {} if locale == DEFAULT else messages(DEFAULT).copy()
    for path in sorted((_ROOT / locale).glob("*.json")):
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            if locale == DEFAULT:
                raise
            continue
        result.update({k: v for k, v in data.items() if isinstance(v, str) and v.strip()})
    return result


def msg(key: str, *args) -> str:
    pattern = messages(language.get()).get(key, key)
    if not args:
        return pattern
    return _SLOT.sub(lambda m: str(args[int(m[1])]), pattern)


@lru_cache(maxsize=4096)
def aliases(key: str) -> str:
    """Only index curated labels. Never rewrite music metadata or user input."""
    return " ".join(dict.fromkeys(messages(lang).get(key, "") for lang in LANGUAGES)).lower()
