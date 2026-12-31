"""Storage management through the real intake instance in a synthetic library."""
import sqlite3
import sys
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_previews
from test_intake_paths import picture
from agentbridge import config
from agentbridge.output import CliError


class StorageAssets(unittest.TestCase):
    setUp = test_previews.Previews.setUp
    get = test_previews.Previews.get
    post = test_previews.Previews.post

    def call(self, name, *args):
        return self.intake._in_instance(getattr(self.previews, name))(*args)

    def duplicates(self):
        return self.intake._in_instance(lambda: list(self.previews.duplicate_items()))()

    def test_distinct_content_and_disconnected_files(self):
        index = self.resources.open_index()
        micro = self.get(test_previews.PREVIEW, **self.asset)[2]
        index.import_text(prompt={'positive': 'item'}, preview=micro)
        sample = index.import_image(picture(2), preview=micro)
        index.set_prompt_example('only', micro)
        index.soft_delete(sample['id'])
        info = self.call('storage_info')
        counts = info['categories']
        for category, size in [('external', self.frame.stat().st_size), ('managed', len(picture(2))),
                               ('examples', len(micro))]:
            row = counts[category]
            self.assertEqual((row['entries'], row['bytes'], row['partial']), (1, size, False))
        self.assertEqual({row[3] for row in self.duplicates()}, {self.frame})
        self.frame.write_bytes(b'x' * self.frame.stat().st_size)
        self.assertEqual(self.duplicates(), [(None, 0, '', None)])
        self.output.rename(self.base / 'offline')
        external = self.call('storage_info')['categories']['external']
        self.assertTrue(external['partial'])
        self.assertIn('离线', external['note'])
        self.assertFalse(self.output.exists())

    def test_switch_and_return_after_interruption(self):
        info = self.call('storage_info')
        old = info['locations']
        locations = dict(asset_index=str(self.base / 'other' / 'index.db'),
                         original_image_dir=str(self.base / 'files'), preview_dir=str(self.base / 'examples'))
        self.assertTrue(self.call('location_check', locations)['can_apply'])
        self.assertFalse(Path(locations['asset_index']).parent.exists())
        with patch.object(self.intake.api, '_replace_with_retry', side_effect=OSError('interrupt')):
            with self.assertRaises(OSError):
                self.call('location_apply', locations, info['revision'])
        self.assertEqual(self.call('storage_info')['locations'], old)
        self.assertTrue(Path(old['asset_index']).is_file())
        self.call('location_apply', locations, info['revision'])
        current = self.call('storage_info')
        self.assertEqual(current['locations'], locations)
        with self.assertRaises(CliError):
            self.call('location_apply', old, info['revision'])
        self.assertFalse(self.call('location_check', dict(old, preview_dir=locations['preview_dir']))['can_apply'])
        self.call('location_apply', old, current['revision'])
        self.assertEqual(self.get(test_previews.ASSETS + '/original', **self.asset)[2], self.frame.read_bytes())

    def test_refuse_conflicts_wrong_database_and_stale_revision(self):
        info = self.call('storage_info')
        old = info['locations']
        other = self.base / 'other.db'
        with closing(sqlite3.connect(other)) as db:
            db.execute('CREATE TABLE unrelated(id)')
        before = other.read_bytes()
        for changes in [dict(preview_dir=''), dict(asset_index='relative.db'),
                        dict(preview_dir=old['original_image_dir']), dict(extra='wrong'),
                        dict(original_image_dir=str(self.base / 'new')), dict(asset_index=str(other)),
                        dict(asset_index=str(config.state_root() / 'ai-cache.sqlite3')),
                        dict(asset_index=str(config.state_root() / 'gallery' / 'previews.sqlite3')),
                        dict(asset_index=str(self.base / 'folder' / '..' / 'ambiguous.db')),
                        dict(asset_index=str(Path(info['state']) / 'asset-previews.sqlite3'))]:
            result = self.call('location_check', dict(old, **changes))
            self.assertFalse(result['can_apply'], changes)
            self.assertTrue(result['notes'])
        self.assertEqual(other.read_bytes(), before)
        self.resources.open_index().import_image(picture(4))
        with self.assertRaises(CliError) as error:
            self.call('location_apply', dict(old, asset_index=str(self.base / 'other.sqlite')), info['revision'])
        self.assertEqual(error.exception.code, 'version_conflict')
        self.assertEqual(self.call('storage_info')['locations'], old)

    def test_cleanup_rechecks_library(self):
        detail = self.get(test_previews.PREVIEW, size=640, **self.asset)[2]
        cache = self.call('storage_cache')
        self.intake.api.update_settings({'asset_index': str(self.base / 'new.db')})
        with self.assertRaises(CliError):
            self.intake._in_instance(cache.clear)()
        self.assertEqual(cache.usage()['bytes'], len(detail))


if __name__ == '__main__':
    unittest.main()
