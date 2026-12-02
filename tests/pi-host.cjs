const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createRequire } = require('node:module');

// Test-only resolver: never infer an npm/global installation or import a backend.
function resolveHost(root = process.env.PI_VOICE_PI_ROOT, { nodeVersion = process.versions.node } = {}) {
  if (Number(nodeVersion.split('.')[0]) < 24) throw new Error('VoiceBridge host tests require Node 24 or newer.');
  if (typeof root !== 'string' || !root || !path.isAbsolute(root)) throw new Error('Set PI_VOICE_PI_ROOT to an absolute installed Pi package directory.');
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')); }
  catch (error) { throw new Error(`Cannot read Pi package manifest at ${root}: ${error.message}`); }
  if (manifest.name !== '@earendil-works/pi-coding-agent') throw new Error(`Wrong Pi package name in ${root}/package.json`);
  if (typeof manifest.version !== 'string' || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(manifest.version)) throw new Error(`Invalid Pi package version in ${root}/package.json`);
  return root;
}
function resolveHostDependency(specifier, root = process.env.PI_VOICE_PI_ROOT, installationRoot = process.env.PI_VOICE_PI_INSTALL_ROOT || root) {
  if (specifier !== '@earendil-works/pi-tui') throw new Error(`Unknown test host dependency: ${specifier}`);
  root = resolveHost(root);
  if (typeof installationRoot !== 'string' || !path.isAbsolute(installationRoot)) throw new Error('PI_VOICE_PI_INSTALL_ROOT must be an absolute installation directory.');
  let scope, selected;
  try {
    scope = fs.realpathSync(installationRoot);
    if (!fs.statSync(scope).isDirectory()) throw new Error('not a directory');
    selected = fs.realpathSync(root);
  } catch (error) { throw new Error(`Cannot resolve PI_VOICE_PI_INSTALL_ROOT or selected host: ${error.message}`); }
  const contained = candidate => {
    const relative = path.relative(scope, candidate);
    return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
  };
  if (!contained(selected)) throw new Error('Selected Pi host is outside PI_VOICE_PI_INSTALL_ROOT.');
  let dependency;
  try { dependency = fs.realpathSync(createRequire(path.join(selected, 'package.json')).resolve(specifier)); }
  catch (error) { throw new Error(`Cannot resolve host dependency ${specifier}: ${error.message}`); }
  if (!contained(dependency)) throw new Error(`Host dependency ${specifier} is outside PI_VOICE_PI_INSTALL_ROOT.`);
  return dependency;
}
const contracts = {
  agent: { file: 'dist/core/agent-session.js', exports: { AgentSession: { methods: ['sendUserMessage', 'sendCustomMessage', '_queueSteer', '_queueFollowUp'], getters: ['pendingMessageCount'] } } },
  session: { file: 'dist/core/session-manager.js', exports: { SessionManager: { static: ['inMemory'], methods: ['appendMessage', 'appendCustomEntry', 'appendCustomMessageEntry', 'getSessionId', 'getLeafId', 'getBranch', 'buildSessionContext'] } } },
  api: { file: 'dist/index.js', exports: { SettingsManager: { static: ['inMemory'] }, SessionManager: { static: ['inMemory'] }, DefaultResourceLoader: { methods: ['reload', 'getExtensions'] } } },
  runner: { file: 'dist/core/extensions/runner.js', exports: { ExtensionRunner: { methods: ['onError', 'setUIContext', 'getFlags', 'setFlagValue', 'emit', 'getCommand', 'createCommandContext', 'invalidate'] } } },
};
async function loadHostModule(key, root = process.env.PI_VOICE_PI_ROOT) {
  root = resolveHost(root);
  const contract = contracts[key];
  if (!contract) throw Error(`Unknown test host contract: ${key}`);
  const fail = detail => new Error(`Pi host API ${contract.file} at ${root}: ${detail}. Use a reviewed compatible Pi installation in PI_VOICE_PI_ROOT and rerun both API probes.`);
  const file = path.join(root, contract.file);
  try { if (!fs.statSync(file).isFile()) throw Error('not a regular file'); }
  catch { throw fail('required module is missing or not a regular file'); }
  let module;
  try { module = await import(pathToFileURL(file).href); }
  catch (error) { throw fail(`module could not be imported (${error.code || error.name})`); }
  for (const [name, required] of Object.entries(contract.exports)) {
    const value = module[name];
    if (typeof value !== 'function') throw fail(`missing class export ${name}`);
    for (const method of required.static || []) if (typeof value[method] !== 'function') throw fail(`missing ${name}.${method}`);
    for (const method of required.methods || []) if (typeof value.prototype?.[method] !== 'function') throw fail(`missing ${name}.prototype.${method}`);
    // Inspect the descriptor: evaluating this getter would require a real session.
    for (const getter of required.getters || []) if (typeof Object.getOwnPropertyDescriptor(value.prototype, getter)?.get !== 'function') throw fail(`missing ${name}.prototype getter ${getter}`);
  }
  return module;
}
module.exports = { resolveHost, loadHostModule, resolveHostDependency };
