"""Run with python -m unittest discover -s tests. Never open a configured library."""
import sqlite3
import tempfile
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
