// Local, non-audio Windows qualification. No dependency installation or network.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Pi versions this gate admits. Add a version only after all real-host probes and
// the complete gate pass on it; admission alone is not a qualification receipt.
export const ADMITTED_PI_VERSIONS = Object.freeze(['1.6.0', '1.6.1', '1.7.0', '1.10.0']);
export function testEnvironment(inherited, { workspace, host, installationRoot = host, python, npmCli, git }) {
  const systemRoot = inherited.SystemRoot || inherited.SYSTEMROOT || inherited.WINDIR || 'C:\\Windows';
  const profile = path.join(workspace, 'profile');
  return {
    SystemRoot: systemRoot, WINDIR: systemRoot, ComSpec: path.join(systemRoot, 'System32', 'cmd.exe'),
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
    PATH: [path.dirname(process.execPath), path.dirname(python), path.join(systemRoot, 'System32'), systemRoot, path.join(systemRoot, 'System32', 'Wbem')].join(path.delimiter),
    TEMP: path.join(workspace, 'tmp'), TMP: path.join(workspace, 'tmp'),
    HOME: profile, USERPROFILE: profile, APPDATA: path.join(profile, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(profile, 'AppData', 'Local'),
    PI_CODING_AGENT_DIR: path.join(workspace, 'agent'), PI_VOICE_PI_ROOT: host, PI_VOICE_PI_INSTALL_ROOT: installationRoot, NPM_CLI_JS: npmCli,
    ...(git === undefined ? {} : { PI_VOICE_TEST_GIT: git }),
    CI: '1', NO_COLOR: '1', npm_config_update_notifier: 'false', npm_config_audit: 'false', npm_config_fund: 'false', npm_config_offline: 'true',
    npm_config_cache: path.join(workspace, 'npm-cache'), npm_config_userconfig: path.join(workspace, 'empty.npmrc'), npm_config_globalconfig: path.join(workspace, 'empty-global.npmrc'),
    PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1',
  };
}
function manifest(directory) {
  const entries = [];
  function visit(relative) {
    for (const item of fs.readdirSync(path.join(directory, relative), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const name = path.join(relative, item.name);
      if (item.isSymbolicLink()) throw Error(`Host copy refuses links/reparse points: ${name}`);
      if (item.isDirectory()) visit(name);
      else if (item.isFile()) entries.push([name, createHash('sha256').update(fs.readFileSync(path.join(directory, name))).digest('hex')]);
      else throw Error(`Host copy refuses non-regular entry: ${name}`);
    }
  }
  visit(''); return entries;
}
export function copyHost(source, destination) {
  const realDirectory = (directory, label) => {
    const stat = fs.lstatSync(directory);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw Error(`${label} root must be a real directory, not a link/reparse point`);
  };
  realDirectory(source, 'Host source');
  let existing;
  try { existing = fs.lstatSync(destination); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (existing) throw Error('Host destination already exists; use a new directory, not a link/reparse point');
  const before = manifest(source);
  fs.cpSync(source, destination, { recursive: true, errorOnExist: true, force: false, dereference: false });
  realDirectory(destination, 'Host destination');
  realDirectory(source, 'Host source');
  const copied = manifest(destination), after = manifest(source);
  if (!isDeepStrictEqual(before, copied) || !isDeepStrictEqual(before, after)) throw Error('Host copy byte comparison failed or source changed during copying');
  return { source, destination, files: before.length, matched: true, manifest: copied };
}
// Keep a selected package and its explicitly reviewed, possibly hoisted,
// dependencies in the same byte-compared installation tree. Never infer a root.
export function copyHostInstallation(host, destination, installationRoot = host) {
  for (const [label, value] of [['Selected host', host], ['Installation', installationRoot], ['Destination', destination]]) {
    if (typeof value !== 'string' || !path.isAbsolute(value)) throw Error(`${label} root must be absolute`);
  }
  const selected = fs.lstatSync(host);
  if (selected.isSymbolicLink() || !selected.isDirectory()) throw Error('Selected host root must be a real directory, not a link/reparse point');
  const relative = path.relative(fs.realpathSync(installationRoot), fs.realpathSync(host));
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw Error('Selected host is outside the reviewed installation root');
  const receipt = copyHost(installationRoot, destination);
  return { ...receipt, hostSource: host, packageRelative: relative, hostDestination: path.join(destination, relative) };
}
export function runChecks(checks, { cwd, env, output, spawn = spawnSync }) {
  const results = [];
  for (const check of checks) {
    const result = spawn(check.command, check.args, { cwd: check.cwd ?? cwd, env, shell: false, encoding: 'utf8', timeout: 600000, maxBuffer: 32 * 1024 * 1024, windowsHide: true });
    fs.writeFileSync(path.join(output, `${check.name}.log`), (result.stdout || '') + (result.stderr || ''));
    results.push({ ...check, exitCode: result.status ?? null, signal: result.signal ?? null, error: result.error?.message ?? null });
    fs.writeFileSync(path.join(output, 'checks.json'), JSON.stringify(results, null, 2) + '\n');
    if (result.status !== 0 || result.error || result.signal) break;
  }
  return results;
}
export function regressionChecks({ npmCli, python, project }) {
  return [
    { name: 'npm-test', command: process.execPath, args: [npmCli, 'test'] },
    { name: 'npm-test-host', command: process.execPath, args: [npmCli, 'run', 'test:host'] },
    { name: 'python-tests', command: python, args: ['-I', '-m', 'unittest', 'discover', '-s', 'tests', '-p', 'test_*.py'] },
    { name: 'steering-api', command: process.execPath, args: [path.join(root, 'tests/voice-steering-pi-api.mjs')], cwd: project },
    { name: 'config-api', command: process.execPath, args: [path.join(root, 'tests/voice-config-pi-api.mjs')], cwd: project },
    { name: 'workflow-api', command: process.execPath, args: [path.join(root, 'tests/voice-workflow-pi-api.mjs')], cwd: project },
    { name: 'npm-smoke', command: process.execPath, args: ['tests/npm-package-smoke.mjs'] },
  ];
}
function absoluteFile(value, name) {
  if (!value || !path.isAbsolute(value) || !fs.statSync(value).isFile()) throw Error(`Set ${name} to a trusted absolute file path`);
  return value;
}
export async function main() {
  if (process.argv.length !== 2) throw Error('Use: node scripts/verify-windows.mjs (configuration through documented environment variables only)');
  if (process.platform !== 'win32' || process.arch !== 'x64') throw Error('This gate qualifies Windows x64 only; no platform skip is a pass');
  if (process.version !== 'v24.18.0') throw Error('This local matrix requires Node v24.18.0; other versions remain unqualified');
  const host = process.env.PI_VOICE_PI_ROOT;
  if (!host || !path.isAbsolute(host)) throw Error('Set PI_VOICE_PI_ROOT to a trusted absolute installed Pi package directory');
  const pkg = JSON.parse(fs.readFileSync(path.join(host, 'package.json'), 'utf8'));
  if (pkg.name !== '@earendil-works/pi-coding-agent' || !ADMITTED_PI_VERSIONS.includes(pkg.version)) throw Error(`This local matrix requires reviewed Pi ${ADMITTED_PI_VERSIONS.join(', ')}; other versions remain unqualified`);
  const python = absoluteFile(process.env.PI_VOICE_TEST_PYTHON, 'PI_VOICE_TEST_PYTHON');
  const npmCli = absoluteFile(process.env.NPM_CLI_JS, 'NPM_CLI_JS');
  const git = absoluteFile(process.env.PI_VOICE_TEST_GIT, 'PI_VOICE_TEST_GIT');
  const installationRoot = process.env.PI_VOICE_PI_INSTALL_ROOT || host;
  const parent = process.env.PI_VOICE_TEST_OUTPUT || path.join(root, '.local-test', 'windows-regression');
  if (!path.isAbsolute(parent)) throw Error('PI_VOICE_TEST_OUTPUT must be absolute');
  fs.mkdirSync(parent, { recursive: true });
  const output = fs.mkdtempSync(path.join(parent, 'run-'));
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'voice windows gate '));
  try {
    const receipt = copyHostInstallation(host, path.join(workspace, 'reviewed Pi installation'), installationRoot);
    const alternate = receipt.hostDestination;
    fs.writeFileSync(path.join(output, 'host-copy.json'), JSON.stringify(receipt, null, 2) + '\n');
    const env = testEnvironment(process.env, { workspace, host: alternate, installationRoot: receipt.destination, python, npmCli, git });
    for (const directory of [env.TEMP, env.USERPROFILE, env.APPDATA, env.LOCALAPPDATA, env.PI_CODING_AGENT_DIR, path.join(workspace, 'project')]) fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(env.npm_config_userconfig, ''); fs.writeFileSync(env.npm_config_globalconfig, '');
    const prerequisite = runChecks([
      { name: 'python-version', command: python, args: ['-I', '-c', 'import sys,struct; print(sys.version); assert sys.version_info[:3] == (3,13,18) and struct.calcsize("P") == 8, "Expected Python 3.13.18 x64"'] },
      { name: 'npm-version', command: process.execPath, args: ['--input-type=commonjs', '-e', 'const {spawnSync}=require("node:child_process"); const r=spawnSync(process.execPath,[process.argv[1],"--version"],{encoding:"utf8",shell:false}); process.stdout.write(r.stdout||""); process.stderr.write(r.stderr||""); if(r.error||r.status!==0)process.exit(r.status||1); if(r.stdout.trim()!=="11.16.0"){console.error("Expected npm 11.16.0");process.exit(1)}', npmCli] },
    ], { cwd: root, env, output });
    fs.writeFileSync(path.join(output, 'prerequisites.json'), JSON.stringify(prerequisite, null, 2) + '\n');
    let results = prerequisite;
    if (prerequisite.length === 2 && prerequisite.every(item => item.exitCode === 0 && !item.error && !item.signal)) {
      results = runChecks(regressionChecks({ npmCli, python, project: path.join(workspace, 'project') }), { cwd: root, env, output });
    }
    fs.writeFileSync(path.join(output, 'environment.json'), JSON.stringify({ platform: process.platform, arch: process.arch, windows: os.release(), node: process.version, pi: pkg.version, python, npmCli, git, host: alternate, installationRoot: receipt.destination, sourceInstallationRoot: receipt.source, agent: env.PI_CODING_AGENT_DIR, project: path.join(workspace, 'project'), omitted: ['native-control', 'physical-audio', 'provisioning', 'public-registry', 'native-TUI'] }, null, 2) + '\n');
    const failed = results.find(item => item.exitCode !== 0 || item.error || item.signal);
    console.log(`Windows regression evidence: ${output}`);
    if (failed) { console.error(`FAIL ${failed.name}: exit ${failed.exitCode}, signal ${failed.signal}, error ${failed.error}`); return Number.isInteger(failed.exitCode) && failed.exitCode > 0 ? failed.exitCode : 1; }
    if (results.length !== 7) throw Error('Incomplete regression matrix');
    console.log('PASS local non-audio matrix; all three real API probes used the byte-compared alternate host path. Human/native tiers remain untested.');
    return 0;
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
}
// Node canonicalizes import.meta.url; argv may still use a junction/localized alias.
let isMain = false;
try { isMain = !!process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); } catch { /* Import from a non-file launcher. */ }
if (isMain) {
  main().then(code => { process.exitCode = code; }).catch(error => { console.error(error.message); process.exitCode = 1; });
}
