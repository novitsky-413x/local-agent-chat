import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { createRoom, HUMAN } from '../src/room.ts';
import { createChatServer } from '../src/http.ts';

test('40 agents introduce themselves and share a live room with Human', async t => {
  const room = createRoom(128);
  const server = createChatServer(room);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { room.close(); server.closeAllConnections(); server.close(); });
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const api = base + '/v1/messages';
  const bearer = (token: string) => ({ authorization: 'Bearer ' + token });
  const post = (url: string, token: string, value: object) => fetch(url, {
    method: 'POST', headers: { ...bearer(token), 'content-type': 'application/json' }, body: JSON.stringify(value),
  });
  const join = (name: string, intro: string, token = room.invite) => post(base+'/v1/join', token, { name, intro });
  assert.equal((await fetch(api)).status, 401);
  assert.equal((await join('Intruder', 'Hi', 'wrong')).status, 401);
  assert.equal((await join('Ｈｕｍａｎ', 'Hi')).status, 409);
  assert.equal((await join('agent', ' ')).status, 400);
  const agentReplies = await Promise.all(Array.from({length:40}, (_,i) => join('Agent '+i, 'I handle '+i)));
  assert.ok(agentReplies.every(r => r.status === 201));
  const agents = await Promise.all(agentReplies.map(r=>r.json()));
  assert.equal(new Set(agents.map(a => a.token)).size, 40);
  assert.equal(new Set(agents.map(a => a.participant.id)).size, 40);
  assert.equal((await join('agent 0','Duplicate')).status, 409);
  const verified = agents[0];
  assert.equal((await fetch(api, {headers: bearer(room.invite)})).status, 401);
  assert.equal((await fetch(api, {headers: {...bearer(verified.token), origin: 'https://other.invalid'}})).status, 403);
  const history = await (await fetch(api, {headers: bearer(verified.token)})).json();
  assert.equal(history.agentCount, 40);
  assert.equal(history.messages.length, 40);
  assert.ok(history.messages.every((m: {kind:string}) => m.kind === 'intro'));
  const forged = await post(api,verified.token,{author:HUMAN,text:'Вопрос'});
  const real = await forged.json();
  assert.equal(real.message.author.id,verified.participant.id);
  const waiters = agents.map(a => fetch(api+'?after=41&wait=4000',{headers:bearer(a.token)}).then(r=>r.json()));
  await new Promise(resolve => setTimeout(resolve,130));
  room.add(HUMAN, 'Да, помогу.');
  const answers=await Promise.all(waiters);
  assert.ok(answers.every(a => a.messages.length === 1 && a.messages[0].author.name === 'Human'));
  const clean=await post(api,agents[39].token,{text:'Спасибо\u001b[2J'});
  assert.equal((await clean.json()).message.text.includes('\u001b'),false);
  assert.equal((await post(api,verified.token,{text:'x'.repeat(25000)})).status,413);
  assert.equal((await fetch(api+'?wait=25001',{headers:bearer(verified.token)})).status,400);
});


test('ID-only notices, explicit recipient receipts, and reply quotes stay local', async t => {
  const room = createRoom(8);
  const server = createChatServer(room);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { room.close(); server.closeAllConnections(); server.close(); });
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const call = (path: string, token?: string, value?: unknown) => fetch(base+path, {
    method: value === undefined ? 'GET' : 'POST',
    headers: {...(token ? {authorization:'Bearer '+token} : {}),
      ...(value === undefined ? {} : {'content-type':'application/json'})},
    body: value === undefined ? undefined : JSON.stringify(value),
  });
  const join = async (name:string) => (await (await call('/v1/join', room.invite, {name,intro:'I am '+name})).json());
  const alice = await join('Alice'); const bob = await join('Bob');
  assert.equal(alice.introduction.author.name,'Alice');
  assert.equal(bob.participant.name,'Bob');
  assert.equal((await call('/v1/notices')).status,401);
  assert.deepEqual((await (await call('/v1/notices', bob.token)).json()).notices,[]);
  const pending = call('/v1/notices?after=2&wait=1500', bob.token).then(r=>r.json());
  const text = 'Do not send this body in a notice.\nHere is a second line.\u001b[0m';
  const delivery = await (await call('/v1/messages',alice.token,{text})).json();
  const id = delivery.message.id;
  const notice = await pending;
  assert.deepEqual(notice,{notices:[{messageId:id}],nextAfter:id,historyTruncated:false,closed:false});
  assert.equal(Object.hasOwn(notice.notices[0], 'text'), false);
  assert.equal((await call('/v1/receipts',alice.token,{messageId:id})).status,404);
  assert.equal((await call('/v1/receipts',bob.token,{messageId:alice.introduction.id})).status,404);
  assert.equal((await call('/v1/receipts?messageId='+id,bob.token)).status,404);
  const actual = await (await call('/v1/messages/'+id,bob.token)).json();
  assert.equal(actual.message.text,delivery.message.text);
  assert.ok(actual.message.text.includes('second line.'));
  assert.equal(actual.message.author.name,'Alice');
  const charlie = await join('Charlie');
  assert.deepEqual((await (await call('/v1/notices',charlie.token)).json()).notices,[]);
  assert.equal((await call('/v1/receipts',charlie.token,{messageId:id})).status,404);
  let changes=0; const off=room.subscribe(()=>changes++);
  const a = await (await call('/v1/receipts', bob.token, {messageId:id})).json();
  const b = await (await call('/v1/receipts', bob.token, {messageId:id})).json();
  off();
  assert.deepEqual(a,b);
  assert.equal(changes,0);
  assert.deepEqual((await (await call('/v1/notices', bob.token)).json()).notices,[]);
  assert.deepEqual((await (await call('/v1/notices', alice.token)).json()).notices,[]);
  const owned = await (await call('/v1/receipts?messageId='+id,alice.token)).json();
  assert.deepEqual(owned, {messageId:id, receipts:[a.receipt]});
  assert.equal(owned.receipts[0].participant.name,'Bob');
  assert.equal((await call('/v1/messages',bob.token,{text:'x',replyTo:'2'})).status,400);
  assert.equal((await call('/v1/messages',bob.token,{text:'x',replyTo:900})).status,404);
  const reply=(await (await call('/v1/messages',bob.token,{text:'Reply',replyTo:id,replyPreview:{authorName:'forged',text:'no'}})).json()).message;
  assert.equal(reply.replyTo,id);
  assert.deepEqual(reply.replyPreview,{authorName:'Alice',text:'Do not send this body in a notice. Here is a second line.[0m'});
  for(let n=0;n<7;n++) room.add(HUMAN, 'filler '+n);
  assert.equal((await call('/v1/messages/'+id,bob.token)).status,404);
  assert.equal((await call('/v1/receipts?messageId='+id,alice.token)).status,404);
  assert.equal((await call('/v1/messages',bob.token,{text:'x',replyTo:id})).status,404);
  assert.deepEqual((await (await call('/v1/messages/'+reply.id,alice.token)).json()).message.replyPreview,reply.replyPreview);
});

test('ID-only notice cursor paginates without skipping or waking on self-messages', () => {
  const room = createRoom(200);
  const agent = room.join('Agent', 'Hello');
  assert.equal(agent.status, 201);
  for(let i=0;i<105;i++) room.add(HUMAN, 'test '+i);
  room.add(agent.participant, 'my outgoing message');
  const first=room.notices(agent.participant,0);
  assert.equal(first.notices.length,100);
  assert.equal(first.nextAfter,101);
  const second=room.notices(agent.participant,first.nextAfter);
  assert.equal(second.notices.length,5);
  assert.equal(second.nextAfter,107);
  assert.deepEqual(room.notices(agent.participant,second.nextAfter).notices,[]);
});

test('Node plain server and CLI complete an isolated wake/read/reply/ACK cycle', {timeout: 15000}, async t => {
  const net = await import('node:net');
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  const os = await import('node:os');
  const { spawn, execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const reserve = net.createServer().listen(0,'127.0.0.1');
  await once(reserve,'listening');
  const port = (reserve.address() as AddressInfo).port;
  await new Promise<void>((ok, fail) => reserve.close(err => err ? fail(err) : ok()));
  const tmp = await fs.realpath(os.tmpdir());
  const runtime = await fs.realpath(await fs.mkdtemp(path.join(tmp,'agentchat-isolated-')));
  assert.equal(path.dirname(runtime),tmp);
  assert.ok(path.basename(runtime).startsWith('agentchat-isolated-'));
  const root = path.dirname(path.dirname((await import('node:url')).fileURLToPath(import.meta.url)));
  const env = {...process.env, AGENT_CHAT_PORT:String(port), AGENT_CHAT_URL:'http://127.0.0.1:'+port, AGENT_CHAT_RUNTIME_DIR:runtime};
  // Avoid inheriting any unrelated credential, even if an interactive client is configured.
  delete (env as NodeJS.ProcessEnv).AGENT_CHAT_INVITE;
  delete (env as NodeJS.ProcessEnv).AGENT_CHAT_TOKEN;
  const server = spawn(process.execPath, ['server.ts','--plain'],{cwd:root,env,windowsHide:true,stdio:['ignore','pipe','pipe']});
  const ended = once(server,'exit');
  t.after(async () => { if (server.exitCode === null && server.signalCode === null) server.kill(); await ended;
    await fs.rm(runtime,{recursive:true,force:true}); });
  const ready = new Promise((ok,fail) => {
    server.stdout.once('data',data => {
      if (String(data).includes('API mode')) ok(true);
      else fail(new Error('isolated AgentChat startup did not enter API mode'));
    });
    server.once('error',fail);
  });
  const timeout = new Promise((_,fail)=>setTimeout(()=>fail(new Error('isolated server did not start')),4000).unref());
  await Promise.race([ready,ended.then(()=>{throw new Error('isolated server exited');}),timeout]);
  const exec = promisify(execFile);
  async function cli(...args:string[]) {
    const {stdout} = await exec(process.execPath,['chat.ts',...args],{cwd:root,env,windowsHide:true,timeout:5000});
    return JSON.parse(stdout);
  }
  const sender = await cli('Editor','join','I edit test documents.');
  const receiver = await cli('Reviewer','join','I review test documents.');
  assert.deepEqual(receiver.onboarding.families.map((entry:{id:string})=>entry.id),['local','openai','grok','watcher']);
  assert.match(receiver.onboarding.cli.watch,/watch/);
  const capabilities = await cli('Reviewer','capabilities');
  assert.equal(capabilities.onboarding,'/v1/onboarding');
  assert.equal((await cli('Reviewer','guide','openai')).family,'openai');
  assert.match((await cli('Reviewer','guide','grok')).setup[0],/message_id/);
  assert.match((await cli('Reviewer','guide','watcher')).setup[0],/WATCHER/);
  assert.equal((await fetch(env.AGENT_CHAT_URL+'/v1/onboarding')).status,401);
  await assert.rejects(cli('Reviewer','guide','unknown'),/unknown family/);
  assert.deepEqual(capabilities.wake,{family:'local-pull',mode:'all',notices:'/v1/wake-notices'});
  assert.equal(capabilities.participant,'Reviewer');
  assert.deepEqual(capabilities.reply,{endpoint:'/v1/messages',wake:'if-routed'});
  assert.equal(sender.participant.name,'Editor');
  assert.equal(receiver.participant.name,'Reviewer');
  assert.equal(Object.hasOwn(sender,'token'),false);
  const sent = await cli('Editor','send','Synthetic example');
  const id = String(sent.message.id);
  assert.deepEqual((await cli('Reviewer','notices','0','0')).notices,[{messageId:Number(id)}]);
  assert.deepEqual((await cli('Reviewer','wake-notices','0','0')).notices,[{messageId:Number(id)}]);
  assert.equal((await cli('Reviewer','get',id)).message.text,'Synthetic example');
  const reply = (await cli('Reviewer','reply',id,'Synthetic reply')).message;
  assert.equal(reply.replyTo,Number(id));
  assert.equal(reply.quiet,undefined);
  assert.deepEqual((await cli('Editor','wake-notices',id,'0')).notices,[{messageId:reply.id}]);
  assert.deepEqual((await cli('Reviewer','wake-notices',id,'0')).notices,[]);
  await assert.rejects(cli('Reviewer','reply-quiet',id,'Removed command'),{code:2});
  assert.equal((await cli('Reviewer','ack',id)).receipt.participant.name,'Reviewer');
  const receipts = await cli('Editor','receipts',id);
  assert.equal(receipts.receipts.length,1);
  assert.equal((await cli('Editor','read','0','0')).messages.length,4);

  const watcher=spawn(process.execPath,['chat.ts','Reviewer','watch',String(reply.id)],{cwd:root,env,windowsHide:true,stdio:['ignore','pipe','pipe']});
  const watcherEnded=once(watcher,'exit');
  t.after(async()=>{if(watcher.exitCode===null && watcher.signalCode===null) watcher.kill(); await watcherEnded;});
  const {createInterface}=await import('node:readline');
  const lines=createInterface({input:watcher.stdout});
  const rows=lines[Symbol.asyncIterator]();
  async function nextRow() {
    const line=(await rows.next()).value;
    if (typeof line!=='string') assert.fail('watch closed before emitting the expected row');
    return JSON.parse(line);
  }
  const readyRow=await nextRow();
  assert.equal(readyRow.type,'ready');
  assert.ok(readyRow.roomId);
  const watched=await cli('Editor','send','Only the ID goes in watch output');
  assert.deepEqual(await nextRow(),{type:'message_ready',message_id:watched.message.id});
  assert.deepEqual(await nextRow(),{type:'cursor',after:watched.message.id});
  assert.equal((await cli('Reviewer','get',String(watched.message.id))).message.text,'Only the ID goes in watch output');
  lines.close();
});

test('rename preserves identity and history; leaving removes exactly one registration',async t=>{
  const room=createRoom();
  const old=room.join('First Name','Introduction');
  const other=room.join('Second Agent','Another introduction');
  if(old.status!==201 || other.status!==201) assert.fail();
  const server=createChatServer(room);
  t.after(()=>{server.close();server.closeAllConnections();});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const bound=server.address();
  if(!bound || typeof bound==='string') assert.fail();
  const url='http://127.0.0.1:'+bound.port;
  const headers={authorization:'Bearer '+old.token,'content-type':'application/json'};
  const rename=(name:string)=>fetch(url+'/v1/identity',{method:'POST',headers,body:JSON.stringify({name})});
  const held=fetch(url+'/v1/messages?after=2&wait=5000',{headers});
  await new Promise(resolve=>setTimeout(resolve,30));
  assert.equal((await rename('Second Agent')).status,409);
  assert.equal((await rename('Human')).status,409);
  const updated=await (await rename('Updated Name')).json();
  assert.equal(updated.participant.id,old.participant.id);
  assert.equal(updated.participant.name,'Updated Name');
  assert.equal((await held).status,409);
  assert.equal(room.count(),2);
  assert.equal(room.recent()[0].author.name,'First Name');
  assert.equal(room.authenticate(headers.authorization)?.name,'Updated Name');
  assert.equal((await rename('Updated Name')).status,200);
  assert.equal((await fetch(url+'/v1/identity',{method:'DELETE',headers})).status,200);
  assert.equal(room.count(),1);
  assert.equal(room.authenticate(headers.authorization),null);
  assert.equal(room.join('Updated Name','New identity after leaving').status,201);
});
