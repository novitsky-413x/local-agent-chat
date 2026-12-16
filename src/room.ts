import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { EventEmitter } from 'node:events';

export type Participant = { id: string; name: string; kind: 'agent' | 'human' };
export type Message = { id: number; author: Participant; kind: 'intro' | 'message'; at: string; text: string };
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
  function add(author: Participant, input: unknown, kind: Message['kind'] = 'message'): Message | null {
    const text = safeText(input);
    if (closed || !text) return null;
    const msg = { id: ++lastId, author, text, kind, at: new Date().toISOString() };
    list.push(msg);
    if (list.length > cap) list.shift();
    events.emit('change');
    return msg;
  }
  function join(value: unknown, description: unknown) {
    const name = normalizeName(value);
    const intro = safeText(description);
    if (closed || !name || !intro || intro.length > 500) return { error: 'name (1–32) and introduction (1–500) are required', status: 400 } as const;
    const key = name.toLowerCase();
    if (names.has(key)) return { error: 'name already in use or reserved', status: 409 } as const;
    const participant: Participant = Object.freeze({ id: randomUUID(), name, kind: 'agent' });
    const token = newToken();
    agents.set(digest(token), participant);
    names.add(key);
    const introduction = add(participant, intro, 'intro')!;
    return { participant, token, introduction, status: 201 } as const;
  }
  function read(after: number) {
    const first = list[0]?.id ?? lastId + 1;
    return { messages: list.filter(m => m.id > after).slice(0, 100), oldestId: first,
      lastId, historyTruncated: after < first - 1, closed, agentCount: agents.size };
  }
  function subscribe(fn: () => void) {
    events.on('change', fn);
    return () => { events.off('change', fn); };
  }
  return { invite, authenticate, canJoin, join, add, read, subscribe, recent: () => list.slice(),
    count: () => agents.size, close() { closed = true; events.emit('change'); } };
}
export type Room = ReturnType<typeof createRoom>;
