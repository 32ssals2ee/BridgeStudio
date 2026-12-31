"""按语义字段抽取。候选仅驻留本次请求，权重和画风族均按条目计。"""
import hashlib
import heapq
import json
import math
from collections import defaultdict

from ..output import CliError


class Outcome(Exception):
    """预期内的业务结果，不触发提供者故障处理。"""
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def require(condition, message='抽取参数无效。'):
    if not condition:
        raise CliError('bad_param', message)


def identifier(value):
    return isinstance(value, str) and 0 < len(value) <= 256 and value.strip() == value and value.isprintable()


def identity(row):
    return row['provider'], row['source_id'], row['entry_id']


def references(values):
    require(isinstance(values, list) and len(values) <= 500)
    result = set()
    for ref in values:
        if isinstance(ref, str):
            require(identifier(ref))
            result.add((None, None, ref))
        else:
            require(isinstance(ref, dict) and {'source_id', 'entry_id'} <= ref.keys()
                    and ref.keys() <= {'provider', 'source_id', 'entry_id'} and all(map(identifier, ref.values())))
            result.add((ref.get('provider'), ref['source_id'], ref['entry_id']))
    return result


def matches(row, refs):
    if not refs:
        return False
    provider, source, entry = identity(row)
    return any(key in refs for key in ((provider, source, entry), (None, source, entry), (None, None, entry)))


def incompatible(row, other, groups):
    if set(row.get('exclusive', ())).intersection(other.get('exclusive', ())):
        return True
    return any(matches(row, group) and matches(other, group) for group in groups)


def weight(row, options):
    value = row.get('weight', 1)
    if row.get('favorite'):
        value *= options.get('favorite_weight', 3)
    return value * (1 + options.get('usage_weight', 1) * math.log1p(row.get('uses', 0)))


class Pool:
    """有界优先级采样。按族保留时，每族只竞争一个名额，族内再为配方分配名额。"""
    def __init__(self, seed, strategy, options):
        self.seed = seed
        self.strategy = strategy
        self.options = options
        self.groups = {}
        self.cutoff = None
        self.encoder = json.JSONEncoder(ensure_ascii=False, separators=(',', ':'))

    def _rank(self, key):
        raw = self.encoder.encode([self.seed, key]).encode()
        return int.from_bytes(hashlib.blake2b(raw, digest_size=8).digest(), 'big')

    @staticmethod
    def _first(values):
        keys = heapq.nsmallest(100, values, key=lambda key: (values[key][0], key))
        return {key: values[key] for key in keys}

    def add(self, row):
        key = identity(row)
        family = row.get('family_id') if self.strategy == 'family' else None
        group = (*key[:2], family or key[2])
        if group not in self.groups:
            rank = self._rank(group)
            if self.strategy == 'weighted':
                amount = weight(row, self.options)
                if not amount:
                    return
                rank = -math.log((rank + 1) / 2**64) / amount
            # 族排名与例图、成员无关。前百名的末位只会前移，落选族无需再计算成员排名。
            if self.cutoff is not None and rank > self.cutoff:
                return
            self.groups[group] = (rank, {})
            if len(self.groups) > 200:
                self.groups = self._first(self.groups)
                if self.strategy in ('family', 'recipe'):
                    self.cutoff = self.groups[next(reversed(self.groups))][0]
                if group not in self.groups:
                    return
        members = self.groups[group][1]
        if key not in members:
            members[key] = (self._rank(key) if family else 0, row)
            if len(members) > 200:
                self.groups[group] = (self.groups[group][0], self._first(members))

    def candidates(self):
        self.groups = self._first(self.groups)
        return [row for _, members in self.groups.values() for _, row in self._first(members).values()]

    def advance(self, row, rng):
        # 有放回的加权抽样沿用指数等待时间。只有已选中的条目需要生成下一次到达时间。
        key = identity(row)
        rank, members = self.groups[key]
        self.groups[key] = (rank + rng.expovariate(weight(row, self.options)), members)

    def ordered(self, rows, unique, rng):
        if self.strategy == 'family':
            return _families(rows, rng)
        if not unique:
            if self.strategy == 'weighted':
                return sorted(rows, key=lambda row: self.groups[identity(row)][0])
            rng.shuffle(rows)
        return rows


def _families(rows, rng):
    groups = defaultdict(list)
    for row in rows:
        key = identity(row)
        groups[(*key[:2], row.get('family_id') or key[2])].append(row)
    buckets = list(groups.values())
    rng.shuffle(buckets)
    for bucket in buckets:
        rng.shuffle(bucket)
        yield from bucket


def select(pools, fixed, fields, used, groups, unique, choose):
    """先排除锁定项冲突；回溯避免早先的选择挡住后续字段唯一可用的组合。"""
    chosen = list(fixed)
    attempts = 0

    def visit(index):
        nonlocal attempts
        if index == len(fields):
            return True
        field = fields[index]
        eligible = [row for row in pools[field] if (not unique or identity(row) not in used[field])
                    and not any(incompatible(row, other, groups) for other in chosen)]
        if not eligible:
            return False
        for row in choose(field, eligible):
            attempts += 1
            if attempts > 1000:
                raise Outcome('conflict', '可用组合过少，请放宽互斥条件。')
            chosen.append(row)
            if visit(index + 1):
                return True
            chosen.pop()
        return False

    if not visit(0):
        raise Outcome('conflict', '可用条目不足或互斥条件冲突，请减少数量或放宽条件。')
    return chosen
