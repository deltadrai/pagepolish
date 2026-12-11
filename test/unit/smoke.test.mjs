import test from 'node:test';
import assert from 'node:assert/strict';

test('smol-toml is installed and exposes parse', async () => {
  const toml = await import('smol-toml');
  assert.equal(typeof toml.parse, 'function');
});
