"""Read one consistent SQLite snapshot without migrating or creating the music database."""
from __future__ import annotations

import sqlite3
from contextlib import closing, contextmanager
from pathlib import Path
from typing import Iterator

import numpy as np

from config import MIN_DURATION_SEC


@contextmanager
def snapshot(path: Path) -> Iterator[sqlite3.Connection | None]:
    if not path.is_file():
        yield None
        return
    uri = path.resolve().as_uri() + "?mode=ro"
    with closing(sqlite3.connect(uri, uri=True, timeout=5.0)) as conn:
        conn.row_factory = sqlite3.Row
        conn.execute("BEGIN")
        yield conn


def raw_cursor(conn: sqlite3.Connection) -> sqlite3.Cursor:
    """Return a tuple cursor without sqlite3.Row overhead for bulk matrix scans."""
    cur = conn.cursor()
    cur.row_factory = None
    return cur


def tables_in(conn: sqlite3.Connection | None) -> set[str]:
    if conn is None:
        return set()
    return {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}


def eligible_sql(columns: set[str], prefix: str = "") -> str:
    live = f"AND COALESCE({prefix}is_missing, 0) = 0" if "is_missing" in columns else ""
    return (
        f"{prefix}is_duplicate = 0 {live} AND {prefix}status NOT IN ('skipped_short', 'skipped_duplicate', 'skipped_no_decryptor') "
        f"AND ({prefix}duration_sec IS NULL OR {prefix}duration_sec >= {MIN_DURATION_SEC})"
    )


def tracks_in_directory(rows: list[sqlite3.Row], directory: Path | None, limit: int | None) -> list[sqlite3.Row]:
    """Apply the same resolved path boundary before either type of audio upload."""
    if directory is None:
        return rows[:limit]
    root = directory.expanduser().resolve()
    if not root.is_dir():
        raise NotADirectoryError(f"无法访问音乐目录：{root}")
    result = []
    for row in rows:
        if limit is not None and len(result) >= limit:
            break
        try:
            path = Path(row["file_path"]).resolve(strict=True)
            if path.is_relative_to(root) and path.is_file():
                result.append(row)
        except (OSError, RuntimeError):
            # Offline volumes, removed files and symlink loops must not stop the batch.
            continue
    return result


def catalogue_rows(conn: sqlite3.Connection) -> tuple[list[sqlite3.Row], dict]:
    columns = {r[1] for r in conn.execute("PRAGMA table_info(tracks)")}
    optional = ("bpm", "tag_version", "chorus_start_sec", "chorus_method")
    extra = ", ".join(name if name in columns else f"NULL AS {name}" for name in optional)
    rows = conn.execute(
        f"""SELECT id, file_path, file_name, rel_dir, ext, file_size, title, artist,
                   album, duration_sec, status, {extra}
            FROM tracks WHERE {eligible_sql(columns)} ORDER BY id"""
    ).fetchall()
    live = "WHERE COALESCE(is_missing, 0) = 0" if "is_missing" in columns else ""
    counts = conn.execute(
        f"""SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE is_duplicate=1) AS duplicates,
                   COUNT(*) FILTER (WHERE is_duplicate=0 AND duration_sec < ?) AS short
            FROM tracks {live}""", (MIN_DURATION_SEC,),
    ).fetchone()
    return rows, dict(counts)


def load_vectors(conn: sqlite3.Connection, ids: set[int], only_model: str | None = None) -> tuple[str, int, dict]:
    """Use a single model/dimension space. Ignore invalid rows without affecting playback."""
    spaces: dict[tuple[str, int], dict[int, tuple[np.ndarray, str]]] = {}
    cur = raw_cursor(conn)
    if only_model:
        rows = cur.execute(
            """SELECT track_id, model, dimensions, segment_mode, vector_blob FROM track_embeddings
               WHERE status='done' AND dimensions > 0 AND model = ? ORDER BY track_id""",
            (only_model,),
        )
    else:
        rows = cur.execute(
            """SELECT track_id, model, dimensions, segment_mode, vector_blob FROM track_embeddings
               WHERE status='done' AND dimensions > 0 ORDER BY track_id, model"""
        )
    for tid, model, dim, mode, blob in rows:
        if tid not in ids or not isinstance(blob, bytes) or len(blob) != dim * 4:
            continue
        vector = np.frombuffer(blob, dtype=np.float32)
        norm = float(np.linalg.norm(vector))
        if not np.isfinite(norm) or norm <= 1e-8:
            continue
        spaces.setdefault((model, dim), {})[tid] = (vector / norm if abs(norm - 1.0) > 1e-5 else vector.copy(), mode)
    if not spaces:
        return "", 0, {}
    model, dim = max(spaces, key=lambda key: (len(spaces[key]), key[0] == "gemini-embedding-2", key[1]))
    return model, dim, spaces[model, dim]
