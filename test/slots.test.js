import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { Store } from '../src/store.js';
import { parse } from '../src/cli.js';
import { defaults, validate, validateSlots } from '../src/config.js';
import { projectMounts, slotInstructions } from '../src/container.js';
import { recoverProjectLocks } from '../src/locks.js';
import {
  effectiveNetwork,
  listPeers,
  receiveMessages,
  sendMessage,
  slotIdentity,
} from '../src/network.js';

const cli = fileURLToPath(new URL('../bin/pis.js', import.meta.url));

async function fixture(t, names = ['app', 'other']) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pis-slots-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const store = new Store(path.join(base, 'storage'));
  const projects = {};
  for (const name of names) {
    const root = path.join(base, name);
    fs.mkdirSync(root);
    const registered = await store.register(root, name);
    await store.save({ ...registered, credentials: { env: [] } }, registered);
    projects[name] = store.load(registered.id);
  }
  return { base, store, projects };
}

async function withSlots(store, project, slots, extra = {}) {
  await store.save({ ...project, slots, ...extra }, project);
  return store.load(project.id);
}

test('slot declarations are validated strictly', () => {
  // An empty write list is a read-only reviewer (it can still use .git).
  validateSlots({ review: { write: [] } });
  validateSlots({ tester: {}, 'ui-2': { role: 'UI work', write: ['web', 'docs/ui'], agent: 'claude' } });
  for (const bad of [
    { main: {} },
    { update: {} },
    { Tester: {} },
    { ['a'.repeat(17)]: {} },
    { t: { unknown: 1 } },
    { t: { agent: 'codex' } },
    { t: { role: 'x'.repeat(2001) } },
    { t: { write: ['/abs'] } },
    { t: { write: ['../out'] } },
    { t: { write: ['.git'] } },
    { t: { write: ['.git/hooks'] } },
    { t: { write: ['.'] } },
    { t: { write: ['a/../b'] } },
  ])
    assert.throws(() => validateSlots(bad), /slot|slots\./, JSON.stringify(bad));
  assert.throws(() => validate({ ...defaults('abc12', '/work/app', 'app'), network: 'slots-abc12' }, { paths: false }), /reserved/);
});

test('a write list mounts the project read-only except .git and the listed folders', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pis-slot-mounts-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.deepEqual(projectMounts(root, undefined, ',z'), ['--volume', `${root}:${root}:rw,z`]);
  assert.deepEqual(projectMounts(root, ['tests']), ['--volume', `${root}:${root}:ro`, '--volume', `${root}/tests:${root}/tests:rw`]);
  fs.mkdirSync(path.join(root, '.git'));
  assert.deepEqual(projectMounts(root, ['tests', 'docs/x']), [
    '--volume', `${root}:${root}:ro`,
    '--volume', `${root}/.git:${root}/.git:rw`,
    '--volume', `${root}/tests:${root}/tests:rw`,
    '--volume', `${root}/docs/x:${root}/docs/x:rw`,
  ]);
});

test('instructions give a slot its role and merge rules and tell the main agent about its slots', () => {
  const config = { id: 'abc12', name: 'app', slots: { tester: { role: 'Write tests', write: ['test'] }, docs: {} } };
  const slot = slotInstructions(config, 'tester');
  assert.match(slot, /agent slot "tester" of project app/);
  assert.match(slot, /Your role: Write tests/);
  assert.match(slot, /write only in: test \(and \.git\)/);
  assert.match(slot, /only the main agent merges/);
  assert.match(slot, /message only the main agent \("app"\)/);
  assert.match(slot, /take your tasks from its messages and do what it asks/);
  assert.match(slot, /user's instructions come first/);
  assert.match(slot, /wait for a message instead of starting work of your own/);
  assert.match(slot, /cannot push or request host actions/);
  assert.match(slotInstructions(config, 'docs'), /Change only files that belong to your task/);
  const main = slotInstructions(config);
  assert.match(main, /app\/tester \(Write tests\); app\/docs/);
  assert.match(main, /only agent that merges/);
  assert.match(main, /You lead them: they wait for tasks from your messages/);
  assert.equal(slotInstructions({ id: 'abc12' }), undefined);
});

test('slots talk only to their own main agent, in a private network when the project has none', async (t) => {
  const { store, projects } = await fixture(t, ['app', 'other', 'third']);
  const app = await withSlots(store, projects.app, { tester: {}, docs: {} });
  const other = await withSlots(store, projects.other, { helper: {} }, { network: 'team' });
  const third = await withSlots(store, projects.third, {}, { network: 'team' });
  const appNet = { ...app, network: effectiveNetwork(app) };
  assert.equal(appNet.network, `slots-${app.id}`);
  assert.equal(effectiveNetwork(third), 'team');
  assert.equal(effectiveNetwork(projects.app), `slots-${app.id}`);
  const tester = slotIdentity(app, 'tester');
  assert.deepEqual(tester, { ...app, id: `${app.id}-tester`, name: 'app/tester', project: app.id, slot: 'tester', network: `slots-${app.id}` });

  assert.deepEqual(listPeers(store, appNet).map((p) => p.name).sort(), ['app/docs', 'app/tester']);
  assert.deepEqual(listPeers(store, tester).map((p) => p.name), ['app']);
  sendMessage(store, tester, { to: 'app', text: 'ready to merge' });
  sendMessage(store, appNet, { to: 'app/docs', text: 'please document X' });
  assert.throws(() => sendMessage(store, tester, { to: 'app/docs', text: 'hi' }), /not allowed/);
  assert.throws(() => sendMessage(store, appNet, { to: 'app/tester', text: 'hi', reply_to: 'app/docs' }), /not allowed/);
  assert.deepEqual(receiveMessages(store, appNet).map((m) => [m.from.name, m.text]), [['app/tester', 'ready to merge']]);
  assert.deepEqual(receiveMessages(store, slotIdentity(app, 'docs')).map((m) => m.text), ['please document X']);

  // In a shared network, other projects see the main agent but never its slots.
  const helper = slotIdentity(other, 'helper');
  assert.deepEqual(listPeers(store, third).map((p) => p.name).sort(), ['other']);
  assert.deepEqual(listPeers(store, other).map((p) => p.name).sort(), ['other/helper', 'third']);
  assert.throws(() => sendMessage(store, third, { to: 'other/helper', text: 'hi' }), /not allowed/);
  assert.throws(() => sendMessage(store, helper, { to: 'third', text: 'hi' }), /not allowed/);
  sendMessage(store, helper, { to: 'other', text: 'done' });
});

test('CLI parsing of --slot', () => {
  assert.equal(parse(['--slot', 'tester']).slot, 'tester');
  assert.equal(parse(['--slot=tester', '--claude']).agent, 'claude');
  for (const bad of [['--slot', 'main'], ['--slot', 'Bad'], ['--slot', 'x', '--list'], ['--slot']])
    assert.throws(() => parse(bad), /--slot/, bad.join(' '));
});

test('CLI: a slot is created on first use and runs with its own home, lock and instructions while the main agent holds the project lock', async (t) => {
  const { base, store, projects } = await fixture(t, ['app']);
  const bin = path.join(base, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'podman'), `#!${process.execPath}
    const args = process.argv.slice(2);
    if (args[0] === 'info') console.log(JSON.stringify({host:{security:{rootless:true,selinuxEnabled:false},serviceIsRemote:false}}));
    else if (args[0] === 'run') console.log(JSON.stringify(args));
    else if (args[0] === 'container') process.exitCode = 1;
  `, { mode: 0o700 });
  const invoke = (args) => spawnSync(process.execPath, [cli, ...args], {
    cwd: projects.app.root, encoding: 'utf8', timeout: 15000,
    env: { ...process.env, PIS_HOME: store.root, PIS_AUTO_PRUNE: '0', PIS_AUTO_UPDATE: '0', PATH: `${bin}:${process.env.PATH}` },
  });
  const id = projects.app.id;
  fs.mkdirSync(path.join(projects.app.root, '.git'));
  // The main agent is "running": it holds the project lock for the whole slot launch.
  await store.projectLock(id, async () => {
    const first = invoke(['--slot', 'tester']);
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stderr, /created agent slot tester/);
    assert.deepEqual(store.load(id).slots, { tester: {} });
    const args = JSON.parse(first.stdout);
    const state = path.join(store.projectDir(id), 'slots', 'tester', 'state');
    assert.ok(args.includes(`${state}:/pis/home:rw`), 'own home');
    assert.ok(args[args.indexOf('--name') + 1].startsWith(`pis-${id}-tester-`));
    assert.ok(args.includes(`${projects.app.root}:${projects.app.root}:rw`), 'no write list: full access');
    const prompt = args[args.indexOf('--append-system-prompt') + 1];
    assert.match(prompt, /agent slot "tester" of project app/);
    assert.ok(args.some((arg) => arg === 'PIS_NET_SOCKET=/pis/net/net.sock'), 'messaging to the main agent');
    assert.ok(!fs.existsSync(path.join(store.projectDir(id), 'slots', 'tester', 'agent.lock')), 'slot lock released');
    assert.ok(args.includes(`${path.join(store.projectDir(id), 'tools')}:/pis/tools:ro`), 'slots read the shared tools');

    const current = store.load(id);
    await store.save({ ...current, slots: { tester: { role: 'Tests only', write: ['test'] } } }, current);
    const limited = JSON.parse(invoke(['--slot', 'tester']).stdout);
    assert.ok(limited.includes(`${projects.app.root}:${projects.app.root}:ro`));
    assert.ok(limited.includes(`${projects.app.root}/.git:${projects.app.root}/.git:rw`));
    assert.ok(limited.includes(`${projects.app.root}/test:${projects.app.root}/test:rw`));
    assert.ok(fs.statSync(path.join(projects.app.root, 'test')).isDirectory(), 'write folder created');
    assert.match(limited[limited.indexOf('--append-system-prompt') + 1], /Your role: Tests only/);
  });
  // The main agent is told about its slots.
  const main = JSON.parse(invoke([]).stdout);
  assert.match(main[main.indexOf('--append-system-prompt') + 1], /app\/tester \(Tests only\)/);
  assert.ok(main.includes(path.join(store.projectDir(id), 'state') + ':/pis/home:rw'));
  assert.ok(main.includes(`${path.join(store.projectDir(id), 'tools')}:/pis/tools:rw`), 'the main agent writes them');
});

test('unlock checks only the slot\'s own containers before removing a dead slot lock', async (t) => {
  const { store, projects } = await fixture(t, ['app']);
  const id = projects.app.id;
  const dir = path.join(store.projectDir(id), 'slots', 'tester');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'agent.lock'), JSON.stringify({ version: 1, pid: 999999, nonce: 'a'.repeat(32) }), { mode: 0o600 });
  const seen = [];
  const result = recoverProjectLocks(store, {
    project: id,
    dryRun: true,
    ownerState: () => 'dead',
    containers: (project) => { seen.push(project); return [`pis-${id}-a1b2c3d4e5`]; },
  });
  const slot = result.locks.find((lock) => lock.scope === 'slot tester');
  assert.ok(slot, JSON.stringify(result.locks));
  // The main agent's running container does not block the dead slot lock (and vice versa).
  assert.notEqual(slot.status, 'blocked', JSON.stringify(slot));
});

test('slot worktrees: created inside the container from HEAD, reused, never over other content; mounts and instructions', async t => {
  const { prepareSlotWorktree } = await import('../src/runtime/image-entry.mjs');
  const { slotWorktree, launchArgs } = await import('../src/container.js');
  const { execFileSync } = await import('node:child_process');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pis-worktree-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', HOME: root };
  const git = args => execFileSync('git', ['-C', root, ...args], { env, encoding: 'utf8' }).trim();
  git(['init', '-q', '-b', 'main']); fs.writeFileSync(path.join(root, 'a.txt'), 'a\n');
  git(['add', 'a.txt']); git(['-c', 'user.name=T', '-c', 'user.email=t@e', 'commit', '-qm', 'one']);
  const config = { id: 'abc12', name: 'app', root, slots: { web: {}, review: { worktree: false } } };
  const worktree = slotWorktree(config, 'web');
  assert.deepEqual(worktree, { dir: path.join(root, '.worktrees/web'), relative: '.worktrees/web', branch: 'slot/web' });
  assert.equal(slotWorktree(config, 'review'), undefined);
  assert.equal(slotWorktree(config), undefined);
  fs.mkdirSync(worktree.dir, { recursive: true });
  const run = args => { try { execFileSync('git', args, { env, stdio: 'ignore' }); return 0; } catch (error) { return error.status ?? 1; } };
  const vars = { PIS_SLOT_REPO: root, PIS_SLOT_WORKTREE: worktree.dir, PIS_SLOT_BRANCH: worktree.branch };
  const logs = [];
  assert.equal(prepareSlotWorktree(vars, run, m => logs.push(m)), 'created');
  assert.equal(execFileSync('git', ['-C', worktree.dir, 'rev-parse', '--abbrev-ref', 'HEAD'], { env, encoding: 'utf8' }).trim(), 'slot/web');
  assert.equal(git(['status', '--porcelain']), '', '.worktrees is excluded from the main status');
  assert.match(fs.readFileSync(path.join(root, '.git/info/exclude'), 'utf8'), /^\/\.worktrees\/$/m);
  assert.equal(prepareSlotWorktree(vars, run, () => {}), 'exists');
  // Removed worktree folder, branch kept: reused with its commits.
  git(['worktree', 'remove', '--force', worktree.dir]); fs.mkdirSync(worktree.dir);
  assert.equal(prepareSlotWorktree(vars, run, () => {}), 'created');
  assert.equal(fs.readFileSync(path.join(root, '.git/info/exclude'), 'utf8').match(/\/\.worktrees\//g).length, 1);
  const other = path.join(root, '.worktrees/other'); fs.mkdirSync(other); fs.writeFileSync(path.join(other, 'keep'), 'x');
  assert.equal(prepareSlotWorktree({ ...vars, PIS_SLOT_WORKTREE: other, PIS_SLOT_BRANCH: 'slot/other' }, run, () => {}), 'skipped');
  assert.ok(fs.existsSync(path.join(other, 'keep')));
  assert.equal(prepareSlotWorktree({}, run), 'none');
  // Another worktree the slot cannot see (outside the project) keeps its registration.
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'pis-outside-wt-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  git(['worktree', 'add', '-q', '-b', 'host-branch', path.join(outside, 'wt')]);
  const hidden = path.join(outside, 'wt'); fs.renameSync(hidden, `${hidden}-moved`); // invisible, as in a slot container
  git(['worktree', 'remove', '--force', worktree.dir]); fs.mkdirSync(worktree.dir);
  assert.equal(prepareSlotWorktree(vars, run, () => {}), 'created');
  assert.ok(git(['worktree', 'list', '--porcelain']).includes(hidden), 'no global prune');
  fs.renameSync(`${hidden}-moved`, hidden);
  // A .git file without a working registration is reported, not trusted.
  const broken = path.join(root, '.worktrees/broken'); fs.mkdirSync(broken); fs.writeFileSync(path.join(broken, '.git'), 'gitdir: /nonexistent\n');
  assert.equal(prepareSlotWorktree({ ...vars, PIS_SLOT_WORKTREE: broken, PIS_SLOT_BRANCH: 'slot/broken' }, run, () => {}), 'broken');

  // Container arguments: env for the entry, and the worktree stays writable with a write list.
  const store = { projectDir: () => root, agentDir: () => root };
  const full = { ...defaults('abc12', root, 'app'), credentials: { env: [] }, slots: config.slots };
  const args = launchArgs(store, full, ['pi'], { cwd: worktree.dir, image: 'test', slot: 'web', write: ['docs'], worktree }).args.join(' ');
  for (const part of [`PIS_SLOT_WORKTREE=${worktree.dir}`, 'PIS_SLOT_BRANCH=slot/web', `--workdir ${worktree.dir}`, `${worktree.dir}:${worktree.dir}:rw`, `${root}:${root}:ro`]) assert.ok(args.includes(part), part);
  // A write folder or worktree swapped for a symlink (e.g. by the main agent) is never mounted.
  const { projectFolder } = await import('../src/container.js');
  fs.rmSync(path.join(root, 'docs'), { recursive: true, force: true });
  fs.symlinkSync(os.homedir(), path.join(root, 'docs'));
  assert.throws(() => launchArgs(store, full, ['pi'], { cwd: worktree.dir, image: 'test', slot: 'web', write: ['docs'], worktree }), /symlink or file. Nothing was mounted/);
  assert.throws(() => projectFolder(root, 'docs/sub', { create: true }), /symlink/);
  assert.ok(!fs.existsSync(path.join(os.homedir(), 'sub')) || fs.lstatSync(path.join(root, 'docs')).isSymbolicLink());
  fs.rmSync(path.join(root, 'docs'));
  assert.throws(() => projectFolder(root, '../up'), /Invalid project folder/);
  const text = slotInstructions(full, 'web');
  assert.match(text, /own Git worktree .*\.worktrees\/web on branch slot\/web/);
  assert.match(slotInstructions(full), /slot\/NAME/);
});
