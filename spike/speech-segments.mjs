import { validateBackend } from './backend-config.mjs';

export const ORDINARY_SPEECH_LIMIT = 65536;

export function planOrdinarySpeech(text, { options } = {}) {
  if (typeof text !== 'string' || !text.trim() || text.length > ORDINARY_SPEECH_LIMIT || !text.isWellFormed() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u.test(text)) throw Error('Invalid ordinary speech text');
  if (options !== undefined) validateBackend('ttsOptions', options);

  const pieces = [];
  let part = '', preferred = 0;
  function add(unit) {
    if (part.length + unit.length > 512) {
      const cut = preferred >= 256 ? preferred : part.length;
      pieces.push(part.slice(0, cut));
      part = part.slice(cut);
      preferred = 0;
      if (part.length + unit.length > 512) {
        pieces.push(part);
        part = '';
      }
    }
    part += unit;
    if (/\s$/u.test(unit) || /[.!?。！？]$/u.test(unit)) preferred = part.length;
  }
  // Keep normal graphemes intact; a grapheme longer than the wire limit must
  // instead be split at code point boundaries (never between surrogate halves).
  const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  for (const { segment } of segmenter.segment(text)) {
    if (segment.length <= 512) add(segment);
    else for (const point of segment) add(point);
  }
  if (part) pieces.push(part);
  const segments = pieces.filter(piece => piece.trim());
  const batches = [];
  let batch = [];
  for (const segment of segments) {
    const candidate = [...batch, segment];
    const request = options === undefined ? { segments: candidate } : { segments: candidate, options };
    if (candidate.length > 16 || Buffer.byteLength(JSON.stringify(request), 'utf8') > 32768) {
      if (!batch.length) throw Error('Speech segment exceeds payload limit');
      batches.push(batch);
      batch = [segment];
      const single = options === undefined ? { segments: batch } : { segments: batch, options };
      if (Buffer.byteLength(JSON.stringify(single), 'utf8') > 32768) throw Error('Speech segment exceeds payload limit');
    } else batch = candidate;
  }
  if (batch.length) batches.push(batch);
  return { pieces, segments, batches };
}
