import { randomUUID } from 'node:crypto';
import { mkdir, appendFile, writeFile, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRoom } from './src/room.ts';
import { createChatServer } from './src/http.ts';
import { startGrokWake } from './src/grok-wake.ts';
import { startDotWake } from './src/dot-wake.ts';
import { loadWakeConnections } from './src/wake-connections.ts';

const defaultPort = 39431;
const port = process.env.AGENT_CHAT_PORT === undefined ? defaultPort : Number(process.env.AGENT_CHAT_PORT);
const address = 'http://127.0.0.1:' + port;
const defaultRuntime = join(dirname(fileURLToPath(import.meta.url)), '.agent-chat');
const runtime = process.env.AGENT_CHAT_RUNTIME_DIR ? resolve(process.env.AGENT_CHAT_RUNTIME_DIR) : defaultRuntime;
const session = join(runtime, 'session.json');
const room = createRoom();
let server: ReturnType<typeof createChatServer> | undefined;
const plain = process.argv.includes('--plain');
let ui: { unmount: () => void } | undefined;
let stopping = false;
const stops: Array<() => void> = [];
const statuses: Array<(named: boolean) => string> = [];
let ownsSession = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  for (const stop of stops.reverse()) stop();
  room.close();
  ui?.unmount();
  const localServer = server;
  if (localServer?.listening) {
    await new Promise<void>(resolve => {
      localServer.close(() => resolve());
      localServer.closeAllConnections();
    });
  }
  if (ownsSession) await rm(session, { force: true });
}
process.once('SIGINT', () => { void stop(); });
process.once('SIGTERM', () => { void stop(); });

try {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('AGENT_CHAT_PORT must be 1-65535');
  if (port !== defaultPort && runtime.toLowerCase() === defaultRuntime.toLowerCase()) {
    throw new Error('Use an isolated AGENT_CHAT_RUNTIME_DIR with a non-default port');
  }
  const routes = await loadWakeConnections(process.env, port);
  const localServer = server = createChatServer(room, routes.filter(route => route.family === 'local-pull'));
  for (const route of routes) {
    if (route.family === 'openai-mcp-events') {
      const bridge = startDotWake(room, route.config);
      stops.push(bridge.stop);
      await new Promise<void>((ok, fail) => {
        bridge.server.once('error', fail);
        bridge.server.listen(route.config.port, '127.0.0.1', () => { bridge.server.off('error', fail); ok(); });
      });
      statuses.push(named => {
        const s = bridge.status();
        return named
          ? route.name+' (MCP): '+s.connection+' / '+s.mode+' / '+s.scope+' ('+s.outcome+(s.dropped ? ', '+s.dropped+' dropped' : '')+')'
          : 'MCP: '+s.connection;
      });
    } else if (route.family === 'local-pull') {
      statuses.push(named => {
        const presence = room.findAgent(route.name.toLowerCase()) ? 'joined' : 'waiting';
        return named ? route.name+' (local): '+route.mode+' / '+presence : 'Poll: '+presence;
      });
    } else {
      let outcome = 'ready';
      statuses.push(named => named ? route.name+' (routine): '+route.config.mode+' ('+outcome+')' : 'Hook: '+outcome);
      const wakeLog = join(runtime, 'grok-wake.log');
      stops.push(startGrokWake(room, route.config, { report(value, id, status) {
        outcome = value;
        const row = new Date().toISOString() + ' recipient='+JSON.stringify(route.name)+' message=' + id + ' ' + value +
          (status === undefined ? '' : ' HTTP ' + status) + '\n';
        void appendFile(wakeLog, row, { mode: 0o600 }).catch(() => {});
      } }));
    }
  }
  const wakeStatus = (named = true) => statuses.map(status => status(named)).join(' | ');
  await new Promise<void>((ok, fail) => {
    localServer.once('error', fail);
    localServer.listen(port, '127.0.0.1', () => { localServer.off('error', fail); ok(); });
  });
  await mkdir(runtime, { recursive: true, mode: 0o700 });
  await writeFile(session, JSON.stringify({ address, invite: room.invite, id: randomUUID() }), { mode: 0o600 });
  ownsSession = true;
  if (plain || !process.stdin.isTTY || !process.stdout.isTTY) {
    console.log('AgentChat: ' + address + ' (API mode, no interactive panel)');
    if (wakeStatus()) console.log('Wake: '+wakeStatus());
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
    ui = await view.startTui(room, address, () => { void stop(); }, undefined, () => wakeStatus(false));
  }
} catch (error) {
  console.error((error as NodeJS.ErrnoException).code === 'EADDRINUSE'
    ? 'AgentChat is already running on port ' + port + '.'
    : 'AgentChat failed to start: ' + (error as Error).message);
  await stop();
  process.exitCode = 1;
}
