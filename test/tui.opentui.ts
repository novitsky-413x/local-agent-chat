import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestRenderer } from '@opentui/core/testing';
import type { ScrollBoxRenderable } from '@opentui/core';
import { createRoom, HUMAN } from '../src/room.ts';
import { mountTui } from '../src/tui.ts';

async function setup(room = createRoom(), wakeStatus?: () => string, width = 82) {
  const ui = await createTestRenderer({ width, height: 23, useMouse: true });
  let stopped = 0;
  const panel = mountTui(ui.renderer, room, 'http://127.0.0.1:39431', () => { stopped++; }, wakeStatus);
  const control = (id: string) => {
    const target = ui.renderer.root.findDescendantById(id);
    assert.ok(target, id);
    return target;
  };
  const click = async (id: string) => {
    const target = control(id);
    await ui.mockMouse.click(target.x + 1, target.y);
    await ui.renderOnce();
  };
  return { ...ui, room, panel, control, click, stopped: () => stopped };
}

test('narrow header shows current room registrations and keeps wake status separate', async () => {
  const s = await setup(createRoom(1), () => 'MCP: waiting | Hook: ready', 38);
  const row = () => s.captureCharFrame().split('\n').find(line => line.includes('Agents:')) ?? '';
  try {
    await s.renderOnce();
    assert.equal(row(), '');
    assert.match(s.captureCharFrame(), /MCP: waiting \| Hook: ready/);
    const first = s.room.join('Atlas', 'I am Atlas');
    const second = s.room.join('Pine', 'I am Pine');
    assert.equal(first.status, 201);
    assert.equal(second.status, 201);
    if (first.status !== 201 || second.status !== 201) throw new Error('test join failed');
    await s.renderOnce();
    assert.match(row(), /Agents: Atlas, Pine/); // Atlas introduction was already evicted.
    assert.equal(s.room.rename('Bearer ' + first.token, 'Cedar').status, 200);
    await s.renderOnce();
    assert.match(row(), /Agents: Cedar, Pine/);
    assert.ok(s.room.leave('Bearer ' + second.token));
    await s.renderOnce();
    assert.match(row(), /Agents: Cedar/);
    assert.doesNotMatch(row(), /Pine/); // Pine introduction still exists in the transcript.
    assert.ok(s.room.leave('Bearer ' + first.token));
    await s.renderOnce();
    assert.equal(row(), '');
  } finally { s.panel.unmount(); }
});

test('mouse: self-introductions, reply and cancel, quote, direct send', async () => {
  const s = await setup();
  try {
    const first = s.room.join('Atlas', 'Here to take notes');
    const second = s.room.join('Сова', 'Я проверяю результаты');
    assert.equal(first.status, 201);
    assert.equal(second.status, 201);
    await s.renderOnce();
    assert.match(s.captureCharFrame(), /Atlas/);
    assert.match(s.captureCharFrame(), /Сова/);
    assert.match(s.captureCharFrame(), /Here to take notes/);
    await s.click('message-1-reply');
    assert.match(s.captureCharFrame(), /Replying to #1 Atlas/);
    await s.mockInput.typeText('Keep this draft');
    await s.click('cancel');
    assert.doesNotMatch(s.captureCharFrame(), /Replying to/);
    assert.match(s.captureCharFrame(), /Keep this draft/);
    await s.click('message-2-reply');
    await s.click('send');
    assert.equal(s.room.recent().at(-1)?.author.name, 'Human');
    assert.equal(s.room.recent().at(-1)?.replyTo, 2);
    assert.equal(s.room.recent().at(-1)?.text, 'Keep this draft');
    assert.match(s.captureCharFrame(), /#2 Сова/);
    assert.match(s.captureCharFrame(), /Я проверяю результаты/);
  } finally { s.panel.unmount(); }
});

test('mouse wheel anchors older history; Latest resumes following new content', async () => {
  const room = createRoom(33);
  for (let i = 1; i <= 33; i++) room.add(HUMAN, 'History ' + String(i).padStart(2, '0'));
  const s = await setup(room);
  try {
    await s.renderOnce();
    const scroll = s.control('transcript') as ScrollBoxRenderable;
    const bottom = scroll.scrollTop;
    assert.ok(bottom > 0);
    assert.match(s.captureCharFrame(), /History 33/);
    for (let i = 0; i < 5; i++) await s.mockMouse.scroll(scroll.x + 5, scroll.y + 3, 'up');
    await s.renderOnce();
    assert.ok(scroll.scrollTop < bottom);
    assert.match(s.captureCharFrame(), /Reading history/);
    const anchorBefore = s.captureCharFrame().split('\n').filter(row => /History \d+/.test(row));
    assert.ok(anchorBefore.length > 2);
    room.add(HUMAN, 'Newest message outside the viewport');
    await s.renderOnce();
    for (const row of anchorBefore.slice(1, -1)) assert.ok(s.captureCharFrame().includes(row.trim()));
    assert.doesNotMatch(s.captureCharFrame(), /Newest message outside the viewport/);
    await s.click('latest');
    assert.match(s.captureCharFrame(), /Newest message outside the viewport/);
    room.add(HUMAN, 'Live after jump');
    await s.renderOnce();
    assert.match(s.captureCharFrame(), /Live after jump/);
  } finally { s.panel.unmount(); }
});

test('keyboard: select a reply, preserve draft on Escape, and submit with Enter', async () => {
  const s = await setup();
  try {
    s.room.join('Pine', 'Question');
    s.room.join('Cedar', 'Another introduction');
    await s.renderOnce();
    s.mockInput.pressKey('r', { ctrl: true });
    await s.renderOnce();
    assert.match(s.captureCharFrame(), /Replying to #2 Cedar/);
    s.mockInput.pressArrow('up', { meta: true });
    await s.renderOnce();
    assert.match(s.captureCharFrame(), /Replying to #1 Pine/);
    await s.mockInput.typeText('Yes');
    s.mockInput.pressEscape();
    await new Promise<void>(resolve => setTimeout(resolve, 70)); // A lone Escape is emitted after the terminal sequence disambiguation timeout.
    await s.renderOnce();
    assert.doesNotMatch(s.captureCharFrame(), /Replying to/);
    assert.match(s.captureCharFrame(), /Yes/);
    s.mockInput.pressEnter();
    await s.renderOnce();
    assert.equal(s.room.recent().at(-1)?.text, 'Yes');
    assert.equal(s.room.recent().at(-1)?.replyTo, undefined);
    s.mockInput.pressCtrlC();
    assert.equal(s.stopped(), 1);
  } finally { s.panel.unmount(); }
});
