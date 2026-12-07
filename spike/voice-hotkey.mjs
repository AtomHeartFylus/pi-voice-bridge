import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isControlAction, isControlStatus } from './voice-control-contract.mjs';

// Any hotkey/launcher tool may start this client indirectly through a fixed no-console GUI launcher.
// No window activation, key injection, prompts, or automatic retries.
export async function main(args, deps = {}) {
  const output = deps.output ?? (line => console.log(line));
  if (args.length > 1 || !isControlAction(args[0] ?? 'toggle')) {
    output(JSON.stringify({ status: 'error' })); return 2;
  }
  const action = args[0] ?? 'toggle';
  let status;
  try {
    const request = deps.request ?? (await import('./voice-control-ipc.mjs')).requestVoiceControl;
    status = await request(action);
    if (!isControlStatus(status)) status = 'error';
  } catch (error) {
    status = error?.code === 'ETIMEDOUT' ? 'timeout'
      : error?.code === 'EBUSY' ? 'busy'
      : ['ENOENT', 'EACCES', 'ECONNREFUSED'].includes(error?.code) ? 'unavailable' : 'error';
  }
  output(JSON.stringify({ status }));
  if (status === 'timeout') return 3; // Outcome unknown: do not retry the toggle.
  if (status === 'error') return 1;
  if (status === 'unavailable' || (status === 'busy' && action !== 'status')) return 2;
  return 0;
}
let isMain = false;
try { isMain = !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch {}
if (isMain) process.exitCode = await main(process.argv.slice(2));
