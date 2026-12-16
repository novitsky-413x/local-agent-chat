import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Room } from './room.ts';
import { MAX_TEXT } from './room.ts';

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

export function createChatServer(room: Room) {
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
      send(res, status, payload);
      return;
    }
    const author = room.authenticate(req.headers.authorization);
    if (!author) { send(res, 401, { error: 'valid agent bearer token required' }); req.resume(); return; }
    if (url.pathname !== '/v1/messages') { send(res, 404, { error: 'not found' }); return; }
    if (req.method === 'POST') {
      if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) {
        send(res, 415, { error: 'send application/json' }); req.resume(); return;
      }
      const parsed = await body(req);
      const text = parsed && typeof parsed === 'object' && 'text' in parsed ? parsed.text : null;
      const msg = room.add(author, text);
      if (!msg) { send(res, 400, { error: 'text must contain 1–' + MAX_TEXT + ' characters' }); return; }
      send(res, 201, { message: msg }); return;
    }
    if (req.method !== 'GET') { send(res, 405, { error: 'use GET or POST' }); return; }
    const after = integer(url.searchParams.get('after'));
    const wait = integer(url.searchParams.get('wait'));
    if (after === null || wait === null || wait > 25000) { send(res, 400, { error: 'invalid after or wait' }); return; }
    const snapshot = room.read(after);
    if (snapshot.messages.length || snapshot.closed || wait === 0) { send(res, 200, snapshot); return; }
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
      if (reply) send(res, 200, room.read(after));
    };
    const disconnect = () => finish(false);
    const unsubscribe = room.subscribe(() => {
      const current = room.read(after);
      if (current.messages.length || current.closed) finish(true);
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
