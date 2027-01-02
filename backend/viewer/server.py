"""FastAPI server for Encore — Local Music Constellation & Discovery Viewer."""

from __future__ import annotations

import argparse
import base64
import csv
import gzip
import hashlib
import io
import json
import logging
import os
import random
import re
import socket
import sqlite3
import subprocess
import sys
import threading
import uuid
import urllib.request
import webbrowser
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any
from urllib.parse import quote, urlsplit

import anyio
from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

if (backend_dir := str(Path(__file__).resolve().parent.parent)) not in sys.path:
    sys.path.insert(0, backend_dir)

from audio_decrypt import DecryptorNotFoundError, has_decryptor, is_common_audio_ext
from config import DATABASE_DIR, DEFAULT_CACHE_DIR, DEFAULT_DB_PATH, WORKSPACE_DIR, cache_for_database
from gemini_api import mask_secret, proxy_secrets
from viewer import spectrum
from viewer.control import (
    _require_loopback,
    get_api_key_value,
    is_testclient_request,
    load_settings,
    router as control_router,
    stop_task,
    task_active,
)
from viewer.engine import IMAGE_MEAN_MODEL, MusicEngine
from viewer.guide import render_guide
from viewer.i18n import DEFAULT, LANGUAGES, language, messages, msg
from viewer.media import MediaCache, guess_audio_mime
from viewer.user_store import UserStore, annotated_ids

STATIC_DIR = WORKSPACE_DIR / "frontend"
CACHE_DIR = DEFAULT_CACHE_DIR
_reload_lock = threading.Lock()
log = logging.getLogger(__name__)
USER_DB_PATH = DATABASE_DIR / "viewer_user.db"

engine: MusicEngine | None = None
user_store: UserStore | None = None
media_cache: MediaCache | None = None


def _get_engine() -> MusicEngine:
    assert engine is not None
    return engine.localized()


def _get_store() -> UserStore:
    assert user_store is not None
    return user_store


def _get_media() -> MediaCache:
    assert media_cache is not None
    return media_cache


def refresh_catalogue() -> bool:
    """Build a consistent snapshot in a worker. Requests keep using the last good one."""
    global engine
    with _reload_lock:
        db_path = getattr(app.state, "db_path", DEFAULT_DB_PATH)
        try:
            if engine is not None and engine.n and not db_path.is_file():
                raise FileNotFoundError("Catalogue disappeared during reload")
            updated = MusicEngine(db_path=db_path, cache_dir=CACHE_DIR)
        except Exception:
            log.exception("Could not refresh catalogue")
            app.state.index_error = "api.server.001"
            return False
        updated.revision = uuid.uuid4().hex
        engine = updated
        app.state.revision = updated.revision
        app.state.index_error = ""
        return True


@asynccontextmanager
async def lifespan(app: FastAPI):
    global engine, user_store, media_cache, CACHE_DIR
    db_path = getattr(app.state, "db_path", DEFAULT_DB_PATH).resolve()
    app.state.db_path = db_path
    app.state.library_id = _library_id(db_path)
    app.state.default_library = db_path == DEFAULT_DB_PATH.resolve()
    CACHE_DIR = cache_for_database(db_path)
    user_path = USER_DB_PATH if app.state.default_library else db_path.with_name(f"{db_path.stem}.user.db")
    app.state.user_error = ""
    try:
        user_store = UserStore(user_path)
        user_store.stats()
    except (OSError, sqlite3.Error):
        log.exception("Personal library unavailable. Running without personal data.")
        app.state.user_error = "api.server.002"
        user_store = UserStore(None)
    media_cache = MediaCache(CACHE_DIR / "covers")
    app.state.refresh_catalogue = refresh_catalogue
    engine = None
    if not refresh_catalogue():
        engine = MusicEngine(db_path=db_path, cache_dir=CACHE_DIR, empty=True)
    print(f"[Encore] 已加载 {engine.n} 首歌，含 {engine.tagged_count} 首标签和 {engine.emb_count} 首向量。")
    if url := getattr(app.state, "open_url", ""):
        threading.Timer(0.35, webbrowser.open, args=[url]).start()
    try:
        yield
    finally:
        stop_task(wait_timeout=3.0)
        user_store.close()


app = FastAPI(title="Encore", lifespan=lifespan)
app.include_router(control_router)
app.add_api_route("/guide", render_guide, methods=["GET"], include_in_schema=False)

_LOCAL_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})
_MUTATING_METHODS = frozenset({"POST", "PUT", "DELETE", "PATCH"})
_ALLOWED_FETCH_SITES = frozenset({"same-origin", "none"})


def _default_port(scheme: str) -> int | None:
    if scheme == "http":
        return 80
    if scheme == "https":
        return 443
    return None


def _parse_host_port(host_header: str, scheme: str) -> tuple[str, int] | None:
    raw = (host_header or "").strip()
    default_port = _default_port((scheme or "").strip().lower())
    if not raw or default_port is None:
        return None
    if any(ch in raw for ch in (" ", "\t", "\r", "\n", "/", "?", "#", "@", "\\")) or raw.endswith(":"):
        return None
    try:
        parsed = urlsplit(f"http://{raw}")
        port = parsed.port
    except ValueError:
        return None
    if (
        not parsed.hostname
        or parsed.username is not None
        or parsed.password is not None
        or parsed.path
        or parsed.query
        or parsed.fragment
    ):
        return None
    effective_port = default_port if port is None else port
    if not (1 <= effective_port <= 65535):
        return None
    return parsed.hostname.lower(), effective_port


def _parse_origin(origin_header: str) -> tuple[str, str, int] | None:
    raw = (origin_header or "").strip()
    if not raw or any(ch in raw for ch in (" ", "\t", "\r", "\n", "\\", "?", "#")):
        return None
    try:
        parsed = urlsplit(raw)
        port = parsed.port
    except ValueError:
        return None
    scheme = (parsed.scheme or "").lower()
    default_port = _default_port(scheme)
    if (
        default_port is None
        or not parsed.hostname
        or parsed.username is not None
        or parsed.password is not None
        or parsed.path
        or parsed.query
        or parsed.fragment
        or parsed.netloc.endswith(":")
    ):
        return None
    effective_port = default_port if port is None else port
    if not (1 <= effective_port <= 65535):
        return None
    return scheme, parsed.hostname.lower(), effective_port


@app.get("/api/i18n/{locale}")
def api_messages(locale: str):
    if locale not in LANGUAGES:
        raise HTTPException(404)
    return JSONResponse(messages(locale), headers={"Cache-Control": "no-store"})


@app.middleware("http")
async def _request_context(request: Request, call_next):
    locale = request.headers.get("x-encore-language")
    if request.url.path == "/guide":
        locale = request.query_params.get("lang", locale)
    token = language.set(locale if locale in LANGUAGES else DEFAULT)
    try:
        response = await _security_and_cache_headers(request, call_next)
        if request.url.path.startswith("/api/"):
            response.headers.add_vary_header("X-Encore-Language")
        return response
    finally:
        language.reset(token)


def _apply_security_headers(resp: Response) -> Response:
    resp.headers.setdefault("X-Content-Type-Options", "nosniff")
    resp.headers.setdefault("X-Frame-Options", "DENY")
    content_type = (resp.headers.get("content-type") or "").split(";", 1)[0].strip().lower()
    if content_type == "text/html" and "content-security-policy" not in resp.headers:
        resp.headers["Content-Security-Policy"] = "frame-ancestors 'none'"
    return resp


async def _security_and_cache_headers(request: Request, call_next):
    allowed = set(_LOCAL_HOSTS)
    if is_testclient_request(request):
        allowed.add("testserver")
    extra_host = (getattr(request.app.state, "allowed_host", "") or "").strip()
    wildcard_bind = extra_host in ("0.0.0.0", "::")
    if extra_host and not wildcard_bind:
        allowed.add(extra_host.strip("[]").lower())

    req_scheme = (request.url.scheme or "").strip().lower()
    host_headers = request.headers.getlist("host")
    parsed_host: tuple[str, int] | None = None
    if len(host_headers) > 1:
        return _apply_security_headers(JSONResponse({"detail": "Forbidden host header"}, status_code=403))
    if len(host_headers) == 1:
        raw_host = host_headers[0].strip()
        if raw_host:
            parsed_host = _parse_host_port(raw_host, req_scheme)
            if parsed_host is None or (not wildcard_bind and parsed_host[0] not in allowed):
                return _apply_security_headers(JSONResponse({"detail": "Forbidden host header"}, status_code=403))

    library = request.headers.get("x-encore-library")
    if library and library != getattr(request.app.state, "library_id", None):
        return _apply_security_headers(JSONResponse({"detail": msg("api.server.003")}, status_code=409))

    if request.method in _MUTATING_METHODS:
        sec_sites = request.headers.getlist("sec-fetch-site")
        if sec_sites:
            if len(sec_sites) > 1 or sec_sites[0].strip().lower() not in _ALLOWED_FETCH_SITES:
                return _apply_security_headers(JSONResponse({"detail": "Cross-site request blocked"}, status_code=403))

        origins = request.headers.getlist("origin")
        if origins:
            parsed_origin = _parse_origin(origins[0]) if len(origins) == 1 else None
            if (
                parsed_origin is None
                or parsed_host is None
                or parsed_origin != (req_scheme, parsed_host[0], parsed_host[1])
            ):
                return _apply_security_headers(JSONResponse({"detail": "Cross-origin request blocked"}, status_code=403))

        if getattr(request.app.state, "user_error", "") and request.url.path.startswith(("/api/user/", "/api/playlists/")):
            return _apply_security_headers(JSONResponse({"detail": msg(request.app.state.user_error)}, status_code=503))

    resp = await call_next(request)
    p = request.url.path
    if p == "/" or p.startswith("/static/"):
        resp.headers["Cache-Control"] = "no-store, must-revalidate"
    return _apply_security_headers(resp)


def _attach_note(track_dict: dict[str, Any], notes_map: dict[int, dict[str, Any]]) -> dict[str, Any]:
    n = notes_map.get(int(track_dict["id"]))
    track_dict["user"] = n if n else {"favorite": False, "important": False, "note": "", "updated_at": None}
    return track_dict


# ------------------------------------------------------------------
# Core API Endpoints
# ------------------------------------------------------------------
@app.get("/api/meta")
def api_meta():
    eng = _get_engine()
    store = _get_store()
    data = eng.get_catalog_meta()
    data["library_id"] = getattr(app.state, "library_id", "")
    data["default_library"] = getattr(app.state, "default_library", False)
    data["revision"] = getattr(eng, "revision", "")
    data["result_scope"] = True
    data["index_error"] = msg(getattr(app.state, "index_error", ""))
    data["user_error"] = msg(getattr(app.state, "user_error", ""))
    data["task_active"] = task_active()
    data["user_stats"] = store.stats()
    data["spectrum_ids"] = spectrum.available_ids(CACHE_DIR / "spectra", eng.tracks, eng.id_to_idx)
    return data


@app.get("/api/home")
def api_home(
    playlist_id: int | None = None,
    seed: str | None = None,
    shelf_count: int = Query(10, ge=4, le=20),
):
    from viewer.home import build_home_payload

    eng = _get_engine()
    store = _get_store()
    default_features = (
        DATABASE_DIR / "sound_features.json"
        if getattr(app.state, "default_library", False) else eng.db_path.with_suffix(".features.json")
    )
    features_path = getattr(app.state, "sound_features_path", default_features)
    return build_home_payload(
        eng,
        notes_map=store.get_all_notes(),
        playlists=store.list_playlists(playlist_id) if playlist_id is not None else [],
        playlist_id=playlist_id,
        seed=seed,
        shelf_count=shelf_count,
        features_path=features_path,
    )


@app.get("/api/random")
def api_random(cluster_id: int | None = None, playlist_id: int | None = None):
    eng = _get_engine()
    if eng.n == 0:
        raise HTTPException(404, msg("api.server.004"))
    allowed = _get_store().playlist_ids(playlist_id)
    pool = [
        i
        for i, t in enumerate(eng.tracks)
        if (cluster_id is None or t["cluster_id"] == cluster_id)
        and (allowed is None or t["id"] in allowed)
    ]
    if not pool:
        raise HTTPException(404, msg("api.server.005"))
    idx = random.choice(pool)
    return {"track": eng.brief_track(idx)}


@app.get("/api/search")
def api_search(q: str = "", limit: int = Query(24, ge=1, le=80), playlist_id: int | None = None):
    eng, store = _get_engine(), _get_store()
    allowed = store.playlist_ids(playlist_id)
    notes = store.get_all_notes()
    items = [_attach_note(t, notes) for t in eng.search_tracks(q, limit=limit, allowed_ids=allowed)]
    return {"items": items}


@app.get("/api/track/{track_id}")
def api_track(track_id: int):
    eng = _get_engine()
    store = _get_store()
    prof = eng.full_profile(track_id)
    if prof is None:
        raise HTTPException(404, "Track not found")
    prof["user"] = store.get_track_note(track_id)
    return prof


@app.get("/api/track/{track_id}/tags")
def api_track_tags(track_id: int, revision: str):
    eng = _get_engine()
    if revision != eng.revision:
        raise HTTPException(409, msg("api.server.007"))
    if track_id not in eng.id_to_idx:
        raise HTTPException(404, msg("api.server.026"))
    return {"items": eng.facets.track_tags(track_id, eng)}


@app.get("/api/roam/{track_id}")
def api_roam(
    track_id: int,
    lens: str = "hybrid",
    exclude_same_artist: bool = True,
    limit: int = Query(8, ge=3, le=12),
    exclude: str = "",
    playlist_id: int | None = None,
):
    eng = _get_engine()
    store = _get_store()
    valid_lenses = {"hybrid", "vector", "mood", "timbre", "groove", "contrast"}
    if lens not in valid_lenses:
        lens = "hybrid"
    exc_ids = set()
    if exclude.strip():
        for part in exclude.split(","):
            if part.strip().isdigit():
                exc_ids.add(int(part.strip()))
    fb_map = store.get_feedback_map(track_id)
    allowed = store.playlist_ids(playlist_id)
    res = eng.get_neighbors(
        track_id=track_id,
        lens=lens,
        exclude_same_artist=exclude_same_artist,
        limit=limit,
        exclude_ids=exc_ids,
        feedback_map=fb_map,
        allowed_ids=allowed,
    )
    if res is None:
        raise HTTPException(404, "Track not found")
    notes = store.get_all_notes()
    _attach_note(res["center"], notes)
    for nb in res["neighbors"]:
        _attach_note(nb["track"], notes)
    return res


@app.get("/api/bridge")
def api_bridge(
    src: int,
    dst: int,
    avoid_same_artist: bool = True,
    alt: int = Query(0, ge=0, le=5),
    playlist_id: int | None = None,
):
    eng = _get_engine()
    allowed = _get_store().playlist_ids(playlist_id)
    res = eng.find_bridge(src, dst, avoid_same_artist=avoid_same_artist, alt_seed=alt, allowed_ids=allowed)
    if res is None:
        raise HTTPException(404, "Cannot find a bridge between these tracks")
    return res


@app.get("/api/bridge/random-pair")
def api_bridge_random_pair(playlist_id: int | None = None):
    eng = _get_engine()
    allowed = _get_store().playlist_ids(playlist_id)
    pair = eng.random_distant_pair(allowed_ids=allowed)
    if pair is None:
        raise HTTPException(404, msg("api.server.006"))
    a, b = pair
    return {"src": eng.brief_track(eng.id_to_idx[a]), "dst": eng.brief_track(eng.id_to_idx[b])}


@app.get("/api/galaxy")
def api_galaxy(request: Request):
    data = _get_engine().galaxy_gzip()
    headers = {"Vary": "Accept-Encoding", "Cache-Control": "private, no-store"}
    for option in request.headers.get("accept-encoding", "").lower().split(","):
        coding, _, param = option.strip().partition(";")
        if coding.strip() == "gzip" and not re.fullmatch(r"\s*q\s*=\s*0(?:\.0*)?\s*", param):
            headers["Content-Encoding"] = "gzip"
            break
    else:
        data = gzip.decompress(data)
    return Response(content=data, media_type="application/json", headers=headers)


@app.get("/api/galaxy/projection")
def api_galaxy_projection(method: str = Query("tsne")):
    eng = _get_engine()
    try:
        return eng.get_projection(method)
    except ValueError as exc:
        raise HTTPException(400, str(exc))


@app.get("/api/portrait")
def api_portrait():
    eng = _get_engine()
    store = _get_store()
    data = eng.get_portrait()
    data["user_stats"] = store.stats()
    return data


@app.get("/api/crate")
def api_crate(
    shelf: str = "all",
    shelf_id: str = "",
    playlist_id: int | None = None,
    seed: str | None = None,
    offset: int = Query(0, ge=0),
    limit: int = Query(32, ge=1, le=120),
):
    from viewer.crate import build_crate_payload

    eng = _get_engine()
    store = _get_store()
    return build_crate_payload(
        eng,
        notes_map=store.get_all_notes(),
        playlists=store.playlist_options(playlist_id, int(shelf_id) if shelf == "playlist" and shelf_id.isdigit() else None),
        shelf=shelf,
        shelf_id=shelf_id,
        playlist_id=playlist_id,
        seed=seed,
        offset=offset,
        limit=limit,
    )


@app.get("/api/crate/related/{track_id}")
def api_crate_related(track_id: int, playlist_id: int | None = None):
    from viewer.crate import build_related_sleeves

    eng = _get_engine()
    if track_id not in eng.id_to_idx:
        raise HTTPException(404, "Track not found")
    store = _get_store()
    allowed = store.playlist_ids(playlist_id)
    items = build_related_sleeves(
        eng,
        track_id,
        notes_map=store.get_all_notes(),
        allowed_ids=allowed,
    )
    return {"track_id": track_id, "items": items}


@app.get("/api/showcase")
def api_showcase(
    playlist_id: int | None = None,
    seed: str | None = None,
):
    from viewer.showcase import build_showcase_payload

    eng = _get_engine()
    store = _get_store()
    return build_showcase_payload(
        eng,
        notes_map=store.get_all_notes(),
        playlists=store.playlist_options(playlist_id),
        playlist_id=playlist_id,
        seed=seed,
    )


@app.get("/api/showcase/more")
def api_showcase_more(
    playlist_id: int | None = None,
    page: int = Query(1, ge=1, le=500),
    seed: str | None = None,
):
    from viewer.showcase import build_showcase_more

    eng = _get_engine()
    store = _get_store()
    return build_showcase_more(
        eng,
        notes_map=store.get_all_notes(),
        playlists=store.list_playlists(playlist_id) if playlist_id is not None else [],
        playlist_id=playlist_id,
        page=page,
        seed=seed,
    )


@app.get("/api/artist/{artist_name:path}")
def api_artist(artist_name: str):
    eng = _get_engine()
    store = _get_store()
    res = eng.get_artist_page(artist_name)
    if res is None:
        raise HTTPException(404, "Artist not found")
    notes = store.get_all_notes()
    for t in res["tracks"]:
        _attach_note(t, notes)
    return res


@app.get("/api/album")
def api_album(name: str, artist: str = ""):
    eng = _get_engine()
    store = _get_store()
    res = eng.get_album_page(name, artist_hint=artist)
    if res is None:
        raise HTTPException(404, "Album not found")
    notes = store.get_all_notes()
    for t in res["tracks"]:
        _attach_note(t, notes)
    return res


@app.get("/api/quiz/scene")
def api_quiz_scene():
    return _get_engine().get_scene_quiz()


@app.get("/api/facets/suggest")
def api_facets_suggest(q: str = "", limit: int = Query(18, ge=1, le=40)):
    return {"items": _get_engine().suggest_facets(q, limit=limit)}


@app.get("/api/facets/catalog")
def api_facet_catalog(playlist_id: int | None = None, include_matches: bool = False):
    eng = _get_engine()
    allowed = _get_store().playlist_ids(playlist_id)
    return eng.facets.browser(allowed, eng, include_matches)


class ResultScope(BaseModel):
    """Optional subset from the current library view, evaluated only on this server."""

    playlist_id: int | None = None
    track_ids: set[int] | None = None
    revision: str | None = None

    def resolve(self, eng: MusicEngine, store: UserStore) -> set[int] | None:
        if self.revision is not None and self.revision != eng.revision:
            raise HTTPException(409, msg("api.server.007"))
        allowed = store.playlist_ids(self.playlist_id)
        if self.track_ids is None:
            return allowed
        # An empty selection must stay empty, even if a playlist was deleted.
        ids = self.track_ids.intersection(eng.id_to_idx)
        return ids if allowed is None else allowed & ids


@app.post("/api/facets/catalog")
def api_facet_subset(scope: ResultScope, include_matches: bool = False):
    eng = _get_engine()
    allowed = scope.resolve(eng, _get_store())
    return eng.facets.browser(allowed, eng, include_matches)


@app.get("/api/facets/values")
def api_facet_values(kind: str, key: str):
    eng = _get_engine()
    try:
        return {"revision": eng.revision, "rows": eng.facets.values(kind, key)}
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


class QueryRequest(BaseModel):
    conditions: list[dict[str, Any]] = Field(default_factory=list)
    text: str = ""
    sort: str = "match"
    limit: int = Field(default=100, ge=1, le=400)
    playlist_id: int | None = None


def _query_groups(groups: list[list[dict]], notes: dict[int, dict]) -> list[list[dict]]:
    favorites = None
    resolved = []
    for group in groups:
        conditions = []
        for c in group:
            if c.get("type") == "favorite":
                if favorites is None:
                    favorites = [tid for tid, note in notes.items() if note.get("favorite")]
                c = {**c, "track_ids": favorites}
            conditions.append(c)
        resolved.append(conditions)
    return resolved


@app.post("/api/query")
def api_query(req: QueryRequest):
    eng = _get_engine()
    store = _get_store()
    notes = store.get_all_notes()
    allowed = store.playlist_ids(req.playlist_id)
    conds = _query_groups([req.conditions], notes)[0]
    res = eng.query_tracks(conds, text=req.text, sort=req.sort, limit=req.limit, allowed_ids=allowed)
    for item in res["items"]:
        _attach_note(item, notes)
    return res


class QueryCountsRequest(BaseModel):
    groups: list[list[dict[str, Any]]] = Field(default_factory=list, max_length=24)
    playlist_id: int | None = None


@app.post("/api/query/counts")
def api_query_counts(req: QueryCountsRequest):
    eng = _get_engine()
    store = _get_store()
    notes = store.get_all_notes()
    allowed = store.playlist_ids(req.playlist_id)
    groups = _query_groups(req.groups, notes)
    counts = [eng.query_tracks(conds, limit=0, allowed_ids=allowed)["total"] for conds in groups]
    return {"counts": counts}


class EmbedQueryRequest(ResultScope):
    calibrate_image: bool = True
    local_only: bool = False
    compact: bool = False
    text: str = Field(default="", max_length=4000)
    image_data_url: str | None = None
    limit: int = Field(default=30, ge=1, le=100)


_ALLOWED_IMAGE_MIMES = {"image/png", "image/jpeg", "image/webp", "image/gif"}
_MAX_EMBED_IMAGE_BYTES = 6 * 1024 * 1024


def _decode_image_data_url(data_url: str) -> tuple[bytes, str]:
    m = re.match(r"^data:([a-zA-Z0-9/+.-]+);base64,(.+)$", data_url.strip(), flags=re.DOTALL)
    if not m:
        raise HTTPException(400, msg("api.server.008"))
    mime = m.group(1).lower()
    if mime == "image/jpg":
        mime = "image/jpeg"
    if mime not in _ALLOWED_IMAGE_MIMES:
        raise HTTPException(400, msg("api.server.009", mime))
    try:
        raw = base64.b64decode(m.group(2), validate=True)
    except Exception:
        raise HTTPException(400, msg("api.server.010"))
    if not raw:
        raise HTTPException(400, msg("api.server.011"))
    if len(raw) > _MAX_EMBED_IMAGE_BYTES:
        raise HTTPException(413, msg("api.server.012"))
    return raw, mime


@app.post("/api/query/embed")
async def api_query_embed(req: EmbedQueryRequest, request: Request):
    if not req.local_only:
        _require_loopback(request)
    from embeddings import DEFAULT_EMBED_MODEL, EmbeddingConfig, embed_multimodal_async

    text = (req.text or "").strip()
    image_bytes: bytes | None = None
    image_mime = "image/jpeg"
    if req.image_data_url:
        image_bytes, image_mime = _decode_image_data_url(req.image_data_url)

    if not text and not image_bytes:
        raise HTTPException(400, msg("api.server.013"))

    eng = _get_engine()
    if not eng.n:
        raise HTTPException(400, msg("api.server.014"))
    store = _get_store()
    allowed = await anyio.to_thread.run_sync(req.resolve, eng, store)

    async def local_result(reason: str) -> dict:
        if not text:
            raise HTTPException(400, msg("api.server.015", reason))
        notice = reason + (msg("api.server.016") if image_bytes else "")

        def _run_local() -> list[dict[str, Any]]:
            items = eng.search_local(text, eng.n if req.compact else req.limit, allowed)
            if req.compact:
                return [{"id": item["id"], "hit_reasons": item.get("hit_reasons", [])} for item in items]
            notes = store.get_all_notes()
            for item in items:
                _attach_note(item, notes)
            return items

        items = await anyio.to_thread.run_sync(_run_local)
        return {
            "mode": "local", "model": None, "centered": False, "prompt_tokens": 0,
            "notice": notice,
            "total": len(items), "items": items,
        }

    if req.local_only:
        return await local_result(msg("api.server.017"))
    if not eng.emb_count or (allowed is not None and not any(
        t["has_embedding"] and t["id"] in allowed for t in eng.tracks
    )):
        return await local_result(msg("api.server.018"))
    if eng.embedding_model != DEFAULT_EMBED_MODEL:
        return await local_result(msg("api.server.019"))
    api_key = await anyio.to_thread.run_sync(get_api_key_value)
    if not api_key:
        return await local_result(msg("api.server.020"))

    cfg = await anyio.to_thread.run_sync(load_settings)
    emb_cfg = EmbeddingConfig(
        db_path=eng.db_path,
        model=DEFAULT_EMBED_MODEL,
        dimensions=eng.embed_dim or 3072,
        proxy_url=cfg.proxy or None,
        api_key=api_key,
        timeout_sec=12.0,
        max_retries=0,
    )
    try:
        qvec, prompt_tokens = await embed_multimodal_async(
            text=text or None,
            image_bytes=image_bytes,
            image_mime=image_mime,
            config=emb_cfg,
        )
    except Exception:
        return await local_result(msg("api.server.021"))

    mode = "multimodal" if (text and image_bytes) else ("image" if image_bytes else "text")
    ranking_mode = mode
    if mode == "image" and (not req.calibrate_image or DEFAULT_EMBED_MODEL != IMAGE_MEAN_MODEL):
        ranking_mode = "raw"

    def _rank_embedding() -> tuple[bool, list[dict[str, Any]]]:
        centered = eng.has_modality_centroid(ranking_mode, qvec)
        if req.compact:
            # Only ids and scores leave the engine. Refining a search never resends
            # the image/text and still includes matches beyond the initial page.
            scores, _ = eng.embedding_scores(qvec, allowed_ids=allowed, mode=ranking_mode)
            items = [{"id": eng.tracks[i]["id"], "similarity": float(score)}
                     for i, score in enumerate(scores) if score >= -1]
            items.sort(key=lambda item: -item["similarity"])
        else:
            items = eng.search_by_embedding(qvec, limit=req.limit, allowed_ids=allowed, mode=ranking_mode)
            notes = store.get_all_notes()
            for item in items:
                _attach_note(item, notes)
        return centered, items

    try:
        centered, items = await anyio.to_thread.run_sync(_rank_embedding)
    except ValueError:
        return await local_result(msg("api.server.022"))
    return {
        "mode": mode,
        "model": DEFAULT_EMBED_MODEL,
        "centered": centered,
        "prompt_tokens": prompt_tokens,
        "total": len(items),
        "items": items,
    }


# ------------------------------------------------------------------
# External Playlists (stored in viewer_user.db, read-only against music_tags.db)
# ------------------------------------------------------------------
class PlaylistImportRequest(BaseModel):
    url_or_id: str
    source: str = "auto"


def _import_playlist_impl(raw_url_or_id: str, source: str = "auto") -> dict[str, Any]:
    from viewer.playlists import DOMESTIC_SOURCES, detect_playlist_source, fetch_playlist, match_playlist_tracks

    raw = (raw_url_or_id or "").strip()
    if not raw:
        raise HTTPException(400, msg("api.server.023"))

    src = (source or "auto").strip().lower()
    if src == "auto":
        try:
            src = detect_playlist_source(raw)
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc

    cfg = load_settings()
    attempts: list[str | None]
    if src in DOMESTIC_SOURCES:
        attempts = [None, cfg.proxy] if cfg.proxy else [None]
    else:
        attempts = [cfg.proxy, None] if cfg.proxy else [None]

    remote = None
    last_exc: Exception | None = None
    for proxy_opt in attempts:
        try:
            remote = fetch_playlist(raw, source=src, proxy_url=proxy_opt)
            break
        except json.JSONDecodeError as exc:
            last_exc = exc
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        except Exception as exc:
            last_exc = exc

    if remote is None:
        raw_detail = str(last_exc) if last_exc and str(last_exc) else msg("api.server.024")
        raise HTTPException(502, mask_secret(raw_detail, *proxy_secrets(cfg.proxy)))

    eng = _get_engine()
    res = match_playlist_tracks(remote["tracks"], eng.tracks, source=remote["source"])
    saved = _get_store().upsert_playlist(
        source=remote["source"],
        source_id=remote["source_id"],
        name=remote["name"],
        cover_url=remote.get("cover_url") or "",
        total_count=int(remote["total_count"]),
        matched=res["matched"],
        unmatched=res["unmatched"],
        by_ncm_id=int(res["stats"]["by_ncm_id"]),
        by_meta=int(res["stats"]["by_meta"]),
    )
    out: dict[str, Any] = {
        "playlist": saved,
        "stats": res["stats"],
    }
    if remote.get("warning"):
        out["warning"] = remote["warning"]
    return out


@app.get("/api/playlists")
def api_list_playlists():
    return {"items": _get_store().list_playlists()}


@app.get("/api/playlists/{playlist_id}")
def api_get_playlist(playlist_id: int):
    pl = _get_store().get_playlist(playlist_id)
    if not pl:
        raise HTTPException(404, msg("api.server.025"))
    return pl


@app.post("/api/playlists/import")
def api_import_playlist(req: PlaylistImportRequest):
    return _import_playlist_impl(req.url_or_id, source=req.source)


class NewLocalPlaylist(BaseModel):
    name: str = Field(min_length=1, max_length=64)
    track_id: int | None = None
    track_ids: list[int] | None = Field(default=None, max_length=5000)


class LocalPlaylistTracks(BaseModel):
    track_ids: list[int] = Field(min_length=1, max_length=5000)


def _check_current_track(track_id: int, revision: str):
    eng = _get_engine()
    if revision != eng.revision:
        raise HTTPException(409, msg("api.server.007"))
    if track_id not in eng.id_to_idx:
        raise HTTPException(404, msg("api.server.026"))
    return eng.tracks[eng.id_to_idx[track_id]]


@app.post("/api/playlists/local")
def create_local_playlist(item: NewLocalPlaylist, revision: str):
    if not item.name.strip():
        raise HTTPException(400, msg("smart-lists.019"))
    ids = list(item.track_ids) if item.track_ids is not None else []
    if item.track_id is not None:
        ids.append(item.track_id)
    tracks = []
    for tid in dict.fromkeys(ids):
        _check_current_track(tid, revision)
        tracks.append({"track_id": tid, "match_method": "local"})
    return _get_store().upsert_playlist(
        source="local", source_id=uuid.uuid4().hex, name=item.name.strip(),
        total_count=len(tracks), matched=tracks, unmatched=[],
    )


@app.post("/api/playlists/{playlist_id}/tracks")
def add_local_playlist_tracks(playlist_id: int, item: LocalPlaylistTracks, revision: str):
    ordered = list(dict.fromkeys(item.track_ids))
    for tid in ordered:
        _check_current_track(tid, revision)
    added = _get_store().add_local_tracks(playlist_id, ordered)
    if added is None:
        raise HTTPException(404, msg("api.server.025"))
    return {"added": added, "total": len(ordered)}


@app.post("/api/playlists/{playlist_id}/tracks/{track_id}")
@app.delete("/api/playlists/{playlist_id}/tracks/{track_id}")
def change_local_playlist(request: Request, playlist_id: int, track_id: int, revision: str):
    _check_current_track(track_id, revision)
    changed = _get_store().set_local_track(playlist_id, track_id, add=request.method == "POST")
    if changed is None:
        raise HTTPException(404, msg("api.server.025"))
    return {"changed": changed}


@app.post("/api/reveal/{track_id}")
def reveal_track(request: Request, track_id: int, revision: str):
    # Accept only an indexed track ID from the local viewer. Never take a path from the browser.
    _require_loopback(request)
    if (request.headers.get("X-Encore-Dialog") != "reveal"
            or not request.headers.get("X-Encore-Library")):
        raise HTTPException(403, msg("track.unavailable"))
    track = _check_current_track(track_id, revision)
    try:
        path = Path(track["file_path"]).absolute()
        if not path.is_file():
            raise HTTPException(404, msg("track.unavailable"))
        if sys.platform == "win32":
            command = [str(Path(os.environ.get("SystemRoot", r"C:\Windows")) / "explorer.exe"), "/select,", str(path)]
        elif sys.platform == "darwin":
            command = ["/usr/bin/open", "-R", str(path)]
        else:
            command = ["xdg-open", str(path.parent)]
        proc = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        threading.Thread(target=proc.wait, daemon=True).start()
    except OSError:
        raise HTTPException(400, msg("track.unavailable")) from None
    return {"ok": True}


@app.delete("/api/playlists/{playlist_id}")
def api_delete_playlist(playlist_id: int):
    ok = _get_store().delete_playlist(playlist_id)
    if not ok:
        raise HTTPException(404, msg("api.server.025"))
    return {"ok": True}


# ------------------------------------------------------------------
# Personal Layer (viewer_user.db)
# ------------------------------------------------------------------
class NoteUpdate(BaseModel):
    favorite: bool | None = None
    important: bool | None = None
    note: str | None = None


@app.get("/api/user/history")
def listening_history():
    return _get_store().listening_history(_get_engine().id_to_idx)


@app.post("/api/user/history/{track_id}")
def record_play(track_id: int):
    if track_id not in _get_engine().id_to_idx:
        raise HTTPException(404, msg("api.server.026"))
    return {"item": _get_store().record_play(track_id)}


@app.put("/api/user/history")
def set_history_enabled(enabled: bool):
    _get_store().set_history_enabled(enabled)
    return {"enabled": enabled}


@app.delete("/api/user/history")
def clear_listening_history():
    _get_store().clear_listening_history()
    return {"ok": True}


class SmartPlaylist(BaseModel):
    id: int | None = Field(default=None, gt=0)
    name: str = Field(min_length=1, max_length=64)
    rules: dict[str, Any]


@app.get("/api/user/smart")
def list_smart_playlists():
    return {"items": _get_store().smart_playlists()}


@app.post("/api/user/smart")
def save_smart_playlist(item: SmartPlaylist):
    rules = item.rules
    entries = rules.get("entries")
    if (not item.name.strip() or rules.get("version") != 1 or not isinstance(entries, list)
            or len(json.dumps(rules, ensure_ascii=False)) > 65536):
        raise HTTPException(400, msg("api.server.027"))
    try:
        pid = _get_store().save_smart_playlist(item.id, item.name.strip(), rules)
    except sqlite3.IntegrityError:
        raise HTTPException(409, msg("api.server.028")) from None
    if pid is None:
        raise HTTPException(404, msg("api.server.029"))
    return {"id": pid}


@app.delete("/api/user/smart/{pid}")
def delete_smart_playlist(pid: int):
    _get_store().delete_smart_playlist(pid)
    return {"ok": True}


@app.post("/api/user/track/{track_id}")
def api_update_note(track_id: int, req: NoteUpdate):
    eng = _get_engine()
    if track_id not in eng.id_to_idx:
        raise HTTPException(404, "Track not found")
    store = _get_store()
    updated = store.update_track_note(
        track_id=track_id,
        favorite=req.favorite,
        important=req.important,
        note=req.note,
    )
    return {
        "track_id": track_id, "user": updated,
        "annotated_count": len(annotated_ids(store.get_all_notes(), eng.id_to_idx)),
    }


class FeedbackRequest(BaseModel):
    track_a: int
    track_b: int
    lens: str = "hybrid"
    verdict: int = Field(..., ge=-1, le=1)


@app.post("/api/user/feedback")
def api_set_feedback(req: FeedbackRequest):
    eng = _get_engine()
    if req.track_a not in eng.id_to_idx or req.track_b not in eng.id_to_idx:
        raise HTTPException(404, "Track not found")
    res = _get_store().set_link_feedback(req.track_a, req.track_b, req.verdict, req.lens)
    return res


class RoamLogRequest(BaseModel):
    from_track_id: int | None = None
    to_track_id: int
    lens: str = "hybrid"


@app.post("/api/user/roam")
def api_log_roam(req: RoamLogRequest):
    _get_store().record_roam(req.to_track_id, req.lens, req.from_track_id)
    return {"ok": True}


@app.get("/api/user/favorites")
def api_user_favorites(ids_only: bool = False):
    eng = _get_engine()
    notes = _get_store().get_all_notes()
    if ids_only:
        return {"ids": [tid for tid, note in notes.items() if note["favorite"] and tid in eng.id_to_idx]}
    items = []
    for tid in annotated_ids(notes, eng.id_to_idx):
        t = eng.brief_track(eng.id_to_idx[tid])
        t["user"] = notes[tid]
        items.append(t)
    items.sort(key=lambda x: x["user"]["updated_at"] or "", reverse=True)
    return {"items": items}


@app.post("/api/admin/reload")
def api_admin_reload(request: Request):
    _require_loopback(request)
    if not refresh_catalogue():
        raise HTTPException(503, msg(app.state.index_error))
    eng = _get_engine()
    return {"ok": True, "track_count": eng.n, "tagged_count": eng.tagged_count,
            "clusters": len(eng.clusters), "revision": eng.revision}


@app.post("/api/user/clear-roam-history")
def api_clear_roam_history():
    _get_store().clear_roam_history()
    return {"ok": True}


@app.post("/api/user/clear-feedback")
def api_clear_feedback():
    _get_store().clear_feedback()
    return {"ok": True}


# ------------------------------------------------------------------
# Exports (M3U / CSV)
# ------------------------------------------------------------------
class ExportRequest(BaseModel):
    track_ids: list[int]
    name: str = "encore_playlist"


def _content_disposition(name: str, fallback: str, ext: str) -> str:
    safe = re.sub(r"[^\w\u4e00-\u9fff-]+", "_", name).strip("_") or fallback
    ascii_safe = re.sub(r"[^A-Za-z0-9_-]+", "_", safe).strip("_") or fallback
    if safe == ascii_safe:
        return f'attachment; filename="{ascii_safe}.{ext}"'
    encoded = quote(f"{safe}.{ext}", safe="")
    return f'attachment; filename="{ascii_safe}.{ext}"; filename*=UTF-8\'\'{encoded}'


@app.post("/api/export/m3u")
def api_export_m3u(req: ExportRequest):
    eng = _get_engine()
    lines = ["#EXTM3U", f"#PLAYLIST:{req.name}"]
    for tid in req.track_ids:
        idx = eng.id_to_idx.get(int(tid))
        if idx is None:
            continue
        t = eng.tracks[idx]
        dur = int(round(t["duration_sec"]))
        lines.append(f"#EXTINF:{dur},{t['artist']} - {t['title']}")
        lines.append(t["file_path"])
    content = "\r\n".join(lines) + "\r\n"
    return Response(
        content=content.encode("utf-8-sig"),
        media_type="audio/x-mpegurl; charset=utf-8",
        headers={"Content-Disposition": _content_disposition(req.name, "playlist", "m3u8")},
    )


@app.post("/api/export/csv")
def api_export_csv(req: ExportRequest):
    eng = _get_engine()
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(["ID", msg("api.server.030"), msg("library.015"), msg("library.016"), msg("api.server.031"), "BPM", msg("charts.014"), msg("charts.015"), msg("charts.013"), msg("library.060"), msg("library.021"), msg("map.024"), msg("api.server.032")])
    for tid in req.track_ids:
        idx = eng.id_to_idx.get(int(tid))
        if idx is None:
            continue
        b = eng.brief_track(idx)
        t = eng.tracks[idx]
        writer.writerow([
            t["id"], t["title"], t["artist"], t["album"], round(t["duration_sec"], 1),
            t["bpm"] or "", t["language_zh"], t["era_zh"], t["tonality_zh"],
            t["cluster_name"], b["energy"], b["valence"], t["file_path"],
        ])
    return Response(
        content=buf.getvalue().encode("utf-8-sig"),
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": _content_disposition(req.name, "tracks", "csv")},
    )


# ------------------------------------------------------------------
# Cover Art & Audio Streaming (with Range + optional in-memory plugin decrypt)
# ------------------------------------------------------------------
@app.get("/api/cover/{track_id}")
def api_cover(track_id: int):
    eng = _get_engine()
    idx = eng.id_to_idx.get(track_id)
    if idx is None:
        raise HTTPException(404, "Track not found")
    t = eng.tracks[idx]
    data, mime = _get_media().get_cover(
        track_id=track_id,
        file_path=Path(t["file_path"]),
        title=t["title"],
        artist=t["artist"],
        color_hex=t["cluster_color"],
    )
    headers = {"Cache-Control": "private, no-cache"}
    if mime.split(";", 1)[0].strip().lower() == "image/svg+xml":
        headers["Content-Security-Policy"] = "sandbox; default-src 'none'; style-src 'unsafe-inline'"
    return Response(
        content=data,
        media_type=mime,
        headers=headers,
    )


@app.get("/api/spectrum/{track_id}", response_class=Response)
def api_spectrum(track_id: int):
    eng = _get_engine()
    idx = eng.id_to_idx.get(track_id)
    if idx is None:
        raise HTTPException(404, "Track not found")
    path = Path(eng.tracks[idx]["file_path"])
    try:
        png = spectrum.thumbnail_path(track_id, path, CACHE_DIR / "spectra").read_bytes()
    except OSError:
        # Prepared thumbnails only. Scrolling must never start an audio analysis.
        return Response(status_code=204, headers={"Cache-Control": "no-store"})
    return Response(content=png, media_type="image/png", headers={"Cache-Control": "private, no-cache"})


def _parse_range(range_header: str | None, total_len: int) -> tuple[int, int] | None:
    if not range_header or not range_header.startswith("bytes="):
        return None
    spec = range_header[6:].strip()
    if "," in spec or total_len <= 0:
        return None
    if "-" not in spec:
        return None
    start_s, end_s = spec.split("-", 1)
    try:
        if start_s == "":
            length = int(end_s)
            start = max(0, total_len - length)
            end = total_len - 1
        else:
            start = int(start_s)
            end = int(end_s) if end_s else total_len - 1
    except ValueError:
        return None
    if start >= total_len or start < 0 or end < start:
        return None
    end = min(end, total_len - 1)
    return start, end


def _checked_range(header: str | None, size: int) -> tuple[int, int] | None:
    result = _parse_range(header, size)
    if header and header.startswith("bytes=") and result is None:
        raise HTTPException(416, msg("api.server.033"), headers={"Content-Range": f"bytes */{size}"})
    return result


@app.get("/api/audio/{track_id}")
def api_audio(track_id: int, request: Request, compat: bool = False):
    eng = _get_engine()
    idx = eng.id_to_idx.get(track_id)
    if idx is None:
        raise HTTPException(404, "Track not found")
    t = eng.tracks[idx]
    fpath = Path(t["file_path"])
    if not fpath.is_file():
        raise HTTPException(404, msg("api.server.034"))

    range_header = request.headers.get("range")
    track_ext = t["ext"].lower()
    if compat or not is_common_audio_ext(track_ext):
        if not is_common_audio_ext(track_ext) and not has_decryptor(track_ext):
            raise HTTPException(
                501,
                msg("api.server.035", track_ext),
            )
        try:
            audio_bytes, mime = _get_media().audio_bytes(track_id, fpath, compatible=compat)
        except DecryptorNotFoundError as exc:
            raise HTTPException(501, msg("api.server.036")) from exc
        except Exception as exc:
            raise HTTPException(422, msg("api.server.037")) from exc
        total = len(audio_bytes)
        rng = _checked_range(range_header, total)
        if rng:
            start, end = rng
            return Response(
                content=audio_bytes[start : end + 1],
                status_code=206,
                media_type=mime,
                headers={
                    "Accept-Ranges": "bytes",
                    "Content-Range": f"bytes {start}-{end}/{total}",
                    "Content-Length": str(end - start + 1),
                },
            )
        return Response(
            content=audio_bytes,
            media_type=mime,
            headers={"Accept-Ranges": "bytes", "Content-Length": str(total)},
        )

    # Direct file stream with HTTP Range support
    try:
        total = fpath.stat().st_size
    except OSError:
        raise HTTPException(404, msg("api.server.034")) from None
    mime = guess_audio_mime(fpath)
    rng = _checked_range(range_header, total)

    def iter_file(start: int, end: int):
        chunk = 64 * 1024
        with fpath.open("rb") as f:
            f.seek(start)
            remaining = end - start + 1
            while remaining > 0:
                buf = f.read(min(chunk, remaining))
                if not buf:
                    break
                remaining -= len(buf)
                yield buf

    if rng:
        start, end = rng
        return StreamingResponse(
            iter_file(start, end),
            status_code=206,
            media_type=mime,
            headers={
                "Accept-Ranges": "bytes",
                "Content-Range": f"bytes {start}-{end}/{total}",
                "Content-Length": str(end - start + 1),
            },
        )
    return FileResponse(path=str(fpath), media_type=mime, headers={"Accept-Ranges": "bytes"})


# ------------------------------------------------------------------
# Static SPA
# ------------------------------------------------------------------
if STATIC_DIR.is_dir():
    app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


@app.get("/")
def index():
    idx_file = STATIC_DIR / "index.html"
    if not idx_file.is_file():
        return JSONResponse({"status": "static assets missing"}, status_code=503)
    return FileResponse(str(idx_file))


def _probe_host(host: str) -> str:
    if host in ("0.0.0.0", ""):
        return "127.0.0.1"
    if host == "::":
        return "::1"
    return host


def _url_host(host: str) -> str:
    probe = _probe_host(host).strip("[]")
    return f"[{probe}]" if ":" in probe else probe


def _library_id(db_path: Path) -> str:
    # Distinguish installations and catalogues without returning a private filesystem path.
    paths = (WORKSPACE_DIR, db_path.resolve())
    key = "\0".join(os.path.normcase(str(path)) for path in paths)
    return hashlib.sha256(key.encode("utf-8", "surrogatepass")).hexdigest()[:24]


@app.get("/api/instance")
def api_instance():
    return {"encore": app.state.library_id}


def _is_encore_running(host: str, port: int, db_path: Path, timeout: float = 0.5) -> bool:
    url_host = _url_host(host)
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(f"http://{url_host}:{port}/api/instance", timeout=timeout) as resp:
            return resp.status == 200 and json.loads(resp.read(256)) == {"encore": _library_id(db_path)}
    except (OSError, ValueError):
        return False


def _can_bind(host: str, port: int) -> bool:
    infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    family, socktype, proto, _, sockaddr = infos[0]
    with socket.socket(family, socktype, proto) as sock:
        try:
            sock.bind(sockaddr)
            return True
        except OSError:
            return False


def _resolve_port(host: str, preferred_port: int, auto_port: bool, max_tries: int = 20, *, db_path: Path = DEFAULT_DB_PATH) -> tuple[int | None, bool]:
    """Return (port, already_running). When auto_port is True, scan nearby ports."""
    limit = max_tries if auto_port else 1
    free_port: int | None = None
    for port in range(preferred_port, min(65536, preferred_port + limit)):
        if _can_bind(host, port):
            if free_port is None:
                free_port = port
        elif _is_encore_running(host, port, db_path):
            return port, True
    return free_port, False


def main() -> None:
    import uvicorn

    parser = argparse.ArgumentParser(description="Encore — Local Music Constellation Viewer")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--auto-port", action="store_true", help="Fallback to a nearby free port if busy")
    parser.add_argument("--open", action="store_true", help="Open browser automatically")
    parser.add_argument("--db", type=Path, default=DEFAULT_DB_PATH)
    args = parser.parse_args()

    if not 1 <= args.port <= 65535:
        parser.error("端口必须在 1 到 65535 之间")
    args.db = args.db.expanduser().resolve()
    port, already_running = _resolve_port(args.host, args.port, auto_port=args.auto_port, db_path=args.db)
    if already_running and port is not None:
        url = f"http://{_url_host(args.host)}:{port}/"
        print(f"[Encore] Already running at {url}")
        if args.open:
            webbrowser.open(url)
        return
    if port is None:
        print(
            f"[Encore] ERROR: Port {args.port} on {args.host} is unavailable "
            "(occupied by another process or reserved by Windows). "
            "Try passing --port <other> or --auto-port."
        )
        sys.exit(1)

    app.state.db_path = args.db
    app.state.allowed_host = args.host
    url = f"http://{_url_host(args.host)}:{port}/"
    if port != args.port:
        print(f"[Encore] Port {args.port} is unavailable; using {url} instead.")
    app.state.open_url = url if args.open else ""
    print(f"[Encore] Starting at {url}")
    uvicorn.run(app, host=args.host, port=port, log_level="warning")


if __name__ == "__main__":
    main()
