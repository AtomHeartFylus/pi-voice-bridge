const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const id = '12345678-1234-4123-8123-123456789abc';

test('closed control protocol round-trips only fixed verbs and metadata', async () => {
  const c = await import('../spike/voice-control-contract.mjs');
  for (const action of c.CONTROL_ACTIONS) assert.deepEqual(c.decodeControlRequest(c.encodeControlRequest(id, action)), { version: 1, requestId: id, action });
  for (const status of c.CONTROL_STATUSES) assert.deepEqual(c.decodeControlResponse(c.encodeControlResponse(id, status), id), { version: 1, requestId: id, status });
  for (const action of ['', 'start shell', 'prompt', undefined, 1]) assert.throws(() => c.encodeControlRequest(id, action));
  for (const status of ['', 'delivered', undefined, { text: 'private' }]) assert.throws(() => c.encodeControlResponse(id, status));
  assert.throws(() => c.decodeControlResponse(c.encodeControlResponse(id, 'idle'), '12345678-1234-4123-8123-000000000000'));
});

test('control frames reject excess, duplicate fields, text injection and malformed framing', async () => {
  const c = await import('../spike/voice-control-contract.mjs');
  const valid = c.encodeControlRequest(id, 'toggle').toString();
  for (const value of ['', valid.slice(0,-1), valid+valid, valid+' ', 'x'.repeat(513), valid.replace('"version":1', '"version":1,"version":1'), valid.replace('"version":1','"version":2'), valid.replace('"toggle"','"toggle","text":"private"'), valid.replace('"toggle"','"arbitrary"'), '[1,2]\n', 'null\n']) {
    assert.throws(() => c.decodeControlRequest(Buffer.from(value)), value.slice(0,80));
  }
});

test('hotkey client defaults to toggle and uses fixed safe output for every result', async () => {
  const { main } = await import('../spike/voice-hotkey.mjs');
  const cases = [['recording',0],['finishing',0],['cancel-requested',0],['idle',0],['busy',2],['unavailable',2],['timeout',3],['error',1]];
  for (const [status, code] of cases) {
    const calls=[], output=[];
    assert.equal(await main([], { request: async action => { calls.push(action); return status; }, output: line => output.push(line) }), code);
    assert.deepEqual(calls,['toggle']); assert.deepEqual(output,[JSON.stringify({status})]);
  }
  for (const action of ['cancel','status']) {
    const calls=[];
    assert.equal(await main([action], { request: async verb => { calls.push(verb); return 'idle'; }, output() {} }),0);
    assert.deepEqual(calls,[action]);
  }
});

test('invalid hotkey arguments never load or call the transport', async () => {
  const { main } = await import('../spike/voice-hotkey.mjs');
  for (const args of [['unknown'],['toggle','extra'],['--eval','bad'],['start']]) {
    const output=[];
    assert.equal(await main(args, { request: () => assert.fail('must not dispatch'), output: text => output.push(text) }),2);
    assert.deepEqual(output,[JSON.stringify({status:'error'})]);
  }
});

test('transport failures never echo input or retry; timeout remains an unknown outcome', async () => {
  const { main } = await import('../spike/voice-hotkey.mjs');
  for (const [errorCode, status, exit] of [['ENOENT','unavailable',2],['EACCES','unavailable',2],['ETIMEDOUT','timeout',3],['EBUSY','busy',2],['EPROTO','error',1]]) {
    let count=0; const output=[];
    const code=await main(['toggle'], { request: async () => { count++; throw Object.assign(Error('private contents'),{code:errorCode}); }, output: text => output.push(text) });
    assert.equal(code,exit); assert.equal(count,1); assert.deepEqual(output,[JSON.stringify({status})]);
  }
});

test('real CLI rejects an invalid verb before transport without audio or native IPC', () => {
  const p=spawnSync(process.execPath,[path.resolve(__dirname,'../spike/voice-hotkey.mjs'),'invalid'],{encoding:'utf8',timeout:5000});
  assert.equal(p.status,2); assert.equal(p.stdout.trim(),JSON.stringify({status:'error'})); assert.equal(p.stderr,'');
});
