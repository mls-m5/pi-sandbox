import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { completeConfig, defaults, validate } from '../src/config.js';
import { launchArgs } from '../src/container.js';
import {
  GIT_IDENTITY_FILE,
  cleanIdentityValue,
  hostGitIdentity,
  identityConfigText,
  prepareGitIdentity,
  readHostValue,
} from '../src/git-identity.js';

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pis-git-identity-'));
// A clean Git environment: only the given HOME, no system/global overrides from the test runner.
const gitEnv = (home, extra = {}) => ({
  PATH: process.env.PATH,
  HOME: home,
  XDG_CONFIG_HOME: path.join(home, '.config'),
  GIT_CONFIG_NOSYSTEM: '1',
  ...extra,
});
const git = (args, env, cwd) =>
  spawnSync('/usr/bin/git', args, { env, cwd, encoding: 'utf8' }).stdout.replace(/\n$/, '');

test('identity values are trimmed and unsafe or oversized values are dropped', () => {
  assert.equal(cleanIdentityValue('  Åsa Öberg  '), 'Åsa Öberg');
  assert.equal(cleanIdentityValue(''), undefined);
  assert.equal(cleanIdentityValue('   '), undefined);
  assert.equal(cleanIdentityValue(undefined), undefined);
  assert.equal(cleanIdentityValue('a\nb'), undefined);
  assert.equal(cleanIdentityValue('a‮b'), undefined);
  assert.equal(cleanIdentityValue('x'.repeat(257)), undefined);
  assert.equal(cleanIdentityValue('x'.repeat(256)), 'x'.repeat(256));
});

test('missing host values are omitted rather than failing', () => {
  assert.deepEqual(hostGitIdentity({ read: () => undefined }), {});
  assert.deepEqual(
    hostGitIdentity({ read: (key) => (key === 'user.email' ? 'me@example.org' : undefined) }),
    { email: 'me@example.org' },
  );
});

test('only the host global user.name/user.email are read, including from includes', { skip: !fs.existsSync('/usr/bin/git') }, () => {
  const home = tempDir();
  try {
    fs.writeFileSync(path.join(home, 'identity.inc'), '[user]\n\temail = inc@example.org\n');
    fs.writeFileSync(
      path.join(home, '.gitconfig'),
      `[user]\n\tname = Host Person\n[include]\n\tpath = ${home}/identity.inc\n[credential]\n\thelper = store\n`,
    );
    const env = gitEnv(home);
    assert.deepEqual(hostGitIdentity({ read: (key) => readHostValue(key, { env }) }), {
      name: 'Host Person',
      email: 'inc@example.org',
    });
    assert.equal(readHostValue('user.name', { env, git: path.join(home, 'missing-git') }), undefined);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('the written file is a lowest-precedence Git system config that sandbox settings override', { skip: !fs.existsSync('/usr/bin/git') }, () => {
  const dir = tempDir();
  try {
    const name = 'Ann "Q" Back\\slash Ünïcode';
    const system = path.join(dir, 'identity.gitconfig');
    fs.writeFileSync(system, identityConfigText({ name, email: 'ann@example.org' }));
    const home = path.join(dir, 'home');
    fs.mkdirSync(home);
    const env = gitEnv(home, { GIT_CONFIG_SYSTEM: system });
    delete env.GIT_CONFIG_NOSYSTEM;
    assert.equal(git(['config', 'user.name'], env, dir), name);
    assert.equal(git(['config', 'user.email'], env, dir), 'ann@example.org');
    // An explicit sandbox global setting wins over the host default.
    spawnSync('/usr/bin/git', ['config', '--global', 'user.email', 'sandbox@example.org'], { env });
    assert.equal(git(['config', 'user.email'], env, dir), 'sandbox@example.org');
    // A repository-local setting wins over both.
    const repo = path.join(dir, 'repo');
    spawnSync('/usr/bin/git', ['init', '-q', repo], { env });
    spawnSync('/usr/bin/git', ['config', 'user.name', 'Repo Name'], { env, cwd: repo });
    assert.equal(git(['config', 'user.name'], env, repo), 'Repo Name');
    assert.equal(git(['config', 'user.name'], env, dir), name);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('prepareGitIdentity writes, refreshes and removes the per-project file', () => {
  const dir = tempDir();
  try {
    const store = { projectDir: (id) => path.join(dir, id) };
    fs.mkdirSync(path.join(dir, 'abc12'));
    const config = { id: 'abc12' };
    const file = prepareGitIdentity(store, config, { read: (key) => (key === 'user.name' ? 'One' : 'one@example.org') });
    assert.equal(file, path.join(dir, 'abc12', 'git-identity.gitconfig'));
    assert.match(fs.readFileSync(file, 'utf8'), /name = "One"/);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    prepareGitIdentity(store, config, { read: (key) => (key === 'user.name' ? 'Two' : undefined) });
    const text = fs.readFileSync(file, 'utf8');
    assert.match(text, /name = "Two"/);
    assert.doesNotMatch(text, /\temail =/);
    assert.equal(prepareGitIdentity(store, config, { read: () => undefined }), undefined);
    assert.equal(fs.existsSync(file), false);
    prepareGitIdentity(store, config, { read: () => 'x@example.org' });
    assert.equal(prepareGitIdentity(store, { ...config, hostGitIdentity: false }, { read: () => 'x@example.org' }), undefined);
    assert.equal(fs.existsSync(file), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the identity file is mounted read-only as GIT_CONFIG_SYSTEM only when present', () => {
  const config = { ...defaults('abc12', '/work/project', 'app'), credentials: { env: [] } };
  const store = { projectDir: (id) => `/storage/projects/${id}` };
  const base = { cwd: config.root, image: 'image', tty: false, stdinIsTTY: true };
  const withIdentity = launchArgs(store, config, ['pi'], { ...base, gitIdentity: '/storage/projects/abc12/git-identity.gitconfig' }).args;
  assert.ok(withIdentity.includes(`GIT_CONFIG_SYSTEM=${GIT_IDENTITY_FILE}`));
  assert.ok(withIdentity.includes(`/storage/projects/abc12/git-identity.gitconfig:${GIT_IDENTITY_FILE}:ro`));
  const without = launchArgs(store, config, ['pi'], base).args.join(' ');
  assert.ok(!without.includes('GIT_CONFIG_SYSTEM'));
});

test('hostGitIdentity is an optional boolean defaulting to true', () => {
  const config = defaults('abc12', '/work/project', 'app');
  assert.equal(completeConfig({}).hostGitIdentity, true);
  assert.equal(completeConfig({ hostGitIdentity: false }).hostGitIdentity, false);
  validate({ ...config, hostGitIdentity: false }, { paths: false });
  assert.throws(() => validate({ ...config, hostGitIdentity: 'no' }, { paths: false }), /hostGitIdentity/);
});
