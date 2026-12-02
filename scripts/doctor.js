// Offline diagnostics: no native/custom imports, inference, child process or audio.
const USAGE = 'Use: npm run doctor -- --no-audio [--stt on|off] [--tts on|off] [--require-control-host]';
function parseDoctorArgs(args) {
  const seen = new Set(), selected = { sttEnabled: true, ttsEnabled: true, requireControlHost: false };
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (!['--no-audio', '--require-control-host', '--stt', '--tts'].includes(flag) || seen.has(flag)) throw Error(USAGE);
    seen.add(flag);
    if (flag === '--require-control-host') selected.requireControlHost = true;
    if (flag === '--stt' || flag === '--tts') {
      const value = args[++i];
      if (value !== 'on' && value !== 'off') throw Error(USAGE);
      selected[flag === '--stt' ? 'sttEnabled' : 'ttsEnabled'] = value === 'on';
    }
  }
  if (!seen.has('--no-audio')) throw Error(USAGE);
  return selected;
}
async function doctor(args, { config, requireRuntime, filesystem, hashing, output = console } = {}) {
  const selected = parseDoctorArgs(args);
  output.log('Configuration: environment runtime config (not Pi preferences or another process active runtime)');
  const { checkVoiceConfiguration } = await import('../spike/voice-diagnostics.mjs');
  const runtime = await import('../spike/runtime-config.mjs');
  if (!config) {
    try {
      const { resolveVoiceSettings, buildVoiceRuntimeEnv } = await import('../spike/voice-settings.mjs');
      // Validate all provided environment values, including dormant drafts, before
      // constructing the selected static preview. Never read saved preferences.
      const settings = resolveVoiceSettings({ env: process.env, stored: { sttEnabled: selected.sttEnabled, ttsEnabled: selected.ttsEnabled } });
      config = runtime.runtimeConfig(buildVoiceRuntimeEnv(settings, {}));
    } catch {
      output.error('MISSING/INVALID Configuration: invalid schema or backend relationship; review environment-bootstrap paths/options. No backend was executed.');
      return 1;
    }
  }
  const result = await checkVoiceConfiguration(config, selected, { fs: filesystem, hashing, runtimeRequire: requireRuntime ?? runtime.runtimeRequire });
  const labels = { ok: 'OK', 'missing/invalid': 'MISSING/INVALID', 'not-required': 'NOT REQUIRED', 'not-checked': 'NOT CHECKED' };
  for (const check of result.checks) {
    const message = `${labels[check.status]} ${check.label}${check.detail ? ': ' + check.detail : ''}${check.remediation ? '; ' + check.remediation : ''}${check.status === 'ok' && check.code.includes('.model.') ? ' sha256 matched' : ''}`;
    if (check.status === 'missing/invalid') output.error(message); else output.log(message);
  }
  return result.ok ? 0 : 1;
}
module.exports = { doctor, parseDoctorArgs };
if (require.main === module) doctor(process.argv.slice(2)).then(code => { process.exitCode = code; }).catch(() => { console.error(USAGE); process.exitCode = 1; });
