import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import { randomUUID, createHash } from 'node:crypto';
import { createReferencePlan, executeReferencePlan, validateVoiceSetup } from '../spike/voice-setup.mjs';

const root = path.resolve('voice-setup-fixture-not-created');
const python = path.resolve('trusted-python.exe');
const npmCli = path.resolve('npm-cli.js');

test('planning is bounded to Windows x64 and rejects unsafe paths', () => {
  for (const directory of ['', 'relative', `${root}\nunsafe`]) {
    assert.throws(() => createReferencePlan({ kind: 'stt', directory, npmCli, platform: 'win32', arch: 'x64' }));
  }
  assert.throws(() => createReferencePlan({ kind: 'stt', directory: root, npmCli, platform: 'linux', arch: 'x64' }));
  assert.throws(() => createReferencePlan({ kind: 'stt', directory: root, npmCli, platform: 'win32', arch: 'arm64' }));
});

test('reference plans expose only scoped settings patches and pinned assets', () => {
  const stt = createReferencePlan({ kind: 'stt', directory: root, npmCli, platform: 'win32', arch: 'x64' });
  assert.deepEqual(stt.patch, { sttRuntime: root, sttModels: path.join(root, 'models') });
  const tts = createReferencePlan({ kind: 'tts', directory: root, python, platform: 'win32', arch: 'x64' });
  assert.deepEqual(tts.patch, { kokoroDir: root, python: path.join(root, 'venv-py313', 'Scripts', 'python.exe') });
  for (const plan of [stt, tts]) {
    assert.equal(plan.downloads.length, 2);
    for (const download of plan.downloads) {
      assert.match(download.url, /^https:\/\//);
      assert.ok(download.size > 0);
      assert.match(download.sha256, /^[a-f0-9]{64}$/);
    }
  }
});

test('plan pins match documented sizes and digests', () => {
 const expected = [[831538144,'09e6a65e7de377aa5b10bae24608bc6f8ca2ed04b3993ef10d4a02bcd9a82adf'],[1241056,'0d871a800c420fdd5d1b17a3aea4296d1c39608f0ff4a9295eb76457eb1c88e6'],[325505369,'beb0d1848dee9a49da392cc3df26958d46cfa35d321edf434f52949153f0df3a'],[28214398,'bca610b8308e8d99f32e6fe4197e7ec01679264efed0cac9140fe9c29f1fbf7d']];
 const plans = ['stt','tts'].map(kind => createReferencePlan({kind,directory:root,npmCli,python,platform:'win32',arch:'x64'}));
 assert.deepEqual(plans.flatMap(p => p.downloads.map(d => [d.size,d.sha256])), expected);
});

test('execution needs approval and rejects a modified plan', async () => {
  const plan = createReferencePlan({ kind: 'stt', directory: root, npmCli, platform: 'win32', arch: 'x64' });
  await assert.rejects(executeReferencePlan(plan));
  await assert.rejects(executeReferencePlan({ ...plan, directory: `${root}-changed` }, { approved: true }));
});

test('plans are deeply frozen and existing roots are never reused', async () => {
  const plan = createReferencePlan({ kind: 'stt', directory: path.resolve('.'), npmCli, platform: 'win32', arch: 'x64' });
  assert.ok(Object.isFrozen(plan.downloads[0]));
  await assert.rejects(executeReferencePlan(plan, { approved: true }, { runCommand() { throw Error('must not run'); } }));
});

test('installer failure retains only the new root and reports it', async () => {
  const parent = path.resolve('.local-test/voice-setup-engine');
  await fs.mkdir(parent, { recursive: true });
  const directory = path.join(parent, randomUUID());
  const plan = createReferencePlan({ kind: 'stt', directory, npmCli, platform: 'win32', arch: 'x64' });
  await assert.rejects(executeReferencePlan(plan, { approved: true }, { runCommand: async () => { throw Error('fixture failure'); } }), error => error.message.includes(directory) && error.message.includes('fixture failure'));
  assert.equal((await fs.stat(directory)).isDirectory(), true);
});

test('truncated downloads fail without committing the model', async () => {
  const parent = path.resolve('.local-test/voice-setup-engine');
  await fs.mkdir(parent, { recursive: true });
  const directory = path.join(parent, randomUUID());
  const plan = createReferencePlan({ kind: 'stt', directory, npmCli, platform: 'win32', arch: 'x64' });
  let calls = 0;
  await assert.rejects(executeReferencePlan(plan, { approved: true }, {
    runCommand: async () => {}, fetch: async url => { calls++; assert.equal(url, plan.downloads[0].url); return { ok: true, body: (async function* () { yield Buffer.from('short'); })() }; }
  }), /size or SHA-256 mismatch/);
  assert.equal(calls, 1);
  assert.deepEqual(await fs.readdir(path.join(directory, 'models')), []);
});

test('fixture downloads verify hashes, size and exclusive commit', async () => {
  const parent = path.resolve('.local-test/voice-setup-engine'); await fs.mkdir(parent, { recursive: true });
  const data = Buffer.from('fixture'); const sha256 = createHash('sha256').update(data).digest('hex');
  for (const mode of ['success', 'hash', 'overrun', 'existing', 'abort']) {
    const directory = path.join(parent, randomUUID());
    const plan = createReferencePlan({ kind: 'stt', directory, npmCli, platform: 'win32', arch: 'x64' });
    const controller = new AbortController(); let calls = 0;
    const progress = [];
    const deps = { pins: [0,1].map(() => ({ size: mode === 'overrun' ? 1 : data.length, sha256: mode === 'hash' ? '0'.repeat(64) : sha256 })),
      runCommand: async () => { if (mode === 'existing') await fs.writeFile(plan.downloads[0].destination, 'existing'); },
      fetch: async () => { calls++; return { ok: true, body: (async function* () { if (mode === 'abort') controller.abort(); yield data.subarray(0,3); yield data.subarray(3); })() }; } };
    if (mode === 'success') { assert.deepEqual(await executeReferencePlan(plan, { approved: true, signal: controller.signal, onProgress: message => progress.push(message) }, deps), plan.patch); assert.equal(calls, 2); assert.deepEqual(await fs.readFile(plan.downloads[0].destination), data); assert.equal(progress.filter(message => message.includes('SHA-256 matched')).length, 2); }
    else { await assert.rejects(executeReferencePlan(plan, { approved: true, signal: controller.signal }, deps)); assert.equal(calls, 1); const entries = await fs.readdir(path.join(directory,'models')); assert.deepEqual(entries, mode === 'existing' ? [path.basename(plan.downloads[0].destination)] : []); }
  }
});

test('redirect bodies are closed and HTTPS-only bounded redirects never commit a model', async () => {
 const parent = path.resolve('.local-test/voice-setup-engine'); await fs.mkdir(parent,{recursive:true});
 for (const location of ['http://example.test/insecure','https://example.test/loop']) {
  const directory=path.join(parent,randomUUID());
  const plan=createReferencePlan({kind:'stt',directory,npmCli,platform:'win32',arch:'x64'});
  let requests=0,cancelled=0;
  await assert.rejects(executeReferencePlan(plan,{approved:true},{runCommand:async()=>{},fetch:async()=>{
   requests++; return {status:302,headers:{get:()=>location},body:{cancel:async()=>{cancelled++;}}};
  }}),/redirect/i);
  assert.equal(requests,location.startsWith('http:')?1:6);
  assert.equal(cancelled,requests);
  assert.deepEqual(await fs.readdir(path.join(directory,'models')),[]);
 }
});

test('disabled components do not resolve runtime packages', async () => {
  const result = await validateVoiceSetup({ sttEnabled: false, ttsEnabled: false, ttsArgs: ['--dormant-draft'] }, {}, { runtimeRequire: () => { throw Error('unexpected'); } });
  assert.equal(result.ok, true);
});

test('custom backends check files and recorder without reference models', async () => {
 const file = path.resolve('tests/voice-setup.test.js'); const resolved = [];
 const result = await validateVoiceSetup({sttEnabled:true,ttsEnabled:true,sttAdapter:file,ttsCommand:file}, {}, {runtimeRequire: () => ({resolve: name => { resolved.push(name); }})});
 assert.equal(result.ok,true, result.errors.join('; '));
 assert.deepEqual(resolved,['@handy-computer/recorder','koffi']);
});

test('static validation reports its limits', async () => {
  const result = await validateVoiceSetup({});
  assert.equal(typeof result.ok, 'boolean');
  assert.ok(Array.isArray(result.errors));
  assert.match(result.notes.join(' '), /audio/i);
});
