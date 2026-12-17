import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { openVoiceConfig, LABELS } from '../spike/voice-config-ui.mjs';
import { createVoiceSettingsStore, resolveVoiceSettings } from '../spike/voice-settings.mjs';
import { createReferencePlan, executeReferencePlan } from '../spike/voice-setup.mjs';
const resolvePatch=(initial,patch,env={})=>{const stored=structuredClone(initial);for(const [key,value] of Object.entries(patch)){if(value===null) delete stored[key];else stored[key]=value;}return resolveVoiceSettings({stored,env});};

test('existing STT is saved only after consent and static validation', async () => {
  const calls = []; const answers = [LABELS.stt, LABELS.existing, '/runtime', '/models', LABELS.clear, true];
  const ctx = {mode:'tui',hasUI:true,ui:{select:async title=>title.startsWith('Review setup plan')?'Continue':answers.shift(),input:async()=>answers.shift(),confirm:async()=>answers.shift(),notify:()=>{}}};
  await openVoiceConfig(ctx,{file:'/settings',prepare:async p=>(calls.push(['prepare',p]),p),validate:async e=>(calls.push(['validate',e]),{ok:true,errors:[],notes:[]}),save:async p=>(calls.push(['save',p]),{}),planReference:()=>{throw Error('unexpected')},executeReference:()=>{throw Error('unexpected')}});
  assert.deepEqual(calls.map(x=>x[0]),['prepare','prepare','validate','save']);
  assert.deepEqual(calls[0][1],{sttEnabled:true,ttsEnabled:false,sttRuntime:'/runtime',sttModels:'/models',sttAdapter:null,sttOptions:{}});
});
test('TTS-only explains ordinary typed-reply limitations before backend paths or approval', async () => {
 const dialogs=[],effects=[];
 const ctx={mode:'tui',hasUI:true,ui:{select:async(title,choices)=>{dialogs.push({title,choices});return dialogs.length===1?LABELS.tts:undefined;},input:()=>assert.fail('no paths before disclosure'),confirm:()=>assert.fail('no approval before disclosure'),notify(){}}};
 await openVoiceConfig(ctx,{file:'/settings',prepare:()=>effects.push('prepare'),planReference:()=>effects.push('plan'),executeReference:()=>effects.push('execute'),save:()=>effects.push('save')});
 assert.equal(dialogs.length,2); assert.match(dialogs[1].title,/ordinary Pi typed replies/);
 assert.ok(dialogs[1].choices.includes('Continue backend-only preparation'));
 assert.ok(dialogs[1].choices.includes('Choose another mode')); assert.ok(dialogs[1].choices.includes('Cancel'));
 assert.deepEqual(effects,[]);
});

for (const [name, speechContext, snapshot, pending] of [
 ['plain Pi', {}, 'active runtime unavailable', false],
 ['reader off', {ownerVerified:true,runtimeAvailable:true,activeReader:false,activeTts:true}, 'reader not active', false],
 ['reader on', {ownerVerified:true,runtimeAvailable:true,activeReader:true,activeTts:true}, 'reader enabled with active TTS', false],
 ['runtime unavailable', {ownerVerified:true,runtimeAvailable:false,activeReader:true,activeTts:true}, 'active runtime unavailable', false],
 ['unavailable runtime with desired reader', {ownerVerified:true,runtimeAvailable:false,activeReader:false,activeTts:false,desiredReader:true}, 'active runtime unavailable', false],
 ['pending reader', {ownerVerified:true,runtimeAvailable:true,activeReader:false,activeTts:true,desiredReader:true,readerSelected:true}, 'reader not active', true],
 ['unselected process', {runtimeAvailable:true,activeReader:false,activeTts:true,desiredReader:false,readerSelected:false}, 'reader not active; process not selected', false],
 ['selected but not active', {runtimeAvailable:true,activeReader:false,activeTts:true,desiredReader:false,readerSelected:true}, 'reader not active; process selected', false],
 ['selected and active', {runtimeAvailable:true,activeReader:true,activeTts:true,desiredReader:true,readerSelected:true}, 'reader enabled with active TTS', false],
 ['pending reader and inactive TTS share one line', {runtimeAvailable:true,activeReader:false,activeTts:false,desiredReader:true,readerSelected:true}, 'reader not active', true],
 ['TTS off', {ownerVerified:true,runtimeAvailable:true,activeReader:true,activeTts:false}, 'reader not active', false],
]) test(`TTS disclosure snapshot: ${name}`, async () => {
 const r=await run([...paths.customTTS,true],{callbacks:{speechContext}});
 const title=r.dialogs[1][1];
 assert.match(title,new RegExp(snapshot));
 assert.equal(title.includes('preference reload pending'),pending);
 assert.ok(title.split('\n').length<=8); assert.ok(title.split('\n').every(line=>[...line].length<=64));
 assert.deepEqual(r.result,{sttEnabled:false,ttsEnabled:true,ttsCommand:'/bin/tts',ttsArgs:[],ttsOptions:{}});
});
test('TTS disclosure cancel and choose another mode precede backend effects', async () => {
 for (const choice of [LABELS.cancel,undefined]) {
  const r=await run([LABELS.tts,choice]);
  assert.equal(r.dialogs.length,2); assert.deepEqual(r.events,[]);
 }
 const r=await run([LABELS.tts,LABELS.chooseMode,...paths.existingSTT,true]);
 assert.equal(r.dialogs[2][1],'Voice modes'); assert.equal(r.result.sttEnabled,true); assert.equal(r.result.ttsEnabled,false);
});

test('dialogs receive abort signal and no-UI names the real command', async () => {
 const controller = new AbortController(); let options; const notices=[];
 await openVoiceConfig({mode:'tui',hasUI:true,ui:{select:async (...args)=>(options=args[2],undefined),notify:(...x)=>notices.push(x)}},{signal:controller.signal});
 assert.equal(options?.signal,controller.signal);
 await openVoiceConfig({mode:'rpc',hasUI:false,ui:{notify:(...x)=>notices.push(x)}},{});
 assert.match(notices.at(-1)[0],/\/voice-bridge config/);
});
const paths = {
 existingSTT:[LABELS.stt,LABELS.existing,'/runtime','/models',LABELS.clear],
 customSTT:[LABELS.stt,LABELS.custom,'/runtime','/adapter.mjs',LABELS.clear],
 existingTTS:[LABELS.tts,LABELS.backendOnly,LABELS.existing,'/kokoro','/python',LABELS.clear],
 customTTS:[LABELS.tts,LABELS.backendOnly,LABELS.custom,'/bin/tts',LABELS.clear,LABELS.clear],
 both:[LABELS.both,LABELS.existing,'/runtime','/models',LABELS.clear,LABELS.custom,'/bin/tts',LABELS.clear,LABELS.clear],
 install:[LABELS.both,LABELS.install,'/stt','/npm.js',LABELS.clear,LABELS.install,'/tts','/python',LABELS.clear]
};
async function run(answers, overrides = {}) {
 const events=[], notices=[], dialogs=[], callbackErrors=[], controller=overrides.controller ?? new AbortController();
 const capture=fn=>async(...args)=>{try{return await fn(...args);}catch(error){if(error?.code==='ERR_ASSERTION') callbackErrors.push(error);throw error;}};
 const ui={notify:(...args)=>notices.push(args)};
 for (const type of ['select','input','confirm','editor']) ui[type]=capture(async (...args)=>{
   dialogs.push([type,...args]);
   if (type==='editor') assert.equal(args.length,2,'host editor has no dialog-options parameter');
   else assert.equal(args[2]?.signal,controller.signal);
   if (args[0].startsWith('Review setup plan')) return overrides.review ? overrides.review(args,dialogs.length) : 'Continue';
   if (overrides.dialog) return overrides.dialog(type,args,dialogs.length,answers);
   return answers.shift();
 });
 const callbacks={file:'/settings',signal:controller.signal,
  planReference:async ({kind,directory})=>({kind,directory,patch:kind==='stt'?{sttRuntime:'/runtime',sttModels:'/models'}:{kokoroDir:'/kokoro',python:'/python'},summary:{url:'https://example.test/a',size:42,hash:'abc',version:'v1',command:'run',license:'MIT'}}),
  prepare:async p=>(events.push('prepare'),p),
  executeReference:async (p,o)=>{events.push(`execute:${p.kind}`); assert.equal(o.approved,true); assert.equal(o.signal,controller.signal);},
  validate:async ()=>(events.push('validate'),{ok:true,notes:['note-visible']}),
  save:p=>(events.push('save'),p), ...overrides.callbacks};
 for(const key of ['prepare','planReference','executeReference','validate','save','checkReviewed','describeReviewed']) if(typeof callbacks[key]==='function') callbacks[key]=capture(callbacks[key]);
 const result=await openVoiceConfig({mode:'tui',hasUI:true,ui},callbacks);
 if(callbackErrors.length) throw callbackErrors[0];
 if(!overrides.allowErrors) assert.equal(notices.some(([,level])=>level==='error'),false,`Unexpected UI error: ${JSON.stringify(notices)}`);
 return {events,notices,dialogs,result};
}
async function referenceFixture(t) {
 const agent = await fs.mkdtemp(path.join(os.tmpdir(), 'voice-reference-proposals-'));
 t.after(() => fs.rm(agent,{recursive:true,force:true}));
 const file = path.join(agent, 'isolated-settings.json');
 const parent = path.join(agent, 'voice-bridge');
 const stt = path.join(parent, 'stt-runtime'), tts = path.join(parent, 'kokoro');
 const store = createVoiceSettingsStore({file});
 const initial = {autoSend:true, finalReaderEnabled:false, sttRuntime:path.join(agent,'old-stt'), kokoroDir:path.join(agent,'old-tts')};
 store.update(initial);
 const original = await fs.readFile(file);
 const planned = [], effects = [];
 const data = Buffer.from('fake model');
 const pin = {size:data.length, sha256:createHash('sha256').update(data).digest('hex')};
 const callbacks = {file, initial,
  planReference: request => {
   const plan = createReferencePlan({...request,platform:'win32',arch:'x64'});
   planned.push(plan); return plan;
  },
  executeReference: (plan, options) => executeReferencePlan(plan, options, {
   runCommand: async () => { effects.push(`command:${plan.kind}`); },
   fetch: async () => { effects.push(`download:${plan.kind}`); return {ok:true,body:[data]}; },
   pins:[pin,pin],
  }),
  validate: async () => ({ok:true}),
  save: patch => store.update(patch),
 };
 return {agent, file, parent, stt, tts, store, initial, original, planned, effects, callbacks, data};
}
const bothProposals = [LABELS.both,LABELS.install,'',process.execPath,LABELS.sttEnglish,LABELS.install,'',process.execPath,LABELS.english];

for (const stop of ['open', 'review', 'decline', 'approve']) test(`ON3 both reference proposals: ${stop}`, async t => {
 const f = await referenceFixture(t);
 const untouched = async () => {
  assert.deepEqual(await fs.readdir(f.agent),[path.basename(f.file)]);
  assert.deepEqual(await fs.readFile(f.file),f.original);
  assert.deepEqual(f.effects,[]);
 };
 const r = await run(stop==='open' ? [undefined] : [...bothProposals,stop==='approve'], {
  callbacks:f.callbacks,
  review:async () => { await untouched(); return stop==='review' ? 'Cancel' : 'Continue'; },
  dialog:async (type,args,_index,answers) => {
   if (args[0]==='Voice modes' || type==='confirm') await untouched();
   if (type==='input' && args[0].includes('new absolute directory')) {
    const kind = args[0].startsWith('stt') ? 'stt' : 'tts';
    assert.deepEqual(args.slice(0,2),[`${kind} new absolute directory — leave blank to use:\n${f[kind]}`,f[kind]]);
   }
   return answers.shift();
  },
 });
 if (stop==='open') { await untouched(); assert.equal(f.planned.length,0); return; }
 assert.deepEqual(r.dialogs.filter(([type,title])=>type==='input' && title.includes('new absolute directory')).map(([,,placeholder])=>placeholder),[f.stt,f.tts]);
 assert.deepEqual(f.planned.map(p=>p.directory),[f.stt,f.tts]);
 assert.equal(f.planned[0].patch.sttModels,path.join(f.stt,'models'));
 if (stop!=='approve') { await untouched(); return; }
 assert.deepEqual((await fs.readdir(f.parent)).sort(),['kokoro','stt-runtime']);
 for (const plan of f.planned) for (const model of plan.downloads) assert.deepEqual(await fs.readFile(model.destination),f.data);
 assert.deepEqual(f.store.read(), {...f.initial, sttRuntime:f.stt, sttModels:path.join(f.stt,'models'), kokoroDir:f.tts,
  python:path.join(f.tts,'venv-py313','Scripts','python.exe'), sttEnabled:true, ttsEnabled:true,
  sttOptions:{language:'en'},ttsOptions:{language:'en-us',voice:'af_heart'}});
});

for (const kind of ['stt','tts']) test(`ON3 plan creates only the absent shared parent and only after approval (${kind} first)`, async t => {
 const f = await referenceFixture(t);
 const request = {kind,directory:f[kind],npmCli:process.execPath,python:process.execPath,settingsFile:f.file};
 const plan = f.callbacks.planReference(request);
 await assert.rejects(f.callbacks.executeReference(plan,{approved:false}),/Approved original plan required/);
 const signal = AbortSignal.abort();
 await assert.rejects(f.callbacks.executeReference(plan,{approved:true,signal}),/aborted/i);
 await assert.rejects(fs.lstat(f.parent),{code:'ENOENT'});
 assert.deepEqual(f.effects,[]);
 await f.callbacks.executeReference(plan,{approved:true});
 assert.deepEqual(await fs.readdir(f.parent),[path.basename(f[kind])]);
 assert.deepEqual(await fs.readFile(plan.downloads[0].destination),f.data);
 assert.deepEqual(await fs.readFile(f.file),f.original);
});

for (const kind of ['stt','tts']) test(`ON3 ${kind} rejects an existing proposed root without overwriting it`, async t => {
 const f = await referenceFixture(t);
 const answers = kind==='stt' ? [LABELS.stt,LABELS.install,'',process.execPath,LABELS.clear] : [LABELS.tts,LABELS.backendOnly,LABELS.install,'',process.execPath,LABELS.clear];
 const r = await run([...answers,true],{callbacks:f.callbacks,allowErrors:true,dialog:async (type,_args,_index,pending) => {
  if (type==='confirm') {
   // Occupy the slot only after the plan has been reviewed.
   await fs.mkdir(f.parent); await fs.mkdir(f[kind]); await fs.writeFile(path.join(f[kind],'keep.txt'),'unchanged');
  }
  return pending.shift();
 }});
 assert.equal(f.planned[0]?.directory,f[kind]);
 assert.ok(r.notices.some(([message,level])=>level==='error' && message.includes('EEXIST')),JSON.stringify(r.notices));
 assert.deepEqual(await fs.readdir(f[kind]),['keep.txt']);
 assert.equal(await fs.readFile(path.join(f[kind],'keep.txt'),'utf8'),'unchanged');
 assert.deepEqual(await fs.readFile(f.file),f.original);
 assert.deepEqual(f.effects,[]);
});

for (const mode of ['explicit', 'missing manual parent', 'linked proposal parent']) test(`ON3 ${mode}`, async t => {
 const f = await referenceFixture(t);
 const target = mode==='explicit' ? path.join(f.agent,'chosen-root') : mode==='missing manual parent' ? path.join(f.agent,'not-created','chosen-root') : '';
 const other = path.join(f.agent,'other');
 if (mode==='linked proposal parent') {
  await fs.mkdir(other);
  await fs.symlink(other,f.parent,process.platform==='win32'?'junction':'dir');
 }
 const r = await run([LABELS.stt,LABELS.install,target,process.execPath,LABELS.clear,true],{callbacks:f.callbacks,allowErrors:mode!=='explicit'});
 if (mode==='explicit') {
  assert.equal(f.store.read().sttRuntime,target);
  assert.deepEqual(await fs.readFile(f.planned[0].downloads[0].destination),f.data);
  await assert.rejects(fs.lstat(f.parent),{code:'ENOENT'});
 } else {
  assert.equal(f.planned[0]?.directory,target || f.stt);
  assert.ok(r.notices.some(([message,level])=>level==='error' && (mode==='linked proposal parent' ? /not a real directory/i.test(message) : message.includes('ENOENT'))),JSON.stringify(r.notices));
  assert.deepEqual(await fs.readFile(f.file),f.original);
  assert.deepEqual(f.effects,[]);
  if (mode==='linked proposal parent') assert.deepEqual(await fs.readdir(other),[]);
  else await assert.rejects(fs.lstat(path.dirname(target)),{code:'ENOENT'});
 }
});

for (const [name, inputs] of Object.entries(paths)) {
 test(`${name}: success and cancellation at every dialog`, async ()=>{
  const success=await run([...inputs,true]);
  assert.deepEqual(success.events, name==='install'?['prepare','execute:stt','execute:tts','prepare','validate','save']:['prepare','prepare','validate','save']);
  assert.ok(success.notices.some(([s])=>s.includes('note-visible')));
  for (let i=0;i<=inputs.length;i++) {
   const r=await run([...inputs.slice(0,i),undefined]);
   assert.equal(r.events.includes('save'),false,`dialog ${i}`);
   assert.equal(r.events.some(e=>e.startsWith('execute')),false,`dialog ${i}`);
  }
  if (name==='customTTS') assert.deepEqual(success.result.ttsArgs,[]);
  if (name==='install') {
   const summary=success.dialogs.filter(d=>d[1].startsWith('Review setup plan')).map(d=>d[1]).join('\n');
   for (const text of ['https://example.test/a','42','abc','v1','run','MIT','USER','secret','reload']) assert.ok(summary.includes(text),text);
   assert.equal(success.result.sttAdapter,null); assert.equal(success.result.ttsCommand,null);
  }
 });
}
for (const [label, expected] of [
 ['English', {language:'en'}],
 ['Italian', {language:'it'}],
]) for (const backend of [LABELS.existing,LABELS.install]) test(`Whisper ${backend}: ${label} is reviewed and saved without JSON editing`, async () => {
 const inputs=[LABELS.stt,backend,'/runtime',backend===LABELS.install?'/npm.js':'/models',label];
 const r=await run([...inputs,true]);
 assert.deepEqual(r.result.sttOptions,expected);
 assert.equal(r.result.sttAdapter,null);
 assert.equal(r.result.ttsEnabled,false);
 assert.equal(r.dialogs.some(d=>d[0]==='editor'),false);
 const menu=r.dialogs.find(d=>d[0]==='select' && d[2].includes(label));
 assert.ok(menu); assert.equal(menu[2][0],'English','English is first for a new reference backend');
 assert.match(menu[1],/Whisper language presets/);
 const review=r.dialogs.filter(d=>d[1].startsWith('Review setup plan')).map(d=>d[1]).join('\n');
 assert.ok(review.includes(`"language": "${expected.language}"`));
 assert.deepEqual(r.events,backend===LABELS.install?['prepare','execute:stt','prepare','validate','save']:['prepare','prepare','validate','save']);
 for (let i=0;i<=inputs.length;i++) {
  const cancelled=await run([...inputs.slice(0,i),undefined]);
  assert.equal(cancelled.events.includes('save'),false,`cancel dialog ${i}`);
  assert.equal(cancelled.events.some(e=>e.startsWith('execute:')),false);
 }
 const declined=await run([...inputs,false]);
 assert.deepEqual(declined.events,['prepare']);
});

for (const source of ['saved','environment']) test(`Whisper presets preserve ${source} options unless deliberately replaced`, async () => {
 const values={sttRuntime:'/runtime',sttModels:'/models',sttOptions:{language:'fr'}};
 const initial=source==='saved'?structuredClone(values):{};
 const preview={values:structuredClone(values),sources:{sttRuntime:source,sttModels:source,sttOptions:source}};
 const kept=await run([LABELS.stt,LABELS.existing,'','',LABELS.keep,true],{callbacks:{initial,preview}});
 assert.deepEqual(kept.result,{sttEnabled:true,ttsEnabled:false,sttAdapter:null});
 const menu=kept.dialogs.find(d=>d[0]==='select' && d[2].includes('English'));
 assert.ok(menu); assert.equal(menu[2][0],LABELS.keep);
 const replaced=await run([LABELS.stt,LABELS.existing,'','','English',true],{callbacks:{initial,preview}});
 assert.deepEqual(replaced.result.sttOptions,{language:'en'});
 assert.deepEqual(preview.values,values); assert.deepEqual(initial,source==='saved'?values:{});
});

test('Both mode offers independent English presets for Whisper and Kokoro without changing automation', async () => {
 const initial={autoSend:false,readerEnabled:false,orchestratorEnabled:false,busySteering:true};
 const r=await run([LABELS.both,LABELS.existing,'/runtime','/models','English',LABELS.existing,'/kokoro','/python','English (US) — Heart',true],{callbacks:{initial,prepare:p=>resolvePatch(initial,p)}});
 assert.deepEqual(r.result,{sttEnabled:true,ttsEnabled:true,sttRuntime:'/runtime',sttModels:'/models',sttAdapter:null,sttOptions:{language:'en'},kokoroDir:'/kokoro',python:'/python',ttsCommand:null,ttsOptions:{language:'en-us',voice:'af_heart'}});
 const effective=resolvePatch(initial,r.result);
 for (const key of ['autoSend','busySteering']) {
  assert.ok(!Object.hasOwn(r.result,key)); assert.equal(effective[key],initial[key]);
 }
 // Legacy stored values stay untouched but are inert: never effective, never translated.
 for (const key of ['readerEnabled','orchestratorEnabled']) { assert.ok(!Object.hasOwn(r.result,key)); assert.ok(!Object.hasOwn(effective,key)); }
 assert.deepEqual([effective.finalReaderEnabled,effective.remoteControlEnabled],[false,false]);
});

test('Whisper presets are not offered to custom STT or any TTS backend', async () => {
 for (const inputs of [paths.customSTT,paths.existingTTS,paths.customTTS]) {
  const r=await run([...inputs,true]);
  for (const d of r.dialogs.filter(d=>d[0]==='select')) {
   assert.ok(!d[2].includes('English')); assert.ok(!d[2].includes('Italian'));
  }
 }
});

test('Whisper reference options retain advanced Edit, Clear and Inherit', async () => {
 const initial={sttRuntime:'/runtime',sttModels:'/models',sttOptions:{language:'fr'}};
 const edited=await run([LABELS.stt,LABELS.existing,'','',LABELS.edit,'{"language":"de"}',true],{callbacks:{initial}});
 assert.deepEqual(edited.result.sttOptions,{language:'de'});
 const cleared=await run([LABELS.stt,LABELS.existing,'','',LABELS.clear,true],{callbacks:{initial}});
 assert.deepEqual(cleared.result.sttOptions,{});
 const inherited=await run([LABELS.stt,LABELS.existing,'','',LABELS.inherit,true],{callbacks:{initial,prepare:p=>resolvePatch(initial,p,{PI_VOICE_STT_OPTIONS:'{"language":"de"}'})}});
 assert.equal(inherited.result.sttOptions,null);
 const review=inherited.dialogs.filter(d=>d[1].startsWith('Review setup plan')).map(d=>d[1]).join('\n');
 assert.match(review,/"language": "de"/); assert.doesNotMatch(review,/"language": "fr"/);
});

for (const [label, expected] of [
 ['English (US) — Heart', {language:'en-us',voice:'af_heart'}],
 ['Italian — Nicola', {language:'it',voice:'im_nicola'}],
]) for (const backend of [LABELS.existing,LABELS.install]) test(`Kokoro ${backend}: ${label} is reviewed and saved without JSON editing`, async () => {
 const inputs=[LABELS.tts,LABELS.backendOnly,backend,'/kokoro','/python',label];
 const r=await run([...inputs,true]);
 assert.deepEqual(r.result.ttsOptions,expected);
 assert.equal(r.result.ttsCommand,null);
 assert.equal(r.dialogs.some(d=>d[0]==='editor'),false,'presets need no JSON input');
 const menu=r.dialogs.find(d=>d[0]==='select' && d[2].includes(label));
 assert.ok(menu,'reference options must offer the preset');
 assert.equal(menu[2][0],'English (US) — Heart','English is the first fresh-setup choice');
 const review=r.dialogs.filter(d=>d[1].startsWith('Review setup plan')).map(d=>d[1]).join('\n');
 assert.ok(review.includes(expected.language)); assert.ok(review.includes(expected.voice));
 assert.deepEqual(r.events,backend===LABELS.install?['prepare','execute:tts','prepare','validate','save']:['prepare','prepare','validate','save']);
 for (let i=0;i<=inputs.length;i++) {
  const cancelled=await run([...inputs.slice(0,i),undefined]);
  assert.equal(cancelled.events.includes('save'),false,`cancel dialog ${i}`);
  assert.equal(cancelled.events.some(e=>e.startsWith('execute:')),false);
 }
 const declined=await run([...inputs,false]);
 assert.deepEqual(declined.events,['prepare'],'declined presets must not install or save');
});

for (const source of ['saved','environment']) test(`Kokoro presets preserve ${source} options unless deliberately replaced`, async () => {
 const values={kokoroDir:'/kokoro',python:'/python',ttsOptions:{language:'en-gb',voice:'bf_emma'}};
 const initial=source==='saved'?structuredClone(values):{};
 const preview={values:structuredClone(values),sources:{kokoroDir:source,python:source,ttsOptions:source}};
 const kept=await run([LABELS.tts,LABELS.backendOnly,LABELS.existing,'','',LABELS.keep,true],{callbacks:{initial,preview}});
 assert.deepEqual(kept.result,{sttEnabled:false,ttsEnabled:true,ttsCommand:null});
 const menu=kept.dialogs.find(d=>d[0]==='select' && d[2].includes('English (US) — Heart'));
 assert.ok(menu); assert.equal(menu[2][0],LABELS.keep,'Keep remains first for an unchanged backend');
 const replaced=await run([LABELS.tts,LABELS.backendOnly,LABELS.existing,'','','English (US) — Heart',true],{callbacks:{initial,preview}});
 assert.deepEqual(replaced.result.ttsOptions,{language:'en-us',voice:'af_heart'});
 assert.deepEqual(preview.values,values,'choosing a preset must not mutate the captured effective inputs');
 assert.deepEqual(initial,source==='saved'?values:{});
});

test('Kokoro English preset in Both mode leaves STT options and automation untouched', async () => {
 const initial={sttRuntime:'/runtime',sttModels:'/models',sttOptions:{language:'fr'},autoSend:true,readerEnabled:true,orchestratorEnabled:true,busySteering:true};
 const r=await run([LABELS.both,LABELS.existing,'','',LABELS.keep,LABELS.existing,'/kokoro','/python','English (US) — Heart',true],{callbacks:{initial}});
 assert.deepEqual(r.result,{sttEnabled:true,ttsEnabled:true,sttAdapter:null,kokoroDir:'/kokoro',python:'/python',ttsCommand:null,ttsOptions:{language:'en-us',voice:'af_heart'}});
 const effective=resolvePatch(initial,r.result);
 assert.deepEqual(effective.sttOptions,{language:'fr'});
 for (const key of ['autoSend','busySteering']) {
  assert.ok(!Object.hasOwn(r.result,key)); assert.equal(effective[key],initial[key]);
 }
 // Legacy stored values stay untouched but are inert: never effective, never translated.
 for (const key of ['readerEnabled','orchestratorEnabled']) { assert.ok(!Object.hasOwn(r.result,key)); assert.ok(!Object.hasOwn(effective,key)); }
 assert.deepEqual([effective.finalReaderEnabled,effective.remoteControlEnabled],[false,false]);
});

test('Kokoro presets do not appear for custom TTS or STT adapters', async () => {
 for (const inputs of [paths.customTTS,paths.existingSTT,paths.customSTT]) {
  const r=await run([...inputs,true]);
  for (const d of r.dialogs.filter(d=>d[0]==='select')) {
   assert.ok(!d[2].includes('English (US) — Heart'));
   assert.ok(!d[2].includes('Italian — Nicola'));
  }
 }
});

test('Kokoro reference options retain advanced Edit, Clear and Inherit', async () => {
 const initial={kokoroDir:'/kokoro',python:'/python',ttsOptions:{language:'it',voice:'im_nicola'}};
 const edited=await run([LABELS.tts,LABELS.backendOnly,LABELS.existing,'','',LABELS.edit,'{"language":"en-gb","voice":"bf_emma"}',true],{callbacks:{initial}});
 assert.deepEqual(edited.result.ttsOptions,{language:'en-gb',voice:'bf_emma'});
 const cleared=await run([LABELS.tts,LABELS.backendOnly,LABELS.existing,'','',LABELS.clear,true],{callbacks:{initial}});
 assert.deepEqual(cleared.result.ttsOptions,{});
 const inherited=await run([LABELS.tts,LABELS.backendOnly,LABELS.existing,'','',LABELS.inherit,true],{callbacks:{initial,prepare:p=>resolvePatch(initial,p,{PI_VOICE_TTS_OPTIONS:'{"language":"en-gb","voice":"bf_emma"}'})}});
 assert.equal(inherited.result.ttsOptions,null);
 const review=inherited.dialogs.filter(d=>d[1].startsWith('Review setup plan')).map(d=>d[1]).join('\n');
 assert.match(review,/en-gb/); assert.match(review,/bf_emma/); assert.doesNotMatch(review,/im_nicola/);
});

test('the complete setup plan is paged before consent and every review page can cancel without effects', async () => {
 const reviewTitle = 'Review setup plan';
 const summary = { source: 'https://example.test/model', sha256: 'a'.repeat(64), commands: Array.from({length:12}, (_,i) => `installer-step-${i}`), license: 'Review upstream license' };
 const callbacks = { planReference: async ({kind,directory}) => ({kind,directory,patch:{},summary}) };
 const success = await run([...paths.install,true], { callbacks });
 const reviews = success.dialogs.filter(d => d[1].startsWith(reviewTitle));
 assert.ok(reviews.length > 1, 'a long plan must not be hidden in an overflowing confirmation');
 const displayed = reviews.map(d => d[1]).join('\n');
 for (const text of ['https://example.test/model','installer-step-0','installer-step-11','Review upstream license']) assert.ok(displayed.includes(text), text);
 for (let page=0;page<reviews.length;page++) {
  let reviewed=0;
  const r=await run([...paths.install,true], { callbacks, review: () => reviewed++ === page ? undefined : 'Continue' });
  assert.deepEqual(r.events, ['prepare'], `review page ${page}`);
 }
});

test('decline, invalid input, and phase failures do not save', async ()=>{
 let r=await run([...paths.install,false]); assert.deepEqual(r.events,['prepare']);
 r=await run([LABELS.stt,LABELS.existing,'relative',undefined],{allowErrors:true}); assert.ok(r.notices.some(([s])=>s.includes('Invalid'))); assert.deepEqual(r.events,[]);
 r=await run([LABELS.tts,LABELS.backendOnly,LABELS.custom,'/bin/tts',LABELS.edit,'bad','[]',LABELS.clear,true],{allowErrors:true}); assert.ok(r.notices.some(([s])=>s.includes('Invalid'))); assert.ok(r.events.includes('save'));
 for (const phase of ['prepare','executeReference','validate','save']) {
  const callbacks={}; callbacks[phase]=async()=>{throw Error('failure')};
  r=await run([...paths.install,true],{callbacks,allowErrors:true});
  assert.ok(r.notices.some(([s,level])=>level==='error' && s.includes('failure')),phase);
  assert.ok(!r.notices.some(([s])=>s.startsWith('Saved to')),phase);
  if (phase!=='save') assert.ok(!r.events.includes('save'));
 }
 r=await run([...paths.existingSTT,true],{allowErrors:true,callbacks:{validate:async()=>({ok:false,errors:['bad']})}}); assert.ok(!r.events.includes('save'));
});
test('abort at entry, dialog, confirmation and execution prevents save', async ()=>{
 for (const when of ['entry','dialog','confirm','execution']) {
  const controller=new AbortController(); if (when==='entry') controller.abort();
  const callbacks=when==='execution'?{executeReference:async()=>controller.abort()}:{};
  const dialog=(type,args,n,answers)=>{if ((when==='dialog' && n===1)||(when==='confirm' && type==='confirm')) controller.abort(); return answers.shift();};
  const r=await run([...paths.install,true],{controller,callbacks,dialog,allowErrors:true});
  assert.ok(!r.events.includes('save'),when);
  if (when!=='execution') assert.ok(!r.events.some(e=>e.startsWith('execute')),when);
 }
});
test('RPC does no work and saves only wizard fields', async ()=>{
 let calls=0; const notify=[];
 await openVoiceConfig({mode:'rpc',hasUI:false,ui:{notify:(...a)=>notify.push(a)}},{prepare:()=>calls++,save:()=>calls++});
 assert.equal(calls,0); assert.match(notify[0][0],/\/voice-bridge config/);
 const initial={autoSend:true,reader:{enabled:true},orchestrator:{enabled:true}};
 let stored={...initial};
 await run([...paths.existingSTT,true],{callbacks:{save:patch=>(stored={...stored,...patch})}});
 assert.deepEqual({autoSend:stored.autoSend,reader:stored.reader,orchestrator:stored.orchestrator},initial);
});
test('malformed STT/TTS JSON reports fields, recovers, and saves without executing references', async ()=>{
 const answers=[LABELS.both,LABELS.custom,'/runtime','/adapter.mjs',LABELS.edit,'C7SECRET','{}',LABELS.custom,'/bin/tts',LABELS.edit,'C7SECRET','[]',LABELS.edit,'C7SECRET','{}',true];
 const r=await run(answers,{allowErrors:true});
 const notice=r.notices.map(([s])=>s).join('\\n');
 assert.ok(!notice.includes('C7SECRET'));
 for (const field of ['STT JSON options','TTS JSON argv','TTS JSON options']) assert.ok(notice.includes(field), `notice identifies ${field}: ${notice}`);
 assert.ok(r.events.includes('save'));
 assert.deepEqual(r.events.filter(e=>e.startsWith('execute')),[]);
});
test('same custom backend blank inputs preserve persisted and inherited options and argv', async () => {
 const initial={ttsCommand:'/bin/tts',ttsArgs:['--voice','one'],ttsOptions:{voice:'persisted'}};
 const preview={values:{...initial},sources:{ttsArgs:'saved',ttsOptions:'saved'}};
 const r=await run([LABELS.tts,LABELS.backendOnly,LABELS.custom,'',LABELS.keep,LABELS.keep,true],{callbacks:{initial,preview}});
 assert.deepEqual(r.events,['prepare','prepare','validate','save']);
 assert.ok(!Object.hasOwn(r.result,'ttsArgs')); assert.ok(!Object.hasOwn(r.result,'ttsOptions'));
 assert.deepEqual({args:{...initial,...r.result}.ttsArgs,options:{...preview.values,...r.result}.ttsOptions},
  {args:initial.ttsArgs,options:preview.values.ttsOptions});
});
test('unavailable preview reviews inherited Keep value returned by prepare', async () => {
 const initial={sttRuntime:'/runtime',sttModels:'/models'};
 const r=await run([LABELS.stt,LABELS.existing,'','',LABELS.keep,true],{callbacks:{initial,preview:{values:null,sources:{sttOptions:'environment'}},prepare:async p=>({...p,sttOptions:{voice:'reviewed inherited'}})}});
 assert.ok(r.events.includes('save'), JSON.stringify(r.notices));
 const review=r.dialogs.filter(d=>d[1].startsWith('Review setup plan')).map(d=>d[1]).join('\n');
 assert.ok(review.includes('reviewed inherited'), review);
});
test('checkReviewed rejection after approval prevents execution and save', async () => {
 const r=await run([...paths.install,true],{allowErrors:true,callbacks:{checkReviewed:async()=>{throw Error('review stale')}}});
 assert.deepEqual(r.events,['prepare']);
 assert.ok(r.dialogs.some(d=>d[0]==='confirm'));
 assert.ok(r.notices.some(([s])=>s.includes('review stale')));
});
for (const source of ['saved', 'environment']) test(`Keep omits argv/options and unchanged paths from ${source} inputs`, async () => {
 const values={ttsCommand:'/bin/tts',ttsArgs:['--voice','one'],ttsOptions:{voice:'reviewed'}};
 const initial=source==='saved'?values:{ttsCommand:values.ttsCommand};
 const preview={values,sources:{ttsCommand:'saved',ttsArgs:source,ttsOptions:source}};
 const r=await run([LABELS.tts,LABELS.backendOnly,LABELS.custom,'',LABELS.keep,LABELS.keep,true],{callbacks:{initial,preview}});
 assert.deepEqual(r.result,{sttEnabled:false,ttsEnabled:true});
 assert.equal(r.events.at(-1),'save');
 const review=r.dialogs.filter(d=>d[1].startsWith('Review setup plan')).map(d=>d[1]).join('\n');
 assert.ok(review.includes('reviewed')); assert.ok(review.includes(source));
});

test('Edit prefill and blank input keep reviewed JSON rather than clearing it', async () => {
 const initial={ttsCommand:'/bin/tts',ttsArgs:['--voice','one'],ttsOptions:{voice:'reviewed'}};
 const answers=[LABELS.tts,LABELS.backendOnly,LABELS.custom,'',LABELS.edit,'',LABELS.edit,'',true];
 const r=await run([...answers],{callbacks:{initial}});
 assert.deepEqual(r.result,{sttEnabled:false,ttsEnabled:true,ttsArgs:initial.ttsArgs,ttsOptions:initial.ttsOptions});
 const editors=r.dialogs.filter(d=>d[0]==='editor');
 assert.equal(editors.length,2,'Edit must use actual host prefill, not an input placeholder');
 assert.equal(editors.find(d=>d[1].startsWith('TTS JSON argv'))[2],JSON.stringify(initial.ttsArgs));
 assert.equal(editors.find(d=>d[1].startsWith('TTS JSON options'))[2],JSON.stringify(initial.ttsOptions));
 for(let i=0;i<answers.length;i++) {
  const cancelled=await run([...answers.slice(0,i),undefined],{callbacks:{initial}});
  assert.equal(cancelled.events.includes('save'),false,`cancel dialog ${i}`);
  assert.equal(cancelled.events.some(e=>e.startsWith('execute:')),false);
 }
});

test('Clear saves empty custom inputs while Inherit explicitly removes overrides', async () => {
 const initial={ttsCommand:'/bin/tts',ttsArgs:['old'],ttsOptions:{voice:'old'}};
 const clear=await run([LABELS.tts,LABELS.backendOnly,LABELS.custom,'',LABELS.clear,LABELS.clear,true],{callbacks:{initial}});
 assert.deepEqual(clear.result,{sttEnabled:false,ttsEnabled:true,ttsArgs:[],ttsOptions:{}});
 const inherited=await run([LABELS.tts,LABELS.backendOnly,LABELS.custom,'',LABELS.inherit,LABELS.inherit,true],{callbacks:{initial,prepare:async p=>({...p,ttsArgs:['env'],ttsOptions:{voice:'environment value'}})}});
 assert.deepEqual(inherited.result,{sttEnabled:false,ttsEnabled:true,ttsArgs:null,ttsOptions:null});
 assert.ok(inherited.dialogs.some(d=>/Inherit removes.*environment/.test(d[1])));
 const review=inherited.dialogs.filter(d=>d[1].startsWith('Review setup plan')).map(d=>d[1]).join('\n');
 assert.ok(review.includes('environment value'));
});

test('backend switch requires explicit JSON decisions, not Keep', async () => {
 const initial={ttsCommand:'/old/tts',ttsArgs:['old'],ttsOptions:{voice:'old'}};
 const r=await run([LABELS.tts,LABELS.backendOnly,LABELS.custom,'/new/tts',LABELS.edit,'["new"]',LABELS.clear,true],{callbacks:{initial}});
 assert.deepEqual(r.result,{sttEnabled:false,ttsEnabled:true,ttsCommand:'/new/tts',ttsArgs:['new'],ttsOptions:{}});
 const decisions=r.dialogs.filter(d=>d[0]==='select' && /^TTS JSON/.test(d[1]));
 assert.equal(decisions.length,2); assert.ok(decisions.every(d=>!d[2].includes(LABELS.keep)));
});

test('same reference paths stay inherited; install placeholders do not reuse saved paths or override typed paths', async () => {
 const file=path.resolve('fixture-agent','voice-settings.json');
 const initial={sttRuntime:'/runtime',sttModels:'/models',sttOptions:{language:'en'},kokoroDir:'/old-kokoro'};
 const kept=await run([LABELS.stt,LABELS.existing,'','',LABELS.keep,true],{callbacks:{initial}});
 assert.deepEqual(kept.result,{sttEnabled:true,ttsEnabled:false,sttAdapter:null});
 const requested=[];
 const installed=await run([...paths.install,true],{callbacks:{file,initial,planReference:request=>{
  requested.push(request); return {...request,patch:{},summary:{}};
 }}});
 assert.equal(installed.events.at(-1),'save');
 const destinations=installed.dialogs.filter(d=>d[0]==='input' && /new absolute directory/.test(d[1]));
 assert.deepEqual(destinations.map(d=>d[2]),['stt-runtime','kokoro'].map(leaf=>path.join(path.dirname(file),'voice-bridge',leaf)));
 assert.deepEqual(requested,[{kind:'stt',directory:'/stt',npmCli:'/npm.js'},{kind:'tts',directory:'/tts',python:'/python'}]);
});

test('explicitly entered current paths can be pinned while blank paths keep inheritance', async () => {
 const preview={values:{sttRuntime:'/runtime',sttModels:'/models',sttOptions:{language:'en'}},sources:{sttRuntime:'environment',sttModels:'environment',sttOptions:'environment'}};
 const r=await run([LABELS.stt,LABELS.existing,'/runtime','/models',LABELS.keep,true],{callbacks:{initial:{},preview}});
 assert.deepEqual(r.result,{sttEnabled:true,ttsEnabled:false,sttAdapter:null,sttRuntime:'/runtime',sttModels:'/models'});
});

test('aborted editor result cannot continue review or perform effects', async () => {
 const controller=new AbortController();
 const r=await run([LABELS.tts,LABELS.backendOnly,LABELS.custom,'/bin/tts',LABELS.edit,'[]',LABELS.clear,true],{controller,allowErrors:true,dialog:(type,_args,_n,answers)=>{if(type==='editor') controller.abort();return answers.shift();}});
 assert.equal(r.dialogs.filter(d=>d[0]==='editor').length,1);
 assert.deepEqual(r.events,[]); assert.equal(r.result,undefined);
});

test('reference TTS requires an explicit decision before removing configured custom argv', async () => {
 const initial={ttsCommand:'/custom/tts',ttsArgs:['old'],ttsOptions:{voice:'old'}};
 const choices=[LABELS.tts,LABELS.backendOnly,LABELS.existing,'/kokoro','/python',LABELS.inherit,LABELS.clear,true];
 const r=await run([...choices],{callbacks:{initial}});
 assert.deepEqual(r.result,{sttEnabled:false,ttsEnabled:true,kokoroDir:'/kokoro',python:'/python',ttsCommand:null,ttsArgs:null,ttsOptions:{}});
 assert.ok(r.dialogs.some(d=>d[0]==='select' && /built-in arguments/.test(d[1]) && d[2].includes(LABELS.inherit)));
 const cancelled=await run([...choices.slice(0,5),undefined],{callbacks:{initial}});
 assert.equal(cancelled.events.includes('save'),false); assert.equal(cancelled.events.some(e=>e.startsWith('execute:')),false);
});

test('review guard runs after approval and before every first installation effect', async () => {
 const order=[];
 const r=await run([...paths.install,true],{dialog:(type,_args,_n,answers)=>{if(type==='confirm') order.push('approve');return answers.shift();},callbacks:{
  checkReviewed:async()=>order.push('guard'),
  executeReference:async plan=>order.push(`execute:${plan.kind}`),
 }});
 assert.equal(r.events.at(-1),'save'); assert.deepEqual(order,['approve','guard','execute:stt','execute:tts']);
});

test('Inherit with no environment reviews unset/default rather than the removed overrides', async () => {
 const initial={ttsCommand:'/bin/tts',ttsArgs:['OLD_ARG'],ttsOptions:{voice:'OLD_OPTION'}};
 const r=await run([LABELS.tts,LABELS.backendOnly,LABELS.custom,'',LABELS.inherit,LABELS.inherit,true],{callbacks:{initial,prepare:p=>resolvePatch(initial,p)}});
 assert.equal(r.events.at(-1),'save');
 const review=r.dialogs.filter(d=>d[1].startsWith('Review setup plan')).map(d=>d[1]).join('\n');
 assert.doesNotMatch(review,/OLD_ARG|OLD_OPTION/); assert.match(review,/unset\/default/);
});

test('reference argument removal reviews built-in defaults, not the old custom argv', async () => {
 const initial={ttsCommand:'/bin/tts',ttsArgs:['OLD_ARG']};
 const r=await run([LABELS.tts,LABELS.backendOnly,LABELS.existing,'/kokoro','/python',LABELS.inherit,LABELS.clear,true],{callbacks:{initial,prepare:p=>resolvePatch(initial,p)}});
 assert.equal(r.events.at(-1),'save');
 const review=r.dialogs.filter(d=>d[1].startsWith('Review setup plan')).map(d=>d[1]).join('\n');
 assert.doesNotMatch(review,/OLD_ARG/); assert.match(review,/unset\/default/);
});

for(const mode of [LABELS.stt,LABELS.both]) test(`repairable preview preserves inherited JSON Edit prefill in ${mode} mode`, async () => {
 const initial={sttRuntime:'/runtime',sttModels:'/models',ttsArgs:['dormant']};
 const preview={values:null,sources:{sttOptions:'environment'},inputs:{sttOptions:{available:true,value:{language:'fr'}}}};
 const answers=[mode,LABELS.existing,'','',LABELS.edit,''];
 if(mode===LABELS.both) answers.push(LABELS.custom,'/bin/tts',LABELS.clear,LABELS.clear);
 answers.push(true);
 const r=await run(answers,{callbacks:{initial,preview,prepare:p=>resolvePatch(initial,p,{PI_VOICE_STT_OPTIONS:'{"language":"fr"}'})}});
 assert.equal(r.events.at(-1),'save'); assert.deepEqual(r.result.sttOptions,{language:'fr'});
 const editor=r.dialogs.find(d=>d[0]==='editor' && d[1].startsWith('STT JSON options'));
 assert.equal(editor[2],'{"language":"fr"}');
});

test('resolved provenance distinguishes a removed saved override from its exposed environment value', async () => {
 const initial={ttsCommand:'/bin/tts',ttsArgs:['OLD_ARG'],ttsOptions:{voice:'OLD_OPTION'}};
 const env={PI_VOICE_TTS_ARGS:'["ENV_ARG"]',PI_VOICE_TTS_OPTIONS:'{"voice":"ENV_OPTION"}'};
 const r=await run([LABELS.tts,LABELS.backendOnly,LABELS.custom,'',LABELS.inherit,LABELS.inherit,true],{callbacks:{initial,prepare:p=>resolvePatch(initial,p,env),describeReviewed:p=>({values:resolvePatch(initial,p,env),sources:{ttsCommand:'saved',ttsArgs:'environment',ttsOptions:'environment'}})}});
 assert.equal(r.events.at(-1),'save');
 const review=r.dialogs.filter(d=>d[1].startsWith('Review setup plan')).map(d=>d[1]).join('\n');
 assert.doesNotMatch(review,/OLD_ARG|OLD_OPTION/); assert.match(review,/ENV_ARG/); assert.match(review,/ENV_OPTION/);
 assert.match(review,/"currentSource": "saved"/); assert.match(review,/"resolvedSource": "environment"/);
});

test('unknown current JSON requires an explicit replacement instead of a fake empty prefill', async () => {
 const initial={sttRuntime:'/runtime',sttModels:'/models',ttsArgs:['dormant']};
 const preview={values:null,sources:{sttOptions:'environment'},inputs:{sttOptions:{available:false}}};
 const r=await run([LABELS.stt,LABELS.existing,'','',LABELS.edit,'','{"language":"en"}',true],{allowErrors:true,callbacks:{initial,preview,prepare:p=>resolvePatch(initial,p,{PI_VOICE_STT_OPTIONS:'PRIVATE_MALFORMED'})}});
 assert.equal(r.events.at(-1),'save'); assert.deepEqual(r.result.sttOptions,{language:'en'});
 const editors=r.dialogs.filter(d=>d[0]==='editor'); assert.equal(editors.length,2); assert.ok(editors.every(d=>d[2]===''));
 assert.match(editors[0][1],/current value unavailable/);
 assert.equal(r.notices.filter(([,level])=>level==='error').length,1);
 assert.doesNotMatch(JSON.stringify(r.notices),/PRIVATE_MALFORMED/);
});

for(const outcome of ['success','abort','reject']) test(`editor pending state is released after ${outcome}`, async () => {
 const states=[],controller=new AbortController();
 const r=await run([LABELS.tts,LABELS.backendOnly,LABELS.custom,'/bin/tts',LABELS.edit,'[]',LABELS.clear,true],{controller,allowErrors:outcome!=='success',dialog:(type,_args,_n,answers)=>{if(type==='editor'){if(outcome==='abort') controller.abort();if(outcome==='reject') throw Error('fixture editor rejected');}return answers.shift();},callbacks:{onEditorState:state=>states.push(state)}});
 assert.deepEqual(states,[true,false]);
 if(outcome==='success') assert.equal(r.events.at(-1),'save'); else assert.deepEqual(r.events,[]);
});

test('test harness surfaces swallowed dialog and callback assertions', async () => {
 await assert.rejects(run([...paths.install,true],{dialog:()=>assert.fail('dialog oracle failure')}),/dialog oracle failure/);
 await assert.rejects(run([...paths.install,true],{callbacks:{executeReference:()=>assert.fail('effect oracle failure')}}),/effect oracle failure/);
});

test('cancellation never prepares or saves', async () => {
 const ctx={mode:'tui',hasUI:true,ui:{select:async()=>undefined,notify:()=>{}}};
 await openVoiceConfig(ctx,{file:'/settings',prepare:()=>assert.fail(),save:()=>assert.fail()});
});

for (const [name, speechContext] of [['no context', {}], ['verified owner claimed', {ownerVerified:true,runtimeAvailable:true,activeReader:true,activeTts:true}], ['owner not verified', {ownerVerified:false,runtimeAvailable:true,activeReader:false,activeTts:true}]]) test(`TTS-only notice is generic, accurate and owner-independent: ${name}`, async () => {
 const r=await run([...paths.customTTS,true],{callbacks:{speechContext}});
 const title=r.dialogs[1][1];
 assert.doesNotMatch(title,/Orchestrator|Exocom|owner/i);
 assert.match(title,/ordinary Pi typed replies/); assert.match(title,/finalReaderEnabled/); assert.match(title,/TTS/);
 assert.match(title,/legacy readerEnabled/i); assert.match(title,/inert/i);
 assert.match(title,/not changed/);
 assert.ok(title.split('\n').length<=8); assert.ok(title.split('\n').every(line=>[...line].length<=64));
});

for (const [name, speechContext] of [['no context', {}], ['unselected', {runtimeAvailable:true,activeReader:false,activeTts:true,desiredReader:false,readerSelected:false}], ['selected', {runtimeAvailable:true,activeReader:true,activeTts:true,desiredReader:true,readerSelected:true}], ['pending and inactive', {runtimeAvailable:true,activeReader:false,activeTts:false,desiredReader:true,readerSelected:true}]]) test(`TTS-only notice states process selection, restart and user scope truthfully: ${name}`, async () => {
 const r=await run([...paths.customTTS,true],{callbacks:{speechContext}});
 const title=r.dialogs[1][1].replace(/\s+/g,' ');
 assert.match(title,/--voice-reader on/); assert.match(title,/Pi process/); assert.match(title,/launched\/restarted/);
 assert.match(title,/saved ON \+ \/reload cannot select it|saved ON plus \/reload cannot select it/);
 assert.match(title,/finalReaderEnabled=true/); assert.doesNotMatch(title,/in-session|\/voice reader/i);
 assert.deepEqual(r.result,{sttEnabled:false,ttsEnabled:true,ttsCommand:'/bin/tts',ttsArgs:[],ttsOptions:{}});
});

test('TTS-only setup leaves final reader and remote control OFF even over legacy saved true', async () => {
 const initial={readerEnabled:true,orchestratorEnabled:true,autoSend:true,busySteering:true};
 const r=await run([...paths.customTTS,true],{callbacks:{initial,prepare:p=>resolvePatch(initial,p)}});
 for (const key of ['finalReaderEnabled','remoteControlEnabled','readerEnabled','orchestratorEnabled','autoSend','busySteering']) assert.ok(!Object.hasOwn(r.result,key),key);
 const effective=resolvePatch(initial,r.result);
 assert.deepEqual([effective.finalReaderEnabled,effective.remoteControlEnabled],[false,false]);
 assert.deepEqual([effective.autoSend,effective.busySteering],[true,true]);
 for (const key of ['readerEnabled','orchestratorEnabled']) assert.ok(!Object.hasOwn(effective,key));
});
