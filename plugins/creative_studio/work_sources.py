"""Resolve manual character and page contributions from the saved project revision."""
from agentbridge import config
from agentbridge.services import work_index
from .workspace import VARIANT_KEYS, find_page, ident, require, validate_look


def _find(rows, key, field='id'):
    return next((row for row in rows if row.get(field) == key), None) if key else None


def _words(*parts):
    return ', '.join(filter(None, parts))


def _outfit(doc, actor, look):
    # Manual choices use the selected layers only, including an override of just one side.
    validate_look(look)
    shared = look.get('scope') == 'shared'
    if not shared and (not actor.get('oc') or 'scope' in look):
        return None
    owner = actor.get('sharedWardrobe' if shared else 'wardrobe', {})
    key = look['setId']
    outfit = _find(doc.get('sharedWardrobe', {}).get('sets', []), key) if shared else None
    local = None
    if outfit:
        link = _find(owner.get('links', []), key, 'setId')
        local = (link or {}).get('override')
    else:
        outfit = _find(owner.get('sets', []), key)
    if not outfit:
        return None
    style = _find(outfit.get('styles', []), look.get('styleId'))
    view = _find(outfit.get('views', []), look.get('viewId'))
    if (look.get('styleId') and not style) or (look.get('viewId') and not view):
        return None
    override = _find((style or {}).get('views', []), look.get('viewId'), 'viewId')
    appearance, prompts = {}, {'positive': '', 'negative': ''}
    for layer in (outfit, style, view, override, local):
        if not layer:
            continue
        if layer.get('mode') != 'inherit':
            for side in prompts:
                if layer is local and side not in layer:
                    continue
                text = layer.get(side, '').strip()
                prompts[side] = text if layer.get('mode') == 'replace' else _words(prompts[side], text)
        for field in (*VARIANT_KEYS, 'expressionId'):
            if field in layer:
                appearance[field] = layer[field]
    return prompts, appearance


def _character(doc, actor, choice, rev):
    if not actor or not isinstance(choice, dict):
        return None
    look = choice.get('look')
    source = dict(actorId=actor['id'], rev=rev)
    if look is not None:
        resolved = _outfit(doc, actor, look)
        if not resolved:
            return None
        prompts, appearance = resolved
        source['look'] = {key: look[key] for key in ('scope', 'setId', 'styleId', 'viewId') if key in look}
        choice = look
    else:
        clothes = choice.get('clothes', '')
        if clothes and clothes not in actor['clothes']:
            return None
        prompts, appearance = dict(positive=clothes, negative=''), {}
    traits = []
    for key in VARIANT_KEYS:
        value = choice.get(key, appearance.get(key))
        if value and value != appearance.get(key) and value not in actor.get('variants', {}).get(key, []):
            return None
        if value and not isinstance(value, str):
            return None
        traits.append(value)
    face_id = choice.get('expressionId', appearance.get('expressionId'))
    face = _find(doc.get('expressions', []), face_id)
    if face_id and not face:
        return None
    text = _words(actor['title'], actor.get('traits'), *traits, prompts['positive'], (face or {}).get('text'))
    return dict(source=source, positive=text, negative=prompts['negative'])


def page_sources(doc, series, page, rev):
    rows = []
    actors = {actor['id']: actor for actor in doc['characters']}
    for part in [series, *page['sections']]:
        field, ref = ('style', 'styleRecipe') if part is series else ('text', 'recipe')
        recipe = work_index.reference(part.get(ref), 'recipe')
        if recipe and part.get(field) and part[field] == part[ref].get('words'):
            rows.append(dict(source=recipe, positive=part[field], name=part[ref].get('title', '')))
        choice = part.get('characterUse') if part is not series else None
        if choice:
            row = _character(doc, actors.get(choice['id']), choice, rev)
            if row and row['positive'] == part['text']:
                rows.append(row)
    return rows


def resolve(store, payload):
    rev = payload.get('rev')
    require(type(rev) is int and rev > 0)
    require(store.base == config.state_root() / 'creative_studio', '请切回原工程实例', 'target_changed')
    with store.db() as con:
        _, doc = store.read(con, rev)
    if 'page' in payload:
        series, page = find_page(doc, ident(payload['page']))
        return page_sources(doc, series, page, rev)
    actor = _find(doc['characters'], ident(payload.get('actorId')))
    choice = {'look': payload['look']} if 'look' in payload else payload.get('choice', {})
    row = _character(doc, actor, choice, rev)
    return [row] if row else []
