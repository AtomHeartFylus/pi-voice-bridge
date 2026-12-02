import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { BACKEND_ENV, parseBackendEnv, validateBackendEffective } from './backend-config.mjs';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export function runtimeConfig(env = process.env) {
  const get = (key, fallback) => {
    const value = env[key];
    if (value !== undefined && (!value || !path.isAbsolute(value))) throw new Error(`${key} must be an absolute path`);
    return value ?? fallback;
  };
  const runtime = get('PI_VOICE_STT_RUNTIME', root);
  const kokoro = get('PI_VOICE_KOKORO_DIR', path.join(root, '.cache/kokoro'));
  const backend = {};
  for (const [key, name] of Object.entries(BACKEND_ENV)) if (env[name] !== undefined) backend[key] = parseBackendEnv(key, env[name]);
  validateBackendEffective(backend);
  return { ...backend, runtime, models: get('PI_VOICE_STT_MODELS', path.join(root, '.cache/stt/models')), kokoro,
    python: get('PI_VOICE_PYTHON', path.join(kokoro, 'venv-py313/Scripts/python.exe')),
    controlHost: get('PI_VOICE_CONTROL_HOST', path.join(root, '.cache/voice-control-native/voice-control-host.exe')) };
}
export function runtimeRequire(env = process.env) {
  const base = runtimeConfig(env).runtime;
  const directory = (dir, label) => {
    try {
      const real = fs.realpathSync(dir);
      if (!fs.statSync(real).isDirectory()) throw new Error('not a directory');
      return real;
    } catch (error) {
      throw new Error(`${label} must be an existing directory: ${dir} (${error.message})`, { cause: error });
    }
  };
  const realBase = directory(base, 'Configured runtime');
  const modules = directory(path.join(realBase, 'node_modules'), 'Configured runtime node_modules');
  const require = createRequire(path.join(realBase, '__voice_runtime__.cjs'));
  const resolve = name => {
    const result = require.resolve(name);
    let real;
    try { real = fs.realpathSync(result); } catch {
      throw new Error(`Package outside configured runtime: ${name}`);
    }
    const relative = path.relative(modules, real);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error(`Package outside configured runtime: ${name}`);
    return real;
  };
  const load = name => require(resolve(name));
  load.resolve = resolve;
  return load;
}
