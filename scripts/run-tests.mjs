// Discover the complete top-level test set; host cases must remain explicit.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const expectedHost = ['exocom-voice-integration.host.test.js', 'exocom-voice.host.test.js', 'package-candidate-cli.host.test.js', 'voice-activity.host.test.js'];
export function selectTests(names, mode) {
  if (!['hermetic', 'host'].includes(mode)) throw Error('Use: node scripts/run-tests.mjs hermetic|host');
  const all = names.filter(name => /^[^/\\]+\.test\.[^/\\]+$/.test(name)).sort();
  for (const name of expectedHost) if (!all.includes(name)) throw Error(`Missing expected host test: ${name}`);
  const selected = all.filter(name => /\.host\.test\.[^/\\]+$/.test(name) === (mode === 'host'));
  if (!selected.length) throw Error(`Empty ${mode} test selection`);
  return selected;
}
export function run(mode, { directory = path.join(root, 'tests'), spawn = spawnSync } = {}) {
  const files = selectTests(fs.readdirSync(directory), mode).map(name => path.join(directory, name));
  const env = { ...process.env };
  if (mode === 'hermetic') {
    for (const key of Object.keys(env)) {
      if ((process.platform === 'win32' ? key.toUpperCase() : key) === 'PI_VOICE_PI_ROOT') delete env[key];
    }
  }
  const result = spawn(process.execPath, ['--test', ...files], { cwd: root, stdio: 'inherit', shell: false, env });
  if (result.error) console.error(result.error.message);
  if (result.signal) console.error(`Test child terminated by ${result.signal}`);
  return Number.isInteger(result.status) ? result.status : 1;
}
let main = false;
try { main = !!process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); } catch {}
if (main) {
  try { if (process.argv.length !== 3) throw Error('Use: node scripts/run-tests.mjs hermetic|host'); process.exitCode = run(process.argv[2]); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
