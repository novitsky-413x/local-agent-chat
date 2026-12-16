import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeName } from './src/room.ts';

const [nameInput, action, ...args] = process.argv.slice(2);
const name = normalizeName(nameInput);
if (!name || !['join','read','send'].includes(action)) {
  console.error('Usage: node chat.ts <name> join <introduction> | read [afterId] [waitMs] | send <text|->');
  process.exit(2);
}
try {
  const localAddress = 'http://127.0.0.1:39431';
  const base = process.env.AGENT_CHAT_URL ?? localAddress;
  // No accidental token forwarding to public hosts, alternate routes, or redirects.
  if (!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(base)) throw new Error('AGENT_CHAT_URL must be an HTTP loopback address');
  const root = join(dirname(fileURLToPath(import.meta.url)), '.agent-chat');
  const agents = join(root, 'agents');
  const fileKey = createHash('sha256').update(base + '\0' + name.toLowerCase()).digest('hex');
  const agentFile = join(agents, fileKey + '.json');
  const runtime = base === localAddress ? await readFile(join(root, 'session.json'), 'utf8').then(JSON.parse).catch(() => null) : null;
  const joining = action === 'join';
  const saved = !joining ? await readFile(agentFile, 'utf8').then(JSON.parse).catch(() => null) : null;
  const token = joining ? process.env.AGENT_CHAT_INVITE || runtime?.invite :
    process.env.AGENT_CHAT_TOKEN || (saved && (!runtime || runtime.id === saved.roomId) ? saved.token : '');
  if (!token) throw new Error(joining ? 'start AgentChat or set your private AGENT_CHAT_INVITE' : 'join the current room first');
  let uri = base + (joining ? '/v1/join' : '/v1/messages');
  const headers: Record<string, string> = { authorization: 'Bearer ' + token };
  const init: RequestInit = { method: action === 'read' ? 'GET' : 'POST', headers, redirect: 'error', signal: AbortSignal.timeout(32000) };
  if (action === 'read') {
    const [after = '0', wait = '0'] = args;
    uri += '?' + new URLSearchParams({ after, wait });
  } else {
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
    init.body = JSON.stringify(joining ? { name, intro: text } : { text });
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
