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
