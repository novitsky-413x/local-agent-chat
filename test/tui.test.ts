import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { createRoom } from '../src/room.ts';
import { startTui } from '../src/tui.ts';

test('Ink shows agent conversation and submits keyboard input as human', async () => {
  const room = createRoom();
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 100, rows: 24 });
  const stdin = Object.assign(new PassThrough(), { isTTY: true, isRaw: false, ref() { return this; }, unref() { return this; },
    setRawMode(on: boolean) { this.isRaw = on; return this; } });
  let screen = '';
  stdout.on('data', chunk => { screen += String(chunk); });
  let stopped = 0;
  const ui = startTui(room, 'http://127.0.0.1:39431', () => { stopped++; }, {
    stdout: stdout as never, stdin: stdin as never, patchConsole: false,
  });
  const wait = async (check: () => boolean) => {
    for (let i=0; i<80; i++) { if (check()) return; await delay(25); }
    assert.ok(check(), 'expected transition did not occur');
  };
  try {
    room.join('dot', 'Question to the operator');
    room.join('Peer', 'Waiting for help');
    await wait(() => screen.includes('Question to the operator') && screen.includes('Waiting for help'));
    stdin.write('Yes I can help');
    await wait(() => screen.includes('Yes I can help'));
    stdin.write('\r');
    await wait(() => room.recent().at(-1)?.author.name === 'Human');
    assert.equal(room.recent().at(-1)?.text, 'Yes I can help');
    stdin.write('\x03');
    await wait(() => stopped === 1);
  } finally { ui.unmount(); stdin.end(); stdout.end(); }
});
