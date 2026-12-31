"""Stable catalogue geometry, content-addressed cache and small-library fallbacks."""
from __future__ import annotations

import hashlib
import json
import logging
from pathlib import Path

import numpy as np

from viewer.cache import save_cache

METHODS = ("tsne", "pca", "isomap", "mds", "spectral", "lle", "ica")
DEFER_TSNE_AT = 8_000
log = logging.getLogger(__name__)


def _normalize(values: np.ndarray) -> list[list[float]]:
    values = np.asarray(values, dtype=np.float64)
    if not np.isfinite(values).all():
        raise ValueError("non-finite coordinates")
    values -= values.mean(axis=0)
    values /= float(np.max(np.abs(values))) or 1
    return values.round(4).tolist()


def local_layout(tracks: list[dict]) -> dict:
    """A stable spiral ordered by collection, without inferring acoustic information."""
    n = len(tracks)
    coords = np.zeros((n, 3))
    if n > 1:
        order = sorted(range(n), key=lambda i: tuple(tracks[i][k] for k in ("artist", "album", "title")))
        phase = np.arange(n) * 2.39996323
        radius = np.sqrt((np.arange(n) + 0.5) / n)
        coords[order] = np.column_stack([radius * np.cos(phase), radius * np.sin(phase), np.linspace(-0.6, 0.6, n)])
    return {"method": "local", "coords_2d": coords[:, :2].round(4).tolist(),
            "coords_3d": coords.round(4).tolist(), "labels": [0] * n}


def _read_cache(path: Path, n: int, method: str) -> dict | None:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(data, dict) or data["method"] != method:
            return None
        for dim in (2, 3):
            xy = np.asarray(data[f"coords_{dim}d"])
            if xy.shape != (n, dim) or not np.isfinite(xy).all():
                return None
        labels = data["labels"]
        if len(labels) != n or any(type(x) is not int for x in labels):
            return None
        unique = set(labels)
        if len(unique) > 14 or unique != set(range(len(unique))):
            return None
        return data
    except (OSError, ValueError, KeyError, TypeError, OverflowError):
        return None


def _project(method: str, dim: int, features: np.ndarray) -> np.ndarray:
    from sklearn import manifold
    from sklearn.decomposition import FastICA

    n = len(features)
    if method == "pca":
        return np.pad(features[:, :dim], ((0, 0), (0, max(0, dim - features.shape[1]))))
    neighbors = min(18, n - 2)
    if method == "tsne":
        model = manifold.TSNE(
            n_components=dim, perplexity=min(28, n - 2, max(5, n // 40)),
            init="pca" if features.shape[1] >= dim else "random", learning_rate="auto",
            random_state=42, max_iter=1000 if dim == 2 else 750,
        )
    elif method == "ica":
        model = FastICA(n_components=dim, random_state=42, max_iter=500)
    elif method == "isomap":
        model = manifold.Isomap(n_neighbors=neighbors, n_components=dim)
    elif method == "spectral":
        model = manifold.SpectralEmbedding(n_components=dim, n_neighbors=neighbors, random_state=42)
    elif method == "lle":
        model = manifold.LocallyLinearEmbedding(
            n_neighbors=neighbors, n_components=dim, method="modified", random_state=42,
        )
    else:
        model = manifold.MDS(n_components=dim, random_state=42, n_init=1, max_iter=200)
    values = model.fit_transform(features)
    if values.shape != (n, dim):
        raise ValueError("insufficient projection dimensions")
    return values


def layout(method: str, matrix: np.ndarray, tracks: list[dict], cache_dir: Path, *, startup: bool = False) -> dict:
    n = len(tracks)
    if method not in METHODS:
        raise ValueError(f"Unsupported projection method: {method}")
    if n < 2 or matrix.size == 0 or not np.any(np.ptp(matrix, axis=0) > 1e-7):
        return local_layout(tracks)
    # Avoid quadratic memory pressure from pairwise distance algorithms on large libraries.
    if n <= 6 or (n > 4000 and method in {"mds", "isomap", "lle"}) or (n > 12_000 and method == "tsne"):
        method = "pca"
    digest = hashlib.blake2b(digest_size=12)
    digest.update(np.ascontiguousarray(matrix))
    digest.update(np.asarray([t["id"] for t in tracks], dtype="<i8"))
    path = cache_dir / f"projection_v2_{method}_{digest.hexdigest()}.json"
    cached = _read_cache(path, n, method)
    if cached is not None:
        return cached
    # Preserve the same input scaling and family assignment as a later t-SNE
    # request. Only the final coordinate step uses the fast PCA projection.
    deferred = startup and method == "tsne" and n >= DEFER_TSNE_AT
    if deferred:
        method = "pca"
        path = cache_dir / f"projection_v2_initial_{digest.hexdigest()}.json"
        cached = _read_cache(path, n, method)
        if cached is not None:
            return cached
    try:
        from sklearn.cluster import KMeans
        from sklearn.decomposition import PCA

        features = matrix
        if method != "tsne" and not deferred and n > 6:
            centered = matrix - matrix.mean(axis=0)
            features = centered / np.maximum(np.linalg.norm(centered, axis=1, keepdims=True), 1e-8)
        pca = PCA(n_components=min(50, n - 1, features.shape[1]), random_state=42).fit_transform(features)
        k = min(14, n, max(2, min(4, n // 2) if n < 12 else max(4, n // 90)))
        labels = KMeans(n_clusters=k, random_state=42, n_init=10).fit_predict(pca)
        labels = np.unique(labels, return_inverse=True)[1].tolist()
        result = {
            "method": method, "labels": labels,
            "coords_2d": _normalize(_project(method, 2, pca)),
            "coords_3d": _normalize(_project(method, 3, pca)),
        }
    except (ImportError, ArithmeticError, MemoryError, ValueError, RuntimeError, TypeError, np.linalg.LinAlgError):
        log.warning("Projection %s unavailable, using simpler layout", method, exc_info=True)
        if method == "pca":
            return local_layout(tracks)
        return layout("pca", matrix, tracks, cache_dir)
    save_cache(path, json.dumps(result, allow_nan=False).encode())
    return result
