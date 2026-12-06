const test = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');
const { manualScanTrigger } = require('../index');

test('a supervisor request wakes an idle scan and coalesces requests during a scan', async () => {
  const input = new PassThrough();
  const wait = manualScanTrigger(input);
  const pending = wait(1000);
  input.write('"sync_');
  input.write('agenda"\n"sync_agenda"\n');
  assert.equal(await pending, true);
  assert.equal(await wait(1), false);
  input.end();
});

test('unknown commands leave the automatic timer in control', async () => {
  const input = new PassThrough();
  const wait = manualScanTrigger(input);
  const pending = wait(2);
  input.end('"another_command"\n');
  assert.equal(await pending, false);
});
