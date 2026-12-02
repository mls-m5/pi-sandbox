import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { run } from '../src/util.js';

const cli = fileURLToPath(new URL('../bin/pis.js', import.meta.url));
test('the moved web commands only point to legacy/ and start nothing', () => {
  for (const command of ['--server', '--connect', '--forward']) {
    const result = spawnSync(process.execPath, [cli, command, '--help'], { env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent' }, encoding: 'utf8' });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /moved to legacy\//);
  }
});

test('process runner permits an explicit cleanup grace period without changing normal termination status', async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pis-server-grace-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const ready = path.join(base, 'ready'), done = path.join(base, 'done');
  const code = `const fs = require('fs'); process.on('SIGTERM', () => setTimeout(() => { fs.writeFileSync(${JSON.stringify(done)}, 'clean'); process.exit(0); }, 100)); fs.writeFileSync(${JSON.stringify(ready)}, 'ready'); setInterval(() => {}, 1000);`;
  const pending = run(process.execPath, ['-e', code], { shutdownTimeoutMs: 2000, stdio: 'ignore' });
  for (let i = 0; i < 300 && !fs.existsSync(ready); i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(fs.existsSync(ready));
  process.emit('SIGTERM');
  assert.equal(await pending, 143);
  assert.equal(fs.readFileSync(done, 'utf8'), 'clean');
});
