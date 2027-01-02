#!/usr/bin/env python3
"""Validate Encore localization catalogues, key references, placeholders, and guide docs.

Used both by local coding agents during development and by GitHub Actions CI.
"""
from __future__ import annotations

import argparse
import ast
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
LOCALES_DIR = ROOT / "frontend" / "locales"
DEFAULT_LOCALE = "zh-CN"

SLOT_RE = re.compile(r"\{(\d+)\}")
ENTITY_RE = re.compile(r"&(?:lt|gt|amp|quot|#\d+);")
CJK_RE = re.compile(r"[\u4e00-\u9fff]")
CJK_PUNCT_RE = re.compile(r"[\u3001-\u303f\uff01-\uff5e]")
CJK_OR_PUNCT_RE = re.compile(r"[\u4e00-\u9fff\u3001-\u303f\uff01-\uff5e]")

# Narrow allowlist for intentional, non-UI CJK strings / glyphs in HTML/JS/Python source.
ALLOWED_HTML_PATTERNS = (
    r">＋</button>",  # Fullwidth plus glyph on sidebar playlist add button
)
ALLOWED_JS_FILES = {
    "library.js": (r'\["[A-Z]",\s*"[\u4e00-\u9fff]"\]',),  # Chinese pinyin jump index
    "palette.js": (r'legacy:\s*"[\u4e00-\u9fff]+"',),       # Legacy smart-list quad compatibility
    "settings.js": (r'value="zh-CN">简体中文</option>', r'value="zh-TW">繁體中文</option>', r'value="ja">日本語</option>'),
    "history.js": (r"const known = s => s && !/(?:[^/\\]|\\.)+/i\.test\(s\);",),
}
ALLOWED_PY_FILES = {
    "engine.py",        # Static fallback dicts & canonical cluster base names
    "similarity.py",    # Metadata placeholder match ("未知艺人" / "未知专辑")
    "playlists.py",     # Metadata placeholder match ("未知艺人")
    "folder_dialog.py", # Native OS dialog title fallback
    "media.py",         # Internal decode exception message
    "server.py",        # CLI startup console log & argparse port error
}
# Pre-existing backend CJK punctuation joiners / artist delimiter parsing (still checked for CJK_RE).
ALLOWED_PY_PUNCT_FILES = {
    "crate.py",
    "home.py",
    "showcase.py",
}

_REGEX_PREFIX_KEYWORDS = frozenset({
    "return", "case", "throw", "in", "instanceof", "typeof",
    "void", "delete", "new", "do", "else", "yield", "await", "of",
})
_REGEX_PREFIX_CHARS = frozenset("([,{;=!:?&|+-*%^~<>")


def _strip_js_comments(source: str) -> str:
    """Strip JS // and /* */ comments (plus HTML <!-- --> inside template literals)
    without prematurely stripping // or /* inside string, template, or regex literals.
    Newlines inside stripped comments are preserved to keep line numbers intact.
    """
    out: list[str] = []
    n = len(source)
    i = 0
    can_regex = True
    # Stack of brace depths for active template literal `${...}` interpolations.
    template_braces: list[int] = []
    in_template_text = False

    while i < n:
        ch = source[i]

        if in_template_text:
            if ch == "\\" and i + 1 < n:
                out.append(source[i : i + 2])
                i += 2
                continue
            if ch == "`":
                out.append(ch)
                in_template_text = False
                can_regex = False
                i += 1
                continue
            if ch == "$" and i + 1 < n and source[i + 1] == "{":
                out.append("${")
                template_braces.append(0)
                in_template_text = False
                can_regex = True
                i += 2
                continue
            if source.startswith("<!--", i):
                end = source.find("-->", i + 4)
                if end != -1:
                    out.append("\n" * source[i : end + 3].count("\n"))
                    i = end + 3
                    continue
            out.append(ch)
            i += 1
            continue

        # Line comment //
        if ch == "/" and i + 1 < n and source[i + 1] == "/":
            nl = source.find("\n", i + 2)
            if nl == -1:
                break
            out.append("\n")
            i = nl + 1
            continue

        # Block comment /* ... */
        if ch == "/" and i + 1 < n and source[i + 1] == "*":
            end = source.find("*/", i + 2)
            if end == -1:
                out.append("\n" * source[i:].count("\n"))
                break
            out.append("\n" * source[i : end + 2].count("\n"))
            i = end + 2
            continue

        # Single- or double-quoted string literal
        if ch in ("'", '"'):
            quote = ch
            start = i
            i += 1
            while i < n:
                c = source[i]
                if c == "\\" and i + 1 < n:
                    i += 2
                    continue
                if c == quote:
                    i += 1
                    break
                if c == "\n":
                    break
                i += 1
            out.append(source[start:i])
            can_regex = False
            continue

        # Template literal start
        if ch == "`":
            out.append(ch)
            in_template_text = True
            i += 1
            continue

        # Regex literal /.../flags (only in expression-start positions; never spans newline)
        if ch == "/" and can_regex:
            j = i + 1
            in_class = False
            closed = False
            while j < n:
                c = source[j]
                if c == "\\" and j + 1 < n and source[j + 1] != "\n":
                    j += 2
                    continue
                if c == "\n":
                    break
                if c == "[":
                    in_class = True
                elif c == "]":
                    in_class = False
                elif c == "/" and not in_class:
                    closed = True
                    j += 1
                    break
                j += 1
            if closed:
                while j < n and source[j].isalpha():
                    j += 1
                out.append(source[i:j])
                i = j
                can_regex = False
                continue

        # Track nested braces inside template `${...}` expressions
        if template_braces:
            if ch == "{":
                template_braces[-1] += 1
                out.append(ch)
                can_regex = True
                i += 1
                continue
            if ch == "}":
                if template_braces[-1] == 0:
                    template_braces.pop()
                    out.append(ch)
                    in_template_text = True
                    i += 1
                    continue
                template_braces[-1] -= 1
                out.append(ch)
                can_regex = True
                i += 1
                continue

        # Identifier / keyword tracking for regex disambiguation
        if ch.isalpha() or ch in ("_", "$"):
            start = i
            i += 1
            while i < n and (source[i].isalnum() or source[i] in ("_", "$")):
                i += 1
            word = source[start:i]
            out.append(word)
            can_regex = word in _REGEX_PREFIX_KEYWORDS
            continue

        # Update/decrement operators `++` / `--` leave an expression value (cannot precede regex)
        if ch in ("+", "-") and i + 1 < n and source[i + 1] == ch:
            out.append(source[i : i + 2])
            can_regex = False
            i += 2
            continue

        if not ch.isspace():
            can_regex = ch in _REGEX_PREFIX_CHARS

        out.append(ch)
        i += 1

    return "".join(out)


def _load_locale(locale: str, errors: list[str]) -> tuple[set[str], dict[str, str]]:
    loc_dir = LOCALES_DIR / locale
    if not loc_dir.is_dir():
        errors.append(f"Missing locale directory: {loc_dir.relative_to(ROOT)}")
        return set(), {}
    files = sorted(loc_dir.glob("*.json"))
    file_names = {f.name for f in files}
    catalogue: dict[str, str] = {}
    for path in files:
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            errors.append(f"Invalid JSON in {path.relative_to(ROOT)}: {exc}")
            continue
        if not isinstance(raw, dict):
            errors.append(f"Expected JSON object in {path.relative_to(ROOT)}")
            continue
        for key, value in raw.items():
            if not isinstance(key, str) or not key.strip():
                errors.append(f"Invalid key {key!r} in {path.relative_to(ROOT)}")
                continue
            if key in catalogue:
                errors.append(f"Duplicate key {key!r} in {path.relative_to(ROOT)}")
            if not isinstance(value, str) or not value.strip():
                errors.append(f"Empty or non-string value for {key!r} in {path.relative_to(ROOT)}")
                continue
            if ENTITY_RE.search(value):
                errors.append(
                    f"HTML entity found in {path.relative_to(ROOT)}[{key!r}]: {value!r} "
                    "(use plain characters; htmlMsg escapes templates automatically)"
                )
            catalogue[key] = value
    return file_names, catalogue


def _declared_languages(errors: list[str]) -> list[str]:
    backend_src = (ROOT / "backend" / "viewer" / "i18n.py").read_text(encoding="utf-8")
    frontend_src = (ROOT / "frontend" / "i18n.js").read_text(encoding="utf-8")

    be_match = re.search(r"LANGUAGES\s*=\s*\(([^)]+)\)", backend_src)
    fe_match = re.search(r"export const LANGUAGES\s*=\s*\[([^\]]+)\]", frontend_src)
    if not be_match or not fe_match:
        errors.append("Could not parse LANGUAGES declaration in backend/viewer/i18n.py or frontend/i18n.js")
        return [DEFAULT_LOCALE]

    be_langs = [
        DEFAULT_LOCALE if tok.strip() == "DEFAULT" else tok.strip().strip("\"'")
        for tok in be_match.group(1).split(",")
        if tok.strip()
    ]
    fe_langs = [tok.strip().strip("\"'") for tok in fe_match.group(1).split(",") if tok.strip()]
    if be_langs != fe_langs:
        errors.append(f"LANGUAGES mismatch: backend={be_langs} vs frontend={fe_langs}")
    if DEFAULT_LOCALE not in be_langs:
        errors.append(f"Default locale {DEFAULT_LOCALE!r} missing from LANGUAGES")
    return be_langs


def _check_source_references(base_keys: set[str], errors: list[str]) -> None:
    html = (ROOT / "frontend" / "index.html").read_text(encoding="utf-8")
    for m in re.finditer(r'data-i18n(?:-[a-z-]+)?=["\']([^"\']+)["\']', html):
        key = m.group(1)
        if key not in base_keys:
            errors.append(f"Missing key in zh-CN referenced by frontend/index.html: {key!r}")

    for path in sorted((ROOT / "frontend").rglob("*.js")):
        text = path.read_text(encoding="utf-8")
        rel = path.relative_to(ROOT).as_posix()
        for m in re.finditer(r'\b(?:trText|htmlMsg)\(\s*["\']([^"\']+)["\']', text):
            key = m.group(1)
            if key not in base_keys:
                errors.append(f"Missing key in zh-CN referenced by {rel}: {key!r}")

    for path in sorted((ROOT / "backend" / "viewer").glob("*.py")):
        text = path.read_text(encoding="utf-8")
        for m in re.finditer(r'\bmsg\(\s*["\']([^"\']+)["\']', text):
            key = m.group(1)
            if key not in base_keys:
                errors.append(f"Missing key in zh-CN referenced by backend/viewer/{path.name}: {key!r}")


def _check_js_source(
    source: str,
    rel_label: str,
    errors: list[str],
    allow_patterns: tuple[str, ...] = (),
) -> None:
    stripped = _strip_js_comments(source)
    raw_lines = source.splitlines()
    for lineno, cleaned in enumerate(stripped.splitlines(), 1):
        for pat in allow_patterns:
            cleaned = re.sub(pat, "", cleaned)
        if CJK_OR_PUNCT_RE.search(cleaned):
            raw = raw_lines[lineno - 1].strip()[:80] if lineno <= len(raw_lines) else cleaned.strip()[:80]
            kind = "Hardcoded CJK" if CJK_RE.search(cleaned) else "Hardcoded CJK punctuation"
            errors.append(f"{kind} in {rel_label}:{lineno}: {raw}")


def _check_hardcoded_cjk(errors: list[str]) -> None:
    html_path = ROOT / "frontend" / "index.html"
    html_no_comments = re.sub(r"<!--.*?-->", "", html_path.read_text(encoding="utf-8"), flags=re.S)
    for pat in ALLOWED_HTML_PATTERNS:
        html_no_comments = re.sub(pat, "", html_no_comments)
    if CJK_OR_PUNCT_RE.search(html_no_comments):
        errors.append("Hardcoded CJK text or punctuation found in frontend/index.html (use data-i18n attributes)")

    for path in sorted((ROOT / "frontend" / "styles").glob("*.css")):
        in_block = False
        for lineno, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
            cleaned = line
            if in_block:
                if "*/" in cleaned:
                    cleaned = cleaned.split("*/", 1)[1]
                    in_block = False
                else:
                    continue
            cleaned = re.sub(r"/\*.*?\*/", "", cleaned)
            if "/*" in cleaned:
                cleaned = cleaned.split("/*", 1)[0]
                in_block = True
            # Allow CSS var(--i18n-..., "fallback")
            cleaned = re.sub(r'var\(--i18n-[a-z0-9-]+,\s*"[^"]*"\)', "", cleaned)
            if CJK_OR_PUNCT_RE.search(cleaned):
                kind = "Hardcoded CJK" if CJK_RE.search(cleaned) else "Hardcoded CJK punctuation"
                errors.append(f"{kind} in frontend/styles/{path.name}:{lineno}: {line.strip()[:80]}")

    for path in sorted((ROOT / "frontend").rglob("*.js")):
        rel_fe = path.relative_to(ROOT / "frontend").as_posix()
        allow_patterns = ALLOWED_JS_FILES.get(rel_fe, ALLOWED_JS_FILES.get(path.name, ()))
        _check_js_source(
            path.read_text(encoding="utf-8"),
            path.relative_to(ROOT).as_posix(),
            errors,
            allow_patterns=allow_patterns,
        )

    for path in sorted((ROOT / "backend" / "viewer").glob("*.py")):
        if path.name in ALLOWED_PY_FILES:
            continue
        source = path.read_text(encoding="utf-8")
        tree = ast.parse(source, filename=str(path))
        docstring_nodes: set[int] = set()
        for node in ast.walk(tree):
            if isinstance(node, (ast.Module, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
                if node.body and isinstance(node.body[0], ast.Expr) and isinstance(node.body[0].value, ast.Constant):
                    docstring_nodes.add(id(node.body[0].value))
        check_re = CJK_RE if path.name in ALLOWED_PY_PUNCT_FILES else CJK_OR_PUNCT_RE
        for node in ast.walk(tree):
            if isinstance(node, ast.Constant) and isinstance(node.value, str) and id(node) not in docstring_nodes:
                val = re.sub(r"--[^\n]*", "", node.value) if "CREATE TABLE" in node.value else node.value
                if check_re.search(val):
                    kind = "Hardcoded CJK string" if CJK_RE.search(val) else "Hardcoded CJK punctuation"
                    errors.append(
                        f"{kind} in backend/viewer/{path.name}:{node.lineno}: {node.value[:60]!r}"
                    )


def _check_guides(languages: list[str], errors: list[str]) -> None:
    for loc in languages:
        doc = ROOT / "docs" / ("README.md" if loc == DEFAULT_LOCALE else f"guide.{loc}.md")
        if not doc.is_file():
            errors.append(f"Missing guide document for locale {loc!r}: {doc.relative_to(ROOT)}")
            continue
        text = doc.read_text(encoding="utf-8")
        if "\n## " not in text:
            errors.append(f"Guide document {doc.relative_to(ROOT)} has no '## ' section headings")


def validate() -> tuple[list[str], dict[str, dict[str, list[str]]]]:
    errors: list[str] = []
    report: dict[str, dict[str, list[str]]] = {}

    languages = _declared_languages(errors)
    base_files, base_cat = _load_locale(DEFAULT_LOCALE, errors)
    base_keys = set(base_cat)

    for loc in languages:
        if loc == DEFAULT_LOCALE:
            continue
        loc_files, loc_cat = _load_locale(loc, errors)
        if loc_files != base_files:
            missing_files = sorted(base_files - loc_files)
            extra_files = sorted(loc_files - base_files)
            if missing_files:
                errors.append(f"Locale {loc} missing files: {missing_files}")
            if extra_files:
                errors.append(f"Locale {loc} has extra files: {extra_files}")

        loc_keys = set(loc_cat)
        missing = sorted(base_keys - loc_keys)
        extra = sorted(loc_keys - base_keys)
        mismatched = []
        for key in sorted(base_keys & loc_keys):
            if set(SLOT_RE.findall(base_cat[key])) != set(SLOT_RE.findall(loc_cat[key])):
                mismatched.append(key)
        report[loc] = {"missing": missing, "extra": extra, "placeholder_mismatch": mismatched}
        if missing:
            errors.append(f"Locale {loc} missing {len(missing)} keys (e.g. {missing[:8]})")
        if extra:
            errors.append(f"Locale {loc} has {len(extra)} extra keys (e.g. {extra[:8]})")
        if mismatched:
            errors.append(f"Locale {loc} has {len(mismatched)} placeholder mismatches (e.g. {mismatched[:8]})")

    _check_source_references(base_keys, errors)
    _check_hardcoded_cjk(errors)
    _check_guides(languages, errors)
    return errors, report


def main() -> int:
    parser = argparse.ArgumentParser(description="Validate Encore localization assets.")
    parser.add_argument("--json", action="store_true", help="Print structured JSON summary.")
    args = parser.parse_args()

    errors, report = validate()
    if args.json:
        print(json.dumps({"ok": not errors, "errors": errors, "locales": report}, ensure_ascii=False, indent=2))
    elif errors:
        print(f"i18n check failed with {len(errors)} issue(s):", file=sys.stderr)
        for item in errors:
            print(f"  - {item}", file=sys.stderr)
    else:
        print(f"i18n check passed ({len(report) + 1} locales verified).")
    return 1 if errors else 0


if __name__ == "__main__":
    raise SystemExit(main())
