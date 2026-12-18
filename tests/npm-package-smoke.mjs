// Real offline pack/install + Pi loader qualification. Only reviewed project
// candidates/manifests: this is not an untrusted archive execution sandbox.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import host from './pi-host.cjs';
import candidate from './package-candidate.cjs';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
async function main() {
  const selected = candidate.parseSmokeArgs(process.argv.slice(2)); // Before any pack/write.
  host.resolveHost();
  const npmCli = process.env.NPM_CLI_JS || path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
  assert.ok(path.isAbsolute(npmCli) && fs.statSync(npmCli).isFile(), 'Set NPM_CLI_JS to a trusted absolute npm-cli.js');
  const project = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'voicebridge-npm-smoke-'));
  const npmCommands = []; let retained = false, manifest;
  const probes = {}, firstRunHint = {};
  const npm = args => {
    const receipt = { command: args[0], returncode: null }; npmCommands.push(receipt);
    try {
      const output = execFileSync(process.execPath, [npmCli, ...args, '--cache', path.join(temp, 'npm-cache')], { cwd: root, env: { ...process.env, npm_config_update_notifier: 'false' }, shell: false, encoding: 'utf8', timeout: 120000, maxBuffer: 8 * 1024 * 1024 });
      receipt.returncode = 0; return output;
    } catch (error) { receipt.returncode = error.status ?? null; receipt.signal = error.signal ?? null; throw error; }
  };
  const result = status => ({ status, mode: selected.mode, ...probes, ...(Object.keys(firstRunHint).length ? { firstRunHint } : {}), package: manifest?.package, artifact: manifest?.artifact, source: manifest?.source, files: manifest ? Object.keys(manifest.files).length : 0, npmCommands, limits: ['not public registry', 'not native TUI', 'not real setup/inference/audio', 'not Pi registration/update/remove'] });
  try {
    let archive;
    if (selected.mode === 'tarball') {
      manifest = candidate.readCandidateManifest(selected.manifest);
      assert.equal(manifest.package.name, project.name, 'Manifest must describe this reviewed project');
      archive = selected.tarball;
    } else {
      const source = selected.mode === 'candidate' ? candidate.readGitSource({ root, git: process.env.PI_VOICE_TEST_GIT, required: true }) : null;
      const packDirectory = selected.mode === 'candidate' ? selected.candidateDir : path.join(temp, 'pack');
      fs.mkdirSync(packDirectory); // New directory only, including no existing junction.
      retained = selected.mode === 'candidate';
      const descriptors = JSON.parse(npm(['pack', '--ignore-scripts', '--json', '--pack-destination', packDirectory]));
      assert.equal(descriptors.length, 1, 'Exactly one project package expected');
      const descriptor = descriptors[0];
      assert.equal(path.basename(descriptor.filename), descriptor.filename, 'Unsafe npm archive filename');
      archive = path.join(packDirectory, descriptor.filename);
      manifest = candidate.createCandidateManifest({ root, descriptor, archive, source: source ?? candidate.readGitSource({ root, git: process.env.PI_VOICE_TEST_GIT }) });
      if (retained) {
        fs.writeFileSync(path.join(packDirectory, 'pack-descriptor.json'), JSON.stringify(descriptor, null, 2) + '\n', { flag: 'wx' });
        fs.writeFileSync(path.join(packDirectory, 'candidate.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
      }
    }
    const staging = path.join(temp, 'archive'); fs.mkdirSync(staging);
    const frozenArchive = candidate.stageCandidateArchive(archive, manifest, staging);
    const clean = path.join(temp, 'consumer'); fs.mkdirSync(clean);
    fs.writeFileSync(path.join(clean, 'package.json'), JSON.stringify({ name: 'voicebridge-clean-consumer', version: '0.0.0', private: true }));
    npm(['install', '--prefix', clean, frozenArchive, '--ignore-scripts', '--legacy-peer-deps', '--offline', '--package-lock=false', '--no-audit', '--no-fund']);
    const installed = path.join(clean, 'node_modules', manifest.package.name);
    candidate.verifyInstalledPackage(installed, manifest);
    const installedManifest = JSON.parse(fs.readFileSync(path.join(installed, 'package.json'), 'utf8'));
    assert.equal(installedManifest.name, manifest.package.name); assert.equal(installedManifest.version, manifest.package.version);
    assert.equal(fs.existsSync(path.join(clean, 'node_modules/@earendil-works/pi-coding-agent')), false, 'Pi host must not be installed as a peer');
    console.log(`PASS ${selected.mode === 'tarball' ? 'retained archive (no repack)' : 'actual npm pack'}: ${Object.keys(manifest.files).length} files; clean offline npm install; complete installed file set and bytes match the frozen source manifest.`);
    const probe = (script, field) => {
      let output;
      try {
        output = execFileSync(process.execPath, [path.join(root, 'tests', script)], {
          cwd: root, env: { ...process.env, PI_VOICE_TEST_PACKAGE: installed },
          shell: false, encoding: 'utf8', timeout: 120000, maxBuffer: 8 * 1024 * 1024,
        });
        probes[field] = 0;
        process.stdout.write(output);
      } catch (error) {
        probes[field] = error.status ?? null;
        throw error;
      }
      // Record whether each probe exercised the first-run hint; a missing line is not a check.
      for (const [, line] of output.matchAll(/^FIRST_RUN_HINT (\{.*\})\r?$/gm)) {
        const { probe: name, ...hint } = JSON.parse(line);
        assert.ok(['config', 'english'].includes(name) && !Object.hasOwn(firstRunHint, name), 'Unexpected first-run hint record');
        firstRunHint[name] = hint;
      }
    };
    probe('voice-config-pi-api.mjs', 'loaderReturncode');
    if (selected.englishSetup) {
      probe('voice-english-pi-api.mjs', 'englishSetupReturncode');
      candidate.verifyInstalledPackage(installed, manifest);
    }
    assert.deepEqual(candidate.fileIdentity(frozenArchive), { bytes: manifest.artifact.bytes, sha256: manifest.artifact.sha256 }, 'Qualified archive bytes changed');
    const receipt = result('passed');
    if (retained) fs.writeFileSync(path.join(selected.candidateDir, 'smoke-result.json'), JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx' });
    console.log(`SMOKE_RECEIPT ${JSON.stringify(receipt)}`);
    console.log('NOT CHECKED public registry, real Pi registration/update/remove, native TUI, real setup/inference or physical audio.');
  } catch (error) {
    const receipt = result('failed');
    if (retained) fs.writeFileSync(path.join(selected.candidateDir, 'smoke-result.json'), JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx' });
    console.error(`SMOKE_RECEIPT ${JSON.stringify(receipt)}`);
    throw error;
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
}
try { await main(); }
catch (error) { console.error(error.message); process.exitCode = 1; }
