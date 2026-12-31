"""将独立引擎的编号和名称转换为协议条目。"""
import random

from agentbridge.sdk import Context


def outfits(seed, count):
    catalog = [('a', '亚麻衬衫'), ('b', '棉布外套'), ('c', '针织背心')]
    return random.Random(seed).sample(catalog, min(count, len(catalog)))


def draw(request):
    count = request.get('count', 1)
    chosen = outfits(request['draw_seed'], count)
    if len(chosen) < count:
        return {'items': [], 'status': 'conflict', 'message': '可用搭配不足'}
    return {'items': [dict(entry_id=code, field='outfit', text=label, position=i)
                      for i, (code, label) in enumerate(chosen)]}


def setup(ctx: Context):
    ctx.register_draw('engine', 'outfits', draw)
