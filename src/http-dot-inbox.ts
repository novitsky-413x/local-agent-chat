import type { DotInbox } from './dot-wake.ts';
import { safeText } from './room.ts';
import type { Message } from './room.ts';

type Snapshot={notices:{messageId:number}[];nextAfter:number;historyTruncated:boolean;closed:boolean};
type RoomInfo={participant:string;wake:{family:string;mode:string}|null};

export async function connectDotInbox(options:{
  address:string; token:string; name:string; roomId:string; onFailure:(error:Error)=>void;
}):Promise<DotInbox>{
  const {address,token,name,roomId,onFailure}=options;
  if(!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(address) || !/^[A-Za-z0-9_-]{43}$/.test(token)){
    throw new Error('Use an authenticated local room');
  }
  const life=new AbortController();
  async function call(path:string, input?:object, wait=8_000){
    const headers:Record<string,string>={authorization:'Bearer '+token};
    if(input) headers['content-type']='application/json';
    return fetch(address+path,{
      method:input?'POST':'GET', headers, body:input?JSON.stringify(input):undefined,
      redirect:'error', signal:AbortSignal.any([life.signal,AbortSignal.timeout(wait)]),
    });
  }
  const capabilities=await call('/v1/capabilities');
  if(!capabilities.ok) throw new Error('Join the current room first');
  const own:RoomInfo=await capabilities.json();
  if(own.participant!==name || own.wake?.family!=='local-pull') throw new Error('Local wake inbox is not available for this identity');
  // Anchor at the current head without reading or replaying existing messages.
  const baseline=await call('/v1/messages?after=999999999999999');
  if(!baseline.ok) throw new Error('Cannot open this room');
  const head=await baseline.json();
  if(!Number.isSafeInteger(head.lastId)) throw new Error('Invalid room cursor');
  let cursor:number=head.lastId;
  async function getMessage(id:number):Promise<Message|null>{
    const r=await call('/v1/messages/'+id);
    if(r.status===404 || r.status===401) return null;
    if(!r.ok) throw new Error('Could not read the selected message');
    return (await r.json()).message as Message;
  }
  async function poll(listener:(message:Message)=>void){
    let failures=0;
    while(!life.signal.aborted){
      let response:Response;
      try { response=await call('/v1/wake-notices?after='+cursor+'&wait=25000',undefined,32_000); }
      catch {
        if(life.signal.aborted) return;
        if(++failures>=3) throw new Error('Room lost; reconnect to its current instance');
        await new Promise(resolve=>setTimeout(resolve,300*failures));
        continue;
      }
      failures=0;
      if(!response.ok) throw new Error('Room wake inbox no longer authorized');
      const page:Snapshot=await response.json();
      if(page.closed) throw new Error('Room closed');
      if(page.historyTruncated) throw new Error('Inbox history gap; reconnect without replaying old messages');
      for(const notice of page.notices){
        const msg=await getMessage(notice.messageId);
        if(msg) listener(msg);
      }
      cursor=page.nextAfter;
    }
  }
  return {
    actor:{id:roomId+':'+name.toLowerCase(),name,kind:'agent'},
    subscribe(listener) {
      void poll(listener).catch(error=>{ if(!life.signal.aborted) onFailure(error as Error); });
      return ()=>life.abort();
    },
    getMessage,
    async post(value,replyTo,wake) {
      const text=safeText(value);
      if(!text) return null;
      const response=await call('/v1/messages',{text,...(replyTo===undefined?{}:{replyTo}),...(wake?{}:{wake:false})});
      if(response.status===400 || response.status===401 || response.status===404) return null;
      if(!response.ok) throw new Error('Post outcome not confirmed');
      return (await response.json()).message as Message;
    },
    async ack(id) { const result=await call('/v1/receipts',{messageId:id}); void result.body?.cancel().catch(()=>{}); },
  };
}
