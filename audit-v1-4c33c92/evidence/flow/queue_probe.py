"""Offline, no package imports from audit tree. Execute selected original AST functions only."""
import ast,sys,threading,os,time,copy,types,re
from pathlib import Path
root=Path(os.environ['BRIDGE_QA_ROOT']).resolve()
def guard(event,args):
    if event.startswith(('socket.','subprocess.')):raise AssertionError(event)
sys.addaudithook(guard)
def load(path,names,env):
    f=root/path; tree=ast.parse(f.read_text(encoding='utf-8-sig'))
    tree.body=[n for n in tree.body if isinstance(n,ast.FunctionDef) and n.name in names.split()]
    assert len(tree.body)==len(names.split())
    exec(compile(tree,str(f),'exec'),env)
mem=[]; calls=[]; target='A'; scenario=''
class Mock:
    def __init__(self,timeout=None):self.target=target; self.reads=0
    def queue(self):
        self.reads+=1
        if scenario=='race':return {'queue_running':[],'queue_pending':[]}
        if scenario=='clear':return {'queue_running':[[0,'old']] if self.reads>1 else [],'queue_pending':[[0,'old']] if self.reads==1 else []}
        return {'queue_running':[[0,'old']] if self.target=='A' else [],'queue_pending':[]}
    def history(self,pid):
        if scenario=='race':assert q['mark_cancelled'](pid) and mem[0]['status']=='cancelled'
        if scenario=='explicit-cancel':return {'status':{'status_str':'cancelled'}}
        return {}
    def submit(self,prompt,remember=False):calls.append((self.target,prompt));return 'mock-new'
    def has_jobs_api(self):return False
    def delete_queued(self,ids):pass
    def close(self):pass
    def history_status(self,h):raise AssertionError('not expected')
    def extract_outputs(self,*a,**k):return []
class Web:
    timeout=1
    def upstream(self,f):return f()
    def ok(self,r):return r
sys.modules['fake.comfy']=types.SimpleNamespace(ComfyClient=Mock)
q=dict(__package__='fake.services',time=time,os=os,threading=threading,_rerun_lock=threading.Lock(),_poll_lock=threading.Lock(),_rerun_file_lock=threading.Lock,enabled=lambda:True,_valid_id=lambda s:True,_load_tasks=lambda:copy.deepcopy(mem),_mutate_tasks=lambda f:f(mem),_prompt_preview=lambda p:'synthetic',_note_error=lambda e:print(e),CliError=Exception,_TERMINAL={'done','error','cancelled'},_UNFINISHED={'queued','running','lost'})
load('py/agentbridge/services/queue_memory.py','_new_task _queue_live _terminal_from_history _update_record rerun_unfinished mark_cancelled',q)
queue=dict(ComfyClient=Mock,queue_memory=types.SimpleNamespace(**q),_valid_id=lambda x:True)
load('py/agentbridge/services/queue.py','_shape confirm_removed cancel',queue)
web=dict(ComfyClient=Mock,queue=types.SimpleNamespace(**queue))
load('plugins/queue/web_api.py','api_clear',web)
def reset():
    mem[:]=[q['_new_task']('old',{'1':{'inputs':{'seed':42}}},'framework',1.)];calls.clear()
reset(); assert q['rerun_unfinished']()['skipped']==1 and not calls
print('A live, same-instance control: skipped')
target='B'; r=q['rerun_unfinished'](); assert calls[0][0]=='B';print('A live, switched to empty B:',calls,r)
scenario='race';reset();r=q['rerun_unfinished'](); assert calls;print('cancelled during history check, then:',calls,r,mem[0]['status'])
scenario='explicit-cancel';reset();r=q['rerun_unfinished']();assert calls;print('explicit history status cancelled ->',r)
scenario='clear';reset();r=web['api_clear'](Web(),{}); assert r['removed']==1 and mem[0]['status']=='queued';print('pending -> running, API clear result:',r)
r=queue['cancel']('old');print('pending -> running, legacy targeted cancel:',r);assert r['cancelled']=='old'
