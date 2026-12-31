"""One supervised offline sd-scripts run, launched in its prepared job directory."""
import hashlib
import json
import math
import os
from pathlib import Path
import runpy
import stat
import subprocess
import sys
import time


RECEIPT = Path('receipt.json')
CANCEL = Path('cancel')
RESULT = Path('result.safetensors')
CACHE = Path.cwd() / 'cache'


def training_env():
    # Keep runtime discovery (including CUDA) but omit caller credentials and caches.
    names = ('PATH', 'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT', 'LD_LIBRARY_PATH',
             'CUDA_PATH', 'CUDA_HOME', 'CUDA_VISIBLE_DEVICES', 'LANG', 'LC_ALL')
    env = {key: os.environ[key] for key in names if key in os.environ}
    for key in ('TMP', 'TEMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA',
                'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'HF_HOME', 'TORCH_HOME', 'CUDA_CACHE_PATH',
                'TRITON_CACHE_DIR', 'TORCHINDUCTOR_CACHE_DIR', 'MPLCONFIGDIR'):
        env[key] = str(CACHE)
    env.update(USER='training', USERNAME='training',
               HF_HUB_OFFLINE='1', TRANSFORMERS_OFFLINE='1', HF_DATASETS_OFFLINE='1',
               HF_HUB_DISABLE_TELEMETRY='1', WANDB_MODE='disabled', NO_ALBUMENTATIONS_UPDATE='1')
    return env


def training_args(config, script, checkpoint):
    expected = {'sd15': 'train_network.py', 'sdxl': 'sdxl_train_network.py'}[config['arch']]
    if script.name != expected or not script.is_file() or not checkpoint.is_file():
        raise ValueError('backend')
    for name in ('resolution', 'rank', 'epochs'):
        if type(config[name]) is not int or config[name] <= 0:
            raise ValueError(name)
    rate = config['learning_rate']
    if type(rate) not in (float, int) or not math.isfinite(rate) or rate <= 0:
        raise ValueError('learning_rate')
    # sd-scripts imports library/ from the script directory, which -I would omit.
    return [sys.executable, '-E', '-s', '-B', '-X', 'utf8', str(script),
            '--pretrained_model_name_or_path', str(checkpoint),
            '--tokenizer_cache_dir', str(script.parent / 'tokenizers'),
            '--train_data_dir', str(Path.cwd() / 'input'), '--caption_extension', '.txt',
            '--output_dir', str(Path.cwd()), '--output_name', 'result',
            '--save_model_as', 'safetensors', '--no_metadata',
            '--network_module', 'networks.lora', '--network_dim', str(config['rank']),
            '--max_train_epochs', str(config['epochs']), '--learning_rate', str(rate),
            '--resolution', str(config['resolution']), '--enable_bucket',
            '--train_batch_size', '1', '--max_data_loader_n_workers', '0']


class Cancelled(Exception):
    """The user requested cancellation of this job."""


def check_cancelled():
    if CANCEL.exists():
        raise Cancelled


def supervise(process_tree, argv, heartbeat):
    with process_tree(argv, own_helpers=True, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL,
                      stderr=subprocess.DEVNULL, shell=False, env=training_env()) as proc:
        try:
            proc.stdin.close()
            while proc.poll() is None:
                heartbeat()
                time.sleep(.25)
        finally:
            if proc.returncode is None:
                proc.terminate()
                proc.wait()
        return proc.returncode


def result_digest(heartbeat):
    info = RESULT.lstat()
    if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or not info.st_size
            or getattr(info, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT):
        raise ValueError('result')
    digest = hashlib.sha256()
    with RESULT.open('rb') as stream:
        if not os.path.samestat(info, os.fstat(stream.fileno())):
            raise ValueError('result')
        while chunk := stream.read(1024 * 1024):
            heartbeat()
            digest.update(chunk)
    return digest.hexdigest()


def main():
    # Load only the two stdlib helpers, without initializing the host in the training venv.
    bundled = Path(__file__).resolve().parents[2] / 'py' / 'agentbridge' / 'process_tree.py'
    helper = Path(os.environ.get('MIMI_PROCESS_TREE', bundled))
    write_json = runpy.run_path(str(helper.with_name('filelock.py')))['atomic_write_json']
    job = json.loads(Path('config.json').read_text(encoding='utf-8'))
    receipt = {key: job[key] for key in ('operation_id', 'instance', 'nonce')}
    if os.path.lexists(RECEIPT):
        return 1
    CACHE.mkdir()  # Exclusive launch gate, even before the first receipt is visible.
    receipt.update(state='running', reason='', sha256='')

    def publish(sync=True):
        # Windows readers can briefly deny replacement while polling the receipt.
        for attempt in range(5):
            try:
                write_json(RECEIPT, receipt, sync=sync)
                return
            except PermissionError:
                if os.name != 'nt' or attempt == 4:
                    raise
                time.sleep(.02 * 2 ** attempt)

    publish()
    next_update = time.monotonic() + 5

    def heartbeat():
        nonlocal next_update
        check_cancelled()
        if time.monotonic() >= next_update:
            publish(sync=False)
            next_update = time.monotonic() + 5

    reason = '训练环境或配置不可用，请核对本机脚本和底模。'
    try:
        check_cancelled()
        process_tree = runpy.run_path(str(helper))['ProcessTree']
        argv = training_args(job['config'], Path(sys.argv[1]), Path(sys.argv[2]))
        if os.path.lexists(RESULT):
            raise ValueError('existing result')
        reason = '训练进程未正常完成，请检查本机依赖、离线分词器和显存。'
        code = supervise(process_tree, argv, heartbeat)
        check_cancelled()
        if code:
            receipt.update(state='failed', reason=reason)
        else:
            reason = '缺少可核对的训练结果，请检查输出文件。'
            digest = result_digest(heartbeat)
            check_cancelled()
            receipt.update(state='completed', sha256=digest)
    except Cancelled:
        receipt.update(state='cancelled')
    except (OSError, ValueError, KeyError, TypeError, OverflowError, subprocess.SubprocessError):
        receipt.update(state='failed', reason=reason)
    publish()
    return int(receipt['state'] == 'failed')


if __name__ == '__main__':
    try:
        raise SystemExit(main())
    except Exception:
        # Bootstrap or publication failure: leave the last receipt for stale-job reconciliation.
        raise SystemExit(1) from None
