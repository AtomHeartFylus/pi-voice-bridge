const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');

test('persisted STT adapter reaches the isolated capture worker without unrelated environment secrets', async () => {
  const { install } = await import('../voice-review.ts');
  const events = {}, shortcuts = {}, flags = {}; let launched, child;
  const adapter = path.resolve('external-stt.mjs');
  const pi = { on: (name, fn) => { events[name] = fn; }, registerFlag: (name, spec) => { flags[name] = spec.default; },
    getFlag: name => flags[name], registerShortcut: (name, spec) => { shortcuts[name] = spec.handler; }, registerCommand() {},
    sendUserMessage() { assert.fail('submission forbidden'); }, sendMessage() { assert.fail('submission forbidden'); } };
  const ctx = { mode:'tui', hasUI:true, isIdle:()=>true, hasPendingMessages:()=>false,
    sessionManager:{getSessionId:()=> 'backend-test', getLeafId:()=> 'leaf'},
    ui:{notify(){},setStatus(){},setWidget(){},getEditorText:()=>'',setEditorText(){},onTerminalInput:()=>()=>{} } };
  const secret = process.env.BACKEND_TEST_SECRET; process.env.BACKEND_TEST_SECRET='not-forwarded';
  try {
    install(pi, {settingsStore:{read:()=>({sttAdapter:adapter,sttOptions:{language:'de'}})}, spawn:(exe,args,options)=>{
      launched={exe,args,options}; child=new EventEmitter(); child.connected=true; child.kill=()=>true; child.send=()=>{}; return child;
    }});
    await events.session_start({},ctx); shortcuts.f6(ctx);
    assert.ok(launched, 'capture worker launched');
    assert.equal(launched.options.env.PI_VOICE_STT_ADAPTER,adapter);
    assert.deepEqual(JSON.parse(launched.options.env.PI_VOICE_STT_OPTIONS),{language:'de'});
    assert.equal(launched.options.env.BACKEND_TEST_SECRET,undefined);
    assert.equal(launched.options.shell,false);
  } finally {
    child?.emit('close',1,null); await events.session_shutdown?.({},ctx);
    if(secret===undefined)delete process.env.BACKEND_TEST_SECRET;else process.env.BACKEND_TEST_SECRET=secret;
  }
});
