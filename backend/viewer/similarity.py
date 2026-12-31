"""Shared scoring for roam, related records, and bridge edges."""
from __future__ import annotations

from viewer.i18n import msg

import numpy as np


class Similarity:
    """Use only the sources available on *both* tracks. Keep auxiliary arrays linear in N."""

    def __init__(self, tracks, tagged, embedded, vectors, mood, timbre, genre):
        self.tagged = tagged
        self.embedded = embedded
        self.vectors = vectors
        self.features = ((0.22, mood), (0.17, timbre), (0.15, genre))
        self.duration = np.array([t["duration_sec"] for t in tracks], dtype=np.float32)
        self.fields = []
        for field, weight, label in (
            ("album", 0.17, "api.similarity.001"),
            ("artist", 0.12, "api.similarity.002"),
            ("rel_dir", 0.06, "api.similarity.003"),
        ):
            codes = {"": 0, ".": 0, "未知艺人": 0, "未知专辑": 0}
            values = [codes.setdefault((t[field] or "").casefold().strip(), len(codes)) for t in tracks]
            self.fields.append((np.asarray(values, dtype=np.int32), weight, label))

    def local_reason(self, i: int, j: int) -> str:
        for codes, _, label in self.fields:
            if codes[i] and codes[i] == codes[j]:
                return msg(label)
        if self.duration[i] and self.duration[j] and abs(self.duration[i] - self.duration[j]) <= 30:
            return msg("api.similarity.004")
        return msg("api.similarity.005")

    def _local(self, i, j):
        a, b = self.duration[i], self.duration[j]
        value = np.where((a > 0) & (b > 0), 0.08 / (1 + np.abs(a - b) / 30), 0.0)
        for codes, weight, _ in self.fields:
            value += weight * ((codes[i] != 0) & (codes[i] == codes[j]))
        return value

    def pair(self, i: int, j: int) -> float:
        tags = self.tagged[i] and self.tagged[j]
        vectors = self.embedded[i] and self.embedded[j]
        if not (tags or vectors):
            return float(self._local(i, j))
        sound = float(self.vectors[i] @ self.vectors[j]) if vectors else 0.0
        if not tags:
            return sound
        label = sum(weight * float(matrix[i] @ matrix[j]) for weight, matrix in self.features)
        return label + 0.46 * sound if vectors else label / 0.54

    def block(self, start: int, stop: int) -> tuple[np.ndarray, np.ndarray]:
        """Batch matrix products to avoid doing a full library scan for every row."""
        rows = slice(start, stop)
        both_vec = self.embedded[rows, None] & self.embedded
        both_tag = self.tagged[rows, None] & self.tagged
        if not both_vec.any() and not both_tag.any():
            local = self._local((rows, None), slice(None))
            return local, local.copy()

        sound = self.vectors[rows] @ self.vectors.T if both_vec.any() else None
        if both_tag.any():
            labels = sum(weight * (matrix[rows] @ matrix.T) for weight, matrix in self.features)
            if sound is None:
                scores = labels / 0.54
            elif both_tag.all() and both_vec.all():
                return labels + 0.46 * sound, sound
            else:
                scores = np.where(both_tag, np.where(both_vec, labels + 0.46 * sound, labels / 0.54), sound)
        else:
            scores = sound.copy()
        missing = ~(both_vec | both_tag)
        if missing.any():
            local = self._local((rows, None), slice(None))
            scores[missing] = local[missing]
        return scores, np.where(both_vec, sound, scores) if sound is not None else scores.copy()
