import sys, os, json, tempfile
from pathlib import Path
here=Path(__file__).resolve().parent
root=Path(os.environ['BRIDGE_QA_ROOT']).resolve()
sys.path[:0]=[str(root/'py'),str(root/'plugins/creative_studio')]
os.environ.update(HOME=str(here),USERPROFILE=str(here),AGENT_BRIDGE_HOME=str(here),AGENT_BRIDGE_ROOT=str(root))
def local(event,args):
    if event in ('socket.connect','socket.bind','socket.getaddrinfo'): raise RuntimeError('offline')
sys.addaudithook(local)
import workspace as w
docs=json.loads((here/'synthetic.json').read_text(encoding='utf8'))
results={}
for a,b in [('before','after'),('splitBefore','splitAfter'),('lockBefore','lockAfter')]:
    with tempfile.TemporaryDirectory(dir=here) as d:
        store=w.Store(Path(d)); rev=store.state()['rev'];rev=store.save(dict(doc=docs[a],rev=rev))['rev'];out=dict(initialRev=rev)
        try: out.update(result=store.save(dict(doc=docs[b],rev=rev)))
        except w.CliError as err: out.update(error=str(err))
        state=store.state();out['head']=state['rev'];out['reopened']=w.positive(state['doc']['series'][0],state['doc']['series'][0]['pages'][0])[:50]
        results[b]=out
print(results)
(here/'store-results.json').write_text(json.dumps(results,ensure_ascii=False,indent=2),encoding='utf8')
