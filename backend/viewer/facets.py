"""Read-only Decision evidence and reference-song cosine scores for both pickers."""
from __future__ import annotations

from viewer.i18n import aliases, msg

import base64
import math
import sqlite3
import threading
import zlib
from typing import TYPE_CHECKING, Iterator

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

    def _confidence_rows(self, track_id: int | None = None) -> Iterator[tuple[int, str, float]]:
        eng = self.engine
        where, params = ("", ()) if track_id is None else (" WHERE track_id = ?", (track_id,))
        with snapshot(eng.db_path) as conn:
            if conn is None:
                return
            tables = tables_in(conn)
            # The dense packs contain answers, not confidence. The sparse table is a
            # fallback for older libraries and only contains positive tag answers.
            if "decision_nouls" in tables:
                for tid, key, prob, conf in raw_cursor(conn).execute(
                    "SELECT track_id, question_id, prob_true, confidence FROM decision_nouls" + where, params
                ):
                    i, col = eng.id_to_idx.get(tid), eng.noul_id_to_col.get(key)
                    if i is None or col is None or not eng.noul_present[i, col]:
                        continue
                    if not isinstance(conf, (float, int)) or not 0 <= conf <= 1:
                        continue
                    if not isinstance(prob, (float, int)) or abs(eng.noul_mat[i, col] - prob) > 1e-6:
                        continue
                    yield i, key, conf
            if self._stamps and "track_decisions_archive" in tables:
                visible = {*eng.noul_id_to_col, *eng.score_id_to_col, *eng.choice_df}
                for tid, stamp, blob in raw_cursor(conn).execute(
                    "SELECT track_id, updated_at, payload_zlib FROM track_decisions_archive" + where, params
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
                        yield i, key, conf

    def _read_confidence(self) -> dict[str, np.ndarray]:
        columns = {}
        for i, key, conf in self._confidence_rows():
            if key not in columns:
                columns[key] = np.full(self.engine.n, np.nan, dtype=np.float32)
            columns[key][i] = conf
        return columns

    def track_tags(self, track_id: int, presentation) -> list[dict]:
        """Use only this track's archive unless a previous filter already loaded all columns."""
        i = presentation.id_to_idx[track_id]
        columns = self._confidence
        if columns is None:
            confidence = {key: c for _, key, c in self._confidence_rows(track_id)}
        else:
            confidence = {k: float(c[i]) for k, c in columns.items() if math.isfinite(c[i])}
        tags = []
        for q in presentation.noul_qs:
            col = q["col"]
            score = float(presentation.noul_mat[i, col])
            if presentation.noul_present[i, col] and score >= 0.5:
                tags.append({"id": q["id"], "name": q["name"], "category": q["category_zh"],
                             "relevance": score, "confidence": confidence.get(q["id"])})
        return sorted(tags, key=lambda item: -item["relevance"])

    def confidence(self, key: str) -> np.ndarray | None:
        with self._lock:
            if self._confidence is None:
                self._confidence = self._read_confidence()
            return self._confidence.get(key)

    def catalogue(self, allowed_ids: set[int] | None = None, *, presentation=None,
                  include_matches: bool = False) -> list[dict]:
        """List observed questions and options in this scope, with real support counts."""
        eng = presentation or self.engine
        scope = eng._id_mask(allowed_ids)
        indices = np.flatnonzero(scope)
        result = []

        def support(mask: np.ndarray) -> dict:
            # A bit per in-scope song, in catalogue order. No second round trip
            # when the listener types, skips a track or adjusts a threshold.
            data = {"count": int(np.count_nonzero(mask))}
            if include_matches:
                bits = np.packbits(mask, bitorder="little")
                data["matches"] = base64.b64encode(bits).decode("ascii")
            return data

        for kind, questions, present, values, threshold in (
            ("tag", eng.noul_qs, eng.noul_present, eng.noul_mat, 0.5),
            ("score", eng.score_qs, eng.score_present, eng.score_mat, 3.0),
        ):
            for q in questions:
                col = q["col"]
                valid = present[indices, col]
                if not valid.any():
                    continue
                matches = valid & (values[indices, col] >= threshold)
                result.append({"type": kind, "id": q["id"], "label": q["name"], "en": q["en"],
                               "aliases": aliases("tax." + q["id"]), "category": q["category_zh"], **support(matches)})
        for q in eng.choice_qs:
            key = q["id"]
            groups = {}
            for position, i in enumerate(indices):
                value = eng.choices[i].get(key)
                if value:
                    groups.setdefault(value, []).append(position)
            for value, positions in groups.items():
                stats = {"count": len(positions)}
                if include_matches:
                    mask = np.zeros(len(indices), dtype=bool)
                    mask[positions] = True
                    stats = support(mask)
                result.append({"type": "choice", "id": f"{key}:{value}", "choice_id": key,
                               "label": eng.choice_label(key, value), "value": value,
                               "aliases": aliases(f"option.{key}.{value}"), "category": q["name"], **stats})
        bpms = (eng.tracks[i]["bpm"] for i in indices)
        valid_bpm = np.fromiter((v is not None and 0 <= v <= 999 for v in bpms), dtype=bool)
        if valid_bpm.any():
            result.append({"type": "bpm", "id": "bpm", "label": msg("api.facets.001"),
                           "category": msg("library.020"), **support(valid_bpm)})
        return result

    def browser(self, allowed_ids: set[int] | None, presentation, include_matches: bool) -> dict:
        result = {"revision": presentation.revision, "items": self.catalogue(
            allowed_ids, presentation=presentation, include_matches=include_matches)}
        if include_matches:
            result["track_ids"] = [presentation.tracks[i]["id"]
                                   for i in np.flatnonzero(presentation._id_mask(allowed_ids))]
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
                raise ValueError(msg("api.facets.002"))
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
            raise ValueError(msg("api.facets.003"))
        confidence = self.confidence(key)
        rows = []
        for i in np.flatnonzero(valid):
            value = values[i]
            if value is None or (kind != "choice" and not math.isfinite(value)):
                continue
            conf = float(confidence[i]) if confidence is not None and math.isfinite(confidence[i]) else None
            rows.append([eng.tracks[i]["id"], value if kind == "choice" else float(value), conf])
        return rows
