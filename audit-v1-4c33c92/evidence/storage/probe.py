import sys,os,tempfile,io,json,hashlib,sqlite3
from pathlib import Path
from contextlib import closing
from unittest.mock import patch
from PIL import Image
BASE=Path(__file__).resolve().parent
ROOT=Path(os.environ['BRIDGE_QA_ROOT']).resolve()
for k in list(os.environ):
    if k.upper().startswith(('AGENT_BRIDGE_','COMFY','INTAKE_','MIMI_')):del os.environ[k]
def guard(event,args):
    if event in ('socket.connect','socket.bind','socket.getaddrinfo'): raise RuntimeError('offline')
sys.addaudithook(guard)
tempfile.tempdir=str(BASE)
sys.path[:0]=[str(ROOT/'tests'),str(ROOT/'py'),str(ROOT/'plugins/intake')]
with tempfile.TemporaryDirectory(dir=BASE,prefix='p') as path:
    root=Path(path);os.chdir(BASE)
    os.environ.update(HOME=path,USERPROFILE=path,APPDATA=path,LOCALAPPDATA=path,AGENT_BRIDGE_HOME=path,AGENT_BRIDGE_ROOT=str(ROOT),TEMP=path,TMP=path)
    if 'original' in sys.argv:
        from test_original_storage import OriginalStorageTests,png,ComfyClient,CliError
        t=OriginalStorageTests();t.setUp()
        try:
            dest=root/'d';dest.mkdir();t.apply(t.locations(dest),t.summary())
            for i,(one,two,purpose) in enumerate([('same.png','same.png',None),('a.png','a.png','preview'),('Été.png','été.png',None)]):
                first,second='first'+str(i),'second'+str(i)
                t.job(first,[dict(filename=one,data=png(1))]);t.job(second,[dict(filename=two,data=png(2))],purpose=purpose)
                print('case',one,two,purpose,'samefile=',os.path.samefile(t.local_out/one,t.local_out/two))
                with closing(sqlite3.connect(t.ledger_path)) as db: print('source rows',db.execute('select job_id,relative from original_sources where job_id in (?,?)',(first,second)).fetchall())
                def view(client,filename,subfolder='',**kw):return (t.local_out/subfolder/filename).read_bytes(),'image/png'
                try:
                    with patch.object(ComfyClient,'view_bytes',new=view): saved=t.archive(first)
                except CliError as e: print('archive blocked',e.code);continue
                data=t.call(t.storage.file_response,dict(work_id=[first+':0']))[2]
                print('archived',saved['work_id'],'bytes_equal_first',data==png(1),'bytes_equal_second',data==png(2))
        finally:t.doCleanups()
    if 'scan' in sys.argv:
        from intake_core import assets,catalog_scan,api,resources,asset_previews
        state=root/'s'; out=root/'output';lib=root/'style'; folder=lib/'images';folder.mkdir(parents=True);out.mkdir();state.mkdir()
        index=assets.AssetIndex(state/'db',state/'o',preview_root=state/'p',external_roots=lambda:[out,lib])
        def scan(library=False):
            with patch.object(api,'_OUTPUT_DIR',out),patch.object(api,'vault_or_none',return_value=None),patch.object(api.libs,'load_registry_lenient',return_value=[dict(id='style',type='style-md',path=str(lib))]):
                return catalog_scan.scan(index,state,{},dict(root='library',library='style',scope='x') if library else dict(scope='x'))
        src=out/'1.jpg'; exif=Image.Exif();exif[274]=6;Image.new('RGB',(120,60),'blue').save(src,exif=exif)
        print('original',scan());key=1
        raw=src.read_bytes(); micro=index.read_image(index.image_variant(key,'preview'));large=asset_previews._encode(raw,320)
        print('micro,large',*[Image.open(io.BytesIO(v)).size for v in (micro,large)])
        (folder/'copy.jpg').write_bytes(raw);print('copy',scan(True));assert src.resolve()==root/'output'/'1.jpg';src.rename(root/'park.jpg')
        print('missing',scan(False));print('rescan duplicate',scan(True));print('receipt',index.get(key)['last_status'], index.image_variant(key,'original')['external_path'], 'copy exists', (folder/'copy.jpg').read_bytes()==raw)
