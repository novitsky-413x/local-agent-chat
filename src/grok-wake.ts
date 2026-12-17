import type { Message, Room } from './room.ts';
import { normalizeName } from './room.ts';
import { shouldWake } from './wake-routing.ts';
import { createWakeQueue } from './wake-queue.ts';

export function wakeConfig(env: NodeJS.ProcessEnv) {
  const { AGENT_CHAT_GROK_URL: url, AGENT_CHAT_GROK_KEY: key, AGENT_CHAT_GROK_RECIPIENT: recipientValue,
    AGENT_CHAT_GROK_SENDER: senderValue, AGENT_CHAT_GROK_MODE: modeValue } = env;
  if (url === undefined && key === undefined && recipientValue === undefined && senderValue === undefined && modeValue === undefined) return null;
  let endpoint: URL;
  try { endpoint = new URL(url ?? ''); }
  catch { throw new Error('Invalid Grok wake URL: copy the HTTPS URL from the routine'); }
  const recipient = normalizeName(recipientValue).toLowerCase();
  const sender = normalizeName(senderValue).toLowerCase();
  const cursorRoutine = endpoint.hostname === 'api2.cursor.sh'
    && /^\/automations\/webhook\/[^/]+\/?$/.test(endpoint.pathname);
  const grokHost = /(^|\.)(grok\.com|x\.ai)$/.test(endpoint.hostname);
  if (endpoint.protocol !== 'https:' || (!cursorRoutine && !grokHost)
    || endpoint.username || endpoint.password || endpoint.port || endpoint.hash) {
    throw new Error('Unsupported Grok wake URL: copy the official routine HTTPS URL');
  }
  if (!key || !/^[\x21-\x7e]{1,2048}$/.test(key)) {
    throw new Error('Invalid Grok wake key: copy the key without the Bearer prefix');
  }
  if (!recipient || recipient === 'human' || (senderValue !== undefined && !sender) || sender === recipient) {
    throw new Error('Invalid Grok wake participant settings');
  }
  const mode = modeValue ?? 'direct';
  if (mode !== 'direct' && mode !== 'human' && mode !== 'all') {
    throw new Error('Invalid Grok wake mode: expected direct, human, or all');
  }
  return { endpoint, key, recipient, sender, mode } as const;
}

type Config = NonNullable<ReturnType<typeof wakeConfig>>;
type Report = (outcome: 'accepted' | 'rejected' | 'uncertain' | 'dropped', id: number, status?: number) => void;

export function startGrokWake(room: Room, config: Config, options: {
  fetch?: typeof fetch; now?: () => number; rateMs?: number; report?: Report;
} = {}) {
  const send = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const report: Report = options.report ?? ((outcome, id, status) =>
    console.log('[AgentChat Grok wake] message=' + id + ' ' + outcome + (status === undefined ? '' : ' HTTP ' + status)));
  let cursor = room.read(0).lastId;
  let active: AbortController | undefined;
  let stopped = false;

  function eligible(message: Message) {
    const recipient = room.findAgent(config.recipient);
    if (!recipient) return false;
    const parent = message.replyTo === undefined ? undefined : room.getMessage(message.replyTo);
    return shouldWake(message, recipient, parent, config.mode, config.sender);
  }
  async function notify(id: number, controller: AbortController) {
    const timeout = setTimeout(() => controller.abort(), 8000);
    timeout.unref();
    try {
      const result = await send(config.endpoint, {
        method: 'POST', redirect: 'error', signal: controller.signal,
        headers: { authorization: 'Bearer ' + config.key, 'content-type': 'application/json' },
        body: JSON.stringify({ message_id: id }),
      });
      if (!stopped) report(result.status === 200 ? 'accepted' : 'rejected', id, result.status);
      void result.body?.cancel().catch(() => {});
    } catch {
      // The remote side may already have started a run. Never retry automatically.
      if (!stopped) report('uncertain', id);
    } finally { clearTimeout(timeout); active = undefined; }
  }

  const queue = createWakeQueue<Message>({now,rateMs:options.rateMs,ready:()=>!stopped,
    onDrop: message=>report('dropped',message.id), async send(message){
      if(!room.getMessage(message.id) || !eligible(message)){report('dropped',message.id);return;}
      active=new AbortController();
      await notify(message.id,active);
    }});
  const unsubscribe = room.subscribe(() => {
    const snapshot = room.read(cursor);
    if (snapshot.closed || stopped) return;
    cursor = snapshot.lastId;
    for (const message of snapshot.messages) {
      if (eligible(message)) queue.add(message);
    }
  });
  return () => { stopped = true; unsubscribe(); queue.stop(); active?.abort(); };
}
