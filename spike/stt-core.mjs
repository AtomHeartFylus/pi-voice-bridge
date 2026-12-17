// Internal, process-local timing only. Never put samples into adapter options or IPC.
export function startSttTiming(stage, onTiming, timingNow = () => performance.now()) {
  if (typeof onTiming !== 'function') return;
  try {
    const start = timingNow();
    if (!Number.isFinite(start)) return;
    return () => {
      try {
        const end = timingNow();
        if (!Number.isFinite(end) || end < start || !Number.isFinite(end - start)) return;
        const result = onTiming({ stage, durationMs: end - start });
        result?.catch?.(() => {});
      } catch {} // Observer/clock failure must not change capture or disposition.
    };
  } catch {}
}

// No native imports or capture operations are exposed here. Segment offsets are
// samples, [startSample, endSample), per transcribe-cpp's public types.
export async function vadGate(pcm, runVad, runAsr) {
  if (!(pcm instanceof Float32Array) || !pcm.length) throw new Error('invalid PCM');
  const result = await runVad(pcm); // borrowed buffer remains unchanged until completion
  if (!result || result.firstFrame !== 0 || !Array.isArray(result.probs) ||
      !result.probs.length || result.probs.some(p => !Number.isFinite(p) || p < 0 || p > 1) ||
      !Array.isArray(result.segments)) throw new Error('invalid VAD result');
  for (const segment of result.segments) {
    if (!segment || !Number.isInteger(segment.startSample) || !Number.isInteger(segment.endSample) ||
        segment.startSample < 0 || segment.endSample > pcm.length || segment.startSample >= segment.endSample) {
      throw new Error('invalid VAD segment');
    }
  }
  if (!result.segments.length) return { speech: false, segments: [], asr: null };
  const asr = await runAsr(pcm); // same immutable PCM remains alive until native completion
  if (!asr || typeof asr.text !== 'string' || asr.aborted !== false || asr.truncated !== false) {
    throw new Error('invalid or incomplete ASR result');
  }
  return { speech: true, segments: result.segments, asr };
}

export function validateModel(role, model, language = 'it') {
  const info = { backend: model.backend, device: model.device, roles: model.roles };
  if (!['asr', 'vad'].includes(role) || info.device?.deviceType !== 'cpu' ||
      !/^cpu$/i.test(info.backend) || !Array.isArray(info.roles) || !info.roles.includes(role)) {
    throw new Error(`unexpected ${role} model role/backend/device`);
  }
  if (role === 'asr') {
    info.capabilities = model.capabilities;
    if (info.capabilities?.nativeSampleRate !== 16000 || !info.capabilities.languages?.includes(language)) throw new Error('unexpected ASR sample rate or Italian unavailable');
  } else {
    info.vadInfo = model.vadInfo;
    if (info.vadInfo?.sampleRate !== 16000 || info.vadInfo?.frameSamples !== 512) throw new Error('unexpected VAD sample rate or frame size');
  }
  return info;
}
