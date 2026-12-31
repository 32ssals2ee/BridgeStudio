"""把工作流整理信息转换为计数器输入，只返回最常用的十个标签。"""
from collections import Counter

from agentbridge.sdk import Context


def setup(ctx: Context):
    def top(payload):
        favorites_only = ctx.settings.get('favorites_only')
        rows = ctx.call_capability('workflow.meta', {}, plugin='workflow')['result']
        counts = Counter()
        for row in rows.values():
            if not favorites_only or row.get('favorite'):
                counts.update(row.get('tags', []))
        return [{'tag': tag, 'count': count} for tag, count in counts.most_common(10)]

    ctx.register_capability('tag_report.top', top, scope='local', admin_only=True)
