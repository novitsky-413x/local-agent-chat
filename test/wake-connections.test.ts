import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { parseWakeConnections } from '../src/wake-connections.ts';
import { createChatServer } from '../src/http.ts';
import { createRoom,HUMAN } from '../src/room.ts';

test('aliases are independent of provider; multiple agents can choose the same family',()=>{
  const routes=parseWakeConnections([
    {family:'openai-mcp-events',name:'Amber',port:39490},
    {family:'openai-mcp-events',name:'Indigo',port:39491},
    {family:'grok-bot-routine',name:'Cedar',urlEnv:'GROK_TEST_URL',keyEnv:'GROK_TEST_KEY'},
    {family:'local-pull',name:'Orchid',mode:'human'},
  ],{GROK_TEST_URL:'https://grok.com/example',GROK_TEST_KEY:'mock'},39431);
  assert.deepEqual(routes.map(r=>[r.family,r.name]),[
    ['openai-mcp-events','Amber'],['openai-mcp-events','Indigo'],['grok-bot-routine','Cedar'],['local-pull','Orchid'],
  ]);
  assert.throws(()=>parseWakeConnections([
    {family:'local-pull',name:'Cedar'},{family:'openai-mcp-events',name:'cedar',port:39490},
  ],{},39431),/unique/);
  assert.throws(()=>parseWakeConnections([{family:'openai-mcp-events',name:'Cedar',port:39431}],{},39431),/distinct/);
  assert.throws(()=>parseWakeConnections([{family:'grok-bot-routine',name:'Cedar',url:'https://grok.com/example',key:'not allowed'}],{},39431),/Unexpected/);
});

test('an explicit local pull policy restricts only its own feed',async t=>{
  const room=createRoom();
  const orchid=room.join('Orchid','Local worker'), amber=room.join('Amber','Peer');
  if(orchid.status!==201 || amber.status!==201) assert.fail();
  const server=createChatServer(room,[{family:'local-pull',name:'Orchid',mode:'human',sender:''}]);
  t.after(()=>{server.close();server.closeAllConnections();});
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  const bound=server.address(); if(!bound || typeof bound==='string') assert.fail();
  const base='http://127.0.0.1:'+bound.port;
  const call=(path:string,token?:string)=>fetch(base+path,{headers:token?{authorization:'Bearer '+token}:{}});
  assert.equal((await call('/v1/capabilities')).status,401);
  const own=await (await call('/v1/capabilities',orchid.token)).json();
  assert.equal(own.participant,'Orchid');
  assert.deepEqual(own.wake,{family:'local-pull',mode:'human',notices:'/v1/wake-notices'});
  const independent=await (await call('/v1/capabilities',amber.token)).json();
  assert.deepEqual(independent.wake,{family:'local-pull',mode:'all',notices:'/v1/wake-notices'});
  room.add(amber.participant,'ordinary agent broadcast');
  const msg=room.add(HUMAN,'ordinary Human message')!;
  room.add(amber.participant,'quiet response','message',msg.id,false);
  const direct=room.add(HUMAN,'addressed to Orchid','message',orchid.introduction.id)!;
  const n=await (await call('/v1/wake-notices',orchid.token)).json();
  assert.deepEqual(n.notices,[{messageId:msg.id},{messageId:direct.id}]);
});

test('agents can join an unconfigured room and independently long-poll eligible wake IDs', async t => {
  const room=createRoom();
  const prior=room.add(HUMAN,'Before either agent joined')!;
  const sender=room.join('Writer','A dynamic name'), reader=room.join('Researcher','A second dynamic name');
  if(sender.status!==201 || reader.status!==201) assert.fail();
  const server=createChatServer(room);
  t.after(()=>{room.close();server.close();server.closeAllConnections();});
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  const bound=server.address(); if(!bound || typeof bound==='string') assert.fail();
  const base='http://127.0.0.1:'+bound.port;
  const poll=(token?:string, after=0, wait=0)=>fetch(base+'/v1/wake-notices?after='+after+'&wait='+wait,{
    headers:token?{authorization:'Bearer '+token}:{},
  });
  assert.equal((await poll()).status,401);
  assert.deepEqual((await (await poll(reader.token,prior.id)).json()).notices,[]);
  const started=once(server,'request');
  const pending=poll(reader.token,reader.introduction.id,3000).then(r=>r.json());
  await started;
  const broadcast=room.add(sender.participant,'Common message')!;
  assert.deepEqual((await pending).notices,[{messageId:broadcast.id}]);
  const human=room.add(HUMAN,'Human broadcast')!;
  const toHuman=room.add(sender.participant,'A reply to Human','message',human.id)!;
  const direct=room.add(sender.participant,'Only for researcher','message',reader.introduction.id)!;
  room.add(sender.participant,'Suppressed internal message','message',undefined,false);
  assert.deepEqual((await (await poll(reader.token,broadcast.id)).json()).notices,
    [{messageId:human.id},{messageId:toHuman.id},{messageId:direct.id}]);
  assert.deepEqual((await (await poll(sender.token,broadcast.id)).json()).notices,[{messageId:human.id}]);
});
