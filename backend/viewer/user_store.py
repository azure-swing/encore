"""Lightweight SQLite store for personal user signals (keeps music_tags.db read-only)."""

from __future__ import annotations

import contextlib
import json
import sqlite3
import threading
from collections.abc import Collection
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator

USER_SCHEMA_SQL = """
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;

CREATE TABLE IF NOT EXISTS smart_playlists (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    rules TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS listening_stats (
    track_id INTEGER PRIMARY KEY,
    plays INTEGER NOT NULL,
    last_played INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS listening_preferences (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    enabled INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS user_track_notes (
    track_id INTEGER PRIMARY KEY,
    favorite INTEGER NOT NULL DEFAULT 0,
    important INTEGER NOT NULL DEFAULT 0,
    note TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS link_feedback (
    track_a INTEGER NOT NULL,
    track_b INTEGER NOT NULL,
    lens TEXT NOT NULL DEFAULT 'hybrid',
    verdict INTEGER NOT NULL, -- 1 = 说得对, -1 = 胡扯
    updated_at TEXT NOT NULL,
    PRIMARY KEY (track_a, track_b, lens)
);

CREATE TABLE IF NOT EXISTS roam_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    from_track_id INTEGER,
    to_track_id INTEGER NOT NULL,
    lens TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS user_playlists (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source TEXT NOT NULL,              -- netease | m3u | csv | json
    source_id TEXT NOT NULL,
    name TEXT NOT NULL,
    cover_url TEXT NOT NULL DEFAULT '',
    total_count INTEGER NOT NULL DEFAULT 0,
    matched_count INTEGER NOT NULL DEFAULT 0,
    by_ncm_id INTEGER NOT NULL DEFAULT 0,
    by_meta INTEGER NOT NULL DEFAULT 0,
    unmatched_json TEXT NOT NULL DEFAULT '[]',
    updated_at TEXT NOT NULL,
    UNIQUE(source, source_id)
);

CREATE TABLE IF NOT EXISTS user_playlist_tracks (
    playlist_id INTEGER NOT NULL REFERENCES user_playlists(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    track_id INTEGER NOT NULL,
    source_id TEXT NOT NULL DEFAULT '',
    match_method TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (playlist_id, track_id)
);
"""


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def annotated_ids(notes: dict[int, dict[str, Any]], available: Collection[int]) -> list[int]:
    """The crate's 收藏与手记 also includes stars and non-blank notes."""
    return [
        tid for tid, n in notes.items()
        if tid in available and (n.get("favorite") or n.get("important") or (n.get("note") or "").strip())
    ]


def _pair_key(a: int, b: int) -> tuple[int, int]:
    return (a, b) if a <= b else (b, a)


class UserStore:
    def __init__(self, db_path: Path | None) -> None:
        self.db_path = db_path
        self._empty: sqlite3.Connection | None = None
        self._lock = threading.Lock()
        self._notes_cache: dict[int, dict[str, Any]] | None = None
        if db_path is None:
            # Degraded mode supplies empty query results and refuses any mutation.
            self._empty = sqlite3.connect(":memory:", check_same_thread=False)
            self._empty.row_factory = sqlite3.Row
            self._empty.executescript(USER_SCHEMA_SQL)
            self._empty.execute("PRAGMA query_only = ON")
            return
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        with self._connect() as conn:
            conn.executescript(USER_SCHEMA_SQL)

    def close(self) -> None:
        if self._empty is not None:
            self._empty.close()

    @contextlib.contextmanager
    def _connect(self) -> Iterator[sqlite3.Connection]:
        if self._empty is not None:
            yield self._empty
            return
        conn = sqlite3.connect(str(self.db_path), timeout=15.0)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys = ON")
        try:
            yield conn
        finally:
            conn.close()

    @staticmethod
    def _history_enabled(conn: sqlite3.Connection) -> bool:
        row = conn.execute("SELECT enabled FROM listening_preferences WHERE id=1").fetchone()
        return row is None or bool(row[0])

    def listening_history(self, available: Collection[int]) -> dict[str, Any]:
        with self._lock, self._connect() as conn:
            rows = conn.execute("SELECT * FROM listening_stats ORDER BY last_played DESC")
            return {"enabled": self._history_enabled(conn),
                    "items": [dict(row) for row in rows if row["track_id"] in available]}

    def set_history_enabled(self, enabled: bool) -> None:
        with self._lock, self._connect() as conn, conn:
            conn.execute("INSERT OR REPLACE INTO listening_preferences VALUES (1, ?)", (int(enabled),))

    def record_play(self, track_id: int) -> dict[str, int] | None:
        with self._lock, self._connect() as conn, conn:
            conn.execute("BEGIN IMMEDIATE")
            if not self._history_enabled(conn):
                return None
            conn.execute(
                """INSERT INTO listening_stats VALUES (?, 1, ?)
                   ON CONFLICT(track_id) DO UPDATE SET plays=plays+1, last_played=excluded.last_played""",
                (track_id, int(datetime.now().timestamp() * 1000)),
            )
            return dict(conn.execute("SELECT * FROM listening_stats WHERE track_id=?", (track_id,)).fetchone())

    def clear_listening_history(self) -> None:
        with self._lock, self._connect() as conn, conn:
            conn.execute("DELETE FROM listening_stats")

    def smart_playlists(self) -> list[dict[str, Any]]:
        with self._lock, self._connect() as conn:
            rows = conn.execute("SELECT * FROM smart_playlists ORDER BY id DESC").fetchall()
        return [{"id": r["id"], "name": r["name"], "rules": json.loads(r["rules"])} for r in rows]

    def save_smart_playlist(self, pid: int | None, name: str, rules: dict[str, Any]) -> int | None:
        data = json.dumps(rules, ensure_ascii=False, allow_nan=False)
        with self._lock, self._connect() as conn, conn:
            if pid is None:
                return conn.execute("INSERT INTO smart_playlists(name, rules) VALUES (?, ?)", (name, data)).lastrowid
            updated = conn.execute("UPDATE smart_playlists SET name=?, rules=? WHERE id=?", (name, data, pid))
            return pid if updated.rowcount else None

    def delete_smart_playlist(self, pid: int) -> None:
        with self._lock, self._connect() as conn, conn:
            conn.execute("DELETE FROM smart_playlists WHERE id=?", (pid,))

    def get_all_notes(self) -> dict[int, dict[str, Any]]:
        with self._lock:
            if self._notes_cache is not None:
                return dict(self._notes_cache)
            with self._connect() as conn:
                rows = conn.execute(
                    "SELECT track_id, favorite, important, note, updated_at FROM user_track_notes"
                ).fetchall()
            self._notes_cache = {
                int(r["track_id"]): {
                    "favorite": bool(r["favorite"]),
                    "important": bool(r["important"]),
                    "note": r["note"],
                    "updated_at": r["updated_at"],
                }
                for r in rows
            }
            return dict(self._notes_cache)

    def get_track_note(self, track_id: int) -> dict[str, Any]:
        notes = self.get_all_notes()
        hit = notes.get(int(track_id))
        if hit is not None:
            return dict(hit)
        return {"favorite": False, "important": False, "note": "", "updated_at": None}

    def update_track_note(
        self,
        track_id: int,
        favorite: bool | None = None,
        important: bool | None = None,
        note: str | None = None,
    ) -> dict[str, Any]:
        with self._lock, self._connect() as conn:
            cur = conn.execute(
                "SELECT favorite, important, note FROM user_track_notes WHERE track_id = ?",
                (track_id,),
            ).fetchone()
            fav = int(favorite) if favorite is not None else (int(cur["favorite"]) if cur else 0)
            imp = int(important) if important is not None else (int(cur["important"]) if cur else 0)
            txt = note[:300] if note is not None else (cur["note"] if cur else "")
            now = _now_iso()
            conn.execute(
                """
                INSERT INTO user_track_notes (track_id, favorite, important, note, updated_at)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(track_id) DO UPDATE SET
                    favorite = excluded.favorite,
                    important = excluded.important,
                    note = excluded.note,
                    updated_at = excluded.updated_at
                """,
                (track_id, fav, imp, txt, now),
            )
            conn.commit()
            entry = {"favorite": bool(fav), "important": bool(imp), "note": txt, "updated_at": now}
            if self._notes_cache is not None:
                self._notes_cache[int(track_id)] = entry
        return dict(entry)

    def get_feedback_map(self) -> dict[tuple[int, int], int]:
        """Return latest verdict per undirected pair (averaged/latest across lenses)."""
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT track_a, track_b, lens, verdict, updated_at FROM link_feedback ORDER BY updated_at ASC"
            ).fetchall()
        out: dict[tuple[int, int], int] = {}
        for r in rows:
            out[(int(r["track_a"]), int(r["track_b"]))] = int(r["verdict"])
        return out

    def set_link_feedback(self, a: int, b: int, verdict: int, lens: str = "hybrid") -> dict[str, Any]:
        pa, pb = _pair_key(a, b)
        now = _now_iso()
        with self._lock, self._connect() as conn:
            if verdict == 0:
                conn.execute(
                    "DELETE FROM link_feedback WHERE track_a = ? AND track_b = ? AND lens = ?",
                    (pa, pb, lens),
                )
            else:
                v = 1 if verdict > 0 else -1
                conn.execute(
                    """
                    INSERT INTO link_feedback (track_a, track_b, lens, verdict, updated_at)
                    VALUES (?, ?, ?, ?, ?)
                    ON CONFLICT(track_a, track_b, lens) DO UPDATE SET
                        verdict = excluded.verdict,
                        updated_at = excluded.updated_at
                    """,
                    (pa, pb, lens, v, now),
                )
            conn.commit()
        return {"track_a": pa, "track_b": pb, "lens": lens, "verdict": 0 if verdict == 0 else (1 if verdict > 0 else -1)}

    def record_roam(self, to_track_id: int, lens: str, from_track_id: int | None = None) -> None:
        with self._lock, self._connect() as conn:
            conn.execute(
                "INSERT INTO roam_events (from_track_id, to_track_id, lens, created_at) VALUES (?, ?, ?, ?)",
                (from_track_id, to_track_id, lens, _now_iso()),
            )
            conn.commit()

    def upsert_playlist(
        self,
        *,
        source: str,
        source_id: str,
        name: str,
        cover_url: str = "",
        total_count: int = 0,
        matched: list[dict[str, Any]],
        unmatched: list[dict[str, Any]],
        by_ncm_id: int = 0,
        by_meta: int = 0,
    ) -> dict[str, Any]:
        now = _now_iso()
        unmatched_json = json.dumps(unmatched[:200], ensure_ascii=False)
        with self._lock, self._connect() as conn:
            conn.execute(
                """
                INSERT INTO user_playlists
                    (source, source_id, name, cover_url, total_count, matched_count, by_ncm_id, by_meta, unmatched_json, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(source, source_id) DO UPDATE SET
                    name = excluded.name,
                    cover_url = excluded.cover_url,
                    total_count = excluded.total_count,
                    matched_count = excluded.matched_count,
                    by_ncm_id = excluded.by_ncm_id,
                    by_meta = excluded.by_meta,
                    unmatched_json = excluded.unmatched_json,
                    updated_at = excluded.updated_at
                """,
                (source, source_id, name, cover_url, total_count, len(matched), by_ncm_id, by_meta, unmatched_json, now),
            )
            pid = int(
                conn.execute(
                    "SELECT id FROM user_playlists WHERE source = ? AND source_id = ?",
                    (source, source_id),
                ).fetchone()["id"]
            )
            conn.execute("DELETE FROM user_playlist_tracks WHERE playlist_id = ?", (pid,))
            conn.executemany(
                """
                INSERT OR IGNORE INTO user_playlist_tracks (playlist_id, position, track_id, source_id, match_method)
                VALUES (?, ?, ?, ?, ?)
                """,
                [
                    (pid, pos, int(m["track_id"]), str(m.get("source_id") or ""), str(m.get("match_method") or ""))
                    for pos, m in enumerate(matched)
                ],
            )
            conn.commit()
        return self.get_playlist(pid) or {}

    def list_playlists(self) -> list[dict[str, Any]]:
        with self._connect() as conn:
            rows = conn.execute(
                """
                SELECT id, source, source_id, name, cover_url, total_count, matched_count,
                       by_ncm_id, by_meta, unmatched_json, updated_at
                FROM user_playlists
                ORDER BY updated_at DESC, id DESC
                """
            ).fetchall()
            out: list[dict[str, Any]] = []
            for r in rows:
                pid = int(r["id"])
                t_rows = conn.execute(
                    "SELECT track_id FROM user_playlist_tracks WHERE playlist_id = ? ORDER BY position ASC",
                    (pid,),
                ).fetchall()
                try:
                    unmatched = json.loads(r["unmatched_json"] or "[]")
                except Exception:
                    unmatched = []
                out.append(
                    {
                        "id": pid,
                        "source": r["source"],
                        "source_id": r["source_id"],
                        "name": r["name"],
                        "cover_url": r["cover_url"],
                        "total_count": int(r["total_count"]),
                        "matched_count": int(r["matched_count"]),
                        "by_ncm_id": int(r["by_ncm_id"]),
                        "by_meta": int(r["by_meta"]),
                        "track_ids": [int(x["track_id"]) for x in t_rows],
                        "unmatched_count": max(0, int(r["total_count"]) - int(r["matched_count"])),
                        "unmatched_samples": unmatched[:80],
                        "updated_at": r["updated_at"],
                    }
                )
            return out

    def get_playlist(self, playlist_id: int) -> dict[str, Any] | None:
        with self._connect() as conn:
            r = conn.execute(
                """
                SELECT id, source, source_id, name, cover_url, total_count, matched_count,
                       by_ncm_id, by_meta, unmatched_json, updated_at
                FROM user_playlists
                WHERE id = ?
                """,
                (playlist_id,),
            ).fetchone()
            if not r:
                return None
            t_rows = conn.execute(
                "SELECT track_id FROM user_playlist_tracks WHERE playlist_id = ? ORDER BY position ASC",
                (playlist_id,),
            ).fetchall()
            try:
                unmatched = json.loads(r["unmatched_json"] or "[]")
            except Exception:
                unmatched = []
            return {
                "id": int(r["id"]),
                "source": r["source"],
                "source_id": r["source_id"],
                "name": r["name"],
                "cover_url": r["cover_url"],
                "total_count": int(r["total_count"]),
                "matched_count": int(r["matched_count"]),
                "by_ncm_id": int(r["by_ncm_id"]),
                "by_meta": int(r["by_meta"]),
                "track_ids": [int(x["track_id"]) for x in t_rows],
                "unmatched_count": max(0, int(r["total_count"]) - int(r["matched_count"])),
                "unmatched_samples": unmatched[:80],
                "updated_at": r["updated_at"],
            }

    def delete_playlist(self, playlist_id: int) -> bool:
        with self._lock, self._connect() as conn:
            cur = conn.execute("DELETE FROM user_playlists WHERE id = ?", (playlist_id,))
            conn.commit()
            return cur.rowcount > 0

    def clear_roam_history(self) -> None:
        with self._lock, self._connect() as conn, conn:
            conn.execute("DELETE FROM roam_events")

    def clear_feedback(self) -> None:
        with self._lock, self._connect() as conn, conn:
            conn.execute("DELETE FROM link_feedback")

    def stats(self) -> dict[str, int]:
        with self._connect() as conn:
            fav = conn.execute("SELECT COUNT(*) FROM user_track_notes WHERE favorite = 1").fetchone()[0]
            imp = conn.execute("SELECT COUNT(*) FROM user_track_notes WHERE important = 1").fetchone()[0]
            notes = conn.execute("SELECT COUNT(*) FROM user_track_notes WHERE TRIM(note) != ''").fetchone()[0]
            pos_fb = conn.execute("SELECT COUNT(*) FROM link_feedback WHERE verdict = 1").fetchone()[0]
            neg_fb = conn.execute("SELECT COUNT(*) FROM link_feedback WHERE verdict = -1").fetchone()[0]
            roams = conn.execute("SELECT COUNT(*) FROM roam_events").fetchone()[0]
            pls = conn.execute("SELECT COUNT(*) FROM user_playlists").fetchone()[0]
        return {
            "favorites": int(fav),
            "important": int(imp),
            "notes": int(notes),
            "feedback_good": int(pos_fb),
            "feedback_bad": int(neg_fb),
            "roam_steps": int(roams),
            "playlists": int(pls),
        }
