import path from 'node:path';
import { runtimeRequire } from './runtime-config.mjs';

function makeWave() {
  const rate = 48000, count = 14400, bytes = count * 2;
  const wave = Buffer.alloc(44 + bytes);
  wave.write('RIFF', 0); wave.writeUInt32LE(36 + bytes, 4);
  wave.write('WAVEfmt ', 8); wave.writeUInt32LE(16, 16);
  wave.writeUInt16LE(1, 20); wave.writeUInt16LE(1, 22);
  wave.writeUInt32LE(rate, 24); wave.writeUInt32LE(rate * 2, 28);
  wave.writeUInt16LE(2, 32); wave.writeUInt16LE(16, 34);
  wave.write('data', 36); wave.writeUInt32LE(bytes, 40);
  for (let i = 0; i < count; i++) {
    wave.writeInt16LE(Math.round(8191 * Math.min(1, i / 240, (count - 1 - i) / 240) * Math.sin(2 * Math.PI * 880 * i / rate)), 44 + i * 2);
  }
  return wave;
}

// Binding is prepared only on demand; this module never loads a DLL at import time.
export async function prepareStartCue({ platform = process.platform, env = process.env, koffi } = {}) {
  const root = env.SystemRoot || env.WINDIR;
  if (platform !== 'win32' || typeof root !== 'string' || !/^[a-zA-Z]:\\/.test(root) || root.split(/[\\/]/).some(part => part === '.' || part === '..') || root.includes('/')) {
    throw new Error('Windows system root required');
  }
  const filename = path.win32.join(root, 'System32', 'winmm.dll');
  const binding = koffi ?? runtimeRequire(env)('koffi');
  const library = binding.load(filename);
  const playSound = library.func('int __stdcall PlaySoundW(const void *sound, void *module, uint32_t flags)');
  if (typeof playSound.async !== 'function') throw new Error('async PlaySoundW unavailable');
  const wave = makeWave();
  return () => new Promise((resolve, reject) => {
    // Synchronous native playback runs on Koffi's worker; keep all inputs alive until completion.
    playSound.async(wave, null, 0x16, (error, result) => {
      void library; void playSound; void wave;
      if (error) reject(error);
      else if (!Number.isInteger(result) || result < -2147483648 || result > 2147483647 || result === 0) reject(new Error('PlaySoundW failed'));
      else resolve();
    });
  });
}
