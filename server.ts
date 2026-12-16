import { randomUUID } from 'node:crypto';
import { mkdir, writeFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRoom } from './src/room.ts';
import { createChatServer } from './src/http.ts';

const address = 'http://127.0.0.1:39431';
const runtime = join(dirname(fileURLToPath(import.meta.url)), '.agent-chat');
const session = join(runtime, 'session.json');
const room = createRoom();
const server = createChatServer(room);
const plain = process.argv.includes('--plain');
let ui: { unmount: () => void } | undefined;
let stopping = false;
let ownsSession = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  room.close();
  ui?.unmount();
  if (server.listening) {
    await new Promise<void>(resolve => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }
  if (ownsSession) await rm(session, { force: true });
}
process.once('SIGINT', () => { void stop(); });
process.once('SIGTERM', () => { void stop(); });

try {
  await new Promise<void>((ok, fail) => {
    server.once('error', fail);
    server.listen(39431, '127.0.0.1', () => { server.off('error', fail); ok(); });
  });
  await mkdir(runtime, { recursive: true, mode: 0o700 });
  await writeFile(session, JSON.stringify({ address, invite: room.invite, id: randomUUID() }), { mode: 0o600 });
  ownsSession = true;
  if (plain || !process.stdin.isTTY || !process.stdout.isTTY) {
    console.log('AgentChat: ' + address + ' (API mode, no interactive panel)');
    let printed = 0;
    room.subscribe(() => {
      const latest = room.recent().at(-1);
      if (latest && latest.id > printed) {
        printed = latest.id;
        console.log(latest.id + ' [' + latest.author.name + '] ' + JSON.stringify(latest.text));
      }
    });
  } else {
    const view = await import('./src/tui.ts').catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'ERR_MODULE_NOT_FOUND') throw err;
      return import('./src/terminal-fallback.ts');
    });
    ui = view.startTui(room, address, () => { void stop(); });
  }
} catch (error) {
  console.error((error as NodeJS.ErrnoException).code === 'EADDRINUSE'
    ? 'AgentChat is already running on port 39431.'
    : 'AgentChat failed to start: ' + (error as Error).message);
  await stop();
  process.exitCode = 1;
}
