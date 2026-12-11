import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir } from '../helpers.mjs';

const SANDBOX = path.join(import.meta.dirname, '..', 'sandbox.mjs');

// test/sandbox.mjs writes its own secrets where the server keeps them
// (image/entrypoint.sh gives it a fresh data directory): pointed at a real
// data volume it stops before touching anything.
test('sandbox mode refuses a data directory with a state repository', () => {
  const data = tmpDir('sandbox-data-');
  const state = path.join(data, 'server', 'state');
  fs.mkdirSync(path.join(state, '.git'), { recursive: true });
  fs.writeFileSync(path.join(state, 'pagepolish.toml'), '[roles]\n');
  const run = spawnSync(process.execPath, [SANDBOX], { env: { ...process.env, PAGEPOLISH_DATA_DIR: data }, encoding: 'utf8' });
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, /refusing to run.*state repository/);
  assert.equal(run.stdout, '');
  assert.equal(fs.readFileSync(path.join(state, 'pagepolish.toml'), 'utf8'), '[roles]\n');
  assert.deepEqual(fs.readdirSync(path.join(data, 'server')), ['state']);
});
