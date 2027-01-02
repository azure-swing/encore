"""Isolated unit tests for MusicEngine.find_bridge scoped kNN behavior."""
from __future__ import annotations

import sys
import unittest
from pathlib import Path
from typing import Callable

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
if str(ROOT / "backend") not in sys.path:
    sys.path.insert(0, str(ROOT / "backend"))

from viewer.engine import MusicEngine  # noqa: E402
from viewer.similarity import Similarity  # noqa: E402


class _CountingBridgeEngine(MusicEngine):
    """Lightweight MusicEngine subclass that exercises find_bridge without a database."""

    def __init__(
        self,
        n: int,
        knn: list[list[tuple[int, float]]],
        sim_row_fn: Callable[[int], np.ndarray],
        artists: dict[int, str] | None = None,
    ) -> None:
        self.n = n
        self._locale = "zh-CN"
        self.knn = knn
        self._sim_row_fn = sim_row_fn
        self.sim_row_calls = 0
        self.tracks = []
        self.id_to_idx = {}
        self.artist_tokens = []
        for idx in range(n):
            tid = 1000 + idx
            artist = (artists or {}).get(idx, f"Artist {idx}")
            self.id_to_idx[tid] = idx
            self.tracks.append(
                {
                    "id": tid,
                    "title": f"Track {idx}",
                    "artist": artist,
                    "album": f"Album {idx}",
                    "rel_dir": "",
                    "duration_sec": 180.0,
                    "has_tags": False,
                    "has_embedding": False,
                    "bpm": 120.0,
                    "chorus_start_sec": 45.0,
                    "preview_start_sec": 45.0,
                    "language_zh": "",
                    "era_zh": "",
                    "tonality_zh": "",
                    "meter_zh": "",
                    "cluster_id": 0,
                    "cluster_name": "Cluster 0",
                    "cluster_color": "#5d87c9",
                }
            )
            self.artist_tokens.append({artist.lower()})
        self.score_id_to_col = {}
        self.score_mat = np.zeros((n, 0), dtype=np.float32)
        self.top_moods = [[] for _ in range(n)]
        self.top_scenes = [[] for _ in range(n)]
        self.top_tags = [[] for _ in range(n)]
        self.has_tags = np.zeros(n, dtype=bool)
        self.has_emb_mask = np.zeros(n, dtype=bool)
        empty = np.zeros((n, 0), dtype=np.float32)
        self.similarity = Similarity(self.tracks, self.has_tags, self.has_emb_mask, empty, empty, empty, empty)

    def _hybrid_sim_row(self, i: int) -> np.ndarray:
        self.sim_row_calls += 1
        return self._sim_row_fn(i)

    def _hybrid_sim_pair(self, i: int, j: int) -> float:
        return float(self._sim_row_fn(i)[j])


def _ring_component_knn(indices: list[int], k: int = 18, sim: float = 0.85) -> dict[int, list[tuple[int, float]]]:
    """Connect each node in indices to k nearby peers within the same component."""
    size = len(indices)
    degree = min(k, size - 1)
    adj: dict[int, list[tuple[int, float]]] = {}
    for pos, u in enumerate(indices):
        nbrs = []
        for offset in range(1, degree + 1):
            v = indices[(pos + offset) % size]
            nbrs.append((v, sim))
        adj[u] = nbrs
    return adj


class EngineBridgeTests(unittest.TestCase):
    def _assert_valid_bridge(
        self,
        res: dict | None,
        src_id: int,
        dst_id: int,
        allowed_ids: set[int] | None = None,
    ) -> list[int]:
        self.assertIsNotNone(res)
        assert res is not None
        self.assertEqual(set(res.keys()), {"src", "dst", "hop_count", "steps", "hops", "direct_similarity"})
        step_ids = [step["id"] for step in res["steps"]]
        self.assertEqual(step_ids[0], src_id)
        self.assertEqual(step_ids[-1], dst_id)
        self.assertEqual(res["src"]["id"], src_id)
        self.assertEqual(res["dst"]["id"], dst_id)
        self.assertEqual(res["hop_count"], len(res["hops"]))
        self.assertEqual(res["hop_count"], len(step_ids) - 1)
        self.assertGreaterEqual(res["hop_count"], 1)
        for hop, a, b in zip(res["hops"], step_ids[:-1], step_ids[1:]):
            self.assertEqual(hop["from_id"], a)
            self.assertEqual(hop["to_id"], b)
            self.assertIn("similarity", hop)
            self.assertIn("explain", hop)
        if allowed_ids is not None:
            expected_allowed = set(allowed_ids) | {src_id, dst_id}
            self.assertTrue(set(step_ids).issubset(expected_allowed), f"Steps escaped allowed_ids: {step_ids}")
        return step_ids

    def test_small_scoped_subset_uses_dense_scoped_knn_and_stays_connected(self):
        n = 60
        # Global kNN points every subset node only to disallowed nodes (>= 20).
        knn = [[(20 + (i % 40), 0.9)] for i in range(n)]
        pair_sim = {(0, 5): 0.92, (5, 11): 0.92, (11, 19): 0.92}

        def sim_row(u: int) -> np.ndarray:
            row = np.full(n, 0.05, dtype=np.float32)
            row[u] = 1.0
            for (a, b), val in pair_sim.items():
                if u == a:
                    row[b] = val
                elif u == b:
                    row[a] = val
            return row

        eng = _CountingBridgeEngine(n=n, knn=knn, sim_row_fn=sim_row)
        allowed = {1000 + i for i in range(20)}

        res = eng.find_bridge(1000, 1019, allowed_ids=allowed)
        step_ids = self._assert_valid_bridge(res, 1000, 1019, allowed)
        self.assertEqual(step_ids, [1000, 1005, 1011, 1019])
        self.assertEqual(eng.sim_row_calls, len(allowed))

    def test_large_scoped_subset_uses_filtered_global_knn_without_sim_row_calls(self):
        n = 650
        allowed_idxs = list(range(600))
        disallowed_idx = 625
        knn: list[list[tuple[int, float]]] = [[] for _ in range(n)]
        ring = _ring_component_knn(allowed_idxs, k=16, sim=0.60)
        for u, nbrs in ring.items():
            knn[u] = nbrs
        # Add an attractive shortcut through a disallowed track that must be ignored.
        knn[0].append((disallowed_idx, 0.99))
        knn[disallowed_idx].append((599, 0.99))
        # Add a high-similarity allowed path: 0 -> 150 -> 350 -> 599.
        knn[0].append((150, 0.94))
        knn[150].append((350, 0.94))
        knn[350].append((599, 0.94))

        def sim_row(u: int) -> np.ndarray:
            row = np.full(n, 0.20, dtype=np.float32)
            row[u] = 1.0
            return row

        eng = _CountingBridgeEngine(n=n, knn=knn, sim_row_fn=sim_row)
        allowed = {1000 + i for i in allowed_idxs}

        res = eng.find_bridge(1000, 1599, allowed_ids=allowed)
        step_ids = self._assert_valid_bridge(res, 1000, 1599, allowed)
        self.assertEqual(step_ids, [1000, 1150, 1350, 1599])
        self.assertNotIn(1000 + disallowed_idx, step_ids)
        self.assertEqual(eng.sim_row_calls, 0)

    def test_large_scoped_subset_preserves_artist_avoidance_and_alt_seed(self):
        n = 600
        knn: list[list[tuple[int, float]]] = [[] for _ in range(n)]
        # Route 1: 0 -> 1 -> 599 (higher sim, but track 1 has the same artist as track 0).
        # Route 2: 0 -> 2 -> 599 (slightly lower sim, different artist).
        # Route 3: 0 -> 3 -> 599 (alternate route for alt_seed).
        knn[0] = [(1, 0.95), (2, 0.90), (3, 0.85)]
        knn[1] = [(599, 0.95)]
        knn[2] = [(599, 0.90)]
        knn[3] = [(599, 0.85)]

        def sim_row(u: int) -> np.ndarray:
            row = np.full(n, 0.20, dtype=np.float32)
            row[u] = 1.0
            return row

        eng = _CountingBridgeEngine(
            n=n,
            knn=knn,
            sim_row_fn=sim_row,
            artists={0: "Shared Artist", 1: "Shared Artist"},
        )
        allowed = {1000 + i for i in range(599)}  # 599 + dst(1599) => 600 > 500

        res_avoid = eng.find_bridge(1000, 1599, avoid_same_artist=True, alt_seed=0, allowed_ids=allowed)
        self.assertEqual(self._assert_valid_bridge(res_avoid, 1000, 1599, allowed), [1000, 1002, 1599])

        res_allow_same = eng.find_bridge(1000, 1599, avoid_same_artist=False, alt_seed=0, allowed_ids=allowed)
        self.assertEqual(self._assert_valid_bridge(res_allow_same, 1000, 1599, allowed), [1000, 1001, 1599])

        res_alt = eng.find_bridge(1000, 1599, avoid_same_artist=True, alt_seed=1, allowed_ids=allowed)
        alt_steps = self._assert_valid_bridge(res_alt, 1000, 1599, allowed)
        self.assertNotEqual(alt_steps, [1000, 1002, 1599])
        self.assertEqual(eng.sim_row_calls, 0)

    def test_large_scoped_subset_disconnected_components_fallback_bridges_lazily(self):
        n = 620
        comp_a = list(range(300))
        comp_b = list(range(300, 600))
        knn: list[list[tuple[int, float]]] = [[] for _ in range(n)]
        for u, nbrs in _ring_component_knn(comp_a, k=18, sim=0.88).items():
            knn[u] = nbrs
        for u, nbrs in _ring_component_knn(comp_b, k=18, sim=0.88).items():
            knn[u] = nbrs
        # Global kNN only connects A and B via a disallowed track (610).
        knn[299].append((610, 0.90))
        knn[610].append((300, 0.90))
        # Inside B, node 300 is directly connected to dst (599) so 299 -> 300 -> 599
        # is strictly cheaper than a direct low-similarity jump 299 -> 599.
        knn[300].append((599, 0.92))

        def sim_row(u: int) -> np.ndarray:
            row = np.full(n, 0.10, dtype=np.float32)
            if u < 300:
                row[:300] = 0.85
            elif u < 600:
                row[300:600] = 0.85
            # Boundary affinity between 299 (in A) and component B (strongest to 300, mild to 599).
            if u == 299:
                row[300] = 0.90
                row[599] = 0.20
            elif u == 300:
                row[299] = 0.90
            elif u == 599:
                row[299] = 0.20
            row[u] = 1.0
            return row

        eng = _CountingBridgeEngine(n=n, knn=knn, sim_row_fn=sim_row)
        allowed = {1000 + i for i in range(600)}

        res = eng.find_bridge(1000, 1599, allowed_ids=allowed)
        step_ids = self._assert_valid_bridge(res, 1000, 1599, allowed)
        self.assertGreater(len(step_ids), 2)
        self.assertIn(1299, step_ids)
        self.assertIn(1300, step_ids)
        self.assertGreater(eng.sim_row_calls, 0)
        self.assertLessEqual(eng.sim_row_calls, 10)

        # alt_seed on disconnected fallback should stay bounded too.
        eng.sim_row_calls = 0
        res_alt = eng.find_bridge(1000, 1599, alt_seed=1, allowed_ids=allowed)
        self._assert_valid_bridge(res_alt, 1000, 1599, allowed)
        self.assertLessEqual(eng.sim_row_calls, 10)

    def test_large_scoped_subset_empty_filtered_knn_finds_multihop_chain_lazily(self):
        n = 600
        knn: list[list[tuple[int, float]]] = [[] for _ in range(n)]
        chain = {(0, 1): 0.90, (1, 2): 0.90, (2, 3): 0.90}

        def sim_row(u: int) -> np.ndarray:
            row = np.full(n, 0.05, dtype=np.float32)
            row[u] = 1.0
            for (a, b), val in chain.items():
                if u == a:
                    row[b] = val
                elif u == b:
                    row[a] = val
            return row

        eng = _CountingBridgeEngine(n=n, knn=knn, sim_row_fn=sim_row)
        allowed = {1000 + i for i in range(n)}

        res = eng.find_bridge(1000, 1003, allowed_ids=allowed)
        step_ids = self._assert_valid_bridge(res, 1000, 1003, allowed)
        self.assertEqual(step_ids, [1000, 1001, 1002, 1003])
        self.assertLessEqual(eng.sim_row_calls, 10)

    def test_large_scoped_subset_deeply_fragmented_respects_lazy_call_budget(self):
        n = 650
        knn: list[list[tuple[int, float]]] = [[] for _ in range(n)]

        def sim_row(u: int) -> np.ndarray:
            row = np.full(n, 0.15, dtype=np.float32)
            cluster = u // 20
            lo = cluster * 20
            hi = min(n, lo + 20)
            row[lo:hi] = 0.90
            row[u] = 1.0
            return row

        eng = _CountingBridgeEngine(n=n, knn=knn, sim_row_fn=sim_row)
        allowed = {1000 + i for i in range(600)}

        res = eng.find_bridge(1000, 1599, allowed_ids=allowed)
        self._assert_valid_bridge(res, 1000, 1599, allowed)
        self.assertLessEqual(eng.sim_row_calls, MusicEngine._BRIDGE_LAZY_MAX_CALLS)

    def test_invalid_and_minimal_inputs(self):
        n = 10
        knn = [[((i + 1) % n, 0.8)] for i in range(n)]
        eng = _CountingBridgeEngine(n=n, knn=knn, sim_row_fn=lambda u: np.full(n, 0.5, dtype=np.float32))

        self.assertIsNone(eng.find_bridge(1000, 1000))
        self.assertIsNone(eng.find_bridge(9999, 1001))
        self.assertIsNone(eng.find_bridge(1000, 9999))

        res = eng.find_bridge(1000, 1005, allowed_ids=set())
        self.assertEqual(self._assert_valid_bridge(res, 1000, 1005, set()), [1000, 1005])


if __name__ == "__main__":
    unittest.main()
