// Explicit Windows-only qualification; harmless known fixtures, no audio/network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID, createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runSetupCommand } from '../spike/voice-setup-process.mjs';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function deadline(promise, ms, label) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(Error(`Deadline: ${label}`)), ms); })]).finally(() => clearTimeout(timer));
}
export function assertStopEvidence(events, mode) {
  const trace = events.filter(event => event.mode === mode);
  const ready = trace.findIndex(event => event.type === 'observer-ready');
  const request = trace.findIndex(event => event.type === 'product-stop-request');
  assert.ok(ready >= 0 && request > ready && trace[request].observerHandleAlreadyOpen === true, 'Observer readiness must be recorded before the first actual product stop request');
  const parent = trace.findIndex(event => event.type === 'parent-close');
  const descendant = trace.findIndex(event => event.type === 'descendant-exit');
  const observer = trace.findIndex(event => event.type === 'observer-close');
  assert.ok(parent > request && descendant > request, 'Independent exits must follow the actual product stop request');
  assert.equal(trace[descendant].pid, trace[ready].pid, 'The opened descendant handle must identify the observed exit');
  assert.ok(observer > descendant, 'Observer must report exit before its own close');
  assert.equal(trace[observer].code, 0); assert.equal(trace[observer].signal, null); assert.equal(trace[observer].error ?? null, null);
}
function snapshot(directory) {
  const result = {};
  function walk(relative) {
    for (const item of fs.readdirSync(path.join(directory, relative), { withFileTypes: true })) {
      const name = path.join(relative, item.name);
      if (item.isDirectory()) { result[name] = 'directory'; walk(name); }
      else if (item.isFile()) result[name] = createHash('sha256').update(fs.readFileSync(path.join(directory, name))).digest('hex');
      else throw Error('Unexpected fixture entry');
    }
  }
  walk(''); return result;
}
const observerSource = `param([int]$FixturePid)
$ErrorActionPreference='Stop'
$p=$null
try {
 $p=[Diagnostics.Process]::GetProcessById($FixturePid)
 $handle=$p.Handle
 [Console]::WriteLine((@{type='observer-ready';pid=$p.Id;startTime=$p.StartTime.ToUniversalTime().ToString('o')}|ConvertTo-Json -Compress))
 if(-not $p.WaitForExit(20000)) {
  [Console]::WriteLine((@{type='descendant-timeout';pid=$FixturePid}|ConvertTo-Json -Compress))
  # Cleanup ONLY the already-opened known fixture handle. This is a FAILED test,
  # never proof that the product stopped it, and no fresh-root retry is allowed.
  try { $p.Kill(); $null=$p.WaitForExit(5000) } catch {}
  exit 7
 }
 [Console]::WriteLine((@{type='descendant-exit';pid=$FixturePid;exitCode=$p.ExitCode}|ConvertTo-Json -Compress))
 exit 0
} catch { [Console]::Error.WriteLine('Known fixture observer failed'); exit 8 }
finally { if($null -ne $p){$p.Dispose()} }
`;
async function main() {
  const parent = process.env.PI_VOICE_PROCESS_SMOKE_OUTPUT || path.join(root, '.local-test', 'windows-setup-process');
  if (!path.isAbsolute(parent)) throw Error('PI_VOICE_PROCESS_SMOKE_OUTPUT must be absolute');
  fs.mkdirSync(parent, { recursive: true });
  const output = fs.mkdtempSync(path.join(parent, 'run-'));
  const started = process.hrtime.bigint();
  const report = { argv: process.argv, cwd: process.cwd(), platform: process.platform, arch: process.arch, node: process.version, events: [], attempts: [], status: 'running', code: null, limits: ['known fixtures only', 'no OS sandbox/general containment claim', 'no installers, inference or audio'] };
  const persist = () => fs.writeFileSync(path.join(output, 'results.json'), JSON.stringify(report, null, 2) + '\n');
  const event = (type, fields = {}) => { report.events.push({ type, elapsedMs: Number(process.hrtime.bigint() - started) / 1e6, ...fields }); persist(); };
  let workspace;
  try {
    persist();
    if (process.argv.length !== 2) throw Error('Use: node tests/windows-setup-process-smoke.mjs (evidence path through PI_VOICE_PROCESS_SMOKE_OUTPUT only)');
    if (process.platform !== 'win32' || process.arch !== 'x64') throw Error('Requires Windows x64; unsupported is not a passing skip');
    const systemRoot = process.env.SystemRoot || process.env.SYSTEMROOT;
    if (!systemRoot || !path.isAbsolute(systemRoot)) throw Error('Trusted Windows SystemRoot is required');
    const powershell = path.join(systemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
    assert.ok(fs.statSync(powershell).isFile());
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'voice C4 known tree '));
    report.workspace = workspace;
    const observerFile = path.join(workspace, 'observer.ps1'); fs.writeFileSync(observerFile, observerSource);
    async function attempt(mode) {
      const token = randomUUID(), directory = path.join(workspace, mode); fs.mkdirSync(directory);
      fs.writeFileSync(path.join(directory, 'retained-marker'), `retain-${token}`);
      const receipt = { mode, token, directory, confirmed: false }; report.attempts.push(receipt); persist();
      let parentChild, parentClosed, observer, observerClosed, observerReady, observerReadySeen = false, descendantExitSeen = false;
      let resolveReady, rejectReady;
      const ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
      const controller = new AbortController();
      const command = { executable: process.execPath, args: [path.join(root, 'tests/fixtures/setup-tree-parent.mjs'), token], cwd: directory, timeoutMs: mode === 'timeout' ? 10000 : 30000 };
      const operation = runSetupCommand(command, { signal: controller.signal, onProgress: message => {
        // The product deadline starts at spawn, not at local stop-armed below.
        // Capture its FIRST real request; a later READY can never repair order.
        if (!receipt.productStopRequested && /^Setup command (?:aborted|timed out)(?:;|$)/.test(message)) {
          receipt.productStopRequested = true;
          receipt.stopRequestedBeforeObserver = !observerReadySeen;
          event('product-stop-request', { mode, observerHandleAlreadyOpen: observerReadySeen });
        }
        event('progress', { mode, message });
      } }, { spawn(exe, args, options) {
        parentChild = spawn(exe, args, options);
        receipt.parentPid = parentChild.pid;
        let buffer = '';
        parentClosed = new Promise(resolve => parentChild.once('close', (code, signal) => { receipt.parentClose = { code, signal }; event('parent-close', { mode, code, signal }); resolve(receipt.parentClose); rejectReady(Error('Parent closed before readiness')); }));
        parentChild.once('error', rejectReady);
        parentChild.stdout.on('data', chunk => {
          buffer += chunk.toString('utf8');
          if (buffer.length > 4096) { rejectReady(Error('Fixture readiness output exceeded limit')); return; }
          const newline = buffer.indexOf('\n'); if (newline < 0 || receipt.descendantPid) return;
          try {
            const value = JSON.parse(buffer.slice(0, newline));
            assert.equal(value.type, 'descendant-ready'); assert.equal(value.token, token); assert.ok(Number.isSafeInteger(value.pid) && value.pid > 0);
            receipt.descendantPid = value.pid; event('descendant-ready', { mode, pid: value.pid, token }); resolveReady(value.pid);
          } catch { rejectReady(Error('Invalid known-fixture readiness')); }
        });
        return parentChild;
      } }).then(result => ({ success: true, result }), error => ({ success: false, message: error.message, code: error.code ?? null, signal: error.signal ?? null }));
      try {
        const pid = await deadline(ready, 5000, `${mode} descendant ready`);
        // The generated, reviewed observer must also run on clean Windows with
        // Restricted policy. This is process-only; no machine/user policy changes.
        observer = spawn(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', observerFile, String(pid)], { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { SystemRoot: systemRoot, WINDIR: systemRoot, TEMP: workspace, TMP: workspace, USERPROFILE: workspace, HOME: workspace } });
        let observerError, buffer = '', resolveObserver, rejectObserver;
        observerReady = new Promise((resolve, reject) => { resolveObserver = resolve; rejectObserver = reject; });
        // Install close listener BEFORE any target stop, never after awaiting it.
        observerClosed = new Promise(resolve => observer.once('close', (code, signal) => { receipt.observerClose = { code, signal, error: observerError ?? null }; event('observer-close', { mode, ...receipt.observerClose }); resolve(receipt.observerClose); rejectObserver(Error('Observer closed before opening the fixture handle')); }));
        observer.once('error', error => { observerError = error.code || error.name; rejectObserver(Error('Observer could not start')); });
        observer.stderr.on('data', () => { receipt.observerStderr = true; });
        observer.stdout.on('data', chunk => {
          buffer += chunk.toString('utf8');
          if (buffer.length > 8192) { rejectObserver(Error('Observer output exceeded bound')); return; }
          let newline;
          while ((newline = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, newline).trim(); buffer = buffer.slice(newline + 1); if (!line) continue;
            try {
              const value = JSON.parse(line); assert.equal(value.pid, pid);
              if (value.type === 'observer-ready') { observerReadySeen = true; receipt.observerStartTime = value.startTime; event('observer-ready', { mode, pid, startTime: value.startTime }); resolveObserver(); }
              else if (value.type === 'descendant-exit' && observerReadySeen) { descendantExitSeen = true; receipt.descendantExitCode = value.exitCode; event('descendant-exit', { mode, pid, exitCode: value.exitCode }); }
              else { event('observer-invalid-or-timeout', { mode }); rejectObserver(Error('Observer timed out or reported an invalid event')); }
            } catch { rejectObserver(Error('Invalid observer output')); }
          }
        });
        await deadline(observerReady, 5000, `${mode} observer handle ready`);
        event('stop-armed', { mode, observerHandleAlreadyOpen: true });
        if (mode === 'abort') controller.abort();
        const [outcome, parentResult, observed] = await deadline(Promise.all([operation, parentClosed, observerClosed]), 30000, `${mode} confirmed closure`);
        receipt.outcome = outcome;
        assert.equal(outcome.success, false); assert.match(outcome.message, mode === 'abort' ? /aborted/ : /timed out/);
        assert.equal(observed.code, 0); assert.equal(observed.signal, null); assert.equal(observed.error, null);
        assert.equal(observerReadySeen, true); assert.equal(descendantExitSeen, true);
        assert.ok(parentResult && Object.hasOwn(parentResult, 'code'));
        assertStopEvidence(report.events, mode);
        receipt.confirmed = true; receipt.retainedSnapshot = snapshot(directory); persist();
      } finally {
        if (!receipt.confirmed) {
          // Harness cleanup is explicitly NOT product-stop proof. The parent
          // owns the descendant handle; request its fixture-only cleanup first.
          event('fixture-cleanup-after-failure', { mode });
          try { fs.writeFileSync(path.join(directory, 'fixture-cleanup-request'), token); } catch {}
          if (parentClosed) await deadline(parentClosed, 5000, 'fixture parent cleanup').catch(async () => { try { parentChild.kill(); } catch {} await deadline(parentClosed, 5000, 'fixture parent forced cleanup').catch(() => {}); });
          if (observerClosed) await deadline(observerClosed, 25000, 'fixture observer cleanup').catch(() => { try { observer.kill(); } catch {} });
          receipt.cleanupIsNotQualification = true; persist();
        }
      }
    }
    await attempt('abort'); await attempt('timeout');
    // Only confirmed stops above authorize this new user-intent-like attempt.
    const fresh = path.join(workspace, 'fresh-retry'); fs.mkdirSync(fresh);
    const success = await runSetupCommand({ executable: process.execPath, args: ['-e', 'require("node:fs").writeFileSync("fresh-success","ok");process.stdout.write("retry-ok")'], cwd: fresh, timeoutMs: 10000 });
    assert.equal(success.code, 0); assert.equal(success.stdout, 'retry-ok');
    assert.equal(fs.readFileSync(path.join(fresh, 'fresh-success'), 'utf8'), 'ok');
    for (const receipt of report.attempts) assert.deepEqual(snapshot(receipt.directory), receipt.retainedSnapshot, 'Retry must not change any failed-root bytes or entries');
    report.retry = { directory: fresh, code: success.code, failedRootsUnchanged: true };
    report.status = 'qualified-known-fixtures-only'; report.code = 0;
  } catch (error) {
    report.status = 'failed-or-blocked'; report.code = 1; report.error = String(error.message).slice(0, 1024);
  } finally {
    // Retain fixture roots for inspection; never erase failed evidence or claim
    // cleanup after forced termination. All waits above have explicit deadlines.
    persist(); console.log(`C4 Windows smoke ${report.status}; evidence: ${output}`);
  }
  return report.code;
}
// Top-level await + referenced deadlines prevent a pending promise / no handles
// from becoming an empty exit0 like the unqualified draft harness.
let isMain = false;
try { isMain = !!process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); } catch { /* Import-only launcher. */ }
if (isMain) {
  try { process.exitCode = await main(); }
  catch (error) { console.error(`C4 smoke failed: ${error.message}`); process.exitCode = 1; }
}
