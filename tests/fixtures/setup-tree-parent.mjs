// Harmless C4 fixture only. The harness owns the directory and unique token.
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const token = process.argv[2];
if (!/^[a-f0-9-]{36}$/.test(token || '')) throw Error('Fixture token required');
const child = spawn(process.execPath, [fileURLToPath(new URL('./setup-tree-descendant.mjs', import.meta.url)), token], { shell: false, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe', 'ipc'], env: process.env });
let cleaning = false, ready = false;
const cleanupFile = path.join(process.cwd(), 'fixture-cleanup-request');
const cleanup = () => { cleaning = true; child.kill(); };
const watcher = fs.watch(process.cwd(), () => {
  try { if (fs.readFileSync(cleanupFile, 'utf8') === token) cleanup(); } catch {}
});
const readiness = setTimeout(cleanup, 8000);
const safety = setTimeout(cleanup, 40000); // Never mistaken for a qualified stop (<20s).
child.stderr.on('data', chunk => process.stderr.write(chunk));
child.on('message', message => {
  if (ready || message?.type !== 'ready' || message.pid !== child.pid || message.token !== token) return;
  ready = true; clearTimeout(readiness);
  process.stdout.write(JSON.stringify({ type: 'descendant-ready', pid: child.pid, token }) + '\n');
});
child.once('error', () => { cleaning = true; });
child.once('close', () => { clearTimeout(readiness); clearTimeout(safety); watcher.close(); process.exitCode = cleaning ? 3 : 0; });
