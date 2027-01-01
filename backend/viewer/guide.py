"""Render the shipped user manual locally, with no remote scripts or fonts."""
from __future__ import annotations

from fastapi import HTTPException
from fastapi.responses import HTMLResponse
from markdown import Markdown
from markdown.extensions.toc import slugify_unicode

from config import WORKSPACE_DIR
from viewer.i18n import DEFAULT, LANGUAGES, language, msg


def render_guide() -> HTMLResponse:
    locale = language.get()
    manual = "README.md" if locale == DEFAULT or locale not in LANGUAGES else f"guide.{locale}.md"
    path = WORKSPACE_DIR / "docs" / manual
    if not path.is_file():
        locale = DEFAULT
        path = path.with_name("README.md")
    try:
        source = path.read_text(encoding="utf-8")
    except OSError as exc:
        raise HTTPException(404, msg("guide.missing")) from exc
    # The file's first two paragraphs are its Markdown title and repository navigation.
    _, _, article = source.partition("\n## ")
    md = Markdown(extensions=["tables", "toc"], extension_configs={
        "toc": {"slugify": slugify_unicode, "toc_depth": "2"},
    })
    body = md.convert("## " + article)
    return HTMLResponse(f"""<!doctype html>
<html lang="{locale}">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Encore · {msg("guide.title")}</title>
<link rel="stylesheet" href="/static/styles/guide.css">
<body>
<header><a href="/">Encore</a><span>{msg("guide.title")}</span><small>LISTENING GUIDE</small></header>
<div class="page">
<nav aria-label="{msg("guide.toc")}">{md.toc}</nav>
<main>{body}
<footer>{msg("guide.cli", "<code>docs/cli.md</code>")}</footer>
</main>
</div>
</body></html>""", headers={
        "Cache-Control": "no-store",
        "Content-Security-Policy": "default-src 'none'; style-src 'self'; font-src 'self'; base-uri 'none'; frame-ancestors 'none'",
        "Referrer-Policy": "no-referrer",
    })
