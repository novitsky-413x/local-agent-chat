import { emitKeypressEvents } from 'node:readline';
import type { Room } from './room.ts';
import { HUMAN, MAX_TEXT } from './room.ts';

export function startTui(room: Room, address: string, stop: () => void, _options?: unknown, _wakeStatus?: () => string) {
  const input = process.stdin; const output = process.stdout;
  const colors = { agent: '\x1b[36m', human: '\x1b[32m' };
  const reset = '\x1b[0m';
  let draft = '', scroll = 0, closed = false;
  const draw = () => {
    if (closed) return;
    const cols = Math.max(12, (output.columns || 80) - 2);
    const lines = Math.max(1, (output.rows || 24) - 7);
    function fold(text: string) {
      const points = Array.from(text);
      if (!points.length) return [''];
      const chunks = [];
      while (points.length) chunks.push(points.splice(0, cols - 2).join(''));
      return chunks;
    }
    const items = room.recent();
    const rows = items.flatMap(m => [
      colors[m.author.kind] + fold(new Date(m.at).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }) + '  ' + (m.author.kind === 'human' ? 'Human' : 'Agent · ' + m.author.name) + (m.kind === 'intro' ? ' · представление' : ''))[0] + reset,
      ...m.text.split('\n').flatMap(fold),
    ]);
    const offset = Math.min(scroll, Math.max(0, rows.length - 1));
    const end = rows.length - offset;
    const agents = room.registeredAgents();
    const shown = agents.slice(0, 3).map(agent => agent.name);
    const extra = agents.length - shown.length;
    const roster = shown.length ? shown.join(', ') + (extra ? ' +' + extra : '') : 'No agents joined';
    const frame = [
      '\x1b[1;36m' + fold('AgentChat  ' + address)[0] + reset,
      '\x1b[2m' + fold('Agents: ' + roster + ' агентов · ' + items.length + (offset ? ' · история ↑' : ''))[0] + reset,
      '─'.repeat(cols),
      ...(rows.length ? rows.slice(Math.max(0, end - lines), end) : ['Пока сообщений нет.']),
    ];
    while (frame.length < lines + 3) frame.push('');
    frame.push('─'.repeat(cols), colors.human + 'Human › ' + reset + Array.from(draft).slice(-Math.max(1, cols - 8)).join('') + '▌',
      '\x1b[2m' + fold('Enter отправить · PgUp/PgDn история · Esc вниз · Ctrl+C выйти')[0] + reset);
    output.write('\x1b[H\x1b[2J' + frame.join('\n'));
  };
  const keypress = (chunk: string | undefined, key: {name?: string;ctrl?: boolean;meta?: boolean} = {}) => {
    if (key.ctrl && key.name === 'c') { stop(); return; }
    if (key.name === 'pageup') scroll = Math.min(50000, scroll + 8);
    else if (key.name === 'pagedown') scroll = Math.max(0, scroll - 8);
    else if (key.name === 'escape') { if (scroll) scroll = 0; else draft = ''; }
    else if (key.name === 'return' || key.name === 'enter') {
      if (room.add(HUMAN, draft)) { draft = ''; scroll = 0; }
    } else if (key.name === 'backspace' || key.name === 'delete') draft = Array.from(draft).slice(0, -1).join('');
    else if (chunk && !key.ctrl && !key.meta && !/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/.test(chunk)) {
      draft = (draft + chunk).slice(0, MAX_TEXT);
    }
    draw();
  };
  output.write('\x1b[?1049h\x1b[?25l');
  emitKeypressEvents(input);
  const oldRaw = input.isRaw;
  input.setRawMode(true);
  input.resume();
  input.on('keypress', keypress);
  output.on('resize', draw);
  const unsubscribe = room.subscribe(draw);
  draw();
  return { unmount() {
    if (closed) return;
    closed = true;
    unsubscribe();
    output.off('resize', draw);
    input.off('keypress', keypress);
    input.setRawMode(oldRaw);
    input.pause();
    output.write('\x1b[?25h\x1b[?1049l');
  } };
}
