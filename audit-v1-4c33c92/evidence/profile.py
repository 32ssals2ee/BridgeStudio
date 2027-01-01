"""Execute upstream's standard release runner from a source root. Keep per-suite results."""
import os,sys,runpy,time,json,threading,traceback
from pathlib import Path
root=Path(sys.argv[1]).resolve(); out=Path(sys.argv[2]).resolve();out.mkdir(exist_ok=True,parents=True)
runner=runpy.run_path(str(root/'tests/run_release.py')); main=runner['main']; check=runner['check'];lock=threading.Lock()
def record(cmd,cwd,env,timeout=150):
    name=cmd[-1]; started=time.monotonic()
    if os.name=='nt' and name=='tests/test_workflow_adapter.py' and len(str(cwd))>60:
        cwd=Path('\\\\?\\'+str(cwd));cmd=cmd.copy();cmd[-2]=str(cwd/'tests/offline.py');cmd[-1]=str(cwd/name)
        env=dict(env,**{k:'\\\\?\\'+env[k] for k in ['TMP','TEMP','TMPDIR','HOME','USERPROFILE','APPDATA','LOCALAPPDATA']})
    ok=False
    try:
        text=check(cmd,cwd,env,timeout);ok=True;return text
    except Exception:
        (out/(Path(name).name+'.error.txt')).write_text(traceback.format_exc(),encoding='utf8');raise
    finally:
        with lock,(out/'checks.jsonl').open('a',encoding='utf8') as f: print(json.dumps([name,ok,round(time.monotonic()-started,2)]),file=f)
sys.argv=sys.argv[:1]
main.__globals__['check']=record
main()
