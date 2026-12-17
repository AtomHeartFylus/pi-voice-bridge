const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
test('backend settings persistence, precedence and runtime serialization', async () => {
 const {createVoiceSettingsStore, resolveVoiceSettings, buildVoiceRuntimeEnv} = await import('../spike/voice-settings.mjs');
 const {runtimeConfig} = await import('../spike/runtime-config.mjs');
 const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-settings-')); try {
 const store = createVoiceSettingsStore({file:path.join(dir,'settings.json')});
 store.update({ttsArgs:['hello'], sttOptions:{model:'x'}});
 const effective = resolveVoiceSettings({stored:store.read(), legacy:{ttsCommand:path.resolve('bin')}, env:{PI_VOICE_STT_OPTIONS:'bad'}});
 assert.deepEqual(effective.sttOptions,{model:'x'}); assert.deepEqual(effective.ttsArgs,['hello']);
 const base = {}; const env = buildVoiceRuntimeEnv(effective,base); assert.deepEqual(base,{});
 assert.deepEqual(runtimeConfig(env).ttsArgs,['hello']); assert.deepEqual(runtimeConfig(env).sttOptions,{model:'x'});
 assert.throws(()=>resolveVoiceSettings({env:{PI_VOICE_STT_OPTIONS:'bad'}}));
 assert.throws(()=>resolveVoiceSettings({stored:{ttsArgs:[]},env:{}}));
 assert.throws(()=>store.update({ttsArgs:['\u0000']}));
 assert.throws(()=>store.update({sttOptions:JSON.parse('{"__proto__":1}')}));
 assert.throws(()=>store.update({ttsArgs:Array(33).fill('x')}));
 assert.throws(()=>store.update({sttOptions:{x:Infinity}}));
 assert.deepEqual(Object.keys(runtimeConfig({})).sort(), ['runtime','models','kokoro','python','controlHost'].sort());
 } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});
test('JSON UI saves and cancels', async () => {
 const {openVoiceSettings} = await import('../spike/voice-settings-ui.mjs');
 async function run(sequence) { let patch; const ctx={mode:'tui',hasUI:true,ui:{select:async (title,options)=>{const s=sequence.shift(); if(s===undefined)return undefined; const selected=options.find(x=>x===s||x.startsWith(s+' |')); assert.ok(selected,`Missing option ${s} in ${title}`); return selected;},input:async()=>sequence.shift(),notify:()=>{}}}; await openVoiceSettings(ctx,{file:'test',active:{},saved:{},save:async p=>{patch=p;return {active:{}};}}); return patch; }
 assert.deepEqual(await run(['Advanced backends','Speech-to-text (STT)','STT options','Edit value','{"x":1}','Back','Back','Review and save','Save changes']),{sttOptions:{x:1}});
 assert.equal(await run(['Advanced backends','Text-to-speech (TTS)','TTS arguments','Edit value','["x"]','Back','Back','Cancel']),undefined);
});
