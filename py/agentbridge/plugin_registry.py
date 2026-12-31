"""Read the shared plugin registry without loading package installation tools."""
from pathlib import Path
import re

from . import config, plugin_contract
from .output import CliError


def path() -> Path:
    return config.global_state_root() / "plugin_registry.json"


def load() -> dict:
    try:
        data = plugin_contract.decode(path().read_text(encoding='utf-8-sig'))
        packages = data["packages"]
        if not isinstance(packages, dict):
            raise ValueError()
        for pid, record in packages.items():
            if not plugin_contract.PLUGIN_ID.fullmatch(pid) or not plugin_contract.VERSION.fullmatch(record["version"]):
                raise ValueError()
            if type(record.get('data_version', 1)) is not int or not 1 <= record.get('data_version', 1) <= 65535:
                raise ValueError()
            history = record["previous"]
            if not isinstance(history, list):
                raise ValueError()
            for item in history:
                if (not plugin_contract.VERSION.fullmatch(item["version"]) or
                        not isinstance(item["backup"], str) or not item["backup"]):
                    raise ValueError()
        removed = data.setdefault('removed', {})
        if not isinstance(removed, dict) or packages.keys() & removed.keys():
            raise ValueError()
        for pid, row in removed.items():
            if not plugin_contract.PLUGIN_ID.fullmatch(pid) or not isinstance(row, dict):
                raise ValueError()
            if not re.fullmatch(re.escape(pid) + r'-[0-9]{8}-[0-9]{6}(?:-[0-9]+)?', row['archive']):
                raise ValueError()
            if type(row.get('data_version', 1)) is not int or not 1 <= row.get('data_version', 1) <= 65535:
                raise ValueError()
            if row.get('restorable'):
                if not plugin_contract.VERSION.fullmatch(row['version']):
                    raise ValueError()
                if not re.fullmatch('[a-f0-9]{64}', row['tree_sha256']):
                    raise ValueError()
        return data
    except FileNotFoundError:
        return {"packages": {}, "removed": {}}
    except (OSError, ValueError, TypeError, KeyError, RecursionError) as exc:
        raise CliError("plugin_error", f"插件登记读取失败：{type(exc).__name__}") from exc
