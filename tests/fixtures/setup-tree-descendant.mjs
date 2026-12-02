// Harmless C4 fixture: no files, network, audio, or further descendants.
const token = process.argv[2];
if (!/^[a-f0-9-]{36}$/.test(token || '') || !process.send) throw Error('Fixture IPC/token required');
process.send({ type: 'ready', pid: process.pid, token });
setTimeout(() => { process.exitCode = 9; if (process.connected) process.disconnect(); }, 45000);
