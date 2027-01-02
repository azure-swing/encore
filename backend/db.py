"""SQLite persistence layer for scanned tracks and Decisions API results."""

from __future__ import annotations

import contextlib
import errno
import hashlib
import json
import os
import sqlite3
import zlib
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator

import numpy as np

from catalog import eligible_sql, snapshot
from taxonomy_adapter import QuestionMeta

HOT_NOUL_THRESHOLD = 0.50
CHORUS_COLUMNS = (
    ("chorus_start_sec", "REAL"),
    ("chorus_confidence", "REAL"),
    ("chorus_method", "TEXT"),
)

EMBEDDING_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS track_embeddings (
    track_id INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
    model TEXT NOT NULL,
    dimensions INTEGER NOT NULL,
    segment_mode TEXT NOT NULL,
    segment_start_sec REAL NOT NULL,
    segment_duration_sec REAL NOT NULL,
    chunk_count INTEGER NOT NULL DEFAULT 1,
    vector_blob BLOB NOT NULL,
    l2_norm REAL NOT NULL,
    raw_norm REAL NOT NULL,
    prompt_tokens INTEGER NOT NULL DEFAULT 0,
    audio_bytes_sent INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'done',
    error_message TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (track_id, model)
);

CREATE INDEX IF NOT EXISTS idx_embeddings_model_status
    ON track_embeddings(model, status);
"""

SCHEMA_SQL = EMBEDDING_SCHEMA_SQL + """
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS taxonomy_questions (
    question_id TEXT PRIMARY KEY,
    question_type TEXT NOT NULL,
    name TEXT NOT NULL,
    category TEXT NOT NULL,
    desc TEXT NOT NULL,
    meta_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tracks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    file_path TEXT UNIQUE NOT NULL,
    file_name TEXT NOT NULL,
    rel_dir TEXT NOT NULL,
    ext TEXT NOT NULL,
    file_size INTEGER NOT NULL,
    file_mtime REAL NOT NULL,
    file_sha256 TEXT NOT NULL,
    title TEXT,
    artist TEXT,
    album TEXT,
    duration_sec REAL,
    dedup_key TEXT NOT NULL,
    is_duplicate INTEGER NOT NULL DEFAULT 0,
    duplicate_of_id INTEGER REFERENCES tracks(id),
    duplicate_reason TEXT,
    status TEXT NOT NULL DEFAULT 'pending', -- pending | processing | done | error | skipped_duplicate
    is_missing INTEGER NOT NULL DEFAULT 0,
    error_message TEXT,
    model TEXT,
    input_tokens INTEGER,
    total_tokens INTEGER,
    audio_bytes_sent INTEGER,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    processed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_tracks_status ON tracks(status);
CREATE INDEX IF NOT EXISTS idx_tracks_dedup ON tracks(dedup_key);
CREATE INDEX IF NOT EXISTS idx_tracks_sha256 ON tracks(file_sha256);

CREATE TABLE IF NOT EXISTS decision_layouts (
    layout_id INTEGER PRIMARY KEY AUTOINCREMENT,
    layout_hash TEXT UNIQUE NOT NULL,
    score_qids_json TEXT NOT NULL,
    noul_qids_json TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS track_decision_packs (
    track_id INTEGER PRIMARY KEY REFERENCES tracks(id) ON DELETE CASCADE,
    layout_id INTEGER NOT NULL REFERENCES decision_layouts(layout_id),
    choices_json TEXT NOT NULL,
    scores_blob BLOB NOT NULL,
    nouls_blob BLOB NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS track_decisions_archive (
    track_id INTEGER PRIMARY KEY REFERENCES tracks(id) ON DELETE CASCADE,
    tag_version TEXT,
    payload_zlib BLOB NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS decision_nouls (
    track_id INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
    question_id TEXT NOT NULL REFERENCES taxonomy_questions(question_id),
    prob_true REAL NOT NULL,
    confidence REAL NOT NULL,
    PRIMARY KEY (track_id, question_id)
);

CREATE VIEW IF NOT EXISTS v_track_positive_tags AS
SELECT
    t.id AS track_id,
    t.file_path,
    t.title,
    t.artist,
    q.category,
    n.question_id,
    q.name AS tag_name,
    n.prob_true,
    n.confidence
FROM decision_nouls n
JOIN tracks t ON t.id = n.track_id
JOIN taxonomy_questions q ON q.question_id = n.question_id
WHERE n.prob_true >= 0.5
ORDER BY t.id, n.prob_true DESC;
"""


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def get_connection(db_path: Path) -> sqlite3.Connection:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(db_path), timeout=30.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute("PRAGMA journal_mode = WAL")
    return conn


class DatabaseLockedError(RuntimeError):
    """Raised when another scan/tag/embedding process already holds the DB lock."""


_LOCK_CONTENTION_ERRNOS = frozenset(
    code
    for code in (
        errno.EACCES,
        errno.EAGAIN,
        errno.EWOULDBLOCK,
        errno.EDEADLK,
        getattr(errno, "EDEADLOCK", None),
    )
    if code is not None
)
_LOCK_CONTENTION_WINERRORS = frozenset((32, 33))


def _is_lock_contention_error(exc: OSError) -> bool:
    if exc.errno in _LOCK_CONTENTION_ERRNOS:
        return True
    return getattr(exc, "winerror", None) in _LOCK_CONTENTION_WINERRORS


@contextlib.contextmanager
def acquire_db_lock(db_path: Path) -> Iterator[None]:
    """Hold one cross-process OS lock per database across CLI and web tasks."""
    db_path.parent.mkdir(parents=True, exist_ok=True)
    lock_path = Path(f"{db_path}.lock")
    guard = lock_path.open("a+b")
    locked = False
    if os.name == "nt":
        import msvcrt
    else:
        import fcntl
    try:
        try:
            if os.name == "nt":
                guard.seek(0)
                if lock_path.stat().st_size == 0:
                    guard.write(b"0")
                    guard.flush()
                    guard.seek(0)
                msvcrt.locking(guard.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                fcntl.flock(guard, fcntl.LOCK_EX | fcntl.LOCK_NB)
            locked = True
        except OSError as exc:
            if _is_lock_contention_error(exc):
                raise DatabaseLockedError("已有扫描、打标或向量化任务运行中。") from exc
            raise
        yield
    finally:
        if locked:
            try:
                if os.name == "nt":
                    guard.seek(0)
                    msvcrt.locking(guard.fileno(), msvcrt.LK_UNLCK, 1)
                else:
                    fcntl.flock(guard, fcntl.LOCK_UN)
            except OSError:
                pass
        guard.close()


def ensure_track_columns(conn: sqlite3.Connection, fields: tuple[tuple[str, str], ...]) -> set[str]:
    columns = {r[1] for r in conn.execute("PRAGMA table_info(tracks)")}
    for name, kind in fields:
        if name not in columns:
            conn.execute(f"ALTER TABLE tracks ADD COLUMN {name} {kind}")
            columns.add(name)
    return columns


def init_db(db_path: Path, metas: dict[str, QuestionMeta] | None = None) -> None:
    conn = get_connection(db_path)
    try:
        conn.executescript(SCHEMA_SQL)
        ensure_track_columns(conn, (
            ("bpm", "REAL"),
            ("tag_version", "TEXT"),
            *CHORUS_COLUMNS,
            ("is_missing", "INTEGER NOT NULL DEFAULT 0"),
        ))
        # Reset stale 'processing' rows back to 'pending' on startup after crash/interrupt
        conn.execute(
            "UPDATE tracks SET status = 'pending', updated_at = ? WHERE status = 'processing'",
            (utc_now_iso(),),
        )
        if metas:
            conn.executemany(
                """
                INSERT INTO taxonomy_questions (question_id, question_type, name, category, desc, meta_json)
                VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(question_id) DO UPDATE SET
                    question_type = excluded.question_type,
                    name = excluded.name,
                    category = excluded.category,
                    desc = excluded.desc,
                    meta_json = excluded.meta_json
                """,
                [
                    (m.question_id, m.question_type, m.name, m.category, m.desc, m.meta_json)
                    for m in metas.values()
                ],
            )
            protected_qids: set[str] = set(metas)
            for row in conn.execute("SELECT score_qids_json, noul_qids_json FROM decision_layouts"):
                for col in ("score_qids_json", "noul_qids_json"):
                    raw = row[col]
                    if not raw:
                        continue
                    try:
                        qids = json.loads(raw)
                    except (TypeError, ValueError):
                        continue
                    if isinstance(qids, list):
                        protected_qids.update(str(q) for q in qids)
            for row in conn.execute("SELECT choices_json FROM track_decision_packs"):
                raw = row["choices_json"]
                if not raw:
                    continue
                try:
                    choices = json.loads(raw)
                except (TypeError, ValueError):
                    continue
                if isinstance(choices, dict):
                    protected_qids.update(str(k) for k in choices)
            for row in conn.execute("SELECT DISTINCT question_id FROM decision_nouls"):
                protected_qids.add(row["question_id"])
            existing_qids = {
                row["question_id"]
                for row in conn.execute("SELECT question_id FROM taxonomy_questions")
            }
            stale_qids = sorted(existing_qids - protected_qids)
            chunk_size = 500
            for idx in range(0, len(stale_qids), chunk_size):
                chunk = stale_qids[idx : idx + chunk_size]
                placeholders = ",".join("?" for _ in chunk)
                conn.execute(
                    f"""
                    DELETE FROM taxonomy_questions
                    WHERE question_id IN ({placeholders})
                      AND NOT EXISTS (SELECT 1 FROM decision_nouls n WHERE n.question_id = taxonomy_questions.question_id)
                    """,
                    chunk,
                )
        conn.commit()
    finally:
        conn.close()


def _get_or_create_layout(
    conn: sqlite3.Connection,
    score_qids: list[str],
    noul_qids: list[str],
    now: str,
    cache: dict[str, int] | None = None,
) -> int:
    score_json = json.dumps(score_qids, separators=(",", ":"), ensure_ascii=False)
    noul_json = json.dumps(noul_qids, separators=(",", ":"), ensure_ascii=False)
    digest = hashlib.sha256(f"{score_json}\n{noul_json}".encode("utf-8")).hexdigest()
    if cache is not None and digest in cache:
        return cache[digest]
    row = conn.execute(
        "SELECT layout_id FROM decision_layouts WHERE layout_hash = ?",
        (digest,),
    ).fetchone()
    if row is not None:
        lid = int(row[0])
    else:
        cur = conn.execute(
            """
            INSERT INTO decision_layouts (layout_hash, score_qids_json, noul_qids_json, created_at)
            VALUES (?, ?, ?, ?)
            """,
            (digest, score_json, noul_json, now),
        )
        lid = int(cur.lastrowid)
    if cache is not None:
        cache[digest] = lid
    return lid


def _pack_answers(
    answers: dict[str, Any],
    *,
    hot_threshold: float = HOT_NOUL_THRESHOLD,
) -> tuple[dict[str, str], list[str], bytes, list[str], bytes, list[tuple[str, float, float]]]:
    choices: dict[str, str] = {}
    scores: list[tuple[str, float]] = []
    nouls: list[tuple[str, float]] = []
    hot_nouls: list[tuple[str, float, float]] = []

    for qid, ans in answers.items():
        atype = ans.get("type")
        conf = float(ans.get("confidence", 0.0))
        if atype == "choice":
            choices[qid] = str(ans.get("choice", ""))
        elif atype == "score":
            scores.append((qid, float(ans.get("score", 0.0))))
        elif atype == "noul":
            prob = float(ans.get("noul", 0.0))
            nouls.append((qid, prob))
            if prob >= hot_threshold:
                hot_nouls.append((qid, prob, conf))

    scores.sort(key=lambda item: item[0])
    nouls.sort(key=lambda item: item[0])
    score_qids = [qid for qid, _ in scores]
    noul_qids = [qid for qid, _ in nouls]
    scores_blob = np.asarray([val for _, val in scores], dtype="<f4").tobytes()
    nouls_blob = np.asarray([val for _, val in nouls], dtype="<f4").tobytes()
    return choices, score_qids, scores_blob, noul_qids, nouls_blob, hot_nouls


def encode_archive_payload(payload: dict[str, Any]) -> bytes:
    raw = json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    return zlib.compress(raw, level=6)


def decode_archive_payload(blob: bytes) -> dict[str, Any]:
    return json.loads(zlib.decompress(blob).decode("utf-8"))


def load_track_archive(conn: sqlite3.Connection, track_id: int) -> dict[str, Any] | None:
    row = conn.execute(
        "SELECT payload_zlib FROM track_decisions_archive WHERE track_id = ?",
        (track_id,),
    ).fetchone()
    if row is None:
        return None
    return decode_archive_payload(row[0])


def load_track_pack(conn: sqlite3.Connection, track_id: int) -> dict[str, Any] | None:
    row = conn.execute(
        """
        SELECT p.choices_json, p.scores_blob, p.nouls_blob,
               l.score_qids_json, l.noul_qids_json
        FROM track_decision_packs p
        JOIN decision_layouts l ON l.layout_id = p.layout_id
        WHERE p.track_id = ?
        """,
        (track_id,),
    ).fetchone()
    if row is None:
        return None
    score_qids = json.loads(row[3])
    noul_qids = json.loads(row[4])
    score_vals = np.frombuffer(row[1], dtype="<f4")
    noul_vals = np.frombuffer(row[2], dtype="<f4")
    return {
        "choices": json.loads(row[0]),
        "scores": {qid: float(val) for qid, val in zip(score_qids, score_vals)},
        "nouls": {qid: float(val) for qid, val in zip(noul_qids, noul_vals)},
    }


def _write_decision_pack(
    conn: sqlite3.Connection,
    track_id: int,
    answers: dict[str, Any],
    now: str,
    hot_threshold: float = HOT_NOUL_THRESHOLD,
    layout_cache: dict[str, int] | None = None,
) -> int:
    """Keep the dense pack and the SQL tag index in sync within the caller's transaction."""
    choices, score_ids, scores, noul_ids, nouls, hot = _pack_answers(answers, hot_threshold=hot_threshold)
    layout_id = _get_or_create_layout(conn, score_ids, noul_ids, now, layout_cache)
    conn.execute(
        """
        INSERT INTO track_decision_packs (track_id, layout_id, choices_json, scores_blob, nouls_blob, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(track_id) DO UPDATE SET
            layout_id = excluded.layout_id,
            choices_json = excluded.choices_json,
            scores_blob = excluded.scores_blob,
            nouls_blob = excluded.nouls_blob,
            updated_at = excluded.updated_at
        """,
        (track_id, layout_id, json.dumps(choices, separators=(",", ":"), ensure_ascii=False), scores, nouls, now),
    )
    conn.execute("DELETE FROM decision_nouls WHERE track_id = ?", (track_id,))
    if hot:
        conn.executemany(
            "INSERT INTO decision_nouls (track_id, question_id, prob_true, confidence) VALUES (?, ?, ?, ?)",
            ((track_id, qid, prob, conf) for qid, prob, conf in hot),
        )
    return len(hot)


def save_decision_result(
    db_path: Path,
    track_id: int,
    model: str,
    audio_bytes_sent: int,
    response: dict[str, Any],
    bpm: float | None = None,
    tag_version: str = "1.5.0",
) -> tuple[int, int]:
    """Persist packed binary features, lossless raw archive, and high-relevance SQL tags.

    Returns:
        (input_tokens, total_tokens)
    """
    answers = response.get("answers") or {}
    usage = response.get("usage") or {}
    prompt_feedback = response.get("prompt_feedback")

    input_tokens = int(usage.get("total_input_tokens") or usage.get("input_tokens") or 0)
    total_tokens = int(usage.get("total_tokens") or input_tokens or 0)

    archive_blob = encode_archive_payload(
        {
            "answers": answers,
            "usage": usage,
            "prompt_feedback": prompt_feedback,
        }
    )

    now = utc_now_iso()
    with contextlib.closing(get_connection(db_path)) as conn, conn:
        _write_decision_pack(conn, track_id, answers, now)
        conn.execute(
            """
            INSERT INTO track_decisions_archive (track_id, tag_version, payload_zlib, updated_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(track_id) DO UPDATE SET
                tag_version = excluded.tag_version,
                payload_zlib = excluded.payload_zlib,
                updated_at = excluded.updated_at
            """,
            (track_id, tag_version, sqlite3.Binary(archive_blob), now),
        )

        conn.execute(
            """
            UPDATE tracks
            SET status = 'done', bpm = COALESCE(?, bpm), tag_version = ?,
                error_message = NULL,
                model = ?,
                input_tokens = ?,
                total_tokens = ?,
                audio_bytes_sent = ?,
                updated_at = ?,
                processed_at = ?
            WHERE id = ?
            """,
            (
                bpm, tag_version, model,
                input_tokens,
                total_tokens,
                audio_bytes_sent,
                now,
                now,
                track_id,
            ),
        )

    return input_tokens, total_tokens


def rebuild_packs_from_archive(
    db_path: Path,
    *,
    hot_threshold: float = HOT_NOUL_THRESHOLD,
) -> dict[str, Any]:
    """Rebuild binary packs and high-relevance decision_nouls purely from track_decisions_archive."""
    init_db(db_path)
    now = utc_now_iso()
    rebuilt = hot_total = 0
    layout_cache: dict[str, int] = {}
    with contextlib.closing(get_connection(db_path)) as conn, conn:
        # Stream the archive. Only the derived tables are modified during this scan.
        for tid, blob in conn.execute("SELECT track_id, payload_zlib FROM track_decisions_archive ORDER BY track_id"):
            answers = decode_archive_payload(blob).get("answers") or {}
            hot_total += _write_decision_pack(conn, tid, answers, now, hot_threshold, layout_cache)
            rebuilt += 1
    return {
        "rebuilt_tracks": rebuilt,
        "hot_noul_rows": hot_total,
        "hot_threshold": hot_threshold,
    }


def mark_track_status(
    db_path: Path,
    track_id: int,
    status: str,
    error_message: str | None = None,
) -> None:
    conn = get_connection(db_path)
    try:
        with conn:
            conn.execute(
                "UPDATE tracks SET status = ?, error_message = ?, updated_at = ? WHERE id = ?",
                (status, error_message, utc_now_iso(), track_id),
            )
    finally:
        conn.close()


def count_processed_last_24h(db_path: Path) -> int:
    with snapshot(db_path) as conn:
        if conn is None:
            return 0
        row = conn.execute(
            """
            SELECT COUNT(*) AS cnt
            FROM tracks
            WHERE status = 'done'
              AND processed_at IS NOT NULL
              AND datetime(processed_at) >= datetime('now', '-24 hours')
            """
        ).fetchone()
        return int(row["cnt"]) if row else 0


def get_pending_tracks(db_path: Path, include_errors: bool = True, limit: int | None = None) -> list[sqlite3.Row]:
    statuses = ("pending", "error") if include_errors else ("pending",)
    placeholders = ",".join("?" for _ in statuses)
    with snapshot(db_path) as conn:
        if conn is None:
            return []
        cols = {r["name"] for r in conn.execute("PRAGMA table_info(tracks)")}
        sql = f"""
            SELECT * FROM tracks
            WHERE {eligible_sql(cols)}
              AND status IN ({placeholders})
            ORDER BY id ASC
        """
        params: list[Any] = list(statuses)
        if limit is not None:
            sql += " LIMIT ?"
            params.append(limit)
        return conn.execute(sql, params).fetchall()


def get_track_by_path(db_path: Path, file_path: Path) -> sqlite3.Row | None:
    with snapshot(db_path) as conn:
        if conn is None:
            return None
        return conn.execute("SELECT * FROM tracks WHERE file_path = ?", (str(file_path),)).fetchone()


def get_summary_stats(db_path: Path) -> dict[str, Any]:
    with snapshot(db_path) as conn:
        if conn is None:
            return {
                "breakdown": [],
                "total_input_tokens": 0,
                "avg_input_tokens": 0.0,
            }
        rows = conn.execute(
            "SELECT status, is_duplicate, COUNT(*) AS cnt FROM tracks GROUP BY status, is_duplicate"
        ).fetchall()
        token_row = conn.execute(
            "SELECT COALESCE(SUM(input_tokens), 0) AS sum_in, COALESCE(AVG(input_tokens), 0) AS avg_in FROM tracks WHERE status = 'done'"
        ).fetchone()
        return {
            "breakdown": [dict(r) for r in rows],
            "total_input_tokens": int(token_row["sum_in"] or 0),
            "avg_input_tokens": round(float(token_row["avg_in"] or 0.0), 1),
        }
