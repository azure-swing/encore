"""SQLite persistence layer for scanned tracks and Decisions API results."""

from __future__ import annotations

import contextlib
import json
import os
import sqlite3
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator

from catalog import eligible_sql, snapshot
from taxonomy_adapter import QuestionMeta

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
    prompt_feedback_json TEXT,
    raw_usage_json TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    processed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_tracks_status ON tracks(status);
CREATE INDEX IF NOT EXISTS idx_tracks_dedup ON tracks(dedup_key);
CREATE INDEX IF NOT EXISTS idx_tracks_sha256 ON tracks(file_sha256);

CREATE TABLE IF NOT EXISTS decision_choices (
    track_id INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
    question_id TEXT NOT NULL REFERENCES taxonomy_questions(question_id),
    choice TEXT NOT NULL,
    confidence REAL NOT NULL,
    probabilities_json TEXT NOT NULL,
    PRIMARY KEY (track_id, question_id)
);

CREATE TABLE IF NOT EXISTS decision_scores (
    track_id INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
    question_id TEXT NOT NULL REFERENCES taxonomy_questions(question_id),
    score REAL NOT NULL,
    confidence REAL NOT NULL,
    probabilities_json TEXT NOT NULL,
    PRIMARY KEY (track_id, question_id)
);

CREATE TABLE IF NOT EXISTS decision_nouls (
    track_id INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
    question_id TEXT NOT NULL REFERENCES taxonomy_questions(question_id),
    prob_true REAL NOT NULL,
    confidence REAL NOT NULL,
    PRIMARY KEY (track_id, question_id)
);

CREATE INDEX IF NOT EXISTS idx_nouls_prob ON decision_nouls(question_id, prob_true DESC);
CREATE INDEX IF NOT EXISTS idx_choices_val ON decision_choices(question_id, choice);

CREATE TABLE IF NOT EXISTS artist_profiles (
    artist_key TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    artist_form TEXT, -- solo_male | solo_female | male_band | female_band | mixed_band | girl_group | boy_group | mixed_group | vocaloid | composer | other
    vocal_gender_override TEXT,
    vocal_count_override TEXT,
    notes TEXT,
    updated_at TEXT NOT NULL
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


@contextlib.contextmanager
def acquire_db_lock(db_path: Path) -> Iterator[None]:
    """Hold one cross-process OS lock per database across CLI and web tasks."""
    db_path.parent.mkdir(parents=True, exist_ok=True)
    lock_path = Path(f"{db_path}.lock")
    guard = lock_path.open("a+b")
    locked = False
    try:
        try:
            if os.name == "nt":
                import msvcrt

                guard.seek(0)
                if lock_path.stat().st_size == 0:
                    guard.write(b"0")
                    guard.flush()
                    guard.seek(0)
                msvcrt.locking(guard.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl

                fcntl.flock(guard, fcntl.LOCK_EX | fcntl.LOCK_NB)
            locked = True
        except OSError as exc:
            raise DatabaseLockedError("已有扫描、打标或向量化任务运行中。") from exc
        yield
    finally:
        if locked:
            try:
                if os.name == "nt":
                    import msvcrt

                    guard.seek(0)
                    msvcrt.locking(guard.fileno(), msvcrt.LK_UNLCK, 1)
                else:
                    import fcntl

                    fcntl.flock(guard, fcntl.LOCK_UN)
            except OSError:
                pass
        guard.close()


def init_db(db_path: Path, metas: dict[str, QuestionMeta] | None = None) -> None:
    conn = get_connection(db_path)
    try:
        conn.executescript(SCHEMA_SQL)
        columns = {r["name"] for r in conn.execute("PRAGMA table_info(tracks)")}
        for name, kind in (
            ("bpm", "REAL"),
            ("tag_version", "TEXT"),
            ("chorus_start_sec", "REAL"),
            ("chorus_confidence", "REAL"),
            ("chorus_method", "TEXT"),
            ("is_missing", "INTEGER NOT NULL DEFAULT 0"),
        ):
            if name not in columns:
                conn.execute(f"ALTER TABLE tracks ADD COLUMN {name} {kind}")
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
            placeholders = ",".join("?" for _ in metas)
            conn.execute(
                f"""
                DELETE FROM taxonomy_questions
                WHERE question_id NOT IN ({placeholders})
                  AND NOT EXISTS (SELECT 1 FROM decision_choices c WHERE c.question_id = taxonomy_questions.question_id)
                  AND NOT EXISTS (SELECT 1 FROM decision_scores s WHERE s.question_id = taxonomy_questions.question_id)
                  AND NOT EXISTS (SELECT 1 FROM decision_nouls n WHERE n.question_id = taxonomy_questions.question_id)
                """,
                list(metas.keys()),
            )
        conn.commit()
    finally:
        conn.close()


def save_decision_result(
    db_path: Path,
    track_id: int,
    model: str,
    audio_bytes_sent: int,
    response: dict[str, Any],
    bpm: float | None = None,
    tag_version: str = "1.5.0",
) -> tuple[int, int]:
    """Persist choice/score/noul answers and usage stats for a track in a single transaction.

    Returns:
        (input_tokens, total_tokens)
    """
    answers = response.get("answers") or {}
    usage = response.get("usage") or {}
    prompt_feedback = response.get("prompt_feedback")

    input_tokens = int(usage.get("total_input_tokens") or usage.get("input_tokens") or 0)
    total_tokens = int(usage.get("total_tokens") or input_tokens or 0)

    choice_rows = []
    score_rows = []
    noul_rows = []

    for qid, ans in answers.items():
        atype = ans.get("type")
        conf = float(ans.get("confidence", 0.0))
        if atype == "choice":
            choice_rows.append(
                (
                    track_id,
                    qid,
                    str(ans.get("choice", "")),
                    conf,
                    json.dumps(ans.get("probabilities") or {}, ensure_ascii=False),
                )
            )
        elif atype == "score":
            score_rows.append(
                (
                    track_id,
                    qid,
                    float(ans.get("score", 0.0)),
                    conf,
                    json.dumps(ans.get("probabilities") or {}, ensure_ascii=False),
                )
            )
        elif atype == "noul":
            noul_rows.append((track_id, qid, float(ans.get("noul", 0.0)), conf))

    now = utc_now_iso()
    conn = get_connection(db_path)
    try:
        with conn:
            conn.execute("DELETE FROM decision_choices WHERE track_id = ?", (track_id,))
            conn.execute("DELETE FROM decision_scores WHERE track_id = ?", (track_id,))
            conn.execute("DELETE FROM decision_nouls WHERE track_id = ?", (track_id,))

            if choice_rows:
                conn.executemany(
                    """
                    INSERT INTO decision_choices (track_id, question_id, choice, confidence, probabilities_json)
                    VALUES (?, ?, ?, ?, ?)
                    """,
                    choice_rows,
                )
            if score_rows:
                conn.executemany(
                    """
                    INSERT INTO decision_scores (track_id, question_id, score, confidence, probabilities_json)
                    VALUES (?, ?, ?, ?, ?)
                    """,
                    score_rows,
                )
            if noul_rows:
                conn.executemany(
                    """
                    INSERT INTO decision_nouls (track_id, question_id, prob_true, confidence)
                    VALUES (?, ?, ?, ?)
                    """,
                    noul_rows,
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
                    prompt_feedback_json = ?,
                    raw_usage_json = ?,
                    updated_at = ?,
                    processed_at = ?
                WHERE id = ?
                """,
                (
                    bpm, tag_version, model,
                    input_tokens,
                    total_tokens,
                    audio_bytes_sent,
                    json.dumps(prompt_feedback, ensure_ascii=False) if prompt_feedback else None,
                    json.dumps(usage, ensure_ascii=False),
                    now,
                    now,
                    track_id,
                ),
            )
    finally:
        conn.close()

    return input_tokens, total_tokens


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
        return conn.execute("SELECT * FROM tracks WHERE file_path = ?", (str(file_path),)).fetchone()


def get_summary_stats(db_path: Path) -> dict[str, Any]:
    with snapshot(db_path) as conn:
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
