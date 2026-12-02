const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const project = path.resolve(__dirname, '..');
const moduleUrl = pathToFileURL(path.join(project, 'scripts/build-voice-launchers.mjs')).href;

test('builder: fixed outputs, safe compiler invocation and failure handling', async () => {
  const { build, csLiteral } = await import(moduleUrl);
  assert.equal(csLiteral('C:\\space ü\\a"b'), '"C:\\\\space ü\\\\a\\"b"');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice launcher ü '));
  try {
    const out = path.join(dir, 'out');
    const calls = [];
    const options = { outputDir: out, compiler: path.join(dir, 'csc.exe'), node: path.join(dir, 'node.exe'), client: path.join(dir, 'voice-hotkey.mjs'), source: path.join(project, 'spike/voice-launcher.cs'), run: (exe, args, opts) => { calls.push({exe,args,opts}); fs.writeFileSync(args.find(a => a.startsWith('/out:')).slice(5), 'fake exe'); return {status: 0}; } };
    fs.writeFileSync(options.compiler, 'fake'); fs.writeFileSync(options.node, 'fake');
    build(options);
    assert.equal(calls.length, 2);
    for (const [i, verb] of ['toggle','cancel'].entries()) {
      assert.equal(calls[i].exe, options.compiler);
      assert.equal(calls[i].opts.shell, false);
      assert.ok(calls[i].args.includes('/target:winexe'));
      assert.ok(calls[i].args.includes('/out:' + path.join(out, `voice-${verb}.staged.exe`)));
      assert.ok(calls[i].args.includes('/define:' + verb.toUpperCase()));
    }
    assert.deepEqual(fs.readdirSync(out).filter(f => f.endsWith('.exe')).sort(), ['voice-cancel.exe','voice-toggle.exe']);
    let attempt = 0;
    assert.throws(() => build({...options, run: (exe, args) => {
      if (++attempt === 2) return {status: 1, stderr: 'compiler failed'};
      fs.writeFileSync(args.find(a => a.startsWith('/out:')).slice(5), 'new staged');
      return {status: 0};
    }}), /compiler failed/);
    assert.equal(fs.readFileSync(path.join(out, 'voice-toggle.exe'), 'utf8'), 'fake exe');
    assert.equal(fs.readFileSync(path.join(out, 'voice-cancel.exe'), 'utf8'), 'fake exe');
    assert.equal(fs.readdirSync(out).filter(f => f.includes('.staged.')).length, 0);
    assert.throws(() => build({...options, node: 'node.exe'}), /absolute/);
    const unknown = path.join(dir, 'unknown'); fs.mkdirSync(unknown); fs.writeFileSync(path.join(unknown, 'voice-toggle.exe'), 'user');
    assert.throws(() => build({...options, outputDir: unknown}), /ownership/);
    assert.equal(fs.readFileSync(path.join(unknown, 'voice-toggle.exe'), 'utf8'), 'user');
  } finally { fs.rmSync(dir, {recursive:true, force:true}); }
});

test('source constrains launcher behavior', () => {
  const source = fs.readFileSync(path.join(project, 'spike/voice-launcher.cs'), 'utf8');
  for (const required of ['--self-test', 'args.Length', 'UseShellExecute = false', 'CreateNoWindow = true', 'RedirectStandardOutput = true', 'RedirectStandardError = true', 'WaitForExit(45000)', '.Kill()', 'FileName = BuildConfig.Node', 'BuildConfig.Client', 'NotifyIcon', 'Outcome not confirmed', '[STAThread]']) assert.ok(source.includes(required), required);
  assert.doesNotMatch(source, /ProcessStartInfo\s*\(\s*args|MessageBox|SendKeys|SetForegroundWindow|cmd\.exe|powershell|ExecutionPolicy|localhost|127\.0\.0\.1/i);
});
