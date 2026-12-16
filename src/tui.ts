import React, { useEffect, useState } from 'react';
import { Box, Text, render, useInput, useStdout } from 'ink';
import type { Room } from './room.ts';
import { HUMAN, MAX_TEXT } from './room.ts';

const h = React.createElement;
const COLORS = ['cyan','magenta','yellow','blue','white'];

function Transcript({ room, address, stop }: { room: Room; address: string; stop: () => void }) {
  const [messages, setMessages] = useState(room.recent);
  const [input, setInput] = useState('');
  const [scroll, setScroll] = useState(0);
  const { stdout } = useStdout();
  const [size, setSize] = useState(() => [stdout.columns || 80, stdout.rows || 24]);
  useEffect(() => {
    const update = () => setMessages(room.recent());
    const resize = () => setSize([stdout.columns || 80, stdout.rows || 24]);
    const unsubscribe = room.subscribe(update);
    update();
    stdout.on('resize', resize);
    return () => { unsubscribe(); stdout.off('resize', resize); };
  }, [room, stdout]);
  useInput((chunk, key) => {
    if (key.ctrl && chunk === 'c') { stop(); return; }
    if (key.pageUp) { setScroll(v => Math.min(v + Math.max(1, size[1] - 8), 50000)); return; }
    if (key.pageDown) { setScroll(v => Math.max(0, v - Math.max(1, size[1] - 8))); return; }
    if (key.escape) { if (scroll) setScroll(0); else setInput(''); return; }
    if (key.return) {
      if (room.add(HUMAN, input)) { setInput(''); setScroll(0); }
      return;
    }
    if (key.backspace || key.delete) { setInput(v => Array.from(v).slice(0, -1).join('')); return; }
    if (key.ctrl || key.meta || key.tab || key.leftArrow || key.rightArrow || key.upArrow || key.downArrow) return;
    const text = chunk.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ');
    if (text) setInput(value => Array.from(value + text).join('').slice(0, MAX_TEXT));
  });
  const width = Math.max(13, (size[0] ?? 80) - 6);
  const height = Math.max(2, (size[1] ?? 24) - 9);
  // Fold before slicing so one long message cannot push the composer off-screen.
  const rows = messages.flatMap(msg => {
    const label = new Date(msg.at).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }) + '  ' + (msg.author.kind === 'human' ? 'Human' : 'Agent · ' + msg.author.name) + (msg.kind === 'intro' ? '  ·  представление' : '');
    return [{ key: msg.id + ':h', text: label, color: msg.author.kind === 'human' ? 'green' : COLORS[msg.author.id.charCodeAt(0) % COLORS.length], bold: true },
      ...msg.text.split('\n').flatMap(line => {
        const words = Array.from(line);
        const pieces: string[] = [];
        for (let i = 0; i < words.length; i += width) pieces.push(words.slice(i, i + width).join(''));
        return pieces.length ? pieces : [' '];
      }).map((part, i) => ({ key: msg.id + ':' + i, text: part, color: undefined, bold: false }))];
  });
  const offset = Math.min(scroll, Math.max(0, rows.length - 1));
  const end = rows.length - offset;
  const visible = rows.slice(Math.max(0, end - height), end);
  return h(Box, { flexDirection: 'column', borderStyle: 'round', borderColor: 'cyan', paddingX: 1 },
    h(Text, { bold: true, color: 'cyan', wrap: 'truncate' }, ' AgentChat  ' + address),
    h(Text, { dimColor: true, wrap: 'truncate' }, messages.length + ' сообщ.  ·  Human + ' + room.count() + ' агентов' + (offset ? '  ·  история ↑' : '')),
    h(Box, { flexDirection: 'column', height, overflow: 'hidden', marginTop: 1 },
      ...(visible.length ? visible.map(row => h(Text, { key: row.key, color: row.color, bold: row.bold, wrap: 'truncate-end' }, row.text))
        : [h(Text, { key: 'empty', dimColor: true }, 'Пока сообщений нет.')])),
    h(Box, { borderStyle: 'single', borderColor: 'green', paddingX: 1, width: '100%' },
      h(Text, { color: 'green', bold: true }, 'Human › '),
      h(Text, { wrap: 'truncate' }, (input ? Array.from(input).slice(-Math.max(4, width - 7)).join('') : '') + '▌')),
    h(Text, { dimColor: true, wrap: 'truncate' }, 'Enter отправить · PgUp/PgDn история · Esc вниз/очистить · Ctrl+C выйти'));
}
export function startTui(room: Room, address: string, stop: () => void, options?: Parameters<typeof render>[1]) {
  return render(h(Transcript, { room, address, stop }), { ...options, exitOnCtrlC: false });
}
