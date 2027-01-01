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

# Narrow allowlist for intentional, non-UI CJK strings in JS/CSS/Python source.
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


def _strip_js_comments(line: str) -> str:
    line = re.sub(r"/\*.*?\*/", "", line)
    line = re.sub(r"<!--.*?-->", "", line)
    # Avoid stripping :// in URLs
    return re.sub(r"(?<!:)//.*$", "", line)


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

    for path in sorted((ROOT / "frontend").glob("*.js")):
        text = path.read_text(encoding="utf-8")
        for m in re.finditer(r'\b(?:trText|htmlMsg)\(\s*["\']([^"\']+)["\']', text):
            key = m.group(1)
            if key not in base_keys:
                errors.append(f"Missing key in zh-CN referenced by frontend/{path.name}: {key!r}")

    for path in sorted((ROOT / "backend" / "viewer").glob("*.py")):
        text = path.read_text(encoding="utf-8")
        for m in re.finditer(r'\bmsg\(\s*["\']([^"\']+)["\']', text):
            key = m.group(1)
            if key not in base_keys:
                errors.append(f"Missing key in zh-CN referenced by backend/viewer/{path.name}: {key!r}")


def _check_hardcoded_cjk(errors: list[str]) -> None:
    html_path = ROOT / "frontend" / "index.html"
    html_no_comments = re.sub(r"<!--.*?-->", "", html_path.read_text(encoding="utf-8"), flags=re.S)
    if CJK_RE.search(html_no_comments):
        errors.append("Hardcoded CJK text found in frontend/index.html (use data-i18n attributes)")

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
            if CJK_RE.search(cleaned):
                errors.append(f"Hardcoded CJK in frontend/styles/{path.name}:{lineno}: {line.strip()[:80]}")

    for path in sorted((ROOT / "frontend").glob("*.js")):
        allow_patterns = ALLOWED_JS_FILES.get(path.name, ())
        in_block = False
        for lineno, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
            cleaned = line
            if in_block:
                if "*/" in cleaned:
                    cleaned = cleaned.split("*/", 1)[1]
                    in_block = False
                else:
                    continue
            cleaned = _strip_js_comments(cleaned)
            if "/*" in cleaned:
                cleaned = cleaned.split("/*", 1)[0]
                in_block = True
            for pat in allow_patterns:
                cleaned = re.sub(pat, "", cleaned)
            if CJK_RE.search(cleaned):
                errors.append(f"Hardcoded CJK in frontend/{path.name}:{lineno}: {line.strip()[:80]}")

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
        for node in ast.walk(tree):
            if isinstance(node, ast.Constant) and isinstance(node.value, str) and id(node) not in docstring_nodes:
                val = re.sub(r"--[^\n]*", "", node.value) if "CREATE TABLE" in node.value else node.value
                if CJK_RE.search(val):
                    errors.append(
                        f"Hardcoded CJK string in backend/viewer/{path.name}:{node.lineno}: {node.value[:60]!r}"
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
