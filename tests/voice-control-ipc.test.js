const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { randomUUID } = require('node:crypto');
const tick = () => new Promise(resolve => setImmediate(resolve));

function fakeChild() {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.kill = () => { child.killed = true; };
  child.close = code => child.emit('close', code);
  return child;
}
function envelope(child, value) { child.stdout.write(`${JSON.stringify(value)}\n`); }

test('rejects invalid action before starting a helper', async () => {
  const { requestVoiceControl } = await import('../spike/voice-control-ipc.mjs');
  let called = false;
  await assert.rejects(requestVoiceControl('arbitrary-command', { spawn() { called = true; } }));
  assert.equal(called, false);
});

test('rejects invalid probe suffix before starting helper', async () => {
  const { requestVoiceControl } = await import('../spike/voice-control-ipc.mjs');
  let called = false;
  await assert.rejects(requestVoiceControl('status', { endpointSuffix: 'production', spawn() { called = true; } }));
  assert.equal(called, false);
});

test('missing helper rejects startup without invoking command handler', async () => {
  const { createControlReceiver } = await import('../spike/voice-control-ipc.mjs');
  let called = false, closed;
  const spawn = (...args) => {
    const child = require('node:child_process').spawn(...args);
    closed = new Promise(resolve => child.once('close', resolve));
    return child;
  };
  await assert.rejects(createControlReceiver({ onCommand() { called = true; }, spawn, executablePath: 'Z:\\voice-control-nonexistent\\host.exe' }));
  assert.equal(called, false);
  await closed;
});

test('cancel aborts pending command and ownership remains until child close', async () => {
  const { createControlReceiver } = await import('../spike/voice-control-ipc.mjs');
  const { encodeControlRequest } = await import('../spike/voice-control-contract.mjs');
  const child = fakeChild();
  let signal;
  const opening = createControlReceiver({ spawn: () => child, onCommand(action, context) { signal = context.signal; return new Promise(() => {}); } });
  envelope(child, { kind: 'ready' });
  const receiver = await opening;
  const conn = randomUUID();
  envelope(child, { kind: 'request', id: conn, frame: encodeControlRequest(randomUUID(), 'status').toString('base64') });
  await tick();
  assert.equal(signal.aborted, false);
  envelope(child, { kind: 'cancel', id: conn });
  assert.equal(signal.aborted, true);
  const closing = receiver.close();
  await assert.rejects(createControlReceiver({ onCommand() {}, spawn: () => fakeChild() }));
  child.close(0);
  await closing;
});

test('no command is dispatched after receiver shutdown starts', async () => {
  const { createControlReceiver } = await import('../spike/voice-control-ipc.mjs');
  const { encodeControlRequest } = await import('../spike/voice-control-contract.mjs');
  const child=fakeChild(); let calls=0;
  const opening=createControlReceiver({spawn:()=>child,onCommand:()=>{calls++;return 'idle';}});
  envelope(child,{kind:'ready'});const receiver=await opening;
  const closing=receiver.close();
  envelope(child,{kind:'request',id:randomUUID(),frame:encodeControlRequest(randomUUID(),'toggle').toString('base64')});
  await tick(); child.close(0); await closing; assert.equal(calls,0);
});

test('client response must match generated request id', async () => {
  const { requestVoiceControl } = await import('../spike/voice-control-ipc.mjs');
  const { encodeControlResponse } = await import('../spike/voice-control-contract.mjs');
  const child = fakeChild();
  const result = requestVoiceControl('status', { spawn: () => child });
  child.stdout.write(encodeControlResponse(randomUUID(), 'idle'));
  child.close(0);
  await assert.rejects(result);
});

test('client timeout is explicit and never retries or waits forever for child close', async () => {
  const { requestVoiceControl } = await import('../spike/voice-control-ipc.mjs');
  const child=fakeChild(); let starts=0;
  await assert.rejects(requestVoiceControl('toggle',{clientTimeoutMs:10,spawn:()=>{starts++;return child;}}),{code:'ETIMEDOUT'});
  assert.equal(starts,1); assert.equal(child.killed,true); child.close(null);
});

test('unconfirmed receiver shutdown rejects boundedly but retains ownership until close', async () => {
  const { createControlReceiver } = await import('../spike/voice-control-ipc.mjs');
  const child=fakeChild();
  const opening=createControlReceiver({closeTimeoutMs:20,spawn:()=>child,onCommand:()=> 'idle'});
  envelope(child,{kind:'ready'}); const receiver=await opening;
  try {
    await assert.rejects(receiver.close(),{code:'ETIMEDOUT'});
    assert.equal(child.killed,true);
    await assert.rejects(createControlReceiver({onCommand:()=> 'idle',spawn:()=>assert.fail('slot must remain owned')}));
  } finally { child.close(0); }
  await receiver.close();
});

test('native builder stages an owned output and never publishes a compiler failure', async () => {
  const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
  const { buildVoiceControl } = await import('../scripts/build-voice-control.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'voice-native-build-'));
  try {
    const compiler = path.join(root,'compiler.exe'), source = path.join(root,'host.cs'), outputDir = path.join(root,'output');
    fs.writeFileSync(compiler,'fake'); fs.writeFileSync(source,'// fixture');
    const calls=[];
    buildVoiceControl({outputDir,compiler,source,run:(exe,args,opts)=>{calls.push({exe,args,opts});fs.writeFileSync(args.find(a=>a.startsWith('/out:')).slice(5),'fixture binary');return{status:0};}});
    assert.equal(calls.length,1); assert.equal(calls[0].opts.shell,false); assert.ok(calls[0].args.includes('/target:exe'));
    const target = path.join(outputDir,'voice-control-host.exe'); assert.equal(fs.readFileSync(target,'utf8'),'fixture binary');
    assert.throws(()=>buildVoiceControl({outputDir,compiler,source,run:()=>({status:1,stderr:'failure'})}));
    assert.equal(fs.readFileSync(target,'utf8'),'fixture binary');
    const unknown=path.join(root,'unknown');fs.mkdirSync(unknown);
    assert.throws(()=>buildVoiceControl({outputDir:unknown,compiler,source,run:()=>assert.fail('do not compile')}));
  } finally { fs.rmSync(root,{recursive:true,force:true}); }
});

test('native builder rejects relative paths and missing compiler before output writes', async () => {
  const { buildVoiceControl } = await import('../scripts/build-voice-control.mjs');
  assert.throws(()=>buildVoiceControl({outputDir:'relative',compiler:'relative',source:'relative'}));
});
