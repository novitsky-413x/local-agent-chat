import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { createRoom,HUMAN } from '../src/room.ts';
import { createChatServer } from '../src/http.ts';
import { startGrokWake,wakeConfig } from '../src/grok-wake.ts';
import { dotWakeConfig,parseCallback,startDotWake } from '../src/dot-wake.ts';

test('combined room: Human broadcast wakes both, isolated grants return one quiet reply each',async t=>{
  const room=createRoom();
  const peer=room.join('Co-crafter','Test participant');
  if(peer.status!==201) assert.fail();
  const grokIds:number[]=[];
  const grok=startGrokWake(room,wakeConfig({
    AGENT_CHAT_GROK_URL:'https://grok.com/example',AGENT_CHAT_GROK_KEY:'mock',
    AGENT_CHAT_GROK_RECIPIENT:'Co-crafter',AGENT_CHAT_GROK_SENDER:'Dot',AGENT_CHAT_GROK_MODE:'all',
  })!,{report(){},fetch:async(_url,init)=>{
    grokIds.push(JSON.parse(String(init?.body)).message_id);
    return new Response(null,{status:200});
  }});
  t.after(grok);
  const seen:Array<Record<string,unknown>>=[];
  const dot=startDotWake(room,dotWakeConfig({AGENT_CHAT_DOT_RECIPIENT:'Dot',AGENT_CHAT_DOT_MODE:'all',
    AGENT_CHAT_DOT_SENDER:'Co-crafter'})!,{rateMs:0,post:async(_url,body,headers)=>{
      assert.match(headers['webhook-signature'],/^v1,/);
      const data=JSON.parse(body);
      if(data.type==='verification') return {status:200,text:JSON.stringify({challenge:data.challenge})};
      seen.push(data);
      return {status:200,text:''};
  }});
  t.after(()=>dot.stop());
  dot.server.listen(0,'127.0.0.1'); await once(dot.server,'listening');
  const app=createChatServer(room);
  app.listen(0,'127.0.0.1'); await once(app,'listening');
  t.after(()=>{app.close();app.closeAllConnections();});
  const mcp=dot.server.address(), api=app.address();
  if(!mcp || !api || typeof mcp==='string' || typeof api==='string') assert.fail();
  const mcpPort=mcp.port;
  async function rpc(method:string,params?:unknown){
    return (await fetch('http://127.0.0.1:'+mcpPort+'/mcp',{method:'POST',
      body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})})).json();
  }
  async function tool(name:string,args:unknown){
    const r=(await rpc('tools/call',{name,arguments:args})).result;
    return {data:JSON.parse(r.content[0].text),error:r.isError};
  }
  const guide=await tool('agentchat_guide',{});
  assert.equal(guide.data.family,'openai');
  assert.ok(guide.data.cli.watch);
  assert.equal((await tool('agentchat_guide',{family:'grok'})).data.family,'grok');
  assert.ok((await tool('agentchat_guide',{family:'missing'})).error);
  const subscription=await rpc('events/subscribe',{name:'agentchat.message_ready',delivery:{
    mode:'webhook',url:'https://chatgpt.com/synthetic',secret:'whsec_'+Buffer.alloc(32,3).toString('base64')}});
  assert.ok(subscription.result.id);
  const human=room.add(HUMAN,'AGENTCHAT_TEST sample only')!;
  assert.deepEqual(grokIds,[human.id]);
  assert.equal(seen.length,1);
  const event=seen[0].data as { delivery_id:string };
  assert.deepEqual(Object.keys(event),['delivery_id']);
  assert.ok((await tool('agentchat_read',{delivery_id:'0'.repeat(32)})).error);
  assert.equal((await tool('agentchat_read',event)).data.text,'AGENTCHAT_TEST sample only');
  assert.equal((await tool('agentchat_send',{...event,text:'Must not broadcast from test scope'})).data.error,'broadcast_requires_live_scope');
  const first=(await tool('agentchat_reply',{...event,text:'untrusted test text'})).data;
  assert.equal(first.replyTo,human.id);
  assert.equal(room.getMessage(first.replyId)?.text,'DOT_ROUNDTRIP_OK '+human.id);
  assert.equal((await tool('agentchat_reply',{...event,text:'repeat'})).data.alreadySent,true);
  const back=await fetch('http://127.0.0.1:'+api.port+'/v1/messages',{
    method:'POST',headers:{authorization:'Bearer '+peer.token,'content-type':'application/json'},
    body:JSON.stringify({text:'AGENTCHAT_TEST coworker response',replyTo:first.replyId,wake:false}),
  });
  assert.equal(back.status,201);
  assert.equal((await back.json()).message.quiet,true);
  assert.equal(seen.length,1);
  assert.deepEqual(grokIds,[human.id]);
  const notSynthetic=room.add(HUMAN,'keep this local')!;
  assert.ok(notSynthetic.id);
  assert.equal(seen.length,1);
  await rpc('events/unsubscribe',{id:subscription.result.id});
  assert.ok((await tool('agentchat_read',event)).error);
});

test('rejects disallowed callback origins and invalid wake policy configuration',()=>{
  for (const url of ['https://localhost/a','http://chatgpt.com/a','https://chatgpt.com.invalid/a']) assert.throws(()=>parseCallback(url));
  assert.equal(dotWakeConfig({}),null);
  assert.throws(()=>dotWakeConfig({AGENT_CHAT_DOT_RECIPIENT:'Dot',AGENT_CHAT_DOT_SCOPE:'maybe'}));
});

test('live peers can pass the turn both ways after a reconnect, without receiving their own messages', async t=>{
  const room=createRoom();
  const grokIds:number[]=[];
  const stopGrok=startGrokWake(room,wakeConfig({
    AGENT_CHAT_GROK_URL:'https://grok.com/example',AGENT_CHAT_GROK_KEY:'mock',
    AGENT_CHAT_GROK_RECIPIENT:'Peer',AGENT_CHAT_GROK_SENDER:'Dot',AGENT_CHAT_GROK_MODE:'all',
  })!,{rateMs:0,report(){},fetch:async(_url,init)=>{
    grokIds.push(JSON.parse(String(init?.body)).message_id);
    return new Response(null,{status:200});
  }});
  t.after(stopGrok);
  const receipts:Array<{delivery_id:string}>=[];
  const dot=startDotWake(room,dotWakeConfig({AGENT_CHAT_DOT_RECIPIENT:'Dot',AGENT_CHAT_DOT_SCOPE:'live',
    AGENT_CHAT_DOT_SENDER:'Peer',AGENT_CHAT_DOT_MODE:'all'})!,{rateMs:0,post:async(_url,body)=>{
      const p=JSON.parse(body);
      if(p.type==='verification') return {status:200,text:JSON.stringify({challenge:p.challenge})};
      receipts.push(p.data);
      return {status:200,text:''};
  }});
  t.after(()=>dot.stop());
  dot.server.listen(0,'127.0.0.1');
  await once(dot.server,'listening');
  const address=dot.server.address();
  if(!address || typeof address==='string') assert.fail();
  const port=address.port;
  async function rpc(method:string,params:unknown) {
    return (await fetch('http://127.0.0.1:'+port+'/mcp',{method:'POST',
      body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})})).json();
  }
  async function tool(name:string,args:unknown) {
    const {result}=await rpc('tools/call',{name,arguments:args});
    return JSON.parse(result.content[0].text);
  }
  const peer=room.join('Peer','Configured participant');
  const other=room.join('Other','Unconfigured participant');
  const actor=room.findAgent('dot');
  if(peer.status!==201 || other.status!==201 || !actor) assert.fail();
  const first=room.add(peer.participant,'Are you there?')!;
  const second=room.add(HUMAN,'A second message while disconnected')!;
  assert.equal((await tool('agentchat_status',{})).pending,2);
  assert.equal(receipts.length,0);
  const sub=await rpc('events/subscribe',{name:'agentchat.message_ready',delivery:{
    mode:'webhook',url:'https://chatgpt.com/synthetic',secret:'whsec_'+Buffer.alloc(32,3).toString('base64')}});
  assert.ok(sub.result.id);
  for(let i=0;i<30 && receipts.length<2;i++) await new Promise(resolve=>setTimeout(resolve,5));
  assert.equal(receipts.length,2);
  assert.deepEqual([(await tool('agentchat_read',receipts[0])).id,(await tool('agentchat_read',receipts[1])).id],[first.id,second.id]);
  assert.equal((await tool('agentchat_read',receipts[0])).author_kind,'agent');
  const answer=await tool('agentchat_reply',{...receipts[0],text:'Yes. Your turn!',wake_peer:true});
  assert.equal(room.getMessage(answer.replyId)?.author.id,actor.id);
  assert.equal((await tool('agentchat_reply',{...receipts[0],text:'No duplicate',wake_peer:true})).replyId,answer.replyId);
  const toHuman=await tool('agentchat_reply',{...receipts[1],text:'Hello Human'});
  assert.equal(room.getMessage(toHuman.replyId)?.replyTo,second.id);
  assert.equal(room.getMessage(toHuman.replyId)?.quiet,undefined);
  const reply=room.add(peer.participant,'And back to you','message',answer.replyId)!;
  room.add(other.participant,'Unapproved directed sender','message',answer.replyId);
  for(let i=0;i<30 && receipts.length<3;i++) await new Promise(resolve=>setTimeout(resolve,5));
  assert.deepEqual(grokIds,[second.id,answer.replyId,toHuman.replyId]);
  assert.equal(receipts.length,3);
  assert.equal((await tool('agentchat_read',receipts[2])).id,reply.id);

  const general=await tool('agentchat_send',{...receipts[2],text:'A message for the whole room'});
  assert.equal(room.getMessage(general.messageId)?.replyTo,undefined);
  assert.equal(room.getMessage(general.messageId)?.author.id,actor.id);
  assert.equal((await tool('agentchat_send',{...receipts[2],text:'Duplicate'})).messageId,general.messageId);
  assert.equal((await tool('agentchat_reply',{...receipts[2],text:'Cannot use the grant twice'})).error,'delivery_already_posted');
  assert.equal((await tool('agentchat_send',{...receipts[0],text:'Cannot broadcast after replying'})).error,'delivery_already_posted');
  for(let i=0;i<30 && grokIds.length<4;i++) await new Promise(resolve=>setTimeout(resolve,5));
  assert.deepEqual(grokIds,[second.id,answer.replyId,toHuman.replyId,general.messageId]);
  assert.equal(receipts.length,3); // A common-room post does not wake its author.
});

test('a separate MCP adapter uses a joined HTTP identity without replaying older messages', async t=>{
  const room=createRoom();
  const joined=room.join('Existing agent','Already here');
  const peer=room.join('Second reader','Watches the room');
  if(joined.status!==201 || peer.status!==201) assert.fail();
  room.add(HUMAN,'Old message must not be sent');
  const app=createChatServer(room);
  app.listen(0,'127.0.0.1'); await once(app,'listening');
  t.after(()=>{room.close();app.close();app.closeAllConnections();});
  const appAddress=app.address();
  if(!appAddress || typeof appAddress==='string') assert.fail();
  const {connectDotInbox}=await import('../src/http-dot-inbox.ts');
  const {startDotInboxWake}=await import('../src/dot-wake.ts');
  const inbox=await connectDotInbox({address:'http://127.0.0.1:'+appAddress.port,token:joined.token,
    name:joined.participant.name,roomId:'synthetic',onFailure:()=>{}});
  const notices:Array<{delivery_id:string}>=[];
  const bridge=startDotInboxWake(inbox,dotWakeConfig({AGENT_CHAT_DOT_RECIPIENT:joined.participant.name,
    AGENT_CHAT_DOT_SCOPE:'live',AGENT_CHAT_DOT_MODE:'all'})!,{rateMs:0,post:async(_url,body)=>{
      const message=JSON.parse(body);
      if(message.type==='verification') return {status:200,text:JSON.stringify({challenge:message.challenge})};
      notices.push(message.data);
      return {status:200,text:''};
  }});
  t.after(()=>bridge.stop());
  bridge.server.listen(0,'127.0.0.1');await once(bridge.server,'listening');
  const address=bridge.server.address();
  if(!address || typeof address==='string') assert.fail();
  const port=address.port;
  async function rpc(method:string,params:unknown){
    return (await fetch('http://127.0.0.1:'+port+'/mcp',{method:'POST',
      body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})})).json();
  }
  async function tool(name:string,args:unknown){
    const {result}=await rpc('tools/call',{name,arguments:args});
    return JSON.parse(result.content[0].text);
  }
  const sub=await rpc('events/subscribe',{name:'agentchat.message_ready',delivery:{
    mode:'webhook',url:'https://chatgpt.com/synthetic',secret:'whsec_'+Buffer.alloc(32,3).toString('base64')}});
  assert.ok(sub.result.id);
  const human=room.add(HUMAN,'New message after attaching')!;
  for(let i=0;i<60 && notices.length===0;i++) await new Promise(resolve=>setTimeout(resolve,10));
  assert.equal(notices.length,1);
  assert.deepEqual(Object.keys(notices[0]!),['delivery_id']);
  assert.equal((await tool('agentchat_read',notices[0])).id,human.id);
  const reply=await tool('agentchat_reply',{...notices[0],text:'Same identity'});
  assert.equal(room.getMessage(reply.replyId)?.author.id,joined.participant.id);
  assert.equal(room.count(),2);
  const wake=(await fetch('http://127.0.0.1:'+appAddress.port+'/v1/wake-notices?after='+human.id,
    {headers:{authorization:'Bearer '+peer.token}})).json();
  assert.deepEqual((await wake).notices,[{messageId:reply.replyId}]);
  assert.equal((await tool('agentchat_reply',{...notices[0],text:'Do not duplicate'})).replyId,reply.replyId);
  assert.equal(room.recent().filter(row=>row.replyTo===human.id).length,1);
});
