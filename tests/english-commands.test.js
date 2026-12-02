const { test } = require('node:test');
const assert = require('node:assert/strict');

test('canonical speech commands and native argument suggestions are English', async () => {
  const { install } = await import('../voice-review.ts');
  const commands = {};
  install({registerCommand:(name,spec)=>{commands[name]=spec;},registerFlag(){},registerShortcut(){},on(){}},{});
  assert.equal(commands.voce, undefined);
  assert.ok(commands.voice);
  assert.ok(commands['voice-settings']);
  assert.deepEqual(commands.voice.getArgumentCompletions('').map(x=>x.value), ['cancel','pause','resume','status']);
  assert.deepEqual(commands.voice.getArgumentCompletions('re').map(x=>x.value), ['resume']);
  assert.equal(commands.voice.getArgumentCompletions('unknown'), null);
});
