"""仅选择宿主发来的候选。"""
import random

from agentbridge.sdk import Context


def choose(request):
    items = request['candidates']
    uniform = request.get('options', {}).get('uniform', False)
    weights = [1 if uniform else row.get('weight', 1) for row in items]
    if not any(weights):
        return {'items': [], 'status': 'empty', 'message': '没有可选条目'}
    rng = random.Random(request['draw_seed'])
    return {'items': rng.choices(items, weights, k=request.get('count', 1)), 'warnings': []}


def setup(ctx: Context):
    ctx.register_draw('strategy', 'weighted', choose)
