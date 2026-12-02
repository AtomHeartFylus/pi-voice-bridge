// Closed local control protocol: no prompts, transcripts, paths, or arbitrary commands.
export const CONTROL_MAX_BYTES = 512;
export const CONTROL_REQUEST_MS = 30000;
export const CONTROL_CLIENT_MS = 35000;
export const CONTROL_ACTIONS = Object.freeze(['toggle', 'cancel', 'status']);
export const CONTROL_STATUSES = Object.freeze(['idle', 'preparing', 'recording', 'finishing', 'processing', 'speaking', 'cancel-requested', 'busy', 'unavailable', 'error', 'timeout']);
export const isControlAction = value => CONTROL_ACTIONS.includes(value);
export const isControlStatus = value => CONTROL_STATUSES.includes(value);
const validId = id => typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id);
const keysAre = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

function decode(bytes) {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (!buffer.length || buffer.length > CONTROL_MAX_BYTES) throw new Error('Invalid control frame.');
  const text = buffer.toString('utf8');
  if (!text.endsWith('\n') || text.indexOf('\n') !== text.length - 1) throw new Error('Invalid control frame.');
  const line = text.slice(0, -1);
  let value;
  try { value = JSON.parse(line); } catch { throw new Error('Invalid control frame.'); }
  // Also rejects duplicate JSON keys, escaped aliases, and hidden trailing data.
  if (JSON.stringify(value) !== line) throw new Error('Noncanonical control frame.');
  return value;
}
function encode(value) {
  const buffer = Buffer.from(`${JSON.stringify(value)}\n`, 'utf8');
  if (buffer.length > CONTROL_MAX_BYTES) throw new Error('Control frame too large.');
  return buffer;
}
export function encodeControlRequest(requestId, action) {
  if (!validId(requestId) || !isControlAction(action)) throw new Error('Invalid control request.');
  return encode({ version: 1, requestId, action });
}
export function decodeControlRequest(bytes) {
  const value = decode(bytes);
  if (!keysAre(value, ['version', 'requestId', 'action']) || value.version !== 1 || !validId(value.requestId) || !isControlAction(value.action)) throw new Error('Invalid control request.');
  return value;
}
export function encodeControlResponse(requestId, status) {
  if (!validId(requestId) || !isControlStatus(status)) throw new Error('Invalid control response.');
  return encode({ version: 1, requestId, status });
}
export function decodeControlResponse(bytes, requestId) {
  const value = decode(bytes);
  if (!keysAre(value, ['version', 'requestId', 'status']) || value.version !== 1 || !validId(value.requestId) || value.requestId !== requestId || !isControlStatus(value.status)) throw new Error('Invalid control response.');
  return value;
}
