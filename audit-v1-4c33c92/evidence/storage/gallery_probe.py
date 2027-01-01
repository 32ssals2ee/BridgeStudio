import sys,tempfile,os,shutil,threading,io,json
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch
from PIL import Image
base=Path(__file__).resolve().parent; repo=Path(os.environ['BRIDGE_QA_ROOT']).resolve()
for k in list(os.environ):
    if k.upper().startswith(('AGENT_BRIDGE_','COMFY','INTAKE_','MIMI_')):del os.environ[k]
def guard(event,args):
    if event in ('socket.connect','socket.bind','socket.getaddrinfo'): raise RuntimeError('offline')
sys.addaudithook(guard);os.chdir(base);tempfile.tempdir=str(base)
sys.path[:0]=[str(repo/'py'),str(repo/'plugins')]
with tempfile.TemporaryDirectory(dir=base,prefix='g') as tmp:
    root=Path(tmp);out=root/'out';out.mkdir()
    os.environ.update(AGENT_BRIDGE_HOME=tmp,AGENT_BRIDGE_ROOT=str(repo),TEMP=tmp,TMP=tmp,HOME=tmp,APPDATA=tmp,LOCALAPPDATA=tmp,USERPROFILE=tmp)
    from agentbridge import config
    from gallery import folders,extra
    cfg=dict(output_dir=str(out),data_dir=str(root/'instance'))
    with patch.object(config,'load',return_value=cfg):
        def ref(rel):
            row=next(x for x in folders.rows() if x['relative']==rel)
            return {k:row[k] for k in ('scope','relative','version')}
        def create(rel,color):
            p=out/rel;p.parent.mkdir(exist_ok=True);Image.new('RGB',(10,10),color).save(p);return ref(rel)
        for op in ['rename','copy']:
            refs=[create(rel,c) for rel,c in zip(['one.png','two.png'] if op=='rename' else ['a/copy.png','b/copy.png'],['red','blue'])]
            name=op+'.png';kw={'new_name':name} if op=='rename' else {'target_rel':''}
            obj,method=(os,'replace') if op=='rename' else (shutil,'copy2');orig=getattr(obj,method);barrier=threading.Barrier(2,timeout=5);done=threading.Event()
            def scheduled(src,dst,*args,**opts):
                if Path(dst)!=out/name:return orig(src,dst,*args,**opts)
                barrier.wait();first=Path(src)==out/refs[0]['relative']
                if not first:assert done.wait(5)
                result=orig(src,dst,*args,**opts)
                if first:done.set()
                return result
            with patch.object(obj,method,new=scheduled), ThreadPoolExecutor(max_workers=2) as pool:
                results=list(pool.map(lambda row:extra.batch_files(dict(action=op,confirm=True,items=[row],**kw)),refs))
            print(op, 'success=',[r['success'] for r in results], 'sources still exist=',[(out/i['relative']).exists() for i in refs], 'dest RGB=',Image.open(out/name).getpixel((0,0)))
