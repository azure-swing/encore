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
    """The crate's 收藏与手记 includes favorites and non-blank notes."""
    return [
        tid for tid, n in notes.items()
        if tid in available and (n.get("favorite") or (n.get("note") or "").strip())
    ]


def _pair_key(a: int, b: int) -> tuple[int, int]:
    return (a, b) if a <= b else (b, a)


class UserStore:
    def __init__(self, db_path: Path | None) -> None:
        self.db_path = db_path
        self._empty: sqlite3.Connection | None = None
        self._lock = threading.RLock()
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
        with self._lock:
            if self._empty is not None:
                self._empty.close()
                self._empty = None

    @contextlib.contextmanager
    def _connect(self) -> Iterator[sqlite3.Connection]:
        if self.db_path is None:
            with self._lock:
                if self._empty is None:
                    raise sqlite3.ProgrammingError("Cannot operate on a closed database.")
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

    def _notes(self) -> dict[int, dict[str, Any]]:
        """Call with the store lock held. Individual entries are replaced on write."""
        if self._notes_cache is None:
            with self._connect() as conn:
                self._notes_cache = {
                    tid: {"favorite": bool(fav), "important": bool(imp), "note": note, "updated_at": updated}
                    for tid, fav, imp, note, updated in conn.execute(
                        "SELECT track_id, favorite, important, note, updated_at FROM user_track_notes"
                    )
                }
        return self._notes_cache

    def get_all_notes(self) -> dict[int, dict[str, Any]]:
        with self._lock:
            return self._notes().copy()

    def get_track_note(self, track_id: int) -> dict[str, Any]:
        with self._lock:
            hit = self._notes().get(int(track_id))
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

    def get_feedback_map(self, track_id: int | None = None) -> dict[tuple[int, int], int]:
        """Latest verdict per undirected pair across lenses."""
        sql = "SELECT track_a, track_b, verdict FROM link_feedback"
        params = ()
        if track_id is not None:
            sql += " WHERE track_a = ? OR track_b = ?"
            params = (track_id, track_id)
        with self._connect() as conn:
            return {(a, b): verdict for a, b, verdict in conn.execute(sql + " ORDER BY updated_at", params)}

    def set_link_feedback(self, a: int, b: int, verdict: int, lens: str = "hybrid") -> dict[str, Any]:
        pa, pb = _pair_key(a, b)
        verdict = (verdict > 0) - (verdict < 0)
        now = _now_iso()
        with self._lock, self._connect() as conn:
            if verdict == 0:
                conn.execute(
                    "DELETE FROM link_feedback WHERE track_a = ? AND track_b = ? AND lens = ?",
                    (pa, pb, lens),
                )
            else:
                conn.execute(
                    """
                    INSERT INTO link_feedback (track_a, track_b, lens, verdict, updated_at)
                    VALUES (?, ?, ?, ?, ?)
                    ON CONFLICT(track_a, track_b, lens) DO UPDATE SET
                        verdict = excluded.verdict,
                        updated_at = excluded.updated_at
                    """,
                    (pa, pb, lens, verdict, now),
                )
            conn.commit()
        return {"track_a": pa, "track_b": pb, "lens": lens, "verdict": verdict}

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

    def set_local_track(self, playlist_id: int, track_id: int, *, add: bool) -> bool | None:
        """Return None for missing/non-local playlists. Keep imports available for re-sync."""
        with self._lock, self._connect() as conn, conn:
            conn.execute("BEGIN IMMEDIATE")
            if not conn.execute(
                "SELECT 1 FROM user_playlists WHERE id = ? AND source = 'local'", (playlist_id,)
            ).fetchone():
                return None
            if add:
                result = conn.execute(
                    """INSERT OR IGNORE INTO user_playlist_tracks (playlist_id, position, track_id, source_id, match_method)
                       SELECT ?, COALESCE(MAX(position), -1) + 1, ?, '', 'local'
                       FROM user_playlist_tracks WHERE playlist_id = ?""",
                    (playlist_id, track_id, playlist_id),
                )
            else:
                result = conn.execute(
                    "DELETE FROM user_playlist_tracks WHERE playlist_id = ? AND track_id = ?",
                    (playlist_id, track_id),
                )
            if not result.rowcount:
                return False
            count = conn.execute(
                "SELECT COUNT(*) FROM user_playlist_tracks WHERE playlist_id = ?", (playlist_id,)
            ).fetchone()[0]
            conn.execute(
                "UPDATE user_playlists SET total_count = ?, matched_count = ?, updated_at = ? WHERE id = ?",
                (count, count, _now_iso(), playlist_id),
            )
            return True

    def add_local_tracks(self, playlist_id: int, track_ids: list[int]) -> int | None:
        """Batch-add tracks to a local playlist, preserving order and skipping duplicates."""
        ordered = list(dict.fromkeys(int(tid) for tid in track_ids))
        with self._lock, self._connect() as conn, conn:
            conn.execute("BEGIN IMMEDIATE")
            if not conn.execute(
                "SELECT 1 FROM user_playlists WHERE id = ? AND source = 'local'", (playlist_id,)
            ).fetchone():
                return None
            if not ordered:
                return 0
            pos = conn.execute(
                "SELECT COALESCE(MAX(position), -1) + 1 FROM user_playlist_tracks WHERE playlist_id = ?",
                (playlist_id,),
            ).fetchone()[0]
            added = 0
            for tid in ordered:
                result = conn.execute(
                    """INSERT OR IGNORE INTO user_playlist_tracks (playlist_id, position, track_id, source_id, match_method)
                       VALUES (?, ?, ?, '', 'local')""",
                    (playlist_id, pos, tid),
                )
                if result.rowcount:
                    pos += 1
                    added += 1
            if added:
                count = conn.execute(
                    "SELECT COUNT(*) FROM user_playlist_tracks WHERE playlist_id = ?", (playlist_id,)
                ).fetchone()[0]
                conn.execute(
                    "UPDATE user_playlists SET total_count = ?, matched_count = ?, updated_at = ? WHERE id = ?",
                    (count, count, _now_iso(), playlist_id),
                )
            return added

    def playlist_ids(self, playlist_id: int | None) -> set[int] | None:
        if playlist_id is None:
            return None
        with self._connect() as conn:
            return {row[0] for row in conn.execute(
                "SELECT track_id FROM user_playlist_tracks WHERE playlist_id = ?", (playlist_id,)
            )}

    def playlist_options(self, *selected: int | None) -> list[dict[str, Any]]:
        """Menus only need membership for the selected playlists."""
        with self._connect() as conn:
            rows = conn.execute("SELECT id, name, matched_count FROM user_playlists ORDER BY updated_at DESC, id DESC")
            options = [dict(row) for row in rows]
            for option in options:
                if option["id"] in selected:
                    option["track_ids"] = [row[0] for row in conn.execute(
                        "SELECT track_id FROM user_playlist_tracks WHERE playlist_id = ? ORDER BY position",
                        (option["id"],),
                    )]
            return options

    def list_playlists(self, playlist_id: int | None = None) -> list[dict[str, Any]]:
        # Fetch memberships in one pass without duplicating the unmatched JSON per track.
        with self._connect() as conn:
            where, params = ("", ()) if playlist_id is None else (" WHERE id = ?", (playlist_id,))
            rows = conn.execute(
                """SELECT id, source, source_id, name, cover_url, total_count, matched_count,
                          by_ncm_id, by_meta, unmatched_json, updated_at FROM user_playlists"""
                + where + " ORDER BY updated_at DESC, id DESC", params,
            )
            playlists = {}
            for row in rows:
                item = dict(row)
                raw = item.pop("unmatched_json")
                try:
                    unmatched = json.loads(raw or "[]")
                except (ValueError, TypeError):
                    unmatched = []
                item["unmatched_samples"] = unmatched[:80] if isinstance(unmatched, list) else []
                item["unmatched_count"] = max(0, item["total_count"] - item["matched_count"])
                item["track_ids"] = []
                playlists[item["id"]] = item
            if playlists:
                sql = "SELECT playlist_id, track_id FROM user_playlist_tracks"
                if playlist_id is not None:
                    sql += " WHERE playlist_id = ?"
                for pid, tid in conn.execute(sql + " ORDER BY playlist_id, position", params):
                    if pid in playlists:
                        playlists[pid]["track_ids"].append(tid)
            return list(playlists.values())

    def get_playlist(self, playlist_id: int) -> dict[str, Any] | None:
        rows = self.list_playlists(playlist_id)
        return rows[0] if rows else None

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
            fav, imp, notes = conn.execute(
                """SELECT COUNT(*) FILTER (WHERE favorite = 1), COUNT(*) FILTER (WHERE important = 1),
                          COUNT(*) FILTER (WHERE TRIM(note) != '') FROM user_track_notes"""
            ).fetchone()
            pos_fb, neg_fb = conn.execute(
                "SELECT COUNT(*) FILTER (WHERE verdict = 1), COUNT(*) FILTER (WHERE verdict = -1) FROM link_feedback"
            ).fetchone()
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
