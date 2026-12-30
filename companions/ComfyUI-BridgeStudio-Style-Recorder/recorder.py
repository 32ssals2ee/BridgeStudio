from comfy.cli_args import args
from nodes import SaveImage

from .trace import PORTS, STAGES, Unresolved, capture


class StyleRecorder:
    CATEGORY = 'BridgeStudio'
    FUNCTION = 'record'
    OUTPUT_NODE = True
    RETURN_TYPES = ('STRING', 'STRING', 'STRING', 'STRING')
    RETURN_NAMES = ('MOSS', 'K2', 'MOSS_all', 'K2_all')

    @classmethod
    def INPUT_TYPES(cls):
        # A raw lazy link cannot enqueue a bypassed loader or keep its MODEL alive.
        taps = {side + '_model': ('MODEL', {'lazy': True, 'rawLink': True}) for side in STAGES}
        # The UI supplies only its ephemeral panel identity at submission time.
        taps['panel_id'] = ('STRING', {'default': '', 'advanced': True})
        for ports in PORTS.values():
            for port in ports:
                taps[port] = ('STRING', {'forceInput': True, 'lazy': True, 'rawLink': True})
        return {
            'required': {
                'images': ('IMAGE',),
                'mode': (['auto', 'STRING', 'MOSS', 'K2'],),
                'save_png': ('BOOLEAN', {'default': False}),
                'filename_prefix': ('STRING', {'default': 'BridgeStyle'}),
                'fixed_names': ('STRING', {'default': '', 'multiline': True,
                                           'tooltip': '固定加速 LoRA，每行一个完整标签名，含相对目录'}),
            },
            'optional': taps,
            'hidden': {'execution': 'EXECUTION_LIST', 'node_id': 'UNIQUE_ID'},
        }

    @classmethod
    def IS_CHANGED(cls, **kwargs):
        # Re-evaluate the sink for each job, including cached upstream images.
        return float('nan')

    def record(self, images, mode, save_png, filename_prefix, fixed_names, execution=None, node_id=None,
               panel_id='', **taps):
        ui = {'bridge_style': [], 'bridge_warning': []}
        if len(panel_id) == 32 and all(c in '0123456789abcdef' for c in panel_id):
            ui['bridge_panel'] = [panel_id]
        result = ('', '', '', '')
        metadata = {}
        try:
            if not hasattr(getattr(execution, 'output_cache', None), 'get_local'):
                raise Unresolved('请使用支持执行缓存的 ComfyUI 版本')
            recipe = capture(execution, node_id, mode, fixed_names)
        except Unresolved as error:
            ui['bridge_warning'].append(str(error))
        else:
            ui['bridge_style'].append(recipe)
            metadata['bridge_style'] = recipe
            result = tuple(' '.join(row['tag'] for row in recipe[side] if include_fixed or not row['fixed'])
                           for include_fixed in (False, True) for side in STAGES)
        if save_png:
            saved = SaveImage().save_images(images, filename_prefix, extra_pnginfo=metadata)
            ui['images'] = saved['ui']['images']
            if args.disable_metadata:
                ui['bridge_notice'] = ['ComfyUI 已禁用 PNG 元数据，仅可从本次任务复制']
        return {'ui': ui, 'result': result}
