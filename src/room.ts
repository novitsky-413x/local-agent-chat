import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { EventEmitter } from 'node:events';

export type Participant = { id: string; name: string; kind: 'agent' | 'human' };
export type Message = { id: number; author: Participant; kind: 'intro' | 'message'; at: string; text: string;
  quiet?: true; replyTo?: number; replyPreview?: { authorName: string; text: string } };
type Receipt = { participant: Participant; at: string };
export const HUMAN: Participant = Object.freeze({ id: 'human', name: 'Human', kind: 'human' });
export const MAX_TEXT = 4000;

export function safeText(value: unknown): string {
  if (typeof value !== 'string' || value.length > MAX_TEXT) return '';
  // Agent text is inert, including in the terminal.
  return value.replace(/\r\n?/g, '\n').replace(/\t/g, '  ')
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '').trim();
}
export function normalizeName(value: unknown): string {
  if (typeof value !== 'string' || value.length > 128) return '';
  const name = value.normalize('NFKC').trim().replace(/ +/g, ' ');
  return /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,31}$/u.test(name) ? name : '';
}
const digest = (token: string) => createHash('sha256').update(token).digest('hex');
const newToken = () => randomBytes(32).toString('base64url');
function bearer(value: string | undefined) {
  return /^Bearer ([A-Za-z0-9_-]{43})$/.exec(value ?? '')?.[1] ?? '';
}

export function createRoom(cap = 1000) {
  const invite = newToken();
  const inviteHash = Buffer.from(digest(invite), 'hex');
  const agents = new Map<string, Participant>();
  const names = new Set(['human']);
  // One bounded long-poll per credential; no fixed participant count.
  const events = new EventEmitter().setMaxListeners(0);
  const list: Message[] = [];
  const messages = new Map<number, Message>();
  const receipts = new Map<number, Map<string, Receipt>>();
  const joinedAt = new Map<string, number>();
  let lastId = 0;
  let closed = false;
  function authenticate(value: string | undefined): Participant | null {
    const raw = bearer(value);
    return raw ? agents.get(digest(raw)) ?? null : null;
  }
  function canJoin(value: string | undefined) {
    const raw = bearer(value);
    return !!raw && timingSafeEqual(Buffer.from(digest(raw), 'hex'), inviteHash);
  }
  function add(author: Participant, input: unknown, kind: Message['kind'] = 'message', replyTo?: number, wake = true): Message | null {
    const text = safeText(input);
    if (closed || !text) return null;
    const parent = replyTo === undefined ? undefined : messages.get(replyTo);
    if (replyTo !== undefined && (!parent || kind !== 'message')) return null;
    const msg: Message = { id: ++lastId, author, text, kind, at: new Date().toISOString() };
    if (!wake) msg.quiet = true;
    if (parent) {
      const excerpt = Array.from(parent.text.replace(/\s+/gu, ' '));
      msg.replyTo = parent.id;
      msg.replyPreview = {
        authorName: parent.author.name,
        text: excerpt.length > 120 ? excerpt.slice(0, 119).join('') + '\u2026' : excerpt.join(''),
      };
    }
    list.push(msg);
    messages.set(msg.id, msg);
    if (list.length > cap) {
      const expired = list.shift()!;
      messages.delete(expired.id);
      receipts.delete(expired.id);
    }
    events.emit('change');
    return msg;
  }
  function join(value: unknown, description: unknown) {
    const name = normalizeName(value);
    const intro = safeText(description);
    if (closed || !name || !intro || intro.length > 500) return { error: 'name (1-32) and introduction (1-500) are required', status: 400 } as const;
    const key = name.toLowerCase();
    if (names.has(key)) return { error: 'name already in use or reserved', status: 409 } as const;
    const participant: Participant = Object.freeze({ id: randomUUID(), name, kind: 'agent' });
    const token = newToken();
    agents.set(digest(token), participant);
    names.add(key);
    const introduction = add(participant, intro, 'intro')!;
    joinedAt.set(participant.id, introduction.id);
    return { participant, token, introduction, status: 201 } as const;
  }
  function rename(authorization: string | undefined, target: unknown) {
    const raw = bearer(authorization);
    const key = raw && digest(raw);
    const participant = key ? agents.get(key) : undefined;
    if (closed || !participant) return { error: 'valid agent bearer token required', status: 401 } as const;
    const name=normalizeName(target);
    if (!name) return { error: 'name (1-32) is required', status: 400 } as const;
    const old=participant.name.toLowerCase(), next=name.toLowerCase();
    if (name===participant.name) return { participant, status: 200 } as const;
    if (next!==old && names.has(next)) return { error: 'name already in use or reserved', status: 409 } as const;
    const updated: Participant=Object.freeze({...participant,name});
    names.delete(old);
    names.add(next);
    agents.set(key,updated);
    // Previous messages keep the name they were written under.
    events.emit('change');
    return { participant:updated, status:200 } as const;
  }
  function leave(authorization: string | undefined) {
    const raw=bearer(authorization);
    const key=raw && digest(raw);
    const participant=key ? agents.get(key) : undefined;
    if (closed || !participant) return false;
    agents.delete(key);
    names.delete(participant.name.toLowerCase());
    joinedAt.delete(participant.id);
    events.emit('change');
    return true;
  }
  function read(after: number) {
    const first = list[0]?.id ?? lastId + 1;
    return { messages: list.filter(m => m.id > after).slice(0, 100), oldestId: first,
      lastId, historyTruncated: after < first - 1, closed, agentCount: agents.size };
  }
  function isRecipient(participant: Participant, message: Message) {
    return message.kind === 'message' && message.author.id !== participant.id
      && message.id > (joinedAt.get(participant.id) ?? Infinity);
  }
  function notices(participant: Participant, after: number, eligible: (message: Message) => boolean = () => true) {
    const first = list[0]?.id ?? lastId + 1;
    const start = Math.max(after, joinedAt.get(participant.id) ?? after);
    const matches = list.filter(message => message.id > start && isRecipient(participant, message)
      && eligible(message) && !receipts.get(message.id)?.has(participant.id)).slice(0, 101);
    const notices = matches.slice(0, 100).map(message => ({ messageId: message.id }));
    const nextAfter = matches.length > 100 ? notices[99]!.messageId : Math.max(start, lastId);
    return { notices, nextAfter, historyTruncated: start < first - 1, closed };
  }
  function acknowledge(participant: Participant, id: number) {
    const message = messages.get(id);
    if (closed || !message || !isRecipient(participant, message)) return null;
    const existing = receipts.get(id)?.get(participant.id);
    if (existing) return existing;
    const receipt: Receipt = { participant, at: new Date().toISOString() };
    let byRecipient = receipts.get(id);
    if (!byRecipient) receipts.set(id, byRecipient = new Map());
    byRecipient.set(participant.id, receipt);
    // ACK is terminal: no chat entry, no change event, no reciprocal wake-up.
    return receipt;
  }
  function receiptsFor(participant: Participant, id: number) {
    const message = messages.get(id);
    if (message?.kind !== 'message' || message.author.id !== participant.id) return null;
    return Array.from(receipts.get(id)?.values() ?? []);
  }
  function subscribe(fn: () => void) {
    events.on('change', fn);
    return () => { events.off('change', fn); };
  }
  return { invite, authenticate, canJoin, join, rename, leave, add, read, subscribe, notices, acknowledge, receiptsFor,
    findAgent: (name: string) => {
      for (const participant of agents.values()) {
        if (participant.name.toLowerCase() === name) return participant;
      }
    },
    getMessage: (id: number) => messages.get(id), recent: () => list.slice(),
    count: () => agents.size, registeredAgents: () => Array.from(agents.values()), close() { closed = true; events.emit('change'); } };
}
export type Room = ReturnType<typeof createRoom>;
