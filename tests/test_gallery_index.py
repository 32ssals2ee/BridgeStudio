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

            def __init__(self, root, *, recursive=True):
                self.root = Path(root)
                self.recursive = recursive
                self.dirty = False
                self.closed = False
                self.calls = 0
                type(self).instances.append(self)

            def changed(self):
                self.calls += 1
                value, self.dirty = self.dirty, False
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
        self.assertGreaterEqual(len(changes.instances), 3)
        manager.retire()
        self.assertIsNone(manager.owner)
        self.assertIsNone(manager.timer)
        self.assertIsNone(manager.key)
        self.assertEqual(manager.handles, {})
        self.assertTrue(all(handle.closed for handle in changes.instances),
                        'a recursive barrier handle was replaced without being closed')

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

        manager.handles[(self.default, 'sub')].dirty = True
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
        manager.finish(owner, 'snap', {(f'scope{i}', ''): self.base for i in range(257)}, install=False)
        self.assertIsNone(manager.owner)
        self.assertTrue(all(handle.closed for handle in changes.instances))

        owner, dirty = manager.begin('snap', {'scope': self.base})
        self.assertIsNotNone(owner)
        self.assertIsNone(dirty)
        self.assertEqual(manager.handles['scope'].recursive, True)
        manager.handles['scope'].dirty = True
        manager.finish(owner, 'snap', {('scope', ''): self.base}, install=False)
        self.assertIsNone(manager.owner, 'notification during install must invalidate the lease')
        self.assertTrue(all(handle.closed for handle in changes.instances))

        owner, _ = manager.begin('snap', {'scope': self.base})
        self.assertIsNotNone(owner)
        self.assertEqual(manager.handles['scope'].recursive, True)
        self.assertAlmostEqual(manager.deadline, 1120.0)
        self.assertAlmostEqual(manager.timer.interval, 60.0)
        manager.finish(owner, 'snap', {('scope', ''): self.base}, install=False)
        self.assertEqual(manager.key, 'snap')

        timer = manager.timer
        with patch.object(watch.threading, 'current_thread', return_value=timer):
            manager._expire()
        self.assertIsNone(manager.timer)
        self.assertIsNone(manager.owner)
        self.assertIsNone(manager.key)
        self.assertTrue(all(handle.closed for handle in changes.instances))

        owner, _ = manager.begin('snap', {'scope': self.base})
        manager.finish(owner, 'snap', {('scope', ''): self.base}, install=False)
        old = list(manager.handles.values())
        clock.value = 1121.0
        owner, dirty = manager.begin('snap', {'scope': self.base})
        self.assertEqual(dirty, None, 'the 120 second deadline must force a metadata recheck')
        self.assertTrue(all(handle.closed for handle in old))
        self.assertAlmostEqual(manager.deadline, 1241.0)
        manager.finish(owner, 'snap', {('scope', ''): self.base}, install=False)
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
        self.assertEqual(set(manager.handles), {(scope, ''), (scope, 'sub')})

        paths['a.png'].write_bytes(b'a1')
        os.utime(paths['a.png'], ns=(1_700_001_001_000_000_000,) * 2)
        v1a = g.version_for(paths['a.png'].lstat())
        paths['b.png'].unlink()
        paths['sub/e.png'] = self.write('sub/e.png', b'e1', 1_700_001_002)
        v1e = g.version_for(paths['sub/e.png'].lstat())
        for handle in manager.handles.values():
            handle.dirty = True
        second = self.quick()
        self.assertNotEqual(second, first)
        self.assertEqual(manager.key, second)

        paths['a.png'].write_bytes(b'a2-longer')
        os.utime(paths['a.png'], ns=(1_700_002_001_000_000_000,) * 2)
        v2a = g.version_for(paths['a.png'].lstat())
        paths['sub/c.png'].unlink()
        paths['f.png'] = self.write('f.png', b'f2', 1_700_002_002)
        v2f = g.version_for(paths['f.png'].lstat())
        for handle in manager.handles.values():
            handle.dirty = True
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
        self.assertGreaterEqual(len(changes.instances), 3)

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
        for handle in manager.handles.values():
            handle.dirty = True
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
        manager.handles[(scope, '')].dirty = True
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
        self.assertEqual(set(manager.handles), {(scope, ''), (scope, 'new'), (scope, 'new/deep')})

        manager.handles[(scope, '')].dirty = True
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


if __name__ == '__main__':
    unittest.main()
