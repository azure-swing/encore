"""Read-only Decision evidence and reference-song cosine scores for both pickers."""
from __future__ import annotations

import math
import sqlite3
import threading
import zlib
from typing import TYPE_CHECKING

import numpy as np

from catalog import raw_cursor, snapshot, tables_in
from db import decode_archive_payload

if TYPE_CHECKING:
    from viewer.engine import MusicEngine


class FacetIndex:
    """Keep only requested columns on the wire. Decode archived confidence once per snapshot."""

    def __init__(self, engine: MusicEngine, conn: sqlite3.Connection | None):
        self.engine = engine
        self._lock = threading.Lock()
        self._confidence: dict[str, np.ndarray] | None = None
        self._stamps = {}
        if conn is not None and "track_decisions_archive" in tables_in(conn):
            self._stamps = dict(raw_cursor(conn).execute(
                "SELECT track_id, updated_at FROM track_decisions_archive"
            ))

    def _read_confidence(self) -> dict[str, np.ndarray]:
        eng = self.engine
        columns = {}
        with snapshot(eng.db_path) as conn:
            tables = tables_in(conn)
            if conn is None:
                return columns
            # The dense packs contain answers, not confidence. The sparse table is a
            # fallback for older libraries and only contains positive tag answers.
            if "decision_nouls" in tables:
                for tid, key, prob, conf in raw_cursor(conn).execute(
                    "SELECT track_id, question_id, prob_true, confidence FROM decision_nouls"
                ):
                    i, col = eng.id_to_idx.get(tid), eng.noul_id_to_col.get(key)
                    if i is None or col is None or not eng.noul_present[i, col]:
                        continue
                    if not isinstance(conf, (float, int)) or not 0 <= conf <= 1:
                        continue
                    if not isinstance(prob, (float, int)) or abs(eng.noul_mat[i, col] - prob) > 1e-6:
                        continue
                    if key not in columns:
                        columns[key] = np.full(eng.n, np.nan, dtype=np.float32)
                    columns[key][i] = conf
            if self._stamps and "track_decisions_archive" in tables:
                visible = {*eng.noul_id_to_col, *eng.score_id_to_col, *eng.choice_df}
                for tid, stamp, blob in raw_cursor(conn).execute(
                    "SELECT track_id, updated_at, payload_zlib FROM track_decisions_archive"
                ):
                    i = eng.id_to_idx.get(tid)
                    if i is None or not eng.has_tags[i] or self._stamps.get(tid) != stamp:
                        continue
                    try:
                        data = decode_archive_payload(blob)
                    except (ValueError, TypeError, zlib.error):
                        continue
                    answers = data.get("answers") if isinstance(data, dict) else None
                    if not isinstance(answers, dict):
                        continue
                    for key, answer in answers.items():
                        if key not in visible or not isinstance(answer, dict):
                            continue
                        conf = answer.get("confidence")
                        if type(conf) not in (float, int) or not 0 <= conf <= 1:
                            continue
                        if key not in columns:
                            columns[key] = np.full(eng.n, np.nan, dtype=np.float32)
                        columns[key][i] = conf
        return columns

    def confidence(self, key: str) -> np.ndarray | None:
        with self._lock:
            if self._confidence is None:
                self._confidence = self._read_confidence()
            return self._confidence.get(key)

    def catalogue(self, allowed_ids: set[int] | None = None) -> list[dict]:
        """List observed questions and options in this scope, with real support counts."""
        eng = self.engine
        scope = np.ones(eng.n, dtype=bool) if allowed_ids is None else np.array(
            [t["id"] in allowed_ids for t in eng.tracks], dtype=bool
        )
        result = []
        for kind, questions, present in (
            ("tag", eng.noul_qs, eng.noul_present), ("score", eng.score_qs, eng.score_present)
        ):
            for q in questions:
                col = q["col"]
                valid = scope & present[:, col]
                if not valid.any():
                    continue
                # Count matches for a newly selected condition, including zero matches.
                if kind == "tag":
                    count = int((valid & (eng.noul_mat[:, col] >= 0.5)).sum())
                else:
                    count = int((valid & (eng.score_mat[:, col] >= 3.0)).sum())
                result.append({"type": kind, "id": q["id"], "label": q["name"], "en": q["en"],
                               "category": q["category_zh"], "count": count})
        for q in eng.choice_qs:
            key = q["id"]
            counts = {}
            for i in np.flatnonzero(scope):
                value = eng.choices[i].get(key)
                if value:
                    counts[value] = counts.get(value, 0) + 1
            for value, count in counts.items():
                result.append({"type": "choice", "id": f"{key}:{value}", "choice_id": key,
                               "label": eng.choice_label(key, value), "value": value,
                               "category": q["name"], "count": count})
        bpm_count = sum(1 for i in np.flatnonzero(scope) if eng.tracks[i]["bpm"] is not None)
        if bpm_count:
            result.append({"type": "bpm", "id": "bpm", "label": "速度 BPM", "category": "速度", "count": bpm_count})
        return result

    def values(self, kind: str, key: str) -> list[list]:
        """Rows are [track id, answer or cosine, confidence]. Missing answers stay absent."""
        eng = self.engine
        if kind == "reference":
            try:
                src = eng.id_to_idx.get(int(key))
            except ValueError:
                src = None
            if src is None or not eng.has_emb_mask[src]:
                raise ValueError("参考曲目没有可用的音频向量，请换一首歌")
            sims = np.clip(eng.emb_mat @ eng.emb_mat[src], -1.0, 1.0)
            return [[eng.tracks[i]["id"], float(sims[i]), None]
                    for i in np.flatnonzero(eng.has_emb_mask) if i != src]
        if kind == "bpm":
            return [[t["id"], t["bpm"], None] for t in eng.tracks
                    if t["bpm"] is not None and math.isfinite(t["bpm"])]
        if kind == "tag" and key in eng.noul_id_to_col:
            col = eng.noul_id_to_col[key]
            valid, values = eng.noul_present[:, col], eng.noul_mat[:, col]
        elif kind == "score" and key in eng.score_id_to_col:
            col = eng.score_id_to_col[key]
            valid, values = eng.score_present[:, col], eng.score_mat[:, col]
        elif kind == "choice" and key in eng.choice_df:
            valid = eng.has_tags
            values = [row.get(key) for row in eng.choices]
        else:
            raise ValueError("当前曲库没有这项分析数据")
        confidence = self.confidence(key)
        rows = []
        for i in np.flatnonzero(valid):
            value = values[i]
            if value is None or (kind != "choice" and not math.isfinite(value)):
                continue
            conf = float(confidence[i]) if confidence is not None and math.isfinite(confidence[i]) else None
            rows.append([eng.tracks[i]["id"], value if kind == "choice" else float(value), conf])
        return rows
