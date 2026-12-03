import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { defaults, validate } from '../src/config.js';
import { containerfile } from '../src/image-plan.js';
import { launchArgs, sharedTools, toolsInstructions, TOOLS_DIR } from '../src/container.js';

const store = { root: '/storage', projectDir: (id) => `/storage/projects/${id}` };
const config = { ...defaults('abc12', '/work/app', 'app'), credentials: { env: [] } };

test('the main agent writes the project tools folder; slots read it; environments use owners', () => {
  assert.deepEqual(sharedTools(store, config), { dir: '/storage/projects/abc12/tools', writable: true });
  assert.deepEqual(sharedTools(store, config, { slot: 'tester' }), { dir: '/storage/projects/abc12/tools', writable: false });
  const environment = { name: 'cpp' };
  assert.deepEqual(sharedTools(store, config, { environment, role: 'owner' }), { dir: '/storage/environments/cpp/tools', writable: true });
  assert.equal(sharedTools(store, config, { environment, role: 'follower' }).writable, false);
  assert.equal(sharedTools(store, config, { environment, role: 'owner', slot: 'x' }).writable, false);
  assert.equal(sharedTools(store, { ...config, sharedTools: false }), undefined);
  validate({ ...config, sharedTools: false }, { paths: false });
  assert.throws(() => validate({ ...config, sharedTools: 'yes' }, { paths: false }), /sharedTools/);
});

test('the folder is mounted rw or ro at /pis/tools and the agent is told how to use it', () => {
  const base = { cwd: config.root, image: 'image', tty: false, stdinIsTTY: true };
  const rw = launchArgs(store, config, ['pi'], { ...base, tools: { dir: '/t', writable: true } }).args;
  assert.ok(rw.includes(`/t:${TOOLS_DIR}:rw`));
  const ro = launchArgs(store, config, ['pi'], { ...base, tools: { dir: '/t', writable: false }, selinux: true }).args;
  assert.ok(ro.includes(`/t:${TOOLS_DIR}:ro,z`));
  assert.ok(!launchArgs(store, config, ['pi'], base).args.some((arg) => arg.includes(TOOLS_DIR)));
  assert.match(toolsInstructions({ writable: true }), /APPENDS to PATH.*embuilder build ALL.*EM_FROZEN_CACHE=1/s);
  assert.match(toolsInstructions({ writable: false }, { main: 'app' }), /read-only for you.*ask the main agent.*missing library\/port.*do not copy the cache/s);
  assert.match(toolsInstructions({ writable: false }, { environment: { name: 'cpp' } }), /ask an owner/);
  assert.equal(toolsInstructions(undefined), undefined);
});

test('every image sources tools-env.sh from BASH_ENV and interactive bash', () => {
  const text = containerfile({ agent: 'pi', image: { packages: [], extraInstructions: [] }, extensions: [] });
  assert.match(text, /ENV BASH_ENV=\/opt\/pis\/tools-env\.sh/);
  assert.match(text, /sed -i '1i \. \/opt\/pis\/tools-env\.sh' \/etc\/bash\.bashrc/);
  assert.match(text, /ln -s \/opt\/pis\/tools-env\.sh \/etc\/profile\.d\/pis-tools\.sh/);
  assert.match(text, /COPY [^\n]*tools-env\.sh[^\n]* \/opt\/pis\//);
});

test('tools-env.sh sources each tool env.sh once and survives a missing or broken one', { skip: !fs.existsSync('/bin/bash') }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pis-tools-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tools = path.join(dir, 'tools');
  fs.mkdirSync(path.join(tools, 'emsdk'), { recursive: true });
  fs.mkdirSync(path.join(tools, 'broken'));
  fs.mkdirSync(path.join(tools, 'none'));
  fs.writeFileSync(path.join(tools, 'emsdk', 'env.sh'), 'export EMSDK=/x\nexport PATH="$PATH:/x/bin"\necho noisy\n');
  fs.writeFileSync(path.join(tools, 'broken', 'env.sh'), 'return 3\n');
  const script = path.join(dir, 'tools-env.sh');
  fs.writeFileSync(script, fs.readFileSync(new URL('../src/runtime/tools-env.sh', import.meta.url), 'utf8').replaceAll('/pis/tools', tools));
  const run = (env) => spawnSync('/bin/bash', ['-c', 'echo "$EMSDK|$PATH"'], {
    // Plain pipes: with a socket stdin (Node's default) bash reads bash.bashrc instead of BASH_ENV.
    stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', env: { PATH: '/usr/bin:/bin', BASH_ENV: script, ...env } });
  const result = run({});
  assert.equal(result.stdout.trim(), '/x|/usr/bin:/bin:/x/bin');
  assert.equal(run({ PIS_TOOLS_ENV_LOADED: '1' }).stdout.trim(), '|/usr/bin:/bin');
});
