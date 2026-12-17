import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { runSetupCommand } from './voice-setup-process.mjs';
import { runtimeConfig } from './runtime-config.mjs';
import { buildVoiceRuntimeEnv } from './voice-settings.mjs';
import { checkVoiceConfiguration, REFERENCE_MODEL_PINS as pins } from './voice-diagnostics.mjs';
const packages = {'@handy-computer/recorder':'0.2.2','@handy-computer/recorder-win32-x64-msvc':'0.2.2','@koromix/koffi-win32-x64':'3.3.8','@transcribe-cpp/win32-x64-cpu-vulkan':'0.4.2','koffi':'3.3.8','transcribe-cpp':'0.4.2'};
const wheels = ['kokoro-onnx==0.6.1','espeakng-loader==0.2.4','numpy==2.4.6','onnxruntime==1.32.0','phonemizer==3.6.0'];
const branded = new WeakSet();
function freeze(o) { if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.values(o).forEach(freeze); Object.freeze(o); } return o; }
function absolute(p) { return typeof p === 'string' && path.isAbsolute(p) && !/[\x00-\x1f\x7f]/.test(p); }
export function suggestReferenceDirectory(kind, settingsFile) {
 if (!absolute(settingsFile) || !['stt','tts'].includes(kind)) return undefined;
 return path.resolve(path.dirname(settingsFile), 'voice-bridge', kind === 'stt' ? 'stt-runtime' : 'kokoro');
}
export function createReferencePlan({kind,directory,python,npmCli,settingsFile,platform=process.platform,arch=process.arch}) {
 if (!['stt','tts'].includes(kind) || platform !== 'win32' || arch !== 'x64' || !absolute(directory) || !absolute(kind === 'stt' ? npmCli : python)) throw Error('Windows x64 and absolute safe paths required');
 directory = path.resolve(directory);
 const createParentIfMissing = directory === suggestReferenceDirectory(kind, settingsFile) ? path.dirname(directory) : undefined;
 const vpython = path.join(directory,'venv-py313','Scripts','python.exe');
 const patch = kind === 'stt' ? {sttRuntime:directory,sttModels:path.join(directory,'models')} : {kokoroDir:directory,python:vpython};
 const downloads = pins[kind].map(([name,size,sha256,url]) => ({url,size,sha256,destination:path.join(directory,'models',name)}));
 const commands = kind === 'stt' ? [{executable:process.execPath,args:[npmCli,'install','--prefix',directory,'--ignore-scripts','--no-audit','--no-fund','--registry=https://registry.npmjs.org'],cwd:directory}] : [
 {executable:python,args:['-I','-c','import sys,struct; assert sys.version_info[:2] == (3,13) and struct.calcsize("P") == 8'],cwd:directory},
 {executable:python,args:['-I','-m','venv',path.join(directory,'venv-py313')],cwd:directory},
 {executable:vpython,args:['-I','-m','pip','--isolated','install','--only-binary=:all:','--no-cache-dir','--index-url','https://pypi.org/simple',...wheels],cwd:directory,timeoutMs:3600000}];
 const summary = {directory,...(createParentIfMissing ? {createParentIfMissing} : {}),modelBytes:downloads.reduce((sum, item) => sum + item.size, 0),downloads,commands,packages:kind === 'stt' ? packages : wheels,noticesFile:fileURLToPath(new URL('../THIRD_PARTY_NOTICES.md', import.meta.url)),notices:'Review third-party notices and licenses. Additional dependencies and expanded disk space are required; direct pins do not lock transitive dependencies.'};
 const plan = freeze({kind,directory,patch,downloads,commands,summary}); branded.add(plan); return plan;
}
function aborted(signal) { if (signal?.aborted) throw Error('Setup aborted'); }
async function ensureProposalParent(parent, signal) {
 let entry;
 try { entry = await fs.promises.lstat(parent); }
 catch (error) {
  if (error.code !== 'ENOENT') throw error;
  aborted(signal);
  // Create only this one approved parent. Another installer may win this race.
  try { await fs.promises.mkdir(parent); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  entry = await fs.promises.lstat(parent);
 }
 if (!entry.isDirectory() || entry.isSymbolicLink()) throw Error(`Setup parent is not a real directory: ${parent}`);
}
async function download(d, signal, fetcher) {
 const temp = d.destination + '.' + randomUUID() + '.tmp'; let owned = false, response;
 const controller = new AbortController(); const cancel = () => controller.abort(); signal?.addEventListener('abort',cancel,{once:true}); const timer = setTimeout(cancel, 3600000);
 try {
  aborted(signal); let url = d.url;
  for (let i = 0; i < 6; i++) {
   if (new URL(url).protocol !== 'https:') throw Error('Insecure download redirect');
   response = await fetcher(url,{signal:controller.signal,redirect:'manual'});
   if (![301,302,303,307,308].includes(response.status)) break;
   const location = response.headers?.get('location');
   await response.body?.cancel?.();
   response = undefined;
   if (!location || i === 5) throw Error('Invalid download redirect');
   url = new URL(location,url).href;
  }
  if (!response.ok || !response.body) throw Error(`Download HTTP ${response.status}`);
  const file = await fs.promises.open(temp,'wx'); owned = true; let size = 0; const hash = createHash('sha256');
  try { for await (const chunk of response.body) { aborted(signal); if (controller.signal.aborted) throw Error('Download deadline or abort'); size += chunk.length; if (size > d.size) throw Error('Download exceeds expected size'); hash.update(chunk); await file.writeFile(chunk); } } finally { await file.close(); }
  aborted(signal); if (controller.signal.aborted) throw Error('Download deadline or abort'); if (size !== d.size || hash.digest('hex') !== d.sha256) throw Error('Download size or SHA-256 mismatch');
  await fs.promises.link(temp,d.destination); await fs.promises.unlink(temp); owned = false;
 } finally { clearTimeout(timer); signal?.removeEventListener('abort',cancel); try { await response?.body?.cancel?.(); } catch {} if (owned) await fs.promises.unlink(temp).catch(() => {}); }
}
export async function executeReferencePlan(plan,{approved=false,signal,onProgress}={},deps={}) {
 if (!approved || !branded.has(plan)) throw Error('Approved original plan required');
 aborted(signal); let owned = false;
 try {
  if (plan.summary.createParentIfMissing) {
   await ensureProposalParent(plan.summary.createParentIfMissing, signal);
   aborted(signal);
  }
  await fs.promises.mkdir(plan.directory); owned = true;
  await fs.promises.mkdir(path.join(plan.directory,'models'));
  if (plan.kind === 'stt') { await fs.promises.writeFile(path.join(plan.directory,'package.json'),JSON.stringify({name:'pi-voice-bridge-stt-runtime',version:'0.0.0',private:true,license:'MIT',dependencies:packages},null,2),{flag:'wx'}); await fs.promises.writeFile(path.join(plan.directory,'.npmrc-setup'),'registry=https://registry.npmjs.org\n',{flag:'wx'}); }
  for (const command of plan.commands) { aborted(signal); onProgress?.(`Running ${plan.kind.toUpperCase()} installer: ${path.basename(command.executable)} ${command.args.slice(0,3).join(' ')}`); await (deps.runCommand ?? runSetupCommand)(command,{signal,onProgress}); aborted(signal); }
  for (const [index,d] of plan.downloads.entries()) {
   aborted(signal); onProgress?.(`Downloading ${path.basename(d.destination)} (${d.size} bytes in the approved plan)`);
   const fixture = deps.pins?.[index]; await download(fixture ? {...d, size:fixture.size, sha256:fixture.sha256} : d,signal,deps.fetch ?? fetch);
   onProgress?.(`${path.basename(d.destination)}: size and SHA-256 matched the expected pin.`);
  }
  return plan.patch;
 } catch (error) { if (owned) throw new Error(`Setup failed; partial root retained at ${plan.directory}: ${error.message}`,{cause:error}); throw error; }
}
export async function validateVoiceSetup(settings,{signal}={},deps={}) {
 try {
  aborted(signal);
  // This validates all provided values before dormant TTS drafts are stripped.
  const env = buildVoiceRuntimeEnv(settings,{});
  return await checkVoiceConfiguration(runtimeConfig(env), { sttEnabled:settings.sttEnabled !== false, ttsEnabled:settings.ttsEnabled !== false, signal }, deps);
 } catch {
  return {ok:false,errors:[signal?.aborted ? 'Setup aborted' : 'Invalid configuration schema or backend relationship.'],notes:['Static checks only: no inference, audio, custom protocol or Python import validation.']};
 }
}
