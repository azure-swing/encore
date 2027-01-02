"""Offline regression tests for backend/tempo.py thread safety, env isolation, and DSP."""

from __future__ import annotations

import contextlib
import io
import os
import sys
import tempfile
import threading
import time
import types
import unittest
from concurrent.futures import Future, ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))
import config
import db
import tempo


def _make_fake_torch_and_deeprhythm(pred_cls, split_audio_fn, compute_hcqm_fn):
    """Build lightweight fake torch + deeprhythm modules so tests run without PyTorch."""

    class _FakeTensor:
        def __init__(self, arr: np.ndarray):
            self._arr = np.asarray(arr, dtype=np.float32)

        def __len__(self) -> int:
            return len(self._arr)

        def to(self, _device: str) -> "_FakeTensor":
            return self

        def permute(self, *dims: int) -> "_FakeTensor":
            return _FakeTensor(np.transpose(self._arr, dims))

        def mean(self, dim: int = 0) -> "_FakeTensor":
            return _FakeTensor(self._arr.mean(axis=dim))

        def cpu(self) -> "_FakeTensor":
            return self

        def numpy(self) -> np.ndarray:
            return self._arr

    fake_torch = types.ModuleType("torch")
    fake_torch.no_grad = contextlib.nullcontext
    fake_torch.Tensor = _FakeTensor

    def _softmax(tensor: _FakeTensor, dim: int = 1) -> _FakeTensor:
        arr = tensor._arr
        shifted = arr - np.max(arr, axis=dim, keepdims=True)
        exps = np.exp(shifted)
        return _FakeTensor(exps / np.sum(exps, axis=dim, keepdims=True))

    fake_torch.softmax = _softmax

    fake_dr = types.ModuleType("deeprhythm")
    fake_dr.DeepRhythmPredictor = pred_cls
    fake_dr_audio = types.ModuleType("deeprhythm.audio_proc")
    fake_dr_hcqm = types.ModuleType("deeprhythm.audio_proc.hcqm")
    fake_dr_hcqm.compute_hcqm = compute_hcqm_fn
    fake_dr_utils = types.ModuleType("deeprhythm.utils")
    fake_dr_utils.split_audio = split_audio_fn

    return {
        "torch": fake_torch,
        "deeprhythm": fake_dr,
        "deeprhythm.audio_proc": fake_dr_audio,
        "deeprhythm.audio_proc.hcqm": fake_dr_hcqm,
        "deeprhythm.utils": fake_dr_utils,
    }, _FakeTensor


class TempoThreadSafetyTests(unittest.TestCase):
    def setUp(self):
        tempo.clear_model_cache()
        self.addCleanup(tempo.clear_model_cache)

    def test_infer_lock_serializes_concurrent_md_beat_this_calls(self):
        counter_lock = threading.Lock()
        active = 0
        max_active = 0
        calls = 0

        def fake_model(sig: np.ndarray, sr: int):
            nonlocal active, max_active, calls
            with counter_lock:
                active += 1
                calls += 1
                if active > max_active:
                    max_active = active
            try:
                time.sleep(0.025)
                beats = np.arange(0.5, 10.0, 0.5, dtype=np.float64)
                downbeats = beats[::4]
                return beats, downbeats
            finally:
                with counter_lock:
                    active -= 1

        pcm = np.zeros(tempo.DECODE_SR * 10, dtype=np.float32)
        with patch.object(tempo, "_get_md_beat_this", return_value=fake_model):
            with ThreadPoolExecutor(max_workers=6) as pool:
                futures = [
                    pool.submit(tempo._estimate_md_beat_this, pcm, tempo.DECODE_SR, "cpu")
                    for _ in range(6)
                ]
                results = [f.result() for f in futures]

        self.assertEqual(calls, 6)
        self.assertEqual(max_active, 1)
        for res in results:
            self.assertEqual(res["backend"], "md_beat_this")
            self.assertEqual(res["bpm"], 120.0)

    def test_infer_lock_serializes_concurrent_deeprhythm_calls(self):
        counter_lock = threading.Lock()
        active = 0
        max_active = 0
        calls = 0

        logits = np.full((2, 256), -10.0, dtype=np.float32)
        logits[:, 90] = 10.0  # 30 + 90 + 0.5 = 120.5 BPM

        fake_modules, fake_tensor_cls = _make_fake_torch_and_deeprhythm(
            pred_cls=object,
            split_audio_fn=lambda _pcm, _sr: fake_tensor_cls(np.zeros((2, 1, 1, 1), dtype=np.float32)),
            compute_hcqm_fn=lambda clips, *_specs: clips,
        )

        class _FakePred:
            device = "cpu"
            specs = ()

            def model(self, _inp):
                nonlocal active, max_active, calls
                with counter_lock:
                    active += 1
                    calls += 1
                    if active > max_active:
                        max_active = active
                try:
                    time.sleep(0.025)
                    return fake_tensor_cls(logits)
                finally:
                    with counter_lock:
                        active -= 1

        pcm = np.zeros(tempo.DECODE_SR * 10, dtype=np.float32)
        with (
            patch.dict(sys.modules, fake_modules),
            patch.object(tempo, "_get_deeprhythm", return_value=_FakePred()),
        ):
            with ThreadPoolExecutor(max_workers=6) as pool:
                futures = [
                    pool.submit(tempo._estimate_deeprhythm, pcm, tempo.DECODE_SR, "cpu")
                    for _ in range(6)
                ]
                results = [f.result() for f in futures]

        self.assertEqual(calls, 6)
        self.assertEqual(max_active, 1)
        for res in results:
            self.assertEqual(res["backend"], "deeprhythm")
            self.assertEqual(res["bpm"], 120.5)


class TempoEnvIsolationTests(unittest.TestCase):
    def setUp(self):
        tempo.clear_model_cache()
        self.addCleanup(tempo.clear_model_cache)

    def test_model_loading_and_inference_never_mutate_proxy_env(self):
        observed_envs: list[tuple[str, str | None, str | None]] = []

        class _FakeAudio2Beats:
            def __init__(self, **_kwargs):
                observed_envs.append(("md_init", os.environ.get("HTTPS_PROXY"), os.environ.get("HTTP_PROXY")))

            def __call__(self, _sig, _sr):
                observed_envs.append(("md_infer", os.environ.get("HTTPS_PROXY"), os.environ.get("HTTP_PROXY")))
                beats = np.arange(0.5, 10.0, 0.5, dtype=np.float64)
                return beats, beats[::4]

        fake_md = types.ModuleType("md_beat_this")
        fake_md_inf = types.ModuleType("md_beat_this.inference")
        fake_md_inf.Audio2Beats = _FakeAudio2Beats

        logits = np.full((1, 256), -10.0, dtype=np.float32)
        logits[:, 90] = 10.0

        fake_dr_modules, fake_tensor_cls = _make_fake_torch_and_deeprhythm(
            pred_cls=None,
            split_audio_fn=lambda _pcm, _sr: fake_tensor_cls(np.zeros((1, 1, 1, 1), dtype=np.float32)),
            compute_hcqm_fn=lambda clips, *_specs: clips,
        )

        class _FakeDeepRhythmPredictor:
            def __init__(self, device: str = "cpu", quiet: bool = True):
                self.device = device
                self.specs = ()
                observed_envs.append(("dr_init", os.environ.get("HTTPS_PROXY"), os.environ.get("HTTP_PROXY")))

            def model(self, _inp):
                observed_envs.append(("dr_infer", os.environ.get("HTTPS_PROXY"), os.environ.get("HTTP_PROXY")))
                return fake_tensor_cls(logits)

        fake_dr_modules["deeprhythm"].DeepRhythmPredictor = _FakeDeepRhythmPredictor

        clean_env = {k: v for k, v in os.environ.items() if k not in ("HTTPS_PROXY", "HTTP_PROXY")}
        pcm = np.zeros(tempo.DECODE_SR * 10, dtype=np.float32)

        with (
            patch.dict(os.environ, clean_env, clear=True),
            patch.object(config, "DEFAULT_PROXY_URL", "http://127.0.0.1:7890"),
            patch.dict(
                sys.modules,
                {
                    "md_beat_this": fake_md,
                    "md_beat_this.inference": fake_md_inf,
                    **fake_dr_modules,
                },
            ),
        ):
            with tempo._with_default_proxy():
                observed_envs.append(("ctx", os.environ.get("HTTPS_PROXY"), os.environ.get("HTTP_PROXY")))

            tempo._estimate_md_beat_this(pcm, tempo.DECODE_SR, "cpu")
            tempo._estimate_deeprhythm(pcm, tempo.DECODE_SR, "cpu")

            self.assertNotIn("HTTPS_PROXY", os.environ)
            self.assertNotIn("HTTP_PROXY", os.environ)

        self.assertEqual(
            observed_envs,
            [
                ("ctx", None, None),
                ("md_init", None, None),
                ("md_infer", None, None),
                ("dr_init", None, None),
                ("dr_infer", None, None),
            ],
        )

    def test_explicit_user_proxy_env_is_preserved(self):
        env_with_user_proxy = {
            **{k: v for k, v in os.environ.items() if k not in ("HTTPS_PROXY", "HTTP_PROXY")},
            "HTTPS_PROXY": "http://user-proxy:8080",
            "HTTP_PROXY": "http://user-proxy:8080",
        }
        with (
            patch.dict(os.environ, env_with_user_proxy, clear=True),
            patch.object(config, "DEFAULT_PROXY_URL", "http://127.0.0.1:7890"),
        ):
            with tempo._with_default_proxy():
                self.assertEqual(os.environ.get("HTTPS_PROXY"), "http://user-proxy:8080")
                self.assertEqual(os.environ.get("HTTP_PROXY"), "http://user-proxy:8080")
            self.assertEqual(os.environ.get("HTTPS_PROXY"), "http://user-proxy:8080")
            self.assertEqual(os.environ.get("HTTP_PROXY"), "http://user-proxy:8080")


class WindowedAutocorrTests(unittest.TestCase):
    def test_constant_nonzero_segment_does_not_misalign_energy_weights(self):
        """A constant non-zero window skipped for zero variance must not append to energies
        or shift energy weights onto subsequent windows.
        """
        fps = 50.0
        win_frames = int(round(16.0 * fps))  # 800
        hop_frames = int(round(8.0 * fps))   # 400
        max_lag = 100
        target_period = 25   # 120 BPM at 50 fps
        wrong_period = 37    # ~81 BPM at 50 fps

        # [0:1200]: constant 0.02 (e = 4e-4 >= 1e-8, zero variance -> skipped)
        # [1200:2000]: weak wrong-period pulse around 0.02
        # [2000:n]: strong target-period pulse
        n = 3600
        env = np.full(n, 0.02, dtype=np.float64)
        idx = np.arange(n)

        weak_mask = (idx >= 1200) & (idx < 2000) & ((idx % wrong_period) == 0)
        env[weak_mask] += 0.005

        strong_mask = (idx >= 2000) & ((idx % target_period) == 0)
        env[strong_mask] = 5.0

        # Capture the exact energies passed to np.median inside _windowed_autocorr
        seen_energy_lengths: list[int] = []
        orig_median = np.median

        def spy_median(a, *args, **kwargs):
            arr = np.asarray(a)
            if arr.ndim == 1 and not args and not kwargs:
                seen_energy_lengths.append(len(arr))
            return orig_median(a, *args, **kwargs)

        # Compute expected valid (non-constant) window count independently
        s0 = int(n * 0.08)
        s1 = max(s0 + 1, int(n * 0.92) - win_frames)
        starts = list(range(s0, s1 + 1, hop_frames))
        constant_windows = 0
        valid_windows = 0
        for st in starts:
            seg = env[st : st + win_frames]
            if len(seg) < max_lag + int(0.5 * fps):
                continue
            if float(np.mean(seg ** 2)) < 1e-8:
                continue
            s = seg - seg.mean()
            nfft = 1 << (2 * len(s) - 1).bit_length()
            raw = np.fft.irfft(np.abs(np.fft.rfft(s, nfft)) ** 2, nfft)[: max_lag + 1]
            if raw[0] <= 1e-12:
                constant_windows += 1
            else:
                valid_windows += 1

        self.assertGreaterEqual(constant_windows, 1, "Test fixture must contain at least one constant non-zero window")
        self.assertGreaterEqual(valid_windows, 2)

        with patch.object(np, "median", side_effect=spy_median):
            ac = tempo._windowed_autocorr(env, fps=fps, max_lag=max_lag)

        self.assertIsNotNone(ac)
        # len(energies) must equal len(acs) == valid_windows (excluding constant windows)
        self.assertEqual(seen_energy_lengths, [valid_windows])

        # The returned autocorrelation must peak accurately at target_period (25), not wrong_period (37)
        peak_lag = int(np.argmax(ac[10:])) + 10
        self.assertEqual(peak_lag, target_period)
        self.assertGreater(ac[target_period], 0.85)
        self.assertGreater(ac[target_period], ac[wrong_period] + 0.5)

    def test_constant_nonzero_signal_followed_by_pulse_does_not_drop_strong_window(self):
        """Directly construct the exact failure mode where constant-window energy previously
        pushed the weak window above threshold and dropped the strong periodic window.
        """
        fps = 50.0
        win_frames = int(round(16.0 * fps))  # 800
        hop_frames = int(round(8.0 * fps))   # 400
        max_lag = 100
        target_period = 25
        wrong_period = 37

        # n=2200 -> s0=176, s1=1224, starts=[176, 576, 976] (3 windows):
        # - Window 0 [176:976]: constant 0.05 (e=0.0025 >= 1e-8, raw[0]=0 -> skipped)
        # - Window 1 [576:1376]: weak wrong_period pulse (e ~ 0.0025)
        # - Window 2 [976:1776]: strong target_period pulse (e ~ 1.0)
        # With misaligned energies, window 0's energy shifts onto window 1/2 so
        # med_e=0.0025 and both ac_win1 & ac_win2 are kept. With aligned energies,
        # med_e ~ 0.50, ac_win1 is dropped, and only ac_win2 (target_period) survives.
        n = 2200
        env = np.full(n, 0.05, dtype=np.float64)
        idx = np.arange(n)
        env[(idx >= 976) & (idx < 1376) & ((idx % wrong_period) == 0)] += 0.01
        env[(idx >= 1376) & ((idx % target_period) == 0)] = 5.0

        ac = tempo._windowed_autocorr(env, fps=fps, max_lag=max_lag)
        self.assertIsNotNone(ac)
        # With ac_win1 dropped, autocorrelation at wrong_period must be near 0 (<= 0.15),
        # while target_period must be the clear dominant peak (> 0.80).
        self.assertGreater(ac[target_period], 0.80)
        self.assertLess(ac[wrong_period], 0.15)
        peak_lag = int(np.argmax(ac[10:])) + 10
        self.assertEqual(peak_lag, target_period)

    def test_all_constant_nonzero_envelope_returns_none(self):
        env = np.full(2000, 1.5, dtype=np.float64)
        self.assertIsNone(tempo._windowed_autocorr(env, fps=50.0, max_lag=100))


class TempoScanAndStatusTests(unittest.TestCase):
    def test_gpu_scan_cancels_queued_futures_on_stop_requested(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            db_path = root / "test.db"
            db.init_db(db_path)

            rows = []
            for i in range(6):
                p = root / f"track_{i}.wav"
                p.write_bytes(b"fake")
                rows.append({"id": i + 1, "file_path": str(p), "title": f"Track {i}", "duration_sec": 180.0})

            stop_flag = threading.Event()
            submitted_futures: list[Future] = []
            cancel_calls: list[int] = []

            class _TrackingExecutor:
                def __init__(self, max_workers: int = 1):
                    self.max_workers = max_workers

                def __enter__(self):
                    return self

                def __exit__(self, exc_type, exc, tb):
                    return False

                def submit(self, fn, *args, **kwargs):
                    fut: Future = Future()
                    idx = len(submitted_futures)
                    orig_cancel = fut.cancel

                    def tracked_cancel():
                        cancel_calls.append(idx)
                        return orig_cancel()

                    fut.cancel = tracked_cancel  # type: ignore[method-assign]
                    if idx == 0:
                        fut.set_result(np.ones(1000, dtype=np.float32))
                    submitted_futures.append(fut)
                    return fut

            def fake_estimate(_pcm, **_kwargs):
                stop_flag.set()
                return {"bpm": 120.0, "confidence": 0.9, "backend": "md_beat_this", "beats": 16, "downbeats": 4}

            with (
                patch.object(tempo, "analysis_tracks", return_value=rows),
                patch.object(tempo, "resolve_backend_chain", return_value=["md_beat_this", "dsp"]),
                patch.object(tempo, "_detect_torch_device", return_value="cuda"),
                patch.object(tempo, "ThreadPoolExecutor", _TrackingExecutor),
                patch.object(tempo, "estimate_from_pcm", side_effect=fake_estimate),
                patch.object(tempo, "stop_requested", side_effect=stop_flag.is_set),
                patch.object(tempo, "_flush_bpm_updates"),
            ):
                summary = tempo.scan_library_bpm(db_path=db_path, backend="md_beat_this", device="cuda", workers=2)

            self.assertEqual(summary["done"], 1)
            self.assertEqual(summary["detected"], 1)
            # Prefetch submits 4 (prefetch*2), popping item 0 submits item 4 before
            # fake_estimate sets stop_flag; items 1..4 must all be cancelled and item 5 never submitted.
            self.assertEqual(len(submitted_futures), 5)
            self.assertEqual(cancel_calls, [1, 2, 3, 4])
            for fut in submitted_futures[1:]:
                self.assertTrue(fut.cancelled())

    def test_status_cli_uses_eligible_sql_filtering(self):
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "status.db"
            db.init_db(db_path)
            conn = db.get_connection(db_path)
            try:
                now = db.utc_now_iso()
                records = [
                    ("/m/ok_bpm.mp3", "ok_bpm.mp3", "done", 0, 0, 180.0, 124.0),
                    ("/m/ok_null.mp3", "ok_null.mp3", "pending", 0, 0, 200.0, None),
                    ("/m/skip_short.mp3", "skip_short.mp3", "skipped_short", 0, 0, None, None),
                    ("/m/skip_dup.mp3", "skip_dup.mp3", "skipped_duplicate", 0, 0, 180.0, None),
                    ("/m/missing.mp3", "missing.mp3", "done", 0, 1, 180.0, 110.0),
                    ("/m/dup.mp3", "dup.mp3", "done", 1, 0, 180.0, 110.0),
                    ("/m/short.mp3", "short.mp3", "pending", 0, 0, 30.0, None),
                ]
                for i, (fp, fn, st, dup, miss, dur, bpm) in enumerate(records):
                    conn.execute(
                        """
                        INSERT INTO tracks (
                            file_path, file_name, rel_dir, ext, file_size, file_mtime,
                            file_sha256, title, duration_sec, dedup_key, is_duplicate,
                            status, is_missing, bpm, created_at, updated_at
                        ) VALUES (?, ?, '', '.mp3', 1024, 1.0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (fp, fn, f"sha{i}", fn, dur, f"dk{i}", dup, st, miss, bpm, now, now),
                    )
                conn.commit()
            finally:
                conn.close()

            buf = io.StringIO()
            with (
                patch.object(sys, "argv", ["tempo.py", "status", "--db", str(db_path)]),
                contextlib.redirect_stdout(buf),
            ):
                rc = tempo.main()

            self.assertEqual(rc, 0)
            output = buf.getvalue()
            self.assertIn("Eligible tracks (>=60s): 2 | with BPM: 1 | missing: 1", output)


if __name__ == "__main__":
    unittest.main()
