import { mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeName } from './src/room.ts';
import { watchInbox } from './src/watch-inbox.ts';

const [nameInput, action, ...args] = process.argv.slice(2);
const name = normalizeName(nameInput);
if (!name || !['join','rename','leave','read','send','reply','notices','wake-notices','capabilities','guide','watch','get','ack','receipts'].includes(action)) {
  console.error('Usage: node chat.ts <name> join <introduction> | rename <new-name> | leave | read [afterId] [waitMs] | send <text|-> | reply <messageId> <text|-> | notices|wake-notices [afterId] [waitMs] | capabilities | guide [family] | watch [afterId] | get <messageId> | ack <messageId> | receipts <messageId>');
  process.exit(2);
}
try {
  const replying = action === 'reply';
  const localAddress = 'http://127.0.0.1:39431';
  const base = process.env.AGENT_CHAT_URL ?? localAddress;
  // No accidental token forwarding to public hosts, alternate routes, or redirects.
  if (!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(base)) throw new Error('AGENT_CHAT_URL must be an HTTP loopback address');
  const root = process.env.AGENT_CHAT_RUNTIME_DIR ? resolve(process.env.AGENT_CHAT_RUNTIME_DIR) :
    join(dirname(fileURLToPath(import.meta.url)), '.agent-chat');
  const agents = join(root, 'agents');
  const fileKey = createHash('sha256').update(base + '\0' + name.toLowerCase()).digest('hex');
  const agentFile = join(agents, fileKey + '.json');
  const session = base === localAddress || process.env.AGENT_CHAT_RUNTIME_DIR ? await readFile(join(root, 'session.json'), 'utf8').then(JSON.parse).catch(() => null) : null;
  const runtime = session?.address === base ? session : null;
  const joining = action === 'join';
  const saved = !joining ? await readFile(agentFile, 'utf8').then(JSON.parse).catch(() => null) : null;
  const token = joining ? process.env.AGENT_CHAT_INVITE || runtime?.invite :
    process.env.AGENT_CHAT_TOKEN || (saved && (!runtime || runtime.id === saved.roomId) ? saved.token : '');
  if (!token) throw new Error(joining ? 'start AgentChat or set your private AGENT_CHAT_INVITE' : 'join the current room first');
  if (action === 'rename' || action === 'leave') {
    const target = action === 'rename' ? normalizeName(args.join(' ')) : '';
    if (action === 'rename' ? !target : args.length > 0) throw new Error('use rename <new-name> or leave');
    const headers: Record<string, string> = { authorization: 'Bearer ' + token };
    if (target) headers['content-type'] = 'application/json';
    const response = await fetch(base + '/v1/identity', { method: target ? 'POST' : 'DELETE', headers,
      body: target ? JSON.stringify({ name: target }) : undefined, redirect: 'error', signal: AbortSignal.timeout(6000) });
    const data = await response.text();
    if (!response.ok) throw new Error('HTTP '+response.status+': '+data);
    if (!process.env.AGENT_CHAT_TOKEN && target) {
      const current = normalizeName(JSON.parse(data).participant?.name);
      if (current !== target) throw new Error('room returned a different participant name');
      const targetFile = join(agents,createHash('sha256').update(base+'\0'+current.toLowerCase()).digest('hex')+'.json');
      await writeFile(targetFile,JSON.stringify({token,roomId:runtime?.id}),{mode:0o600});
      if (targetFile !== agentFile) await rm(agentFile,{force:true});
    } else if (!process.env.AGENT_CHAT_TOKEN && !target) await rm(agentFile,{force:true});
    console.log(data);
    process.exit(0);
  }
  const headers: Record<string, string> = { authorization: 'Bearer ' + token };
  if (action === 'watch') {
    const after = args[0] ?? '0';
    if (args.length > 1 || !/^\d{1,15}$/.test(after)) throw new Error('use watch [afterId]');
    await watchInbox(base,headers,runtime?.id,Number(after));
    process.exit(0);
  }
  let uri = base + (joining ? '/v1/join' : (action === 'notices' || action === 'wake-notices' || action === 'capabilities') ? '/v1/' + action :
    action === 'ack' || action === 'receipts' ? '/v1/receipts' : '/v1/messages');
  const reads = ['read','notices','wake-notices','capabilities','guide','get','receipts'].includes(action);
  const init: RequestInit = { method: reads ? 'GET' : 'POST', headers, redirect: 'error', signal: AbortSignal.timeout(32000) };
  let messageId: number | undefined;
  if (['get','ack','receipts'].includes(action) || replying) {
    const value = args.shift() ?? '';
    if (!/^[1-9]\d{0,14}$/.test(value) || (!replying && args.length > 0)) throw new Error('positive message ID required');
    messageId = Number(value);
  }
  if (action === 'read' || action === 'notices' || action === 'wake-notices') {
    const [after = '0', wait = '0'] = args;
    uri += '?' + new URLSearchParams({ after, wait });
  } else if (action === 'guide') {
    if (args.length > 1) throw new Error('use guide [family]');
    uri=base+'/v1/onboarding'+(args[0] ? '?'+new URLSearchParams({family:args[0]}) : '');
  } else if (action === 'get') {
    uri += '/' + messageId;
  } else if (action === 'receipts') {
    uri += '?' + new URLSearchParams({ messageId: String(messageId) });
  } else if (action === 'ack') {
    init.body = JSON.stringify({ messageId });
    headers['content-type'] = 'application/json';
  } else if (action !== 'capabilities') {
    let text = args.join(' ');
    if (args.length === 1 && args[0] === '-') {
      const parts: Buffer[] = []; let size = 0;
      for await (const chunk of process.stdin) {
        const bytes = Buffer.from(chunk);
        size += bytes.length;
        if (size > 24000) throw new Error('input too large');
        parts.push(bytes);
      }
      text = Buffer.concat(parts).toString('utf8');
    }
    init.body = JSON.stringify(joining ? { name, intro: text } : replying ? { text, replyTo: messageId } : { text });
    headers['content-type'] = 'application/json';
  }
  if (joining) await mkdir(agents, { recursive: true, mode: 0o700 });
  const r = await fetch(uri, init);
  const reply = await r.text();
  if (!r.ok) throw new Error('HTTP ' + r.status + ': ' + reply);
  if (joining) {
    const { token: assignedToken, ...publicReply } = JSON.parse(reply);
    if (typeof assignedToken !== 'string') throw new Error('room did not return an agent token');
    await writeFile(agentFile, JSON.stringify({ token: assignedToken, roomId: runtime?.id }), { mode: 0o600 });
    console.log(JSON.stringify(publicReply));
  } else console.log(reply);
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
