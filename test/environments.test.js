import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { Store } from '../src/store.js';
import { parse } from '../src/cli.js';
import { imagePlan, launchArgs } from '../src/container.js';
import { formatAptApproval, startAptRequestServer } from '../src/apt-requests.js';
import { handle } from '../src/runtime/claude-host-mcp.mjs';
import { listPeers, sendMessage } from '../src/network.js';
import {
  addEnvironmentPackages,
  createEnvironment,
  environmentProjects,
  listEnvironments,
  readEnvironment,
  resolveEnvironment,
  saveEnvironment,
  validateEnvironment,
} from '../src/environments.js';

const cli = fileURLToPath(new URL('../bin/pis.js', import.meta.url));

async function fixture(t, names = ['alpha', 'beta']) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pis-env-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const store = new Store(path.join(base, 'storage'));
  const projects = {};
  for (const name of names) {
    const root = path.join(base, name);
    fs.mkdirSync(root);
    const registered = await store.register(root, name);
    // No credential proxy, so fake-Podman launches need no host login.
    const config = { ...registered, credentials: { env: [] } };
    await store.save(config, registered);
    projects[name] = store.load(registered.id);
  }
  return { base, store, projects };
}

test('environment files are validated strictly', () => {
  const env = { version: 1, name: 'cpp', owners: [], messages: 'all', image: { packages: [], extraInstructions: [] }, extensions: [] };
  validateEnvironment(env, 'cpp');
  assert.throws(() => validateEnvironment({ ...env, extra: 1 }, 'cpp'), /Unknown environment field/);
  assert.throws(() => validateEnvironment({ ...env, name: 'Bad Name' }), /lowercase/);
  assert.throws(() => validateEnvironment(env, 'other'), /rename/);
  assert.throws(() => validateEnvironment({ ...env, owners: ['abc12', 'abc12'] }), /distinct/);
  assert.throws(() => validateEnvironment({ ...env, image: { packages: ['rm -rf'], extraInstructions: [] } }), /Invalid apt package/);
  assert.throws(() => validateEnvironment({ ...env, image: { packages: [], extraInstructions: ['FROM x'] } }), /RUN/);
  assert.throws(() => validateEnvironment({ ...env, extensions: ['https://evil'] }), /extension source/);
  assert.throws(() => validateEnvironment({ ...env, messages: 'none' }), /messages must be/);
  validateEnvironment({ ...env, messages: 'owners' });
});

test('creating from a project copies its recipe and makes it the owner', async (t) => {
  const { store, projects } = await fixture(t);
  const alpha = { ...projects.alpha, image: { packages: ['cmake'], extraInstructions: ['RUN true'] } };
  await store.save(alpha, projects.alpha);
  const env = await createEnvironment(store, 'cpp', { from: alpha });
  assert.deepEqual(env.owners, [alpha.id]);
  assert.deepEqual(env.image, { packages: ['cmake'], extraInstructions: ['RUN true'] });
  assert.deepEqual(env.extensions, alpha.extensions);
  await assert.rejects(createEnvironment(store, 'cpp'), /already exists/);
  const empty = await createEnvironment(store, 'blank');
  assert.deepEqual(empty.owners, []);
  assert.deepEqual(listEnvironments(store).map((e) => e.name), ['blank', 'cpp']);
  assert.throws(() => readEnvironment(store, 'missing'), /Unknown environment: missing/);
  const mode = fs.statSync(path.join(store.root, 'environments', 'cpp', 'environment.json')).mode & 0o777;
  assert.equal(mode, 0o600);
});

test('saves refuse stale edits and unknown new owners', async (t) => {
  const { store, projects } = await fixture(t);
  const env = await createEnvironment(store, 'cpp');
  const first = await saveEnvironment(store, { ...env, owners: [projects.alpha.id] }, env);
  await assert.rejects(saveEnvironment(store, { ...env, owners: [] }, env), /changed meanwhile/);
  await assert.rejects(saveEnvironment(store, { ...first, owners: [...first.owners, 'zzzzz'] }, first), /Unknown owner/);
  const added = await addEnvironmentPackages(store, first, ['cmake', 'build-essential']);
  assert.deepEqual(added.image.packages, ['build-essential', 'python3', 'cmake']);
});

test('projects resolve image and extensions from their environment with a role', async (t) => {
  const { store, projects } = await fixture(t);
  const env = await createEnvironment(store, 'cpp');
  await saveEnvironment(store, { ...env, owners: [projects.alpha.id], image: { packages: ['cmake'], extraInstructions: [] }, extensions: [] }, env);
  const plain = resolveEnvironment(store, projects.alpha);
  assert.equal(plain.environment, undefined);
  assert.equal(plain.config, projects.alpha);
  const owner = resolveEnvironment(store, { ...projects.alpha, environment: 'cpp' });
  assert.equal(owner.role, 'owner');
  assert.deepEqual(owner.config.image.packages, ['cmake']);
  assert.deepEqual(owner.config.extensions, []);
  assert.deepEqual(projects.alpha.image.packages, ['build-essential', 'python3']); // project file untouched
  assert.equal(resolveEnvironment(store, { ...projects.beta, environment: 'cpp' }).role, 'follower');
  assert.deepEqual(environmentProjects([{ environment: 'cpp' }, {}], 'cpp').length, 1);
});

test('projects in one environment share one image that includes Claude', async (t) => {
  const { store, projects } = await fixture(t);
  await createEnvironment(store, 'cpp');
  const a = resolveEnvironment(store, { ...projects.alpha, environment: 'cpp' }).config;
  const b = resolveEnvironment(store, { ...projects.beta, environment: 'cpp', agent: 'claude' }).config;
  const planA = imagePlan(a);
  assert.equal(planA.image, imagePlan(b).image);
  assert.match(planA.image, /^localhost\/pis-env-cpp:[a-f0-9]{20}$/);
  assert.match(planA.content, /@anthropic-ai\/claude-code@/);
  assert.match(imagePlan(projects.alpha).image, new RegExp(`^localhost/pis-${projects.alpha.id}:`));
  assert.doesNotMatch(imagePlan(projects.alpha).content, /claude-code/);
});

test('CLI parsing of environment commands', () => {
  assert.deepEqual(parse(['--env-new', 'cpp', '--from', 'alpha']), { action: 'env-new', mode: 'pi', fresh: false, args: [], target: 'cpp', from: 'alpha' });
  assert.equal(parse(['--env-use', 'cpp', '--owner']).owner, true);
  assert.equal(parse(['--env-leave', '--project', 'alpha']).action, 'env-leave');
  assert.equal(parse(['--env-list']).action, 'env-list');
  assert.equal(parse(['--env-edit=cpp']).target, 'cpp');
  assert.throws(() => parse(['--env-new', 'Bad']), /lowercase/);
  assert.throws(() => parse(['--owner']), /--owner is only valid/);
  assert.throws(() => parse(['--env-list', '--project', 'x']), /--project is not valid/);
  assert.throws(() => parse(['--env-use']), /requires a value/);
});

test('followers get a Git-only proposal socket; the approval names affected projects', async (t) => {
  const { store, projects } = await fixture(t);
  const follower = await startAptRequestServer(projects.beta, store, { gitOnly: true, follower: true });
  t.after(() => follower.close());
  assert.equal(follower.follower, true);
  assert.equal(follower.gitOnly, true);
  const claude = { ...projects.beta, agent: 'claude' };
  const base = { cwd: claude.root, image: 'img', tty: false, stdinIsTTY: true };
  const args = launchArgs(store, claude, ['claude'], { ...base, aptRequests: follower }).args;
  assert.ok(args.includes('PIS_HOST_GIT_ONLY=1'));
  assert.throws(() => launchArgs(store, claude, ['claude'], { ...base, aptRequests: { directory: '/x', gitOnly: true } }), /web Git-only/);
  const text = formatAptApproval({ packages: ['cmake'], reason: 'build' }, '42', { environment: { name: 'cpp', projects: ['alpha', 'beta'] } }).text;
  assert.match(text, /Shared environment cpp: affects 2 projects \(alpha, beta\)/);
  assert.doesNotMatch(formatAptApproval({ packages: ['cmake'], reason: 'build' }, '42').text, /Shared environment/);
});

test('Claude MCP hides the package tool in Git-only launches', async () => {
  const list = async (env) => (await handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, env)).result.tools.map((tool) => tool.name);
  assert.deepEqual(await list({ PIS_APT_SOCKET: '/x' }), ['request_apt_packages', 'request_host_git']);
  assert.deepEqual(await list({ PIS_APT_SOCKET: '/x', PIS_HOST_GIT_ONLY: '1' }), ['request_host_git']);
  const refused = await handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'request_apt_packages', arguments: { packages: ['x'], reason: 'y' } } }, { PIS_APT_SOCKET: '/nonexistent', PIS_HOST_GIT_ONLY: '1' }, () => assert.fail('must not stop'));
  assert.equal(refused.result.isError, true);
});

test('CLI: env-new --from, env-use, env-list, show, launch image and env-leave', async (t) => {
  const { base, store, projects } = await fixture(t);
  const bin = path.join(base, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'podman'), `#!${process.execPath}
    const args = process.argv.slice(2);
    if (args[0] === 'info') console.log(JSON.stringify({host:{security:{rootless:true,selinuxEnabled:false},serviceIsRemote:false}}));
    else if (args[0] === 'run') console.log(JSON.stringify(args));
    else if (args[0] === 'container') process.exitCode = 1;
  `, { mode: 0o700 });
  const invoke = (project, args) => spawnSync(process.execPath, [cli, ...args], {
    cwd: projects[project].root, encoding: 'utf8', timeout: 15000,
    env: { ...process.env, PIS_HOME: store.root, PIS_AUTO_PRUNE: '0', PIS_AUTO_UPDATE: '0', PATH: `${bin}:${process.env.PATH}` },
  });
  const ok = (result) => { assert.equal(result.status, 0, result.stderr); return result.stdout; };
  ok(invoke('alpha', ['--env-new', 'cpp', '--from', 'alpha']));
  assert.equal(store.load(projects.alpha.id).environment, 'cpp');
  ok(invoke('beta', ['--env-use', 'cpp']));
  const listed = JSON.parse(ok(invoke('beta', ['--env-list'])));
  assert.deepEqual(listed.map(({ name, owners, followers }) => ({ name, owners, followers })), [{ name: 'cpp', owners: ['alpha'], followers: ['beta'] }]);
  assert.match(ok(invoke('beta', ['--list'])), /\tcpp$/m);
  const showA = JSON.parse(ok(invoke('alpha', ['--show'])));
  const showB = JSON.parse(ok(invoke('beta', ['--show'])));
  assert.equal(showA.image, showB.image);
  assert.deepEqual([showA.environment.role, showB.environment.role], ['owner', 'follower']);
  assert.equal(showB.config.environment, 'cpp');
  const run = JSON.parse(ok(invoke('beta', ['--exec', '--', 'true'])));
  assert.ok(run.includes(showB.image));
  const updates = invoke('beta', ['--updates', 'on']);
  assert.notEqual(updates.status, 0);
  assert.match(updates.stderr, /not available for projects in a shared environment/);
  ok(invoke('beta', ['--env-use', 'cpp', '--owner']));
  assert.deepEqual(readEnvironment(store, 'cpp').owners.length, 2);
  ok(invoke('beta', ['--env-leave']));
  assert.equal(store.load(projects.beta.id).environment, undefined);
  assert.deepEqual(readEnvironment(store, 'cpp').owners, [projects.alpha.id]);
  const own = JSON.parse(ok(invoke('beta', ['--show'])));
  assert.match(own.image, new RegExp(`pis-${projects.beta.id}:`));
  assert.equal(own.environment, undefined);
  const rebuildDefaults = invoke('alpha', ['--rebuild-defaults']);
  assert.notEqual(rebuildDefaults.status, 0);
  assert.match(rebuildDefaults.stderr, /pis --env-edit cpp/);
});

test('messages "owners": followers only exchange messages with their environment owners', async (t) => {
  const { store, projects } = await fixture(t, ['boss', 'helper', 'worker', 'outsider']);
  const join = async (name, extra) => {
    const current = store.load(projects[name].id);
    const updated = { ...current, network: 'team', ...extra };
    await store.save(updated, current);
    projects[name] = store.load(projects[name].id);
  };
  for (const name of ['boss', 'helper', 'worker']) await join(name, { environment: 'cpp' });
  await join('outsider', {});
  const env = await createEnvironment(store, 'cpp');
  const owned = await saveEnvironment(store, { ...env, owners: [projects.boss.id] }, env);
  const peers = (name) => listPeers(store, projects[name]).map((p) => p.name).sort();
  // Default "all": everybody in the network sees everybody.
  assert.deepEqual(peers('helper'), ['boss', 'outsider', 'worker']);
  await saveEnvironment(store, { ...owned, messages: 'owners' }, owned);
  assert.deepEqual(peers('helper'), ['boss']);
  assert.deepEqual(peers('worker'), ['boss']);
  assert.deepEqual(peers('boss'), ['helper', 'outsider', 'worker']);
  assert.deepEqual(peers('outsider'), ['boss']);
  assert.throws(() => sendMessage(store, projects.helper, { to: 'worker', text: 'hi' }), /not allowed: in this environment followers exchange messages only with its owners/);
  assert.throws(() => sendMessage(store, projects.outsider, { to: 'helper', text: 'hi' }), /not allowed/);
  assert.throws(() => sendMessage(store, projects.boss, { to: 'helper', text: 'hi', reply_to: 'worker' }), /not allowed/);
  assert.throws(() => sendMessage(store, projects.helper, { to: 'nobody', text: 'hi' }), /Unknown recipient/);
  assert.equal(sendMessage(store, projects.helper, { to: 'boss', text: 'need cmake' }).to, 'boss');
  assert.equal(sendMessage(store, projects.boss, { to: 'worker', text: 'done' }).to, 'worker');
  // A broken environment file fails closed for its members.
  fs.writeFileSync(path.join(store.root, 'environments', 'cpp', 'environment.json'), '{broken');
  assert.deepEqual(peers('boss'), []); // owners unknown: every member is isolated
  assert.deepEqual(peers('helper'), []);
});
