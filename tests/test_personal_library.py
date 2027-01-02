"""Run with python -m unittest discover -s tests. Never open a configured library."""
import sqlite3
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from backend.viewer.user_store import UserStore, annotated_ids


class PersonalLibraryTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / "test.user.db"
        self.store = UserStore(self.path)
        self.addCleanup(self.store.close)

    def test_rules_survive_reopen_and_name_collision(self):
        rules = {"version": 1, "entries": [{"type": "score", "id": "energy", "min": 0, "max": 3}]}
        pid = self.store.save_smart_playlist(None, "黄昏", rules)
        with self.assertRaises(sqlite3.IntegrityError):
            self.store.save_smart_playlist(None, "黄昏", rules)
        reopened = UserStore(self.path)
        self.addCleanup(reopened.close)
        self.assertEqual(reopened.smart_playlists(), [{"id": pid, "name": "黄昏", "rules": rules}])
        updated = dict(rules, playlist=42, search="海")
        self.assertEqual(reopened.save_smart_playlist(pid, "夜航", updated), pid)
        self.assertEqual(self.store.smart_playlists()[0]["rules"], updated)
        reopened.delete_smart_playlist(pid)
        self.assertIsNone(self.store.save_smart_playlist(pid, "过期编辑", rules))
        self.assertEqual(self.store.smart_playlists(), [])

    def test_editing_local_playlists_preserves_order_and_leaves_imports_intact(self):
        def create(source):
            return self.store.upsert_playlist(
                source=source, source_id="1", name="One", total_count=1,
                matched=[{"track_id": 5}], unmatched=[],
            )

        imported = create("netease")
        self.assertIsNone(self.store.set_local_track(imported["id"], 5, add=False))
        self.assertEqual(self.store.get_playlist(imported["id"]), imported)
        pid = create("local")["id"]
        self.assertTrue(self.store.set_local_track(pid, 2, add=True))
        self.assertFalse(self.store.set_local_track(pid, 5, add=True))
        self.assertTrue(self.store.set_local_track(pid, 5, add=False))
        self.assertTrue(self.store.set_local_track(pid, 5, add=True))
        pl = self.store.get_playlist(pid)
        self.assertEqual((pl["track_ids"], pl["matched_count"], pl["total_count"]), ([2, 5], 2, 2))
        self.assertIsNone(self.store.add_local_tracks(imported["id"], [1, 2]))
        self.assertEqual(self.store.add_local_tracks(pid, [5, 8, 8, 3, 2]), 2)
        pl = self.store.get_playlist(pid)
        self.assertEqual((pl["track_ids"], pl["matched_count"], pl["total_count"]), ([2, 5, 8, 3], 4, 4))
        self.assertEqual(self.store.add_local_tracks(pid, [2, 8]), 0)

    def test_annotated_ids_only_uses_favorites_and_notes(self):
        self.store.update_track_note(1, favorite=True)
        self.store.update_track_note(2, important=True)
        self.store.update_track_note(3, note="深夜听")
        self.assertEqual(set(annotated_ids(self.store.get_all_notes(), {1, 2, 3})), {1, 3})

    def test_counts_are_atomic_and_scoped_to_available_tracks(self):
        with ThreadPoolExecutor(max_workers=4) as pool:
            rows = list(pool.map(self.store.record_play, [1] * 12))
        self.assertEqual(sorted(row["plays"] for row in rows), list(range(1, 13)))
        self.store.record_play(2)
        items = self.store.listening_history({1})["items"]
        self.assertEqual(len(items), 1)
        self.assertEqual(items[0]["plays"], 12)

    def test_disabled_and_cleared_are_distinct(self):
        self.store.update_track_note(1, favorite=True, note="留住")
        self.store.record_play(1)
        self.store.set_history_enabled(False)
        second = UserStore(self.path)
        self.addCleanup(second.close)
        self.assertIsNone(second.record_play(1))
        self.assertEqual(second.listening_history({1})["items"][0]["plays"], 1)
        second.clear_listening_history()
        self.assertEqual(self.store.listening_history({1}), {"enabled": False, "items": []})
        self.assertTrue(self.store.get_track_note(1)["favorite"])
        self.assertEqual(self.store.get_track_note(1)["note"], "留住")
        second.set_history_enabled(True)
        self.assertEqual(self.store.record_play(1)["plays"], 1)

    def test_unavailable_personal_library_stays_read_only(self):
        unavailable = UserStore(None)
        self.addCleanup(unavailable.close)
        self.assertEqual(unavailable.smart_playlists(), [])
        self.assertEqual(unavailable.listening_history({1})["items"], [])
        with self.assertRaises(sqlite3.OperationalError):
            unavailable.record_play(1)

    def test_degraded_mode_concurrent_reads(self):
        unavailable = UserStore(None)
        self.addCleanup(unavailable.close)
        expected_stats = {
            "favorites": 0,
            "important": 0,
            "notes": 0,
            "feedback_good": 0,
            "feedback_bad": 0,
            "roam_steps": 0,
            "playlists": 0,
        }
        workers = 8
        barrier = threading.Barrier(workers)

        def exercise(_worker_idx: int) -> None:
            barrier.wait(timeout=5.0)
            for _ in range(40):
                self.assertEqual(unavailable.get_feedback_map(), {})
                self.assertEqual(unavailable.get_feedback_map(1), {})
                self.assertEqual(unavailable.playlist_ids(1), set())
                self.assertIsNone(unavailable.playlist_ids(None))
                self.assertEqual(unavailable.playlist_options(1), [])
                self.assertEqual(unavailable.list_playlists(), [])
                self.assertEqual(unavailable.list_playlists(1), [])
                self.assertIsNone(unavailable.get_playlist(1))
                self.assertEqual(unavailable.stats(), expected_stats)
                self.assertEqual(unavailable.smart_playlists(), [])
                self.assertEqual(unavailable.listening_history({1, 2}), {"enabled": True, "items": []})
                self.assertEqual(unavailable.get_all_notes(), {})
                self.assertEqual(
                    unavailable.get_track_note(1),
                    {"favorite": False, "important": False, "note": "", "updated_at": None},
                )

        with ThreadPoolExecutor(max_workers=workers) as pool:
            futures = [pool.submit(exercise, idx) for idx in range(workers)]
            for future in futures:
                future.result()

    def test_degraded_mode_connect_and_close_are_synchronized(self):
        unavailable = UserStore(None)
        entered = threading.Event()
        release = threading.Event()
        stats_done = threading.Event()
        reader_errors: list[BaseException] = []

        def hold_connection() -> None:
            with unavailable._connect():
                entered.set()
                release.wait(timeout=5.0)

        def call_stats() -> None:
            try:
                unavailable.stats()
            except BaseException as exc:  # pragma: no cover
                reader_errors.append(exc)
            finally:
                stats_done.set()

        holder = threading.Thread(target=hold_connection)
        holder.start()
        self.assertTrue(entered.wait(timeout=5.0))

        reader = threading.Thread(target=call_stats)
        reader.start()
        self.assertFalse(stats_done.wait(timeout=0.05))

        release.set()
        holder.join(timeout=5.0)
        reader.join(timeout=5.0)
        self.assertTrue(stats_done.is_set())
        self.assertEqual(reader_errors, [])

        # close() also waits until an in-flight _connect() finishes.
        entered.clear()
        release.clear()
        close_done = threading.Event()

        def call_close() -> None:
            unavailable.close()
            close_done.set()

        holder2 = threading.Thread(target=hold_connection)
        holder2.start()
        self.assertTrue(entered.wait(timeout=5.0))

        closer = threading.Thread(target=call_close)
        closer.start()
        self.assertFalse(close_done.wait(timeout=0.05))

        release.set()
        holder2.join(timeout=5.0)
        closer.join(timeout=5.0)
        self.assertTrue(close_done.is_set())

        # Double-close is a safe no-op, and queries after close fail cleanly
        # without falling through to sqlite3.connect("None").
        unavailable.close()
        self.assertIsNone(unavailable._empty)
        with self.assertRaises(sqlite3.ProgrammingError):
            unavailable.stats()
        with self.assertRaises(sqlite3.ProgrammingError):
            unavailable.get_feedback_map()

    def test_degraded_mode_concurrent_reads_racing_close(self):
        unavailable = UserStore(None)
        workers = 6
        barrier = threading.Barrier(workers + 1)

        def reader() -> None:
            barrier.wait(timeout=5.0)
            for _ in range(30):
                try:
                    unavailable.get_feedback_map()
                    unavailable.playlist_ids(1)
                    unavailable.playlist_options(1)
                    unavailable.list_playlists()
                    unavailable.stats()
                    unavailable.smart_playlists()
                    unavailable.listening_history({1})
                except sqlite3.ProgrammingError:
                    break

        with ThreadPoolExecutor(max_workers=workers + 1) as pool:
            futures = [pool.submit(reader) for _ in range(workers)]
            def closer() -> None:
                barrier.wait(timeout=5.0)
                unavailable.close()
            futures.append(pool.submit(closer))
            for future in futures:
                future.result()

    def test_file_backed_readers_do_not_block_on_store_lock(self):
        self.store.set_link_feedback(1, 2, 1)
        self.store.upsert_playlist(
            source="local", source_id="l1", name="Mix", total_count=1,
            matched=[{"track_id": 7}], unmatched=[],
        )
        locked = threading.Event()
        release = threading.Event()

        def hold_lock() -> None:
            with self.store._lock:
                locked.set()
                release.wait(timeout=5.0)

        holder = threading.Thread(target=hold_lock)
        holder.start()
        self.assertTrue(locked.wait(timeout=5.0))
        try:
            with ThreadPoolExecutor(max_workers=1) as pool:
                fut = pool.submit(lambda: (
                    self.store.get_feedback_map(),
                    self.store.playlist_ids(1),
                    self.store.playlist_options(1),
                    self.store.list_playlists(),
                    self.store.stats(),
                ))
                fb, pids, opts, pls, st = fut.result(timeout=2.0)
            self.assertEqual(fb, {(1, 2): 1})
            self.assertEqual(pids, {7})
            self.assertEqual(len(opts), 1)
            self.assertEqual(len(pls), 1)
            self.assertEqual(st["feedback_good"], 1)
        finally:
            release.set()
            holder.join(timeout=5.0)
