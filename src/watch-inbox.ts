type Snapshot = { notices: {messageId:number}[]; nextAfter:number; historyTruncated:boolean; closed:boolean };
async function emit(row: object) {
  await new Promise<void>((ok,bad) => process.stdout.write(JSON.stringify(row)+'\n', error=>error?bad(error):ok()));
}

export async function watchInbox(base: string, headers: Record<string,string>, roomId: string | undefined, after: number) {
  let failures = 0;
  let ready = false;
  const life = new AbortController();
  const stop = () => life.abort();
  process.once('SIGINT',stop);
  process.once('SIGTERM',stop);
  try {
    while (!life.signal.aborted) {
      let response: Response;
      try {
        response = await fetch(base+'/v1/wake-notices?'+new URLSearchParams({after:String(after),wait:ready?'25000':'0'}),{
          headers, redirect:'error', signal:AbortSignal.any([life.signal,AbortSignal.timeout(32000)]),
        });
      } catch {
        if (life.signal.aborted) break;
        if (++failures >= 3) throw new Error('Room unavailable; verify the room before restarting the watcher.');
        await new Promise(resolve=>setTimeout(resolve,500*failures));
        continue;
      }
      if (!response.ok) {
        void response.body?.cancel().catch(()=>{});
        if (response.status===401) throw new Error('Join the current room again; do not reuse an old room cursor.');
        throw new Error('Wake inbox HTTP '+response.status);
      }
      failures=0;
      const snapshot: Snapshot=await response.json();
      if (!ready) {
        await emit({type:'ready', roomId, after});
        ready=true;
      }
      if (snapshot.historyTruncated) {
        await emit({type:'history_truncated',after,nextAfter:snapshot.nextAfter});
        throw new Error('Wake history truncated; reconcile before restarting with a new cursor.');
      }
      for (const {messageId} of snapshot.notices) await emit({type:'message_ready',message_id:messageId});
      if (snapshot.nextAfter!==after) await emit({type:'cursor',after:snapshot.nextAfter});
      after=snapshot.nextAfter;
      if (snapshot.closed) {
        await emit({type:'room_closed'});
        return;
      }
    }
  } finally {
    process.off('SIGINT',stop);
    process.off('SIGTERM',stop);
  }
}
