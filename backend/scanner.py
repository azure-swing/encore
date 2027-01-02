"""Library scanner and cross-format audio deduplicator."""

from __future__ import annotations

import hashlib
import os
import re
from dataclasses import dataclass
from pathlib import Path

import mutagen

from audio_decrypt import (
    has_decryptor,
    is_common_audio_ext,
    is_known_proprietary_ext,
    read_proprietary_metadata,
)
from catalog import eligible_sql
from config import EXCLUDED_DIR_NAMES, MIN_DURATION_SEC, WORKSPACE_DIR, PipelineConfig, resolve_ffmpeg_exe
from metadata import artist_and_title
from local_analysis import prepare_spectra
from task_control import stop_requested
from chorus import scan_missing_chorus
from db import get_connection, utc_now_iso

EXT_PRIORITY = {
    ".flac": 0,
    ".wav": 1,
    ".mp3": 2,
    ".ogg": 3,
    ".m4a": 4,
    ".aac": 5,
    ".wma": 6,
}


@dataclass
class ScannedTrack:
    file_path: str
    file_name: str
    rel_dir: str
    ext: str
    file_size: int
    file_mtime: float
    file_sha256: str
    title: str
    artist: str
    album: str
    duration_sec: float | None
    dedup_key: str


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        while chunk := f.read(1024 * 1024):
            h.update(chunk)
    return h.hexdigest()


def _norm_text(s: str) -> str:
    s = s.lower().strip()
    s = re.sub(r"[／/]+", "/", s)
    s = re.sub(r"[\s_·•・]+", "", s)
    return s


def _norm_artist(s: str) -> str:
    s = s.lower().strip()
    s = re.sub(r"[\s,;、/／&+・·_]+", "", s)
    return s


def _norm_title(s: str) -> str:
    s = s.lower().strip()
    s = re.sub(r"[\s_·•・]+", "", s)
    return s


def _norm_stem(file_name: str) -> str:
    stem = Path(file_name).stem
    # Remove copy suffixes like " (1)", " (2)"
    stem = re.sub(r"\s*\(\d+\)\s*$", "", stem)
    # Remove leading track numbers like "01. " or "01 - "
    stem = re.sub(r"^\d{1,3}[\.\s_-]+", "", stem)
    return _norm_text(stem)


def _tag_values(tags: object, key: str) -> list[str]:
    try:
        raw = tags.get(key) if hasattr(tags, "get") else (tags[key] if key in tags else None)  # type: ignore[index,operator]
    except Exception:
        return []
    if raw is None:
        return []
    if isinstance(raw, (str, bytes)):
        val = raw.decode("utf-8", errors="replace") if isinstance(raw, bytes) else raw
        val = val.strip()
        return [val] if val else []
    if isinstance(raw, (list, tuple)):
        out: list[str] = []
        for item in raw:
            if item is None:
                continue
            text = item.decode("utf-8", errors="replace") if isinstance(item, bytes) else str(item)
            text = text.strip()
            if text:
                out.append(text)
        return out
    text = str(raw).strip()
    return [text] if text else []


def _first_tag(tags: object, key: str) -> str:
    vals = _tag_values(tags, key)
    return vals[0] if vals else ""


def _join_tag(tags: object, key: str) -> str:
    return ",".join(_tag_values(tags, key))


def _extract_metadata(path: Path) -> tuple[str, str, str, float | None]:
    ext = path.suffix.lower()
    if not is_common_audio_ext(ext):
        try:
            meta = read_proprietary_metadata(path) or {}
            title = str(meta.get("musicName") or meta.get("title") or "").strip()
            artists_raw = meta.get("artist") or []
            if isinstance(artists_raw, list):
                parts = []
                for a in artists_raw:
                    if not a:
                        continue
                    name = str(a[0]).strip() if isinstance(a, (list, tuple)) else str(a).strip()
                    if name:
                        parts.append(name)
                artist = ",".join(parts)
            else:
                artist = str(artists_raw).strip()
            album = str(meta.get("album") or "").strip()
            if meta.get("duration_sec") is not None:
                duration_sec = float(meta["duration_sec"])
            else:
                dur_ms = meta.get("duration")
                duration_sec = float(dur_ms) / 1000.0 if dur_ms else None
            return title, artist, album, duration_sec
        except Exception:
            return "", "", "", None

    try:
        audio = mutagen.File(str(path), easy=True)
        if audio is None:
            return "", "", "", None
        tags = audio.tags or {}
        title = _first_tag(tags, "title")
        artist = _join_tag(tags, "artist")
        album = _first_tag(tags, "album")
        duration_sec = float(audio.info.length) if getattr(audio, "info", None) and getattr(audio.info, "length", None) else None
        return title, artist, album, duration_sec
    except Exception:
        return "", "", "", None


def _build_dedup_key(file_name: str, title: str, artist: str) -> str:
    a, t = artist_and_title(file_name, title, artist)
    if t and a:
        return f"at:{_norm_artist(a)}::{_norm_title(t)}"
    if t:
        return f"title:{_norm_title(t)}"
    return f"stem:{_norm_stem(file_name)}"


def _canonical_sort_key(row: dict) -> tuple:
    # Prefer already-done rows, then common formats, then known artist, then non-copy filenames, then mp3/ root folder
    already_done = 0 if row.get("status") == "done" else 1
    ext_rank = EXT_PRIORITY.get(row["ext"], 99)
    resolved_artist, _ = artist_and_title(row["file_name"], row.get("title") or "", row.get("artist") or "")
    missing_artist = 0 if resolved_artist else 1
    unknown_prefix = 1 if row["file_name"].startswith("未知歌手") else 0
    has_copy_suffix = 1 if re.search(r"\(\d+\)\.[^.]+$", row["file_name"]) else 0
    dir_rank = 0 if row["rel_dir"] == "mp3" else (1 if row["rel_dir"] == "." else 2)
    return (already_done, ext_rank, missing_artist, unknown_prefix, has_copy_suffix, dir_rank, row["file_path"])


def _load_existing_tracks(db_path: Path) -> dict[str, dict]:
    if not db_path.is_file():
        return {}
    conn = get_connection(db_path)
    try:
        has_tracks = conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='tracks'"
        ).fetchone()
        if not has_tracks:
            return {}
        rows = conn.execute(
            "SELECT id, file_path, file_size, file_mtime, file_sha256, title, artist, album, duration_sec FROM tracks"
        ).fetchall()
        return {str(r["file_path"]): dict(r) for r in rows}
    finally:
        conn.close()


def scan_and_deduplicate(config: PipelineConfig) -> dict[str, int]:
    """Scan music_dir incrementally (excluding workspace/cache), upsert into SQLite, and mark duplicates/missing."""
    root = config.music_dir.expanduser().resolve()
    if not root.is_dir():
        raise NotADirectoryError(f"无法访问音乐目录：{root}")
    excluded_paths = {p.resolve() for p in (WORKSPACE_DIR, config.db_path.parent) if p.resolve() != root}
    existing_by_path = _load_existing_tracks(config.db_path)

    discovered: list[ScannedTrack] = []
    discovered_paths: set[str] = set()
    skipped_proprietary: dict[str, int] = {}
    reused_unchanged = 0

    unreadable = 0

    def on_error(exc: OSError) -> None:
        nonlocal unreadable
        unreadable += 1
        print(f"[WARN] 跳过无法读取的文件或目录：{exc}", flush=True)

    for dirpath, dirnames, filenames in os.walk(root, onerror=on_error):
        if stop_requested():
            return {"stopped": 1}
        dir_base = Path(dirpath)
        dirnames[:] = sorted(
            d
            for d in dirnames
            if d not in EXCLUDED_DIR_NAMES and (dir_base / d).resolve() not in excluded_paths
        )
        if dir_base.resolve() in excluded_paths:
            continue
        rel_dir = os.path.relpath(dirpath, root)
        for fname in sorted(filenames):
            if stop_requested():
                return {"stopped": 1}
            ext = Path(fname).suffix.lower()
            if not is_common_audio_ext(ext):
                if has_decryptor(ext):
                    pass
                elif is_known_proprietary_ext(ext):
                    skipped_proprietary[ext] = skipped_proprietary.get(ext, 0) + 1
                    continue
                else:
                    continue
            fpath = dir_base / fname
            try:
                if not fpath.resolve().is_relative_to(root):
                    continue
                if len(discovered) and len(discovered) % 50 == 0:
                    print(f"已扫描 {len(discovered)} 个文件", flush=True)
                st = fpath.stat()
                fpath_str = str(fpath)
                prev = existing_by_path.get(fpath_str)
                if (
                    prev is not None
                    and int(prev["file_size"]) == st.st_size
                    and abs(float(prev["file_mtime"]) - st.st_mtime) < 1e-3
                    and prev.get("file_sha256")
                ):
                    sha = str(prev["file_sha256"])
                    if prev.get("duration_sec") is not None:
                        title = str(prev.get("title") or "")
                        artist = str(prev.get("artist") or "")
                        album = str(prev.get("album") or "")
                        dur = float(prev["duration_sec"])
                        reused_unchanged += 1
                    else:
                        title, artist, album, dur = _extract_metadata(fpath)
                else:
                    title, artist, album, dur = _extract_metadata(fpath)
                    sha = _sha256_file(fpath)
            except OSError as exc:
                on_error(exc)
                continue
            artist, title = artist_and_title(fname, title, artist)
            dkey = _build_dedup_key(fname, title, artist)
            discovered_paths.add(fpath_str)
            discovered.append(
                ScannedTrack(
                    file_path=fpath_str,
                    file_name=fname,
                    rel_dir=rel_dir,
                    ext=ext,
                    file_size=st.st_size,
                    file_mtime=st.st_mtime,
                    file_sha256=sha,
                    title=title,
                    artist=artist,
                    album=album,
                    duration_sec=dur,
                    dedup_key=dkey,
                )
            )

    now = utc_now_iso()
    missing_marked = 0
    conn = get_connection(config.db_path)
    try:
        with conn:
            # Upsert all discovered files (marking is_missing = 0)
            for t in discovered:
                previous = existing_by_path.get(t.file_path)
                if previous and previous["file_sha256"] != t.file_sha256:
                    # A new recording at the same path must not inherit the old sound.
                    tid = previous["id"]
                    for table in (
                        "decision_nouls",
                        "track_decision_packs",
                        "track_decisions_archive",
                        "track_embeddings",
                    ):
                        conn.execute(f"DELETE FROM {table} WHERE track_id = ?", (tid,))
                    conn.execute(
                        """UPDATE tracks SET status='pending', bpm=NULL, tag_version=NULL,
                           chorus_start_sec=NULL, chorus_confidence=NULL, chorus_method=NULL,
                           error_message=NULL, model=NULL, input_tokens=NULL, total_tokens=NULL,
                           audio_bytes_sent=NULL, processed_at=NULL WHERE id=?""", (tid,),
                    )
                conn.execute(
                    """
                    INSERT INTO tracks (
                        file_path, file_name, rel_dir, ext, file_size, file_mtime, file_sha256,
                        title, artist, album, duration_sec, dedup_key,
                        is_duplicate, duplicate_of_id, duplicate_reason, status, is_missing, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL, 'pending', 0, ?, ?)
                    ON CONFLICT(file_path) DO UPDATE SET
                        file_name = excluded.file_name,
                        rel_dir = excluded.rel_dir,
                        ext = excluded.ext,
                        file_size = excluded.file_size,
                        file_mtime = excluded.file_mtime,
                        file_sha256 = excluded.file_sha256,
                        title = excluded.title,
                        artist = excluded.artist,
                        album = excluded.album,
                        duration_sec = COALESCE(excluded.duration_sec, CASE WHEN tracks.file_sha256 = excluded.file_sha256 THEN tracks.duration_sec END),
                        dedup_key = excluded.dedup_key,
                        is_missing = 0,
                        updated_at = excluded.updated_at
                    WHERE tracks.is_missing OR tracks.file_mtime <> excluded.file_mtime
                       OR tracks.file_sha256 <> excluded.file_sha256 OR tracks.duration_sec IS NULL
                       OR tracks.rel_dir <> excluded.rel_dir OR tracks.title IS NOT excluded.title
                       OR tracks.artist IS NOT excluded.artist OR tracks.album IS NOT excluded.album
                    """,
                    (
                        t.file_path,
                        t.file_name,
                        t.rel_dir,
                        t.ext,
                        t.file_size,
                        t.file_mtime,
                        t.file_sha256,
                        t.title,
                        t.artist,
                        t.album,
                        t.duration_sec,
                        t.dedup_key,
                        now,
                        now,
                    ),
                )

            cols = {r[1] for r in conn.execute("PRAGMA table_info(tracks)")}

            # Recompute missing & duplicate flags across all tracks in DB
            rows = [dict(r) for r in conn.execute("SELECT id, file_path, file_name, rel_dir, ext, file_sha256, title, artist, duration_sec, dedup_key, status, is_missing, is_duplicate, duplicate_of_id, duplicate_reason FROM tracks ORDER BY id ASC")]
            missing_updates: list[tuple[int, str, int]] = []
            active_rows: list[dict] = []
            for r in rows:
                fp = Path(r["file_path"])
                resolved_fp: Path | None = None
                in_current_root = False
                try:
                    resolved_fp = fp.resolve()
                    in_current_root = resolved_fp.is_relative_to(root)
                except OSError:
                    in_current_root = False

                is_stale_on_disk = (
                    not fp.is_file()
                    or (resolved_fp is not None and str(resolved_fp) != r["file_path"])
                )
                if in_current_root and r["file_path"] not in discovered_paths and is_stale_on_disk:
                    if not r.get("is_missing"):
                        missing_marked += 1
                    if not r.get("is_missing") or r.get("is_duplicate"):
                        missing_updates.append((1, now, r["id"]))
                    continue
                if r.get("is_missing") and r["file_path"] in discovered_paths:
                    missing_updates.append((0, now, r["id"]))
                    r["is_missing"] = 0
                if not r.get("is_missing"):
                    active_rows.append(r)

            if missing_updates:
                conn.executemany(
                    """
                    UPDATE tracks
                    SET is_missing = ?,
                        is_duplicate = CASE WHEN ? = 1 THEN 0 ELSE is_duplicate END,
                        duplicate_of_id = CASE WHEN ? = 1 THEN NULL ELSE duplicate_of_id END,
                        updated_at = ?
                    WHERE id = ?
                    """,
                    [(m, m, m, ts, tid) for m, ts, tid in missing_updates],
                )

            # Group first by exact SHA-256, then by:
            # 1) Exact normalized (artist, title)
            # 2) If artist is unknown (dedup_key starts with "title:"), same normalized title + duration within 5s
            seen_sha: dict[str, dict] = {}
            by_key: dict[str, dict] = {}
            by_title: dict[str, list[dict]] = {}
            updates: list[tuple[int, int | None, str | None, str, str, int]] = []

            # Sort active rows by canonical priority so the best copy on disk is visited first
            for r in sorted(active_rows, key=_canonical_sort_key):
                tid = r["id"]
                cur_status = r["status"]
                if r["duration_sec"] is not None and r["duration_sec"] < MIN_DURATION_SEC:
                    updates.append((0, None, None, "skipped_short", now, tid))
                    continue
                if cur_status in ("skipped_duplicate", "skipped_short"):
                    new_status = "pending"
                elif cur_status == "skipped_no_decryptor" and (
                    is_common_audio_ext(r["ext"]) or has_decryptor(r["ext"])
                ):
                    new_status = "pending"
                else:
                    new_status = cur_status

                sha = r["file_sha256"]
                if sha in seen_sha:
                    canon = seen_sha[sha]
                    updates.append(
                        (
                            1,
                            canon["id"],
                            "exact_sha256",
                            "done" if cur_status == "done" else "skipped_duplicate",
                            now,
                            tid,
                        )
                    )
                    continue
                seen_sha[sha] = r

                dkey = r["dedup_key"]
                _, resolved_title = artist_and_title(
                    r["file_name"], r["title"] or "", r["artist"] or ""
                )
                norm_t = _norm_title(resolved_title) if resolved_title else ""

                matched_canon = by_key.get(dkey)
                dup_reason = f"same_track:{dkey}" if matched_canon else None

                # Unknown artist on either side + same title + duration within 5s
                if matched_canon is None and norm_t and (
                    dkey.startswith("title:") or dkey.startswith("at:")
                ):
                    d1 = r["duration_sec"]
                    if d1 is not None:
                        for cand in by_title.get(norm_t, []):
                            if dkey.startswith("at:") and not cand["dedup_key"].startswith("title:"):
                                continue
                            d2 = cand["duration_sec"]
                            if d2 is not None and abs(d1 - d2) <= 5.0:
                                matched_canon = cand
                                dup_reason = f"unknown_artist_title_dur5s:{norm_t}"
                                break

                if matched_canon is not None:
                    updates.append(
                        (
                            1,
                            matched_canon["id"],
                            dup_reason,
                            "done" if cur_status == "done" else "skipped_duplicate",
                            now,
                            tid,
                        )
                    )
                else:
                    by_key[dkey] = r
                    if norm_t:
                        by_title.setdefault(norm_t, []).append(r)
                    updates.append((0, None, None, new_status, now, tid))

            previous_flags = {
                row["id"]: (row["is_duplicate"], row["duplicate_of_id"], row["duplicate_reason"], row["status"])
                for row in active_rows
            }
            conn.executemany(
                """
                UPDATE tracks
                SET is_duplicate = ?,
                    duplicate_of_id = ?,
                    duplicate_reason = ?,
                    status = ?,
                    updated_at = ?
                WHERE id = ?
                """,
                (u for u in updates if previous_flags[u[-1]] != u[:4]),
            )
            recovered_ids = [
                (now, u[-1])
                for u in updates
                if previous_flags[u[-1]][3] == "skipped_no_decryptor" and u[3] == "pending"
            ]
            if recovered_ids:
                clear_chorus = (
                    ", chorus_method = CASE WHEN chorus_method = 'skipped_no_decryptor' THEN NULL ELSE chorus_method END"
                    if "chorus_method" in cols
                    else ""
                )
                conn.executemany(
                    f"UPDATE tracks SET error_message = NULL{clear_chorus}, updated_at = ? WHERE id = ?",
                    recovered_ids,
                )

        eligible = eligible_sql(cols)
        dup_count = sum(1 for u in updates if u[0] == 1)
        unique_count = len(updates) - dup_count
        pending_count = conn.execute(
            f"SELECT COUNT(*) FROM tracks WHERE {eligible} AND status IN ('pending', 'error')"
        ).fetchone()[0]
        done_count = conn.execute(
            f"SELECT COUNT(*) FROM tracks WHERE {eligible} AND status = 'done'"
        ).fetchone()[0]
        eligible_audio = (
            [
                (int(r["id"]), Path(r["file_path"]))
                for r in conn.execute(
                    f"SELECT id, file_path FROM tracks WHERE {eligible} ORDER BY id"
                )
            ]
            if config.analyze_audio
            else []
        )
    finally:
        conn.close()

    for ext, cnt in sorted(skipped_proprietary.items()):
        print(
            f"[SKIP] 检测到私有格式 {ext} 共 {cnt} 个，未找到对应解密脚本（backend/decryptors/），已跳过",
            flush=True,
        )

    print(f"[INDEXED] 目录已入库，共 {unique_count} 首非重复文件", flush=True)
    analysis = {}
    if config.analyze_audio and not stop_requested():
        try:
            resolve_ffmpeg_exe()
        except FileNotFoundError:
            print("[WARN] 未找到 FFmpeg，已完成基础入库。安装后再次扫描可补齐副歌和音高线。", flush=True)
        else:
            workers = max(1, min(3, (os.cpu_count() or 2) // 2))
            analysis.update(prepare_spectra(config.db_path, eligible_audio, workers))
            if not stop_requested():
                def progress(done: int, total: int, message: str) -> None:
                    if done % 10 == 0 or done == total or "ERR" in message:
                        print(f"副歌分析 {done} / {total}  {message}", flush=True)

                chorus = scan_missing_chorus(config.db_path, workers=workers, progress_cb=progress)
                analysis["chorus_scanned"] = chorus["done"] - chorus.get("failed", 0)
                analysis["chorus_failed"] = chorus.get("failed", 0)
    return {
        "unreadable": unreadable,
        "scanned_files": len(discovered),
        "reused_unchanged": reused_unchanged,
        "missing_marked": missing_marked,
        "unique_tracks": unique_count,
        "duplicates_skipped": dup_count,
        "short_skipped": sum(u[3] == "skipped_short" for u in updates),
        "proprietary_skipped": sum(skipped_proprietary.values()),
        "already_done": done_count,
        "pending_to_process": pending_count,
        **analysis,
    }
