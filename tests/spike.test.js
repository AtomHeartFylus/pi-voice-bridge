const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { speak, validate, POWERSHELL } = require('../spike/tts.js');

const payload = {text:'ciao', voice:'Elsa'};
function fakeSpawn(calls, kill = () => true) {
  return (exe, args, options) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdin.on('data', data => calls.push(data.toString('utf8')));
    child.kill = () => { child.killCount = (child.killCount || 0) + 1; return kill(child); };
    calls.push({ exe, args, options, child });
    return child;
  };
}
const turn = () => new Promise(resolve => setImmediate(resolve));
test('validate bounded explicit text and voice', () => {
  for (const p of [{text:'',voice:'Elsa'}, {text:'x'.repeat(1201),voice:'Elsa'}, {text:'ciao',voice:''}, {text:42,voice:'Elsa'}]) assert.throws(() => validate(p));
  assert.doesNotThrow(() => validate({text:'Città\nè',voice:'Microsoft Elsa Desktop'}));
});
test('payload is JSON stdin, never command, with shell disabled', async () => {
  const calls = [];
  const p = {text:'È\n$(esegui)', voice:'Microsoft Elsa Desktop'};
  const result = speak(p, {spawn: fakeSpawn(calls)});
  calls[0].child.emit('close', 0);
  await result;
  assert.equal(calls[0].exe, POWERSHELL);
  assert.equal(calls[0].options.shell, false);
  assert(!JSON.stringify(calls[0].args).includes(p.text));
  assert.deepEqual(JSON.parse(calls.slice(1).join('')), p);
});
test('abort waits for close and retains first stop reason', async () => {
  const calls = []; const controller = new AbortController();
  let settled = false;
  const result = speak(payload, {spawn:fakeSpawn(calls), signal:controller.signal, timeout:20, stopTimeout:200});
  const observed = result.then(() => { settled = true; }, () => { settled = true; });
  controller.abort();
  calls[0].child.stdin.emit('error', new Error('input'));
  controller.abort();
  await turn();
  assert.equal(calls[0].child.killCount, 1);
  assert.equal(settled, false, 'must not settle before child close');
  calls[0].child.emit('close', null);
  await assert.rejects(result, /Cancelled/);
  await observed;
});
test('kill false or throw reports explicit failure', async () => {
  for (const kill of [() => false, () => { throw new Error('denied'); }]) {
    const calls = []; const controller = new AbortController();
    const result = speak(payload, {spawn:fakeSpawn(calls, kill), signal:controller.signal, stopTimeout:30});
    controller.abort();
    await assert.rejects(result, /kill failed/i);
    assert.equal(calls[0].child.killCount, 1);
  }
});
test('timeout waits for close and reports timeout', async () => {
  const calls = [];
  let onKill;
  const killed = new Promise(resolve => { onKill = resolve; });
  const result = speak(payload, {spawn:fakeSpawn(calls, () => { onKill(); return true; }), timeout:5, stopTimeout:500});
  let settled = false;
  result.then(() => { settled = true; }, () => { settled = true; });
  await killed;
  await turn();
  assert.equal(settled, false);
  calls[0].child.emit('close', 0);
  await assert.rejects(result, /TTS timeout/);
});
test('missing close fails within stop confirmation limit', {timeout:1000}, async () => {
  const calls = []; const c = new AbortController();
  const result = speak(payload, {spawn:fakeSpawn(calls), signal:c.signal, timeout:10000, stopTimeout:10});
  c.abort();
  await assert.rejects(result, /Cancelled: stop not confirmed/);
  assert.equal(calls[0].child.killCount, 1);
  calls[0].child.emit('close', null);
});
test('spawn and process errors are reported', async () => {
  await assert.rejects(speak(payload, {spawn:() => { throw new Error('spawn'); }}), /TTS spawn failed/);
  const calls = [];
  const result = speak(payload, {spawn:fakeSpawn(calls), stopTimeout:100});
  calls[0].child.emit('error', new Error('process'));
  assert.equal(calls[0].child.killCount, 1);
  calls[0].child.emit('close', null);
  await assert.rejects(result, /TTS process error/);
});
test('stdin errors and synchronous write errors stop child and await close', async () => {
  for (const mode of ['event', 'throw']) {
    const calls = [];
    const spawn = fakeSpawn(calls);
    const result = speak(payload, {spawn:(...args) => {
      const child = spawn(...args);
      if (mode === 'throw') child.stdin.end = () => { throw new Error('write'); };
      return child;
    }, stopTimeout:100});
    if (mode === 'event') calls[0].child.stdin.emit('error', new Error('write'));
    let settled = false;
    result.then(() => { settled = true; }, () => { settled = true; });
    await turn();
    assert.equal(calls[0].child.killCount, 1);
    assert.equal(settled, false);
    calls[0].child.emit('close', null);
    await assert.rejects(result, /TTS input error/);
  }
});
test('nonzero exit is an error', async () => {
  const calls = [];
  const result = speak(payload, {spawn:fakeSpawn(calls)});
  calls[0].child.emit('close', 1);
  await assert.rejects(result, /TTS process failed/);
  assert.equal(calls[0].child.killCount, undefined);
});
test('already aborted does not spawn', async () => {
  const calls=[]; const c=new AbortController(); c.abort();
  await assert.rejects(speak(payload, {spawn:fakeSpawn(calls),signal:c.signal}), /Cancelled/);
  assert.equal(calls.length, 0);
});
