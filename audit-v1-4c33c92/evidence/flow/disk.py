"""Run against upstream MemoryTests, isolated cache, no network. Assertions describe observed defects."""
import os,sys,tempfile,threading
from pathlib import Path
from unittest.mock import patch
root=Path(os.environ['BRIDGE_QA_ROOT']).resolve()
def offline(event,args):
    if event.startswith(('socket.','subprocess.')):raise AssertionError(event)
sys.addaudithook(offline)
sys.path.insert(0,str(root/'tests'))
from test_queue_memory import MemoryTests,FakeClient,comfy,queue_memory as q
for mode in ['cancel','switch']:
    t=MemoryTests();t.setUp()
    try:
        t.record('old');first=FakeClient({'queue_running':[[1,'old']], 'queue_pending':[]}); second=FakeClient()
        with patch.object(comfy,'ComfyClient',return_value=first):
            assert q.rerun_unfinished()['skipped']==1 and not first.submitted
        barrier=threading.Event();resume=threading.Event();answers=[]
        def history(pid):
            barrier.set();assert resume.wait(10);return {}
        if mode=='cancel':second.history=history
        with patch.object(comfy,'ComfyClient',return_value=second):
            worker=threading.Thread(target=lambda:answers.append(q.rerun_unfinished()))
            worker.start()
            if mode=='cancel':
                assert barrier.wait(10);assert q.mark_cancelled('old');assert t.tasks()[0]['status']=='cancelled';resume.set()
            worker.join(15);assert not worker.is_alive()
        print(mode,'submits',len(second.submitted),'persisted status',t.tasks()[0]['status'],'id',t.tasks()[0]['prompt_id'])
        assert len(second.submitted)==1 and t.tasks()[0]['prompt_id']=='rerun-1' and answers[0]['reran']
    finally:t.doCleanups()
