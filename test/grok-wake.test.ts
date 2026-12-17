import assert from 'node:assert/strict';
import test from 'node:test';
import { createRoom, HUMAN } from '../src/room.ts';
import { startGrokWake, wakeConfig } from '../src/grok-wake.ts';

const env = { AGENT_CHAT_GROK_URL: 'https://hooks.grok.com/routine/probe',
  AGENT_CHAT_GROK_KEY: 'synthetic-key', AGENT_CHAT_GROK_RECIPIENT: 'Co-crafter', AGENT_CHAT_GROK_SENDER: 'Dot' };
const settle = () => new Promise(resolve => setImmediate(resolve));

test('Grok wake is opt-in and rejects insecure or mismatched destinations', () => {
  assert.equal(wakeConfig({}), null);
  for (const url of ['http://hooks.grok.com/probe','https://grok.com.example.org/probe',
    'https://api2.cursor.sh/wrong-path','https://other.cursor.sh/automations/webhook/probe','https://grok.com@other.example/probe','https://hooks.grok.com:8443/probe']) {
    assert.throws(() => wakeConfig({ ...env, AGENT_CHAT_GROK_URL: url }), /Unsupported Grok wake URL/);
  }
  assert.throws(() => wakeConfig({ ...env, AGENT_CHAT_GROK_KEY: '' }), /Invalid Grok wake key/);
  assert.equal(wakeConfig({ ...env, AGENT_CHAT_GROK_URL: 'https://api2.cursor.sh/automations/webhook/probe' })?.endpoint.hostname, 'api2.cursor.sh');
});

test('Forwards only the ID of a new authorized direct reply; no ACK loop or backfill', async () => {
  const room = createRoom();
  const target = room.join('Co-crafter', 'hello');
  const dot = room.join('Dot', 'hello');
  const other = room.join('Other', 'hello');
  if (target.status !== 201 || dot.status !== 201 || other.status !== 201) assert.fail();
  room.add(HUMAN, 'old reply', 'message', target.introduction.id);
  const calls: RequestInit[] = [];
  const reports: unknown[][] = [];
  let time = 0;
  const stop = startGrokWake(room, wakeConfig(env)!, {
    now: () => time, rateMs: 0, report: (...args) => { reports.push(args); },
    fetch: async (_url, init) => { calls.push(init!); return new Response(null, { status: 200 }); },
  });
  room.add(HUMAN, 'broadcast');
  room.add(other.participant, 'not authorized', 'message', target.introduction.id);
  room.add(dot.participant, 'other recipient', 'message', other.introduction.id);
  room.add(target.participant, 'not itself', 'message', target.introduction.id);
  assert.equal(calls.length, 0);
  const first = room.add(HUMAN, 'private sample', 'message', target.introduction.id)!;
  room.acknowledge(target.participant, first.id);
  const queued = room.add(dot.participant, 'queued while first is in flight', 'message', target.introduction.id)!;
  await settle();
  assert.equal(calls.length, 2);
  assert.equal(calls[0].body, JSON.stringify({ message_id: first.id }));
  assert.equal(calls[0].redirect, 'error');
  assert.equal(calls[1].body, JSON.stringify({ message_id: queued.id }));
  assert.deepEqual(reports, [['accepted', first.id, 200], ['accepted', queued.id, 200]]);
  time = 16000;
  const second = room.add(dot.participant, 'allowed', 'message', target.introduction.id)!;
  await settle();
  assert.equal(calls[2].body, JSON.stringify({ message_id: second.id }));
  stop();
  time = 32000;
  room.add(HUMAN, 'after stop', 'message', target.introduction.id);
  assert.equal(calls.length, 3);
});

test('An ambiguous network failure is reported once, never replayed', async () => {
  const room = createRoom();
  const target = room.join('Co-crafter', 'hello');
  if (target.status !== 201) assert.fail();
  let attempts = 0;
  const reports: unknown[][] = [];
  const stop = startGrokWake(room, wakeConfig(env)!, {
    report: (...args) => { reports.push(args); },
    fetch: async () => { attempts++; throw new Error('Do not print this sensitive detail'); },
  });
  const reply = room.add(HUMAN, 'wake', 'message', target.introduction.id)!;
  await settle();
  assert.equal(attempts, 1);
  assert.deepEqual(reports, [['uncertain', reply.id]]);
  stop();
});

test('opt-in modes wake only for their intended broadcasts and do not rebroadcast replies', async () => {
  for (const [mode, human, agent] of [['direct', false, false], ['human', true, false], ['all', true, true]] as const) {
    const room = createRoom();
    let time = 0;
    const ids: number[] = [];
    const stop = startGrokWake(room, wakeConfig({ ...env, AGENT_CHAT_GROK_MODE: mode })!, {
      now: () => time, report() {},
      fetch: async (_url, init) => {
        ids.push(JSON.parse(String(init?.body)).message_id);
        return new Response(null, { status: 200 });
      },
    });
    room.add(HUMAN, 'before Co-crafter joins');
    const target = room.join('Co-crafter', 'hello');
    const other = room.join('Other', 'hello');
    if (target.status !== 201 || other.status !== 201) assert.fail();
    const broadcast = room.add(HUMAN, 'general from Human')!;
    await settle(); time += 16000;
    const peer = room.add(other.participant, 'general from agent')!;
    await settle(); time += 16000;
    room.add(target.participant, 'own broadcast');
    room.add(target.participant, 'automated reply', 'message', broadcast.id);
    room.add(other.participant, 'reply to Human', 'message', broadcast.id);
    room.add(other.participant, 'unapproved handoff', 'message', target.introduction.id);
    room.acknowledge(target.participant, broadcast.id);
    const direct = room.add(HUMAN, 'direct to Co-crafter', 'message', target.introduction.id)!;
    await settle();
    assert.deepEqual(ids, [...(human ? [broadcast.id] : []), ...(agent ? [peer.id] : []), direct.id]);
    stop();
  }
  assert.throws(() => wakeConfig({ ...env, AGENT_CHAT_GROK_MODE: 'unknown' }), /Invalid Grok wake mode/);
});
