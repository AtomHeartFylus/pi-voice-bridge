import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const marker = 'voice-control-launchers: owned by build-voice-launchers.mjs v1\n';

export function csLiteral(value) {
  return '"' + value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r/g, '\\r').replace(/\n/g, '\\n') + '"';
}

// Rebuilds only a directory bearing our ownership marker; compiled outputs are staged.
// Injectable inputs are for isolated tests; the CLI always uses the fixed paths below.
export function build({ outputDir, compiler, node, client, source, run = spawnSync }) {
  for (const [name, value] of Object.entries({outputDir, compiler, node, client, source})) {
    if (typeof value !== 'string' || !path.isAbsolute(value)) throw new Error(`${name} must be absolute`);
  }
  for (const [name, value] of Object.entries({compiler, node, source})) {
    if (!fs.existsSync(value) || !fs.statSync(value).isFile()) throw new Error(`${name} unavailable: ${value}`);
  }
  const owner = path.join(outputDir, '.voice-launchers-owner');
  if (!fs.existsSync(outputDir)) {
    fs.mkdirSync(outputDir);
    fs.writeFileSync(owner, marker, {flag: 'wx'});
  } else if (!fs.existsSync(owner) || fs.readFileSync(owner, 'utf8') !== marker) {
    throw new Error(`output ownership not established: ${outputDir}`);
  }
  const config = path.join(outputDir, 'build-config.cs');
  fs.writeFileSync(config, `internal static class BuildConfig { internal const string Node = ${csLiteral(node)}; internal const string Client = ${csLiteral(client)}; }\n`);
  const stages = ['toggle', 'cancel'].map(verb => path.join(outputDir, `voice-${verb}.staged.exe`));
  try {
    for (const [i, verb] of ['toggle', 'cancel'].entries()) {
      if (fs.existsSync(stages[i])) fs.unlinkSync(stages[i]);
      const result = run(compiler, ['/nologo', '/target:winexe', '/platform:x64', '/codepage:65001', '/reference:System.Windows.Forms.dll', '/reference:System.Drawing.dll', '/define:' + verb.toUpperCase(), '/out:' + stages[i], source, config], {shell: false, encoding: 'utf8', windowsHide: true});
      if (result.error || result.status !== 0 || !fs.existsSync(stages[i])) {
        throw new Error(`compiler failed for ${verb}: ${result.error?.message || result.stderr || result.stdout || `exit ${result.status}`}`);
      }
    }
    for (const [i, verb] of ['toggle', 'cancel'].entries()) {
      fs.renameSync(stages[i], path.join(outputDir, `voice-${verb}.exe`));
    }
  } finally {
    for (const stage of stages) if (fs.existsSync(stage)) fs.unlinkSync(stage);
  }
}

function main() {
  if (process.argv.length !== 2) throw new Error('No arguments accepted');
  if (process.platform !== 'win32') throw new Error('Windows only');
  const systemRoot = process.env.SystemRoot || process.env.WINDIR;
  if (!systemRoot || !path.isAbsolute(systemRoot)) throw new Error('Windows SystemRoot unavailable');
  const compiler = path.join(systemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  build({ outputDir: path.join(root, '.cache', 'voice-control-launchers'), compiler, node: process.execPath, client: path.join(root, 'spike', 'voice-hotkey.mjs'), source: path.join(root, 'spike', 'voice-launcher.cs') });
  console.log('Built voice-toggle.exe and voice-cancel.exe in .cache/voice-control-launchers');
}
let isMain = false;
try { isMain = !!process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); } catch {}
if (isMain) {
  try { main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
