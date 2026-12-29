"""Render the shipped user manual locally, with no remote scripts or fonts."""
from __future__ import annotations

from fastapi import HTTPException
from fastapi.responses import HTMLResponse
from markdown import Markdown
from markdown.extensions.toc import slugify_unicode

from config import WORKSPACE_DIR


def render_guide() -> HTMLResponse:
    path = WORKSPACE_DIR / "docs" / "README.md"
    try:
        source = path.read_text(encoding="utf-8")
    except OSError as exc:
        raise HTTPException(404, "找不到使用手册，请检查 docs 目录") from exc
    # The file's first two paragraphs are its Markdown title and repository navigation.
    _, _, article = source.partition("\n## ")
    md = Markdown(extensions=["tables", "toc"], extension_configs={
        "toc": {"slugify": slugify_unicode, "toc_depth": "2"},
    })
    body = md.convert("## " + article)
    return HTMLResponse(f"""<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Encore · 使用手册</title>
<link rel="stylesheet" href="/static/styles/guide.css">
<body>
<header><a href="/">Encore</a><span>使用手册</span><small>LISTENING GUIDE</small></header>
<div class="page">
<nav aria-label="目录">{md.toc}</nav>
<main>{body}
<footer>更多启动与批处理选项见项目内的 <code>docs/cli.md</code>。</footer>
</main>
</div>
</body></html>""", headers={
        "Cache-Control": "no-store",
        "Content-Security-Policy": "default-src 'none'; style-src 'self'; font-src 'self'; base-uri 'none'; frame-ancestors 'none'",
        "Referrer-Policy": "no-referrer",
    })
