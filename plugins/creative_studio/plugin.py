"""Creative Studio. The browser owns review and model authorization."""
from agentbridge import plugins
from agentbridge.output import CliError
from .assistant import Assistant
from .workspace import Store, require
from .jobs import Jobs
from . import character_packages
from . import vision, skill_library


def setup(ctx):
    from agentbridge.services import preview_files
    from .previews import Previews
    store = Store(ctx.state_dir('creative_studio'))
    ai = Assistant(store)
    jobs = Jobs(store)
    ctx.register_retire(ai.retire)
    ctx.register_static('/plugin/creative_studio', 'static')
    ctx.register_route('GET', '/api/creative_studio/preview-file', preview_files.file)
    ctx.register_panel(dict(id='creative_studio', title='创作中心', icon='✎', order=12))

    def work_sources(payload):
        from .work_sources import resolve
        return resolve(store, payload)

    ctx.register_capability('creative.work_sources', work_sources, title='核对作品使用的工程修订',
                            scope='local', admin_only=True, kind='inventory')

    def register(name, fn):
        def handle(query, body):
            require(ctx.is_loopback() and ctx.current_role() == "admin" and ctx.can_write(),
                    '仅限本机管理员操作', 'forbidden')
            require(isinstance(body, dict))
            try:
                return fn(body)
            except CliError:
                raise
            except (ValueError, KeyError, AttributeError, IndexError, TypeError, OverflowError):
                raise CliError('bad_param', '内容格式不符合要求，请检查输入') from None
            except Exception:
                raise CliError('unavailable', '工坊操作未完成，请检查本地存储、模型或连接') from None
        handle.local_browser_only = True
        handle.no_store = True
        ctx.register_route('POST', '/api/creative_studio/' + name, handle)

    def availability(_=None):
        # Jobs.submit explicitly selects run, even if another provider uses the same name.
        return dict(runAvailable=any(row['plugin'] == 'run'
                                     for row in plugins.capability_providers('run.submit')))

    def state(p):
        previz = any(row.get('id') == 'previz' and row['plugin_id'] == 'previz'
                     for row in plugins.panels())
        return dict(store.state(p), previzAvailable=previz, **availability())

    def character_loras(p):
        from .character_loras import catalog
        result = catalog(p)
        if 'rev' in p:
            store.wardrobe({'rev': p['rev']})
        return result

    def character_export(payload):
        return character_packages.export_package(store, payload)

    def character_import(payload):
        return character_packages.import_package(store, payload)

    for name, fn in {
        'state':state, 'availability':availability, 'wardrobe':store.wardrobe,
        'previews':Previews(store).execute,
        'character-loras':character_loras,
        'character-history':store.character_history, 'character-version':store.character_version,
        'character-restore':store.character_restore,
        'character-export':character_export,
        'character-import':character_import,
        'save':store.save, 'history':store.history, 'dismiss':store.dismiss,
        'skill-preview':skill_library.preview, 'global-skills':store.save_skills, 'estimate':ai.estimate,
        'settings':ai.settings, 'agents':ai.agents, 'configure':ai.configure, 'start':ai.start, 'poll':ai.poll,
        'internal':ai.internal, 'codex-threads':ai.codex_threads,
        'plan':jobs.plan, 'prepare':jobs.prepare,
        'submit':jobs.submit, 'jobs':jobs.list, 'refresh':jobs.refresh,
        'models':lambda p:vision.models(store.base), 'inspect':lambda p:vision.inspect(store.base,p)
    }.items():
        register(name, fn)
    for name, fn, title in [('catalog',store.catalog,'列出工坊页面'),
                             ('page',store.page,'读取指定页文稿'),('suggest',store.suggest,'提交待确认的段落修订')]:
        ctx.register_capability('creative.'+name, fn, title=title, scope='local', admin_only=True,
                                kind='sink' if name == 'suggest' else 'inventory')
