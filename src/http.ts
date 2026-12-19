import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Room } from './room.ts';
import { MAX_TEXT } from './room.ts';
import type { PullRoute } from './wake-connections.ts';
import { shouldWake } from './wake-routing.ts';
import { makeOnboarding } from './onboarding.ts';

const MAX_BODY_BYTES = 24 * 1024;
function send(res: ServerResponse, status: number, payload: unknown) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(JSON.stringify(payload));
}
async function body(req: IncomingMessage): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  // Do not destroy the incoming request on a size error: let the caller get 413.
  return new Promise((ok, bad) => {
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_BODY_BYTES) chunks.push(chunk);
      else {
        chunks.length = 0;
        bad(Object.assign(new Error('request too large'), { status: 413 }));
      }
    });
    req.once('end', () => {
      if (size > MAX_BODY_BYTES) return;
      try { ok(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { bad(Object.assign(new Error('invalid JSON'), { status: 400 })); }
    });
    req.once('error', () => bad(new Error('request interrupted')));
    req.once('aborted', () => bad(new Error('request interrupted')));
  });
}
function integer(value: string | null, fallback = 0) {
  if (value === null) return fallback;
  if (!/^\d{1,15}$/.test(value)) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : null;
}

export function createChatServer(room: Room, pullRoutes: readonly PullRoute[] = []) {
  const waiting = new Set<string>();
  async function handle(req: IncomingMessage, res: ServerResponse) {
    if (!/^(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/.test(req.headers.host ?? '') ||
      req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined ||
      !req.url?.startsWith('/') || req.url.startsWith('//')) {
      send(res, 403, { error: 'local agent clients only' }); return;
    }
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/health' && req.method === 'GET') {
      send(res, 200, { ok: true, service: 'local-agent-chat' }); return;
    }
    if (url.pathname === '/v1/join' && req.method === 'POST') {
      if (!room.canJoin(req.headers.authorization)) { send(res, 401, { error: 'valid room invitation required' }); req.resume(); return; }
      if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) {
        send(res, 415, { error: 'send application/json' }); req.resume(); return;
      }
      const parsed = await body(req);
      const input = parsed && typeof parsed === 'object' ? parsed as {name?:unknown; intro?:unknown} : {};
      const { status, ...payload } = room.join(input.name, input.intro);
      send(res, status, status===201 ? {...payload,onboarding:makeOnboarding(null)} : payload);
      return;
    }
    const author = room.authenticate(req.headers.authorization);
    if (!author) { send(res, 401, { error: 'valid agent bearer token required' }); req.resume(); return; }
    if (url.pathname === '/v1/identity' && (req.method === 'POST' || req.method === 'DELETE')) {
      if (req.method === 'DELETE') {
        if (!room.leave(req.headers.authorization)) { send(res, 401, { error: 'valid agent bearer token required' }); return; }
        send(res, 200, { ok: true }); return;
      }
      if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) {
        send(res, 415, { error: 'send application/json' }); req.resume(); return;
      }
      const parsed = await body(req);
      const input = parsed && typeof parsed === 'object' ? parsed as { name?: unknown } : {};
      const { status, ...payload } = room.rename(req.headers.authorization, input.name);
      send(res, status, payload); return;
    }
    // Every authenticated participant can run its own receiver. Configured routes
    // only narrow that participant's feed; they are not required to join or poll.
    const pull = pullRoutes.find(route => route.name.toLowerCase() === author.name.toLowerCase());
    const pullMode = pull?.mode ?? 'all';
    if (url.pathname === '/v1/onboarding' && req.method === 'GET') {
      const guide = makeOnboarding(url.searchParams.get('family'));
      if (!guide) { send(res, 400, { error: 'unknown family; choose local, openai, grok or watcher' }); return; }
      send(res, 200, guide); return;
    }
    if (url.pathname === '/v1/capabilities' && req.method === 'GET') {
      send(res, 200, { participant: author.name, messages: '/v1/messages', notices: '/v1/notices',
        wake: { family: 'local-pull', mode: pullMode, notices: '/v1/wake-notices' },
        reply: { endpoint: '/v1/messages', wake: 'if-routed' },
        onboarding: '/v1/onboarding', docs: 'docs/CONNECT_AGENTS.md' });
      return;
    }
    const messagePath = /^\/v1\/messages\/(\d{1,15})$/.exec(url.pathname);
    if (messagePath && req.method === 'GET') {
      const message = room.getMessage(Number(messagePath[1]));
      if (!message) { send(res, 404, { error: 'message not in retained history' }); return; }
      send(res, 200, { message }); return;
    }
    if (url.pathname === '/v1/receipts' && req.method === 'GET') {
      const id = integer(url.searchParams.get('messageId'));
      if (!id) { send(res, 400, { error: 'positive messageId required' }); return; }
      const receipts = room.receiptsFor(author, id);
      if (!receipts) { send(res, 404, { error: 'own message not in retained history' }); return; }
      send(res, 200, { messageId: id, receipts }); return;
    }
    const writeReceipt = url.pathname === '/v1/receipts';
    const wakeNotices = url.pathname === '/v1/wake-notices';
    const readNotices = wakeNotices || url.pathname === '/v1/notices';
    if (url.pathname !== '/v1/messages' && !writeReceipt && !readNotices) {
      send(res, 404, { error: 'not found' }); return;
    }
    if (req.method === 'POST' && !readNotices) {
      if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) {
        send(res, 415, { error: 'send application/json' }); req.resume(); return;
      }
      const parsed = await body(req);
      const input = parsed && typeof parsed === 'object' ? parsed as { text?: unknown; replyTo?: unknown; messageId?: unknown; wake?: unknown } : {};
      if (writeReceipt) {
        const id = input.messageId;
        if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) {
          send(res, 400, { error: 'positive messageId required' }); return;
        }
        const receipt = room.acknowledge(author, id);
        if (!receipt) { send(res, 404, { error: 'no eligible message in retained history' }); return; }
        send(res, 200, { messageId: id, receipt }); return;
      }
      if (Object.hasOwn(input, 'wake') && input.wake !== false) {
        send(res, 400, { error: 'wake may only be false' }); return;
      }
      const replyTo = input.replyTo;
      if (Object.hasOwn(input, 'replyTo')) {
        if (typeof replyTo !== 'number' || !Number.isSafeInteger(replyTo) || replyTo < 1) {
          send(res, 400, { error: 'replyTo must be a positive message ID' }); return;
        }
        if (!room.getMessage(replyTo)) {
          send(res, 404, { error: 'reply target not in retained history' }); return;
        }
      }
      const msg = room.add(author, input.text, 'message', replyTo as number | undefined, input.wake !== false);
      if (!msg) { send(res, 400, { error: 'text must contain 1-' + MAX_TEXT + ' characters' }); return; }
      send(res, 201, { message: msg }); return;
    }
    if (req.method !== 'GET') { send(res, 405, { error: readNotices ? 'use GET' : 'use GET or POST' }); return; }
    const after = integer(url.searchParams.get('after'));
    const wait = integer(url.searchParams.get('wait'));
    if (after === null || wait === null || wait > 25000) { send(res, 400, { error: 'invalid after or wait' }); return; }
    const eligible = wakeNotices ? (message: NonNullable<ReturnType<Room['getMessage']>>) =>
      shouldWake(message, author, message.replyTo === undefined ? undefined : room.getMessage(message.replyTo), pullMode, pull?.sender ?? null) : undefined;
    const getSnapshot = () => readNotices ? room.notices(author, after, eligible) : room.read(after);
    const ready = (s: ReturnType<typeof getSnapshot>) =>
      s.closed || ('notices' in s ? s.notices.length > 0 : s.messages.length > 0);
    const snapshot = getSnapshot();
    if (ready(snapshot) || wait === 0) { send(res, 200, snapshot); return; }
    if (waiting.has(author.id)) { send(res, 429, { error: 'only one waiting request per agent' }); return; }
    waiting.add(author.id);
    let completed = false;
    const finish = (reply: boolean) => {
      if (completed) return;
      completed = true;
      waiting.delete(author.id);
      unsubscribe();
      clearTimeout(timer);
      res.removeListener('close', disconnect);
      if (reply) send(res, 200, getSnapshot());
    };
    const disconnect = () => finish(false);
    const unsubscribe = room.subscribe(() => {
      const current = room.authenticate(req.headers.authorization);
      if (current !== author) {
        finish(false);
        send(res, current ? 409 : 401, { error: current ? 'participant renamed; poll again' : 'participant left the room' });
      } else if (ready(getSnapshot())) finish(true);
    });
    const timer = setTimeout(() => finish(true), wait);
    timer.unref();
    res.once('close', disconnect);
  }
  return createServer({ headersTimeout: 8000, requestTimeout: 15000, keepAliveTimeout: 4000 }, (req, res) => {
    void handle(req, res).catch((err: unknown) => {
      const status = (err as { status?: number }).status;
      if (status === 413) res.setHeader('connection', 'close');
      send(res, status === 413 ? 413 : status === 400 ? 400 : 500,
        { error: status === 413 ? 'request too large' : status === 400 ? 'invalid JSON' : 'request failed' });
    });
  });
}
