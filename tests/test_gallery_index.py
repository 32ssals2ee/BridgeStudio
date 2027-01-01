"""Incremental gallery index leases, bounded history and handle cleanup."""
from __future__ import annotations

import importlib
import os
import shutil
import sqlite3
import sys
import time
import unittest
from contextlib import closing
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_gallery_folders as support

g = support.g
CliError = support.CliError


def items(snapshot, scope=''):
    rows, count = g.iter_page(snapshot, 0, 200, scope)
    return {row['relative']: row['version'] for row in rows}, count


class GalleryIndex(unittest.TestCase):
    setUp = support.GalleryFolders.setUp

    def set_value(self, owner, name, value):
        patcher = patch.object(owner, name, value)
        patcher.start()
        self.addCleanup(patcher.stop)

    def watch_module(self):
        return importlib.import_module(g.__package__ + '.watch')

    def synthetic_watches(self):
        class Changes:
            instances = []

            def __init__(self, root):
                self.root = Path(root)
                self.dirty = set()
                self.closed = False
                self.calls = 0
                type(self).instances.append(self)

            def changed(self):
                self.calls += 1
                value, self.dirty = set(self.dirty), set()
                return value

            def close(self):
                self.closed = True

        watch = self.watch_module()
        manager = watch.IndexWatches()
        self.set_value(watch, '_WindowsChanges', Changes)
        self.set_value(watch, 'index_watches', manager)
        self.addCleanup(manager.retire)
        return watch, manager, Changes

    def write(self, relative, data=b'x', stamp=None, root=None):
        path = (root or self.output) / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        if stamp is not None:
            ns = int(stamp * 1_000_000_000)
            os.utime(path, ns=(ns, ns))
        return path

    def quick(self, scope=''):
        with g.shelf_index('', scope, quick=True) as (snapshot, _, _):
            return snapshot

    def test_sparse_missing_prompt_count_probes_media_keys_without_scanning_catalog(self):
        shelf = importlib.import_module(g.__package__ + '.shelf')
        snapshot = '1' * 32
        storage = '2' * 32
        scope = 's'
        relative = [f'f{index:06}.png' for index in range(444)]
        with g._store() as (catalog, _):
            with g.sqlite_util.immediate_tx(catalog):
                catalog.execute('INSERT INTO gallery_versions VALUES(?,?,0)', (snapshot, storage))
                catalog.execute('INSERT INTO gallery_totals VALUES(?,?,?,?)', (snapshot, 100_000, 0, 0))
                catalog.executemany(
                    'INSERT INTO media_index VALUES(?,?,?,?,?,?,?)',
                    ((storage, scope, name, f'v{index}', 1, 1, 'image')
                     for index, name in enumerate(relative)),
                )
                catalog.executemany(
                    'INSERT INTO media_index VALUES(?,?,?,?,?,?,?)',
                    ((storage, scope, f'x{index:06}.png', f'x{index}', 1, 1, 'image')
                     for index in range(444, 100_000)),
                )

        with closing(sqlite3.connect(':memory:')) as db:
            db.execute('''CREATE TABLE media(scope TEXT, relative TEXT, version TEXT,
                          parser INTEGER, auto TEXT, manual TEXT,
                          PRIMARY KEY(scope, relative, version))''')
            db.executemany(
                'INSERT INTO media VALUES(?,?,?,?,?,?)',
                ((scope, name, f'v{index}', shelf.PARSER_VERSION, '{}', None)
                 for index, name in enumerate(relative)),
            )
            db.create_function('blank_prompt', 1, lambda value: not str(value or '').strip())
            db.execute('ATTACH DATABASE ? AS catalog', (str(self.index),))
            args = dict(snapshot=snapshot, storage=storage, kind='image',
                        parser=shelf.PARSER_VERSION, missing='positive')
            condition = (
                'NOT ' + shelf._PENDING + ''' AND blank_prompt(coalesce(
                    json_extract(CASE WHEN json_valid(m.manual) THEN m.manual END, '$.positive'),
                    json_extract(CASE WHEN json_valid(m.auto) THEN m.auto END, '$.positive')))'''
            )
            where = ' WHERE i.snapshot_id=:storage AND i.kind=:kind'
            progress = [0]

            def tick():
                progress[0] += 1
                return 0

            db.set_progress_handler(tick, 100)
            count, pending = shelf._sparse_counts(db, where, args, condition)
            db.set_progress_handler(None, 0)
        self.assertEqual((count, pending), (444, 99_556))
        self.assertLess(progress[0], 2_000,
                        'sparse metadata count scanned the 100k catalog instead of probing the 444 cache rows')

    def versions(self):
        with closing(sqlite3.connect(self.index)) as db:
            return db.execute(
                "SELECT s.snapshot_id,v.storage,v.generation FROM gallery_snapshots s "
                "JOIN gallery_versions v USING(snapshot_id) ORDER BY s.rowid").fetchall()

    @unittest.skipUnless(os.name == 'nt', 'Windows directory leases')
    def test_real_lease_threshold_is_strictly_512_and_three_warm_reads_reuse(self):
        _, manager, changes = self.synthetic_watches()
        self.assertEqual(g._LEASE_MIN_FILES, 512)
        for index in range(511):
            self.write(f'f{index:03}.png', b'x', 1_700_000_000 + index)
        first = g.snapshot()
        self.assertIsNone(manager.key)
        self.assertIsNone(manager.owner)
        self.assertTrue(changes.instances and all(handle.closed for handle in changes.instances))

        self.write('f511.png', b'x', 1_700_000_511)
        selected = self.quick()
        self.assertEqual(manager.key, selected)
        self.assertIsNotNone(manager.owner)
        self.assertEqual(len(manager.handles), 1)
        self.assertEqual(items(selected)[1], 512)

        win_directory = importlib.import_module(g.__package__ + '.win_directory')
        with patch.object(win_directory, 'entries',
                          side_effect=AssertionError('warm lease enumerated the directory')):
            for _ in range(3):
                self.assertEqual(self.quick(), selected)
        self.assertEqual(self.versions(), [(first, first, 0), (selected, selected, 0)])

    @unittest.skipUnless(os.name == 'nt', 'Windows directory leases')
    def test_successful_install_and_retire_close_every_opened_handle(self):
        _, manager, changes = self.synthetic_watches()
        self.set_value(g, '_LEASE_MIN_FILES', 2)
        self.write('a.png')
        self.write('sub/b.png')
        snapshot = self.quick()
        self.assertEqual(manager.key, snapshot)
        self.assertEqual(len(changes.instances), 1)
        self.assertEqual(set(manager.handles), {self.default})
        manager.retire()
        self.assertIsNone(manager.owner)
        self.assertIsNone(manager.timer)
        self.assertIsNone(manager.key)
        self.assertEqual(manager.handles, {})
        self.assertTrue(all(handle.closed for handle in changes.instances))

    @unittest.skipUnless(os.name == 'nt', 'Windows directory leases')
    def test_cancelled_build_releases_owner_timer_and_opened_handles(self):
        _, manager, changes = self.synthetic_watches()
        self.set_value(g, '_LEASE_MIN_FILES', 2)
        self.write('a.png')
        self.write('b.png')

        class Cancelled:
            def tick(self):
                raise CliError('unavailable', 'cancelled')

        with g._store() as (db, home):
            with self.assertRaises(CliError):
                g._build_snapshot(db, home, '', progress=Cancelled())
        self.assertIsNone(manager.owner)
        self.assertIsNone(manager.timer)
        self.assertEqual(manager.handles, {})
        self.assertTrue(changes.instances and all(handle.closed for handle in changes.instances))

    @unittest.skipUnless(os.name == 'nt', 'Windows directory leases')
    def test_cancelled_incremental_check_releases_owner_timer_and_opened_handles(self):
        _, manager, changes = self.synthetic_watches()
        self.set_value(g, '_LEASE_MIN_FILES', 2)
        self.write('a.png')
        self.write('sub/b.png')
        first = self.quick()

        class Cancelled:
            receipts = {}

            def tick(self):
                raise CliError('unavailable', 'cancelled')

            def waiting(self):
                pass

            def hint(self, *args):
                pass

        manager.handles[self.default].dirty = {'sub'}
        with g._store() as (db, home):
            sources = g._snapshot_sources(db, home, '')
            with self.assertRaises(CliError):
                g._open_snapshot(db, home, '', sources, quick=True, progress=Cancelled())
        self.assertEqual(items(first)[1], 2)
        self.assertIsNone(manager.owner)
        self.assertIsNone(manager.timer)
        self.assertEqual(manager.handles, {})
        self.assertTrue(all(handle.closed for handle in changes.instances))

    @unittest.skipUnless(os.name == 'nt', 'Windows directory leases')
    def test_manager_limits_event_during_install_idle_expiry_and_forced_recheck(self):
        watch, manager, changes = self.synthetic_watches()
        clock = SimpleNamespace(value=1000.0)
        self.set_value(watch, 'time', SimpleNamespace(monotonic=lambda: clock.value))
        roots = {f's{i}': self.base for i in range(257)}
        self.assertEqual(manager.begin('too-many', roots), (None, None))
        self.assertEqual(changes.instances, [])
        owner, _ = manager.begin('many-paths', {'scope': self.base})
        manager.finish(owner, 'snap', [(f'scope{i}', '') for i in range(257)])
        self.assertIsNone(manager.owner)
        self.assertTrue(all(handle.closed for handle in changes.instances))

        owner, dirty = manager.begin('snap', {'scope': self.base})
        self.assertIsNotNone(owner)
        self.assertIsNone(dirty)
        self.assertEqual(set(manager.handles), {'scope'})
        manager.handles['scope'].dirty = {''}
        manager.finish(owner, 'snap', [('scope', '')])
        self.assertIsNone(manager.owner, 'notification during install must invalidate the lease')
        self.assertTrue(all(handle.closed for handle in changes.instances))

        owner, _ = manager.begin('snap', {'scope': self.base})
        self.assertIsNotNone(owner)
        self.assertEqual(set(manager.handles), {'scope'})
        self.assertAlmostEqual(manager.deadline, 1120.0)
        self.assertAlmostEqual(manager.timer.interval, 60.0)
        manager.finish(owner, 'snap', [('scope', '')])
        self.assertEqual(manager.key, 'snap')

        timer = manager.timer
        with patch.object(watch.threading, 'current_thread', return_value=timer):
            manager._expire()
        self.assertIsNone(manager.timer)
        self.assertIsNone(manager.owner)
        self.assertIsNone(manager.key)
        self.assertTrue(all(handle.closed for handle in changes.instances))

        owner, _ = manager.begin('snap', {'scope': self.base})
        manager.finish(owner, 'snap', [('scope', '')])
        old = list(manager.handles.values())
        clock.value = 1121.0
        owner, dirty = manager.begin('snap', {'scope': self.base})
        self.assertEqual(dirty, None, 'the 120 second deadline must force a metadata recheck')
        self.assertTrue(all(handle.closed for handle in old))
        self.assertAlmostEqual(manager.deadline, 1241.0)
        manager.finish(owner, 'snap', [('scope', '')])
        self.assertEqual(manager.key, 'snap')
        manager.retire()
        self.assertEqual(manager.begin('snap', {'scope': self.base}), (None, None))

    @unittest.skipUnless(os.name == 'nt', 'Windows directory leases')
    def test_changes_produce_generations_and_each_pinned_cursor_keeps_its_before_image(self):
        _, manager, _ = self.synthetic_watches()
        self.set_value(g, '_LEASE_MIN_FILES', 2)
        scope = self.default
        paths = {
            'a.png': self.write('a.png', b'a0', 1_700_000_001),
            'b.png': self.write('b.png', b'b0', 1_700_000_002),
            'sub/c.png': self.write('sub/c.png', b'c0', 1_700_000_003),
            'sub/d.png': self.write('sub/d.png', b'd0', 1_700_000_004),
        }
        v0 = {name: g.version_for(path.lstat()) for name, path in paths.items()}
        first = self.quick()
        storage = first
        self.assertEqual(set(manager.handles), {scope})

        paths['a.png'].write_bytes(b'a1')
        os.utime(paths['a.png'], ns=(1_700_001_001_000_000_000,) * 2)
        v1a = g.version_for(paths['a.png'].lstat())
        paths['b.png'].unlink()
        paths['sub/e.png'] = self.write('sub/e.png', b'e1', 1_700_001_002)
        v1e = g.version_for(paths['sub/e.png'].lstat())
        manager.handles[scope].dirty = {'', 'sub'}
        second = self.quick()
        self.assertNotEqual(second, first)
        self.assertEqual(manager.key, second)

        paths['a.png'].write_bytes(b'a2-longer')
        os.utime(paths['a.png'], ns=(1_700_002_001_000_000_000,) * 2)
        v2a = g.version_for(paths['a.png'].lstat())
        paths['sub/c.png'].unlink()
        paths['f.png'] = self.write('f.png', b'f2', 1_700_002_002)
        v2f = g.version_for(paths['f.png'].lstat())
        manager.handles[scope].dirty = {'', 'sub'}
        third = self.quick()
        self.assertNotEqual(third, second)
        self.assertEqual(manager.key, third)

        self.assertEqual(items(first), ({**v0}, 4))
        self.assertEqual(items(second), ({
            'a.png': v1a, 'sub/c.png': v0['sub/c.png'], 'sub/d.png': v0['sub/d.png'], 'sub/e.png': v1e
        }, 4))
        self.assertEqual(items(third), ({
            'a.png': v2a, 'sub/d.png': v0['sub/d.png'], 'sub/e.png': v1e, 'f.png': v2f
        }, 4))
        self.assertEqual(self.versions(), [(first, storage, 0), (second, storage, 1), (third, storage, 2)])

        win_directory = importlib.import_module(g.__package__ + '.win_directory')
        with patch.object(win_directory, 'entries',
                          side_effect=AssertionError('unchanged lease enumerated a directory')):
            self.assertEqual(self.quick(), third)

    @unittest.skipUnless(os.name == 'nt', 'Windows directory leases')
    def test_completed_job_receipt_finds_a_write_missed_by_the_directory_notification(self):
        _, manager, changes = self.synthetic_watches()
        self.set_value(g, '_LEASE_MIN_FILES', 2)
        scope = self.default
        self.write('a.png')
        self.write('b.png')
        self.write('sub/c.png')
        first = self.quick()
        self.assertEqual(items(first)[1], 3)
        missing = self.write('sub/generated.png', b'new', 1_700_010_000)
        version = g.version_for(missing.lstat())
        self.assertTrue(all(not handle.dirty for handle in manager.handles.values()))

        class Progress:
            receipts = {(scope, 'sub/generated.png'): version}

            def tick(self):
                pass

            def waiting(self):
                pass

            def hint(self, *args):
                pass

        with g._store() as (db, home):
            sources = g._snapshot_sources(db, home, '')
            second, verify = g._open_snapshot(db, home, '', sources, quick=True, progress=Progress())
        self.assertTrue(verify)
        self.assertNotEqual(second, first)
        self.assertEqual(items(second)[0]['sub/generated.png'], version)
        self.assertEqual(items(second)[1], 4)
        self.assertEqual(manager.key, second)
        self.assertEqual(len(changes.instances), 1)

    @unittest.skipUnless(os.name == 'nt', 'Windows directory leases')
    def test_expired_large_snapshot_renews_existing_storage_without_rescan_or_rebuild(self):
        _, manager, _ = self.synthetic_watches()
        self.set_value(g, '_LEASE_MIN_FILES', 2)
        self.write('a.png')
        self.write('b.png')
        first = self.quick()
        with closing(sqlite3.connect(self.index)) as db:
            db.execute('UPDATE gallery_snapshots SET expires_ns=0 WHERE snapshot_id=?', (first,))
            db.commit()

        win_directory = importlib.import_module(g.__package__ + '.win_directory')
        with patch.object(g, '_build_snapshot', side_effect=AssertionError('expired large snapshot rebuilt')), \
                patch.object(win_directory, 'entries',
                             side_effect=AssertionError('expired lease rescanned directories')):
            second = self.quick()
        self.assertNotEqual(second, first)
        self.assertEqual(manager.key, second)
        self.assertEqual(self.versions(), [(second, first, 1)])
        self.assertEqual(items(second)[1], 2)
        with self.assertRaises(CliError) as found:
            g.iter_page(first, 0, 20, '')
        self.assertEqual(found.exception.code, 'stale')

    @unittest.skipUnless(os.name == 'nt', 'Windows directory leases')
    def test_excess_delta_falls_back_to_a_complete_new_snapshot(self):
        _, manager, _ = self.synthetic_watches()
        self.set_value(g, '_LEASE_MIN_FILES', 2)
        self.set_value(g, '_MAX_DELTA', 2)
        self.write('a.png', b'a', 1_700_000_001)
        self.write('b.png', b'b', 1_700_000_002)
        first = self.quick()
        for index in range(3):
            self.write(f'new{index}.png', b'n', 1_700_000_010 + index)
        manager.handles[self.default].dirty = {''}
        # Use a transparent wrapper so the count includes only completed scans.
        original = g._scan
        calls = []

        def counted(*args, **kwargs):
            calls.append(1)
            yield from original(*args, **kwargs)

        with patch.object(g, '_scan', counted):
            second = self.quick()
        self.assertNotEqual(second, first)
        self.assertEqual(calls, [1])
        self.assertEqual(items(second)[1], 5)
        self.assertEqual(manager.key, second)
        self.assertEqual([(row[0], row[2]) for row in self.versions()], [(first, 0), (second, 0)])

    @unittest.skipUnless(os.name == 'nt', 'Windows directory leases')
    def test_added_and_removed_directory_rearms_lease_and_preserves_old_cursor(self):
        _, manager, _ = self.synthetic_watches()
        self.set_value(g, '_LEASE_MIN_FILES', 2)
        scope = self.default
        self.write('a.png')
        self.write('b.png')
        first = self.quick()
        manager.handles[scope].dirty = {''}
        self.write('new/deep/e.png')
        second = self.quick()
        self.assertNotEqual(second, first)
        self.assertIn('new/deep/e.png', items(second)[0])
        removed_version = items(second)[0]['new/deep/e.png']
        self.assertIsNone(manager.key)
        self.assertEqual(manager.handles, {})
        self.assertEqual(set(items(first)[0]), {'a.png', 'b.png'})

        win_directory = importlib.import_module(g.__package__ + '.win_directory')
        with patch.object(win_directory, 'entries', wraps=win_directory.entries) as entries:
            self.assertEqual(self.quick(), second)
        self.assertEqual(entries.call_count, 3)
        self.assertEqual(manager.key, second)
        self.assertEqual(set(manager.handles), {scope})

        manager.handles[scope].dirty = {''}
        shutil.rmtree(self.output / 'new')
        third = self.quick()
        self.assertNotEqual(third, second)
        self.assertEqual(items(second)[0]['new/deep/e.png'], removed_version)
        self.assertEqual(set(items(third)[0]), {'a.png', 'b.png'})
        self.assertIsNone(manager.key)
        self.assertEqual(manager.handles, {})

    @unittest.skipUnless(os.name == 'nt', 'Windows directory notifications')
    def test_real_windows_index_lease_observes_a_new_file_and_releases_handles(self):
        watch = self.watch_module()
        manager = watch.IndexWatches()
        self.set_value(watch, 'index_watches', manager)
        self.addCleanup(manager.retire)
        self.set_value(g, '_LEASE_MIN_FILES', 2)
        self.write('a.png')
        self.write('b.png')
        first = self.quick()
        self.assertTrue(manager.handles)
        self.write('c.png')
        deadline = time.monotonic() + 3
        latest = first
        while time.monotonic() < deadline:
            latest = self.quick()
            if latest != first and items(latest)[1] == 3:
                break
            time.sleep(0.02)
        self.assertNotEqual(latest, first)
        self.assertEqual(items(latest)[1], 3)
        manager.retire()
        self.assertEqual(manager.handles, {})
        self.assertIsNone(manager.owner)
        self.assertIsNone(manager.timer)
        self.assertIsNone(manager.key)

    @unittest.skipUnless(os.name == 'nt', 'Windows directory notifications')
    def test_recursive_root_handle_allows_root_and_nested_directory_renames(self):
        watch = self.watch_module()
        manager = watch.IndexWatches()
        self.set_value(watch, 'index_watches', manager)
        self.addCleanup(manager.retire)
        self.set_value(g, '_LEASE_MIN_FILES', 2)
        self.write('a.png')
        self.write('b.png')
        self.write('sub/c.png')
        self.write('sub/deep/d.png')
        first = self.quick()
        deadline = time.monotonic() + 3
        while manager.key is None and time.monotonic() < deadline:
            first = self.quick()
            time.sleep(0.02)
        self.assertEqual(set(manager.handles), {self.default})
        self.assertEqual(manager.key, first)

        parked = self.base / 'parked-output'
        self.output.rename(parked)
        with self.assertRaises(CliError) as found:
            self.quick()
        self.assertIn(found.exception.code, {'not_found', 'stale_root'})
        parked.rename(self.output)
        deadline = time.monotonic() + 3
        restored = first
        while time.monotonic() < deadline:
            restored = self.quick()
            if items(restored)[1] == 4 and manager.key == restored:
                break
            time.sleep(0.02)
        self.assertEqual(items(restored)[1], 4)
        self.assertEqual(manager.key, restored)

        (self.output / 'sub').rename(self.output / 'renamed')
        deadline = time.monotonic() + 3
        moved = restored
        while time.monotonic() < deadline:
            moved = self.quick()
            rows = items(moved)[0]
            if items(moved)[1] == 4 and 'renamed/deep/d.png' in rows and 'sub/c.png' not in rows:
                break
            time.sleep(0.02)
        self.assertEqual(items(moved)[1], 4)
        self.assertIn('renamed/deep/d.png', items(moved)[0])
        self.assertNotIn('sub/c.png', items(moved)[0])
        deadline = time.monotonic() + 3
        while manager.key != moved and time.monotonic() < deadline:
            self.assertEqual(self.quick(), moved)
            time.sleep(0.02)
        self.assertEqual(set(manager.handles), {self.default})

    @unittest.skipUnless(os.name == 'nt', 'Windows directory notifications')
    def test_unknown_paths_and_notification_overflow_reconcile_every_directory(self):
        _, manager, _ = self.synthetic_watches()
        self.set_value(g, '_LEASE_MIN_FILES', 2)
        self.write('a.png', b'a0', 1_700_000_001)
        self.write('b.png', b'b0', 1_700_000_002)
        self.write('sub/c.png', b'c0', 1_700_000_003)
        self.write('sub/deep/d.png', b'd0', 1_700_000_004)
        first = self.quick()
        win_directory = importlib.import_module(g.__package__ + '.win_directory')

        self.write('a.png', b'a1', 1_700_001_001)
        manager.handles[self.default].dirty = {'untracked-relative-path'}
        original_entries = win_directory.entries
        with patch.object(win_directory, 'entries', wraps=original_entries) as entries:
            second = self.quick()
            self.assertNotEqual(second, first)
            self.assertEqual(items(second)[1], 4)
            self.assertEqual(manager.key, second)
            # An unknown event may name a renamed/new subtree, so the whole
            # source scope is reconciled instead of opening an untrusted path.
            self.assertEqual(entries.call_count, 3)

        self.write('e.png')
        manager.handles[self.default].dirty = {f'overflow-{index}' for index in range(257)}
        third = self.quick()
        self.assertNotEqual(third, second)
        self.assertEqual(items(third)[1], 5)
        self.assertEqual(manager.key, third)

    def test_directory_changes_overflow_rejects_empty_buffer(self):
        win_directory = importlib.import_module(g.__package__ + '.win_directory')
        changes = object.__new__(win_directory.DirectoryChanges)
        changes.handle = 42
        changes.pending = win_directory._Overlapped()
        changes.buffer = bytearray()

        def completed(handle, operation, size, wait):
            size._obj.value = 0
            return 1

        with patch.object(win_directory, '_result', completed):
            with self.assertRaisesRegex(OSError, '溢出'):
                changes.changed()
        self.assertIsNone(changes.pending)

    def test_directory_changes_close_cancels_and_waits_for_overlapped_result(self):
        win_directory = importlib.import_module(g.__package__ + '.win_directory')
        changes = object.__new__(win_directory.DirectoryChanges)
        changes.handle = 42
        changes.pending = win_directory._Overlapped()
        calls = []

        def cancel(handle, operation):
            calls.append(('cancel', handle, bool(operation)))

        def result(handle, operation, size, wait):
            calls.append(('result', handle, bool(operation), wait))
            return 1

        def close(handle):
            calls.append(('close', handle))

        with patch.object(win_directory, '_cancel', cancel), \
                patch.object(win_directory, '_result', result), \
                patch.object(win_directory, '_close', close):
            changes.close()
        self.assertEqual(calls, [
            ('cancel', 42, True),
            ('result', 42, True, True),
            ('close', 42),
        ])
        self.assertIsNone(changes.handle)
        self.assertIsNone(changes.pending)


if __name__ == '__main__':
    unittest.main()
