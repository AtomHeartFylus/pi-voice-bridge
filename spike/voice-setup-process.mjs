import fs from 'node:fs';
import path from 'node:path';
import { spawn as nodeSpawn } from 'node:child_process';

const LIMIT = 65536;
const cleanString = value => typeof value === 'string' && value.length <= 32768 && !/[\x00-\x1f\x7f]/u.test(value);

export function setupProcessEnvironment(cwd, executable, source = process.env) {
  const env = {};
  for (const key of ['SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT', 'LANG', 'LC_ALL']) {
    const value = source[key] ?? (key === 'SystemRoot' ? source.SYSTEMROOT : undefined);
    if (value && cleanString(value)) env[key] = value;
  }
  env.PATH = [path.dirname(executable), path.dirname(process.execPath), ...(env.SystemRoot ? [path.join(env.SystemRoot, 'System32')] : ['/usr/bin', '/bin'])].join(path.delimiter);
  env.TEMP = env.TMP = path.join(cwd, '.tmp');
  env.HOME = env.USERPROFILE = cwd;
  env.APPDATA = env.LOCALAPPDATA = path.join(cwd, '.user-data');
  env.NPM_CONFIG_CACHE = path.join(cwd, '.npm-cache');
  env.NPM_CONFIG_USERCONFIG = path.join(cwd, '.npmrc-setup');
  env.NPM_CONFIG_GLOBALCONFIG = path.join(cwd, '.npmrc-global-setup');
  env.NPM_CONFIG_REGISTRY = 'https://registry.npmjs.org';
  env.NPM_CONFIG_UPDATE_NOTIFIER = 'false';
  env.PIP_CONFIG_FILE = process.platform === 'win32' ? 'nul' : '/dev/null';
  env.PIP_DISABLE_PIP_VERSION_CHECK = '1';
  env.PYTHONNOUSERSITE = '1';
  return env;
}

async function stopTree(child, env) {
  if (process.platform !== 'win32') { child.kill(); return; }
  if (!Number.isSafeInteger(child.pid) || !env.SystemRoot) {
    try { child.kill(); } catch {}
    throw new Error('Windows process-tree stop not confirmed');
  }
  // Use the OS tree terminator, not a shell or an executable resolved through PATH.
  try {
    await new Promise((resolve, reject) => {
      const killer = nodeSpawn(path.join(env.SystemRoot, 'System32/taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], {
        shell: false, windowsHide: true, stdio: 'ignore', env,
      });
      let error;
      const timer = setTimeout(() => { try { killer.kill(); } catch {} reject(new Error('Process-tree terminator timed out')); }, 5000);
      killer.once('error', value => { error = value; });
      killer.once('close', code => { clearTimeout(timer); if (code === 0 && !error) resolve(); else reject(error ?? new Error('Process-tree stop not confirmed')); });
    });
  } catch {
    // Best-effort parent kill is not confirmation that descendants stopped.
    try { child.kill(); } catch {}
    throw new Error('Windows process-tree stop not confirmed');
  }
}

/** Trusted, confirmed setup plans only. Deadline/abort requests stop; ownership lasts until close. */
export async function runSetupCommand(command, { signal, onProgress } = {}, deps = {}) {
  if (signal?.aborted) throw new Error('Setup command aborted before startup');
  if (!command || !cleanString(command.executable) || !path.isAbsolute(command.executable) || /\.(?:cmd|bat)$/i.test(command.executable) ||
      !cleanString(command.cwd) || !path.isAbsolute(command.cwd) || !Array.isArray(command.args) || command.args.length > 64 || command.args.some(arg => !cleanString(arg))) {
    throw new Error('Invalid setup command: absolute executable/cwd and shell-free argument array required');
  }
  const timeout = command.timeoutMs ?? 600000;
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 3600000) throw new Error('Invalid setup command timeout');
  if (!fs.statSync(command.cwd).isDirectory()) throw new Error('Invalid setup working directory');
  const env = setupProcessEnvironment(command.cwd, command.executable);
  // Installers get dedicated caches/home, never provider credentials or parent npm/python overrides.
  for (const dir of [env.TEMP, env.APPDATA]) fs.mkdirSync(dir, { recursive: true });
  const spawn = deps.spawn ?? nodeSpawn;
  return new Promise((resolve, reject) => {
    let child;
    try { child = spawn(command.executable, command.args, { cwd: command.cwd, env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch (error) { reject(error); return; }
    let stdout = '', stderr = '', truncated = false, failure, closed = false, code, closeSignal;
    let stopRequested = false, stopDone = true, timer;
    const progress = message => { try { onProgress?.(message); } catch {} };
    const append = (previous, chunk) => {
      const value = previous + Buffer.from(chunk).toString('utf8');
      if (Buffer.byteLength(value) > LIMIT) { truncated = true; return Buffer.from(value).subarray(-LIMIT).toString('utf8'); }
      return value;
    };
    const finish = () => {
      if (!closed || !stopDone) return;
      clearTimeout(timer); signal?.removeEventListener('abort', abort);
      if (failure || code !== 0 || closeSignal) {
        const error = failure ?? new Error(`Setup command failed: exit ${code}, signal ${closeSignal ?? 'none'}`);
        Object.assign(error, { code, signal: closeSignal, stdout, stderr, truncated }); reject(error);
      } else resolve({ code, stdout, stderr, truncated });
    };
    const requestStop = reason => {
      if (stopRequested || closed) return;
      stopRequested = true; stopDone = false; failure = new Error(reason);
      progress(`${reason}; waiting for actual installer close. Partial files are retained.`);
      Promise.resolve().then(() => (deps.stop ?? stopTree)(child, env)).then(() => {
        stopDone = true; finish();
      }, () => {
        // A direct close cannot discharge an unconfirmed tree-stop request.
        // Keep caller ownership; recovery requires deliberate OS cleanup and a
        // fresh affected Pi process, never an automatic slot clear or retry.
        progress('Installer process-tree stop not confirmed; setup remains blocked even if the direct child closes. Stop the affected process tree with OS tools, confirm it has stopped, then restart the affected Pi process before retrying in a fresh directory.');
      });
    };
    const abort = () => requestStop('Setup command aborted');
    child.stdout?.on('data', chunk => { stdout = append(stdout, chunk); });
    child.stderr?.on('data', chunk => { stderr = append(stderr, chunk); });
    child.once('error', error => { failure ??= error; });
    child.once('close', (status, sig) => { code = status; closeSignal = sig; closed = true; clearTimeout(timer); finish(); });
    timer = setTimeout(() => requestStop('Setup command timed out'), timeout);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
}
