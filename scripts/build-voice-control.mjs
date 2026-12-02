import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const marker = 'voice-control-native: owned by build-voice-control.mjs v1\n';
export function buildVoiceControl({ outputDir, compiler, source, run = spawnSync }) {
  for (const value of [outputDir, compiler, source]) if (typeof value !== 'string' || !path.isAbsolute(value)) throw new Error('Absolute build paths required.');
  for (const value of [compiler, source]) if (!fs.existsSync(value) || !fs.statSync(value).isFile()) throw new Error('Native compiler or source unavailable.');
  const owner = path.join(outputDir, '.voice-control-owner');
  if (!fs.existsSync(outputDir)) {
    fs.mkdirSync(outputDir, { recursive: true }); fs.writeFileSync(owner, marker, { flag: 'wx' });
  } else if (!fs.existsSync(owner) || fs.readFileSync(owner, 'utf8') !== marker) throw new Error('Native output ownership not established.');
  const stage = path.join(outputDir, `voice-control-${randomUUID()}.staged.exe`);
  try {
    const result = run(compiler, ['/nologo', '/target:exe', '/platform:x64', '/codepage:65001', '/reference:System.Core.dll', '/reference:System.Web.Extensions.dll', `/out:${stage}`, source], { shell: false, windowsHide: true, encoding: 'utf8' });
    if (result.error || result.status !== 0 || !fs.existsSync(stage)) throw new Error(`Native build failed: ${result.error?.message || result.stderr || result.stdout || result.status}`);
    fs.renameSync(stage, path.join(outputDir, 'voice-control-host.exe'));
  } finally { if (fs.existsSync(stage)) fs.unlinkSync(stage); }
}
let isMain = false;
try { isMain = !!process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); } catch {}
if (isMain) {
  try {
    if (process.argv.length !== 2 || process.platform !== 'win32') throw new Error('Windows only; no arguments accepted.');
    const windows = process.env.SystemRoot || process.env.WINDIR;
    if (!windows || !path.isAbsolute(windows)) throw new Error('Windows SystemRoot unavailable.');
    buildVoiceControl({ outputDir: path.join(root, '.cache', 'voice-control-native'), compiler: path.join(windows, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'), source: path.join(root, 'spike', 'voice-control-host.cs') });
    console.log('Built .cache/voice-control-native/voice-control-host.exe');
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
