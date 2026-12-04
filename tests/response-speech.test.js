const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');

async function fixture(t, options = {}) {
  const api = await import('../spike/response-speech.mjs');
  const timers = [], children = [], states = [];
  const setTimer = (fn, ms) => { const timer = { fn, ms, cleared: false }; timers.push(timer); return timer; };
  const clearTimer = timer => { if (timer) timer.cleared = true; };
  const spawn = (exe, args, opts) => {
    if (options.throwSpawn) throw Error('private failure');
    const child = new EventEmitter();
    child.stdout = new EventEmitter(); child.stdout.setEncoding = () => {};
    child.stdin = new EventEmitter(); child.stdin.end = bytes => { child.input = bytes; options.onWrite?.(child); };
    child.kill = () => { child.kills = (child.kills || 0) + 1; return true; };
    children.push({ child, exe, args, opts });
    return child;
  };
  const start = text => api.startSpeech(text, { spawn, setTimer, clearTimer, onState: state => states.push(state), env: { SystemRoot: 'C:\\Windows', TEMP: 'C:\\temp', PYTHONPATH: 'bad', NODE_OPTIONS: '--inspect', OPENAI_API_KEY: 'not-forwarded' } });
  const message = (child, type) => child.stdout.emit('data', `${JSON.stringify({ type })}\n`);
  const close = (child, code = 0, signal = null) => child.emit('close', code, signal);
  const complete = child => { for (const type of ['synthesizing', 'speaking', 'done']) message(child, type); close(child); };
  t.after(() => { for (const { child } of children) close(child, null, 'SIGTERM'); });
  return { api, timers, children, states, start, message, close, complete };
}

test('local Python receives response through stdin, isolated flags and minimal environment', async t => {
  const f = await fixture(t), text = 'Un file JSON. \\ Nessuna modifica al testo.\nSeconda riga.';
  const job = f.start(text), { child, exe, args, opts } = f.children[0];
  assert.match(exe, /[\\/]\.cache[\\/]kokoro[\\/]venv-py313[\\/]Scripts[\\/]python\.exe$/);
  assert.deepEqual(args.slice(0, 4), ['-I', '-B', '-X', 'utf8']);
  assert.match(args[4], /[\\/]spike[\\/]kokoro-speak\.py$/);
  assert.ok(!args.includes(text));
  assert.deepEqual(JSON.parse(child.input.toString('utf8')), { text });
  assert.equal(opts.shell, false); assert.equal(opts.windowsHide, true);
  assert.deepEqual(opts.stdio, ['pipe', 'pipe', 'ignore']);
  assert.deepEqual(opts.env, { SystemRoot: 'C:\\Windows', TEMP: 'C:\\temp', PATH: path.win32.join('C:\\Windows', 'System32') });
  assert.equal(f.api.speechBusy(), true);
  assert.throws(() => f.start('Seconda risposta'), /busy/);
  assert.equal(f.children.length, 1);
  f.complete(child);
  assert.deepEqual(await job.closed, { ok: true, reason: 'completed' });
  assert.deepEqual(f.states, ['synthesizing', 'speaking']);
  assert.equal(f.api.speechBusy(), false);
  assert.ok(f.timers.every(timer => timer.cleared));
});

test('a reloaded reader observes actual audio-owner close without stopping or restarting it', async t => {
  const f = await fixture(t); const job = f.start('Risposta in corso'); const child = f.children[0].child;
  const reloaded = await import('../spike/response-speech.mjs?exocom-close-observer');
  const observed = reloaded.waitSpeechIdle(); assert.equal(observed, job.closed);
  let closed = false; observed.then(() => { closed = true; }); await Promise.resolve();
  assert.equal(closed, false); assert.equal(child.kills, undefined); assert.equal(f.children.length, 1);
  f.complete(child); await observed; assert.equal(closed, true); assert.equal(reloaded.speechBusy(), false);
  await reloaded.waitSpeechIdle(); assert.equal(f.children.length, 1);
});

test('invalid responses fail before spawning, including boundaries and malformed Unicode', async t => {
  const f = await fixture(t);
  for (const value of [undefined, 7, '', ' \n\t ', 'x'.repeat(4097), 'x\0y', '\x1b[31m', '\x7f', '\x85', '\ud800']) {
    assert.throws(() => f.start(value));
  }
  assert.equal(f.children.length, 0);
  for (const value of ['x'.repeat(4096), '/voce', '!testo', 'Riga\n\tcon\r\nspazi', '😀']) {
    const job = f.start(value); f.complete(f.children.at(-1).child); assert.equal((await job.closed).ok, true);
  }
});

test('complete protocol and successful close are required; no API return is audibility proof', async t => {
  const f = await fixture(t);
  for (const types of [[], ['synthesizing'], ['synthesizing', 'speaking']]) {
    const job = f.start('Prova'), child = f.children.at(-1).child;
    for (const type of types) f.message(child, type);
    f.close(child);
    assert.equal((await job.closed).ok, false);
  }
  for (const [code, signal] of [[1, null], [null, 'SIGTERM']]) {
    const job = f.start('Prova'), child = f.children.at(-1).child;
    for (const type of ['synthesizing', 'speaking', 'done']) f.message(child, type);
    f.close(child, code, signal);
    assert.equal((await job.closed).ok, false);
  }
});

test('strict bounded status protocol rejects wrong order, fields, oversized and partial output', async t => {
  const f = await fixture(t);
  for (const data of ['{"type":"speaking"}\n', '{"type":"synthesizing","text":"private"}\n', 'not json\n', 'x'.repeat(2049), '{"type":"error"}\n', '{"type":"done"}']) {
    const job = f.start('Risposta'), child = f.children.at(-1).child;
    child.stdout.emit('data', data);
    f.close(child);
    assert.equal((await job.closed).ok, false);
    assert.equal(f.api.speechBusy(), false);
  }
  const job = f.start('Risposta'), child = f.children.at(-1).child;
  for (const type of ['synthesizing', 'synthesizing']) f.message(child, type);
  assert.equal(child.kills, 1);
  f.close(child);
  assert.equal((await job.closed).ok, false);
});

test('fragmented and coalesced ASCII status lines are decoded without reading text', async t => {
  const f = await fixture(t), job = f.start('Risposta'), child = f.children[0].child;
  child.stdout.emit('data', '{"type":"synthe');
  child.stdout.emit('data', 'sizing"}\n{"type":"speaking"}\n{"type":"done"}\n');
  f.close(child);
  assert.equal((await job.closed).ok, true);
});

test('stop retains exclusive ownership until actual close; no queue or retry', async t => {
  const f = await fixture(t), job = f.start('Risposta'), child = f.children[0].child;
  f.message(child, 'synthesizing'); f.message(child, 'speaking');
  const stopped = f.api.stopSpeech();
  assert.equal(child.kills, 1);
  const again = job.stop();
  assert.equal(child.kills, 1);
  assert.equal(f.api.speechBusy(), true);
  assert.throws(() => f.start('Vietato sovrapporre'));
  f.message(child, 'done'); // A late acknowledgement cannot turn cancellation into success.
  f.close(child, null, 'SIGTERM');
  assert.equal(await stopped, true); assert.equal(await again, true);
  assert.deepEqual(await job.closed, { ok: false, reason: 'cancelled' });
  assert.equal(f.api.speechBusy(), false);
});

test('unconfirmed stop reports false but does not release the child slot', async t => {
  const f = await fixture(t), job = f.start('Risposta'), child = f.children[0].child;
  const stopped = job.stop();
  const timer = f.timers.find(timer => timer.ms === 2000 && !timer.cleared);
  assert.ok(timer); timer.fn();
  assert.equal(await stopped, false);
  assert.equal(f.api.speechBusy(), true);
  assert.throws(() => f.start('Non partire'));
  f.close(child, null, 'SIGTERM'); await job.closed;
  assert.equal(f.api.speechBusy(), false);
  assert.equal(await f.api.stopSpeech(), true);
});

test('lifetime is finite and timeout never claims completed playback', async t => {
  const f = await fixture(t), job = f.start('Risposta'), child = f.children[0].child;
  const timer = f.timers.find(timer => timer.ms === 480000);
  assert.ok(timer); timer.fn();
  assert.equal(child.kills, 1); assert.equal(f.api.speechBusy(), true);
  f.close(child, null, 'SIGTERM');
  assert.deepEqual(await job.closed, { ok: false, reason: 'timeout' });
});

test('spawn, stream and child failures do not leak arguments or free ownership before close', async t => {
  const bad = await fixture(t, { throwSpawn: true });
  assert.throws(() => bad.start('Risposta'));
  assert.equal(bad.api.speechBusy(), false);
  const f = await fixture(t);
  for (const target of ['stdin', 'stdout', 'child']) {
    const job = f.start('Risposta'), child = f.children.at(-1).child;
    (target === 'child' ? child : child[target]).emit('error', Error('private'));
    assert.equal(child.kills, 1); assert.equal(f.api.speechBusy(), true);
    f.close(child, 1); assert.equal((await job.closed).ok, false);
    assert.equal(f.api.speechBusy(), false);
  }
});

test('batch progress and protocol failure retain ownership', async t => {
  const f = await fixture(t), progress = [], states = [];
  let c;
  const spawn = () => {
    c = new EventEmitter(); c.stdout = new EventEmitter(); c.stdout.setEncoding = () => {};
    c.stdin = new EventEmitter(); c.stdin.end = b => { c.input = b; }; c.kill = () => { c.killed = true; };
    f.children.push({child:c}); return c;
  };
  for (const v of [[], [''], ['x'.repeat(513)], Array(17).fill('x')]) assert.throws(() => f.api.startSpeechSegments(v));
  const start = () => f.api.startSpeechSegments(['uno','due'], {spawn, onProgress:n => progress.push(n), onState: state => states.push(state)});
  let job = start(); assert.deepEqual(JSON.parse(c.input), {segments:['uno','due']});
  assert.throws(() => f.start('occupied'));
  c.stdout.emit('data', '{"type":"synthesizing"}\n{"type":"speaking","index":0}\n');
  assert.deepEqual(progress, []);
  c.stdout.emit('data', '{"type":"segment-done","index":0}\n');
  assert.deepEqual(states, ['synthesizing', 'speaking', 'synthesizing'], 'completed playback must not look like speaking while the next segment is prepared');
  c.stdout.emit('data', '{"type":"speaking","index":1}\n{"type":"segment-done","index":1}\n{"type":"done"}\n');
  f.close(c); assert.deepEqual(await job.closed, {ok:true,reason:'completed',completedSegments:2});
  assert.deepEqual(progress,[1,2]);
  job = start(); c.stdout.emit('data','{"type":"synthesizing"}\n{"type":"speaking","index":0}\n{"type":"segment-done","index":0}\n');
  const stopped = job.stop(); assert.equal(f.api.speechBusy(),true); f.close(c,null,'SIGTERM'); await stopped;
  assert.deepEqual(await job.closed,{ok:false,reason:'cancelled',completedSegments:1});
  for (const bad of ['{"type":"speaking","index":1}', '{"type":"speaking","index":0,"index":0}', '{"type":"speaking","index":0,"extra":1}']) {
    job=start(); c.stdout.emit('data','{"type":"synthesizing"}\n'+bad+'\n');
    assert.equal(c.killed,true); assert.equal(f.api.speechBusy(),true); f.close(c); assert.equal((await job.closed).reason,'protocol');
  }
});

test('batch validates buffered acknowledgements after stop until close', async t => {
  const f = await fixture(t), progress = [];
  const spawn = () => {
    const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stdout.setEncoding = () => {};
    child.stdin = new EventEmitter(); child.stdin.end = () => {}; child.kill = () => true;
    f.children.push({ child }); return child;
  };
  for (const late of ['{"type":"segment-done","index":0}\n{"type":"speaking","index":1}\n{"type":"segment-done","index":1}\n{"type":"done"}\n',
    '{"type":"segment-done","index":1}\n', '{"type":']) {
    progress.length = 0;
    const job = f.api.startSpeechSegments(['uno', 'due'], { spawn, onProgress: n => progress.push(n) });
    const child = f.children.at(-1).child;
    child.stdout.emit('data', '{"type":"synthesizing"}\n{"type":"speaking","index":0}\n');
    const stopped = job.stop(); child.stdout.emit('data', late);
    assert.equal(f.api.speechBusy(), true); assert.throws(() => f.start('occupied'));
    f.close(child, null, 'SIGTERM'); assert.equal(await stopped, true);
    const result = await job.closed;
    if (late.includes('"index":0')) {
      assert.deepEqual(progress, [1, 2]);
      assert.deepEqual(result, { ok: false, reason: 'cancelled', completedSegments: 2 });
    } else {
      assert.deepEqual(progress, []); assert.deepEqual(result, { ok: false, reason: 'protocol', completedSegments: 0 });
    }
    assert.equal(f.api.speechBusy(), false);
  }
});

test('slot persists across module reload and an old close cannot affect a replacement', async t => {
  const f = await fixture(t), job = f.start('Prima'), child = f.children[0].child;
  const reloaded = await import(`../spike/response-speech.mjs?reload=${Date.now()}`);
  assert.equal(reloaded.speechBusy(), true);
  const stopped = reloaded.stopSpeech(); f.close(child, null, 'SIGTERM');
  assert.equal(await stopped, true); await job.closed;
  const next = f.start('Dopo chiusura');
  f.close(child); assert.equal(reloaded.speechBusy(), true);
  f.complete(f.children[1].child); assert.equal((await next.closed).ok, true);
});
