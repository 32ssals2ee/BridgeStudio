"""本机抽取预览和一次性确认。CLI 与能力调用只取得可冻结的实际结果。"""
from collections import OrderedDict
from dataclasses import dataclass
import json
import secrets
import threading
import time

from agentbridge import plugins
from agentbridge.output import CliError
from agentbridge.services import draft, draw, run_api
from agentbridge.services.draw_selection import Outcome, require
from . import mix


def _legacy(engine, request, positions, previous):
    options = dict(request['options'], source=engine, count=len(positions), seed=str(request['draw_seed']),
                   unique=request['unique'])
    exclude = set()
    if previous and engine == 'native' and 'recipe' in options:
        for item in previous['items']:
            selected = item.get('selection', {})
            if item['source_id'] == engine and 'revision' in selected and selected.get('recipe') == options['recipe']:
                options.setdefault('revision', selected['revision'])
                break
    if previous and request['unique']:
        exclude = {mix._body_key(item) for item in previous['items'] if item['position'] not in positions}
    rows = []
    for position, item in zip(positions, mix._draw_prompts(options, exclude), strict=True):
        key = item.get('selection', {}).get('key')
        entry = str(key) if key else mix._digest([engine, item['text'], item.get('negative')])
        row = dict(provider='extractor', source_id=engine, source_version=str(item.get('version') or '1.0'),
                   entry_id=entry, field='prompt', text=item['text'], position=position, draw_seed=item['seed'])
        for name in ('negative', 'selection', 'summary'):
            if name in item:
                row[name] = item[name]
        rows.append(row)
    return rows


def _preview(body, previous=None):
    try:
        result, components = draw.preview(body, legacy=_legacy, previous=previous)
    except Outcome as exc:
        return dict(status=exc.status, message=str(exc)), []
    return dict(status='ok', result=result, draft_id=body['draft_id'], revision=body['revision']), components


def _local():
    cli_context = plugins.current_role() is None and plugins.current_remote() is None
    if not cli_context and (not plugins.is_local_admin_context() or plugins.browser_session_revoked()):
        raise CliError('forbidden', '请从本机管理员面板抽取。')


def _binding(body):
    _local()
    session = plugins.browser_session_tag()
    if not session:
        raise CliError('forbidden', '请在本机浏览器确认抽取结果。')
    require(isinstance(body, dict) and type(body.get('revision')) is int and body['revision'] >= 0)
    return session, draft._identifier(body.get('draft_id')), body['revision'], run_api.submission_target()


def _serialize(response):
    raw = json.dumps(response, ensure_ascii=False, allow_nan=False).encode()
    require(len(raw) <= mix._MAX_DRAW_BYTES, '预览过大，请减少数量。')
    return raw


def _stale():
    raise CliError('stale_preview', '预览已失效或已使用，请重新抽取。')


@dataclass
class _Saved:
    ticket: str
    expires: float
    components: list
    raw: bytes


class Previews:
    def __init__(self):
        self.guard = threading.Lock()
        self.latest = {}
        self.saved = OrderedDict()

    def _get(self, binding, ticket):
        item = self.saved.get(binding)
        if not item or item.ticket != ticket or item.expires <= time.monotonic():
            _stale()
        return item

    def preview(self, body):
        binding = _binding(body)
        request = body.copy()
        token = request.pop('previous', None)
        attempt = object()
        with self.guard:
            last = self._get(binding, token) if token is not None else None
            self.latest[binding] = attempt
        try:
            previous = json.loads(last.raw)['result'] if last else None
            if previous:
                draw.check_versions(last.components, previous)
            response, components = _preview(request, previous)
            if not components:
                return response
            if previous:
                # 锁定项可能来自未参与本次重抽的来源，应用时仍需复核它们。
                components.extend(c for c in last.components if c not in components)
            ticket = secrets.token_hex(16)
            response['ticket'] = ticket
            raw = _serialize(response)
            with self.guard:
                if self.latest.get(binding) is not attempt or _binding(body) != binding:
                    _stale()
                self.saved[binding] = _Saved(ticket, time.monotonic() + mix._TTL, components, raw)
                self.saved.move_to_end(binding)
                while len(self.saved) > 64 or sum(len(i.raw) for i in self.saved.values()) > mix._MAX_BATCH_BYTES:
                    self.saved.popitem(last=False)
            return response
        finally:
            with self.guard:
                if self.latest.get(binding) is attempt:
                    del self.latest[binding]

    def apply(self, body):
        binding = _binding(body)
        require(set(body) == {'ticket', 'draft_id', 'revision'} and isinstance(body['ticket'], str))
        with self.guard:
            saved = self._get(binding, body['ticket'])
        response = json.loads(saved.raw)
        draw.check_versions(saved.components, response['result'])
        with self.guard:
            if binding in self.latest or binding != _binding(body) or self._get(binding, body['ticket']) is not saved:
                _stale()
            if draft.get(body['draft_id'])['revision'] != body['revision']:
                raise CliError('draft_conflict', '草稿已有新修改，请重新预览。')
            del self.saved[binding]
        return response


def register(ctx):
    previews = Previews()

    def catalog(payload):
        _local()
        require(payload == {})
        return {'providers': draw.providers()}

    def listing(query):
        return catalog({})

    def preview(payload):
        _local()
        response, _ = _preview(payload)
        _serialize(response)
        return response

    def route(action):
        def handler(query, body):
            return action(body)
        handler.local_browser_only = True
        handler.browser_session_only = True
        handler.no_store = True
        return handler

    listing.local_browser_only = True
    listing.no_store = True
    path = '/api/extractor/v1/draw/'
    ctx.register_route('GET', path + 'providers', listing)
    ctx.register_route('POST', path + 'preview', route(previews.preview))
    ctx.register_route('POST', path + 'apply', route(previews.apply))
    for name, title, handler in [('providers', '抽取组件', catalog), ('preview', '抽取预览', preview)]:
        ctx.register_capability('draw.' + name, handler, title=title, kind='source', scope='local',
                                admin_only=True, public=lambda data: data)


def cli(args):
    try:
        body = json.loads(args.request, object_pairs_hook=run_api._unique_object)
    except (ValueError, RecursionError):
        raise CliError('bad_param', '请提供有效的抽取 JSON 对象。') from None
    return plugins.call_capability('draw.' + args.action, body, plugin='extractor')['result']
