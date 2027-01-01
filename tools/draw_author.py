"""本地抽取作者工具。静态检查与试运行分别执行。"""
from __future__ import annotations

import argparse
import io
import json
import os
from pathlib import Path
import random
import shutil
import sys
import tempfile
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'py'))
from agentbridge.output import CliError


def check(folder):
    from agentbridge import permissions, plugins, worker
    plugins._check_tree_no_links(folder)
    manifest = plugins._manifest_info(folder)
    if (folder.name in permissions.OFFICIAL_PLUGINS or manifest.get('execution') != 'process'
            or not manifest.get('draw') or manifest.get('group') == 'core'
            or any(manifest.get(key) for key in ('core', 'official', 'trusted'))):
        raise ValueError('请提供第三方独立进程抽取扩展目录')
    plugins._prepare(folder, manifest, installing=True)
    worker.options(manifest)
    return manifest


def pack(folder, manifest, output):
    from agentbridge import draw_contract, plugin_repository
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, 'w', compression=zipfile.ZIP_DEFLATED) as archive:
        archive.write(folder / 'manifest.json', 'manifest.json')
        if draw_contract.data_only(manifest):
            # API 2 安装器要求的占位文件。数据读取器不导入插件代码。
            archive.writestr('plugin.py', b'')
            for file in sorted({row['data']['file'] for row in manifest['draw']}):
                archive.write(folder / file, file)
        else:
            entry = manifest.get('entry', 'plugin.py')
            if any(path.name not in {'manifest.json', entry, '__pycache__'} for path in folder.iterdir()):
                raise ValueError('含其他文件的代码插件请先制作 ZIP，再用 index 生成仓库条目')
            archive.write(folder / entry, entry)
    data = buf.getvalue()
    # 本地包可使用中文文件名，仓库索引另有文件名要求。
    result = dict(id=manifest['id'], bytes=len(data))
    if plugin_repository.valid_filename(output.name):
        result['repository'] = plugin_repository.draw_entry(output.name, data)
    else:
        plugin_repository.draw_package(data)
        result['repository_error'] = '请改用英文或数字组成的 ZIP 文件名，再用 index 生成仓库条目'
    with output.open('xb') as stream:
        stream.write(data)
    return result


def select(folder, key, kinds):
    from agentbridge import plugins
    matches = [row for row in plugins.draw_providers() if row['provider'] == folder.name
               and row['kind'] in kinds and (key is None or row['id'] == key)]
    if len(matches) != 1:
        raise ValueError('请按能力类型指定唯一 ID')
    return matches[0]


def invoke(row, payload):
    from agentbridge import plugins
    return plugins.call_draw(row['kind'], row['id'], payload, provider=row['provider'], version=row['version'])


def trial(args):
    row = select(args.folder, args.id, ('source', 'engine'))
    if row['kind'] == 'engine':
        if args.action == 'preview' or args.strategy:
            raise ValueError('引擎请直接使用 try 试抽')
        return invoke(row, dict(draw_seed=args.seed, count=1))
    query = dict(q=args.q, limit=args.limit)
    if args.action == 'try':
        query['draw_seed'] = args.seed
    page = invoke(row, query)
    if args.action == 'preview' or not page['items']:
        return page
    if args.strategy:
        strategy = select(args.strategy, args.strategy_id, ('strategy',))
        return invoke(strategy, dict(candidates=page['items'], count=1, draw_seed=args.seed,
                                     sources=[dict(provider=row['provider'], id=row['id'], version=row['version'])]))
    return dict(items=[random.Random(args.seed).choice(page['items'])], draw_seed=args.seed)


def run(args, temp):
    os.environ.update(AGENT_BRIDGE_ROOT=str(temp), AGENT_BRIDGE_HOME=str(temp / 'state'))
    from agentbridge import config, plugins
    if args.action == 'index':
        from agentbridge import plugin_packages, plugin_repository
        data = plugin_repository._read(args.archive.absolute(), plugin_packages.MAX_ARCHIVE_BYTES)
        return plugin_repository.draw_entry(args.archive.name, data)
    manifest = check(args.folder)
    if args.action == 'check':
        return dict(id=manifest['id'], version=manifest['version'], draw=manifest['draw'])
    if args.action == 'pack':
        return pack(args.folder, manifest, args.output)
    folders = [args.folder]
    if args.strategy and args.strategy != args.folder:
        check(args.strategy)
        folders.append(args.strategy)
    for folder in folders:
        shutil.copytree(folder, temp / 'plugins' / folder.name)
    # Only the explicitly selected providers run in this disposable author workspace.
    config.update(lambda cfg: cfg.update(enabled_plugins=[folder.name for folder in folders]))
    contexts = plugins.discover()
    try:
        if plugins.errors():
            raise ValueError('扩展加载失败，请核对声明、依赖和进程注册')
        result = trial(args)
        if args.action == 'try':
            result.setdefault('draw_seed', args.seed)
        return result
    finally:
        for ctx in contexts:
            plugins._retire(ctx)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='action', required=True)
    commands.add_parser('index', help='从已有 ZIP 生成仓库条目').add_argument('archive', type=Path)
    for action in ('check', 'preview', 'try', 'pack'):
        cmd = commands.add_parser(action)
        cmd.add_argument('folder', type=Path)
        if action == 'pack':
            cmd.add_argument('output', type=Path)
        if action in ('preview', 'try'):
            cmd.add_argument('--id')
            cmd.add_argument('--limit', type=int, default=32)
            cmd.add_argument('--q', default='')
            cmd.set_defaults(strategy=None)
        if action == 'try':
            cmd.add_argument('--seed', type=int, default=15)
            cmd.add_argument('--strategy', type=Path)
            cmd.add_argument('--strategy-id')
    args = parser.parse_args()
    try:
        with tempfile.TemporaryDirectory(prefix='draw-author-') as directory:
            result = run(args, Path(directory))
    except (CliError, ValueError, OSError) as exc:
        parser.error(str(exc))
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
