import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';

const args = process.argv.slice(2);
const testView = args[0] === '--test-tui';
const root = import.meta.dirname;
const serve = resolve(root, 'server.ts');
const interactive = !args.includes('--plain') && Boolean(process.stdin.isTTY && process.stdout.isTTY);
const needsBun = testView || interactive;
const bun = ['bun.exe', 'bun']
  .map(name => resolve(root, 'node_modules', 'bun', 'bin', name))
  .find(path => existsSync(path));

if (needsBun && !bun) {
  console.error('AgentChat: install project dependencies with npm install to run OpenTUI. Use npm start -- --plain for Node-only API mode.');
  process.exitCode = 1;
} else {
  const script = testView ? resolve(root, 'test', 'tui.opentui.ts') : serve;
  const child = spawn(needsBun ? bun! : process.execPath, testView ? ['test', script] : [script, ...args], { stdio: 'inherit' });
  const forward = (signal: NodeJS.Signals) => { if (!child.killed) child.kill(signal); };
  process.once('SIGINT', forward);
  process.once('SIGTERM', forward);
  child.once('error', error => { console.error('AgentChat launcher: ' + error.message); process.exitCode = 1; });
  child.once('exit', (code, signal) => {
    process.off('SIGINT', forward);
    process.off('SIGTERM', forward);
    process.exitCode = code ?? (signal === 'SIGINT' ? 130 : 1);
  });
}
