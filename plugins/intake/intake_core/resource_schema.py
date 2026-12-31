"""升级已有资产索引。调用者持有 BEGIN IMMEDIATE，旧表与整数主键原地保留。"""
from contextlib import closing
import os
from pathlib import Path
import sqlite3
import tempfile

from .errors import CliError


def _backup(database):
    # 写连接尚未改页。另开读连接以包含已提交 WAL，并避免在写连接上调用 backup。
    with tempfile.NamedTemporaryFile(dir=database.parent, prefix=database.name + '.v1-',
                                     suffix='.tmp', delete=False) as file:
        temp = Path(file.name)
    try:
        with closing(sqlite3.connect(database)) as source, closing(sqlite3.connect(temp)) as saved:
            source.backup(saved)
            if saved.execute('PRAGMA quick_check').fetchall() != [('ok',)]:
                raise CliError('wrong_index', '资源索引备份校验失败。')
        os.replace(temp, temp.with_suffix('.bak'))
    except BaseException as error:
        try:
            temp.unlink(missing_ok=True)
        except OSError as cleanup:
            raise error from cleanup
        raise


def install_v2(db, database=None):
    if database is not None:
        _backup(database)
    db.execute('ALTER TABLE assets ADD COLUMN resource_id TEXT')
    db.execute('ALTER TABLE assets ADD COLUMN version TEXT')
    db.execute('ALTER TABLE assets ADD COLUMN change_seq INTEGER')
    db.execute("ALTER TABLE assets ADD COLUMN last_status TEXT NOT NULL DEFAULT 'available'")
    db.execute('ALTER TABLE dedupe ADD COLUMN external_path TEXT')
    db.execute('ALTER TABLE dedupe ADD COLUMN external_root TEXT')
    if database is not None:
        db.execute('''UPDATE assets SET resource_id=lower(hex(randomblob(16))), change_seq=id,
                      version=(SELECT sha256 FROM variants WHERE asset_id=assets.id AND role='original')''')
        # v1 仅在首次保存纯文本时创建 text_dedupe。
        if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='text_dedupe'").fetchone():
            db.execute('''UPDATE assets SET version=(SELECT sha256 FROM text_dedupe WHERE asset_id=assets.id)
                          WHERE kind='text' ''')
        if (db.execute('SELECT 1 FROM assets WHERE version IS NULL OR length(version)!=64 LIMIT 1').fetchone()
                or db.execute('PRAGMA foreign_key_check').fetchone()):
            raise CliError('wrong_index', '旧资源缺少内容版本或关联无效，升级已回滚。')
    db.execute('CREATE UNIQUE INDEX by_resource ON assets(resource_id)')
    db.execute('CREATE UNIQUE INDEX by_change ON assets(change_seq)')
    db.execute('PRAGMA user_version=2')
