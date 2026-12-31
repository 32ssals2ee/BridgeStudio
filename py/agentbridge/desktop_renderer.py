"""One WebView2 preference per desktop copy, independent of the inference instance."""
from __future__ import annotations

from . import config
from .filelock import FileLock


def cpu_only(enabled: bool | None = None) -> bool:
    # desktop_host sets HOME to the same root that Desktop.cs uses before creating WebView2.
    folder = config.data_root() / '.state' / 'desktop'
    flag = folder / 'cpu-only'
    disabled = folder / 'cpu-only.off'
    if enabled is None:
        if flag.is_file():
            return True
        if disabled.is_file():
            return False
        legacy = config.state_root() / 'desktop' / 'cpu-only'
        if legacy == flag or not legacy.is_file():
            return False

    # Keep legacy markers untouched, including those in a shared data_dir. An explicit
    # off must win over an older marker when reopening or switching instances.
    with FileLock(folder / 'renderer.lock', timeout=2, required=True):
        if enabled is False:
            disabled.touch(exist_ok=True)
            flag.unlink(missing_ok=True)
        elif enabled is True or not disabled.is_file():
            if not flag.exists():
                with flag.open('xb'):
                    pass
        return flag.is_file()
