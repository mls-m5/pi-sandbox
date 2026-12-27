import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { remoteFolder, startRemoteServer, validateRemoteRequest, validateRemoteTargets } from '../src/remote-run.js';
import { parseSshDestination } from '../src/host-publish.js';
import { parseArgs, relativeFolder } from '../src/runtime/pis-remote.mjs';
import { defaults, validate } from '../src/config.js';
import { launchArgs } from '../src/container.js';

const client = fileURLToPath(new URL('../src/runtime/pis-remote.mjs', import.meta.url));

test('remote machines: configuration, requests and the client arguments', () => {
  validateRemoteTargets({ bygg: { to: 'ssh://m@box/~/pis/proj', exclude: ['node_modules/'], description: 'Build box' } });
  for (const bad of [
    { bygg: { to: 'ssh://m@box/~' } }, { bygg: { to: 'https://box/x' } }, { bygg: { to: 'ssh://box/x', command: 'x' } },
    { Bygg: { to: 'ssh://box/x' } }, { bygg: { to: 'ssh://box/x', exclude: 'x' } }, [],
  ]) assert.throws(() => validateRemoteTargets(bad), /remote|destination/, JSON.stringify(bad));
  const config = defaults('abc12', '/work/app', 'app');
  validate({ ...config, remote: { bygg: { to: 'ssh://m@box/~/pis/proj' } } }, { paths: false });
  const remote = { bygg: { to: 'ssh://box/x' } };
  assert.deepEqual(validateRemoteRequest({ target: 'bygg', cwd: 'src/./a', argv: ['make'] }, remote), { target: 'bygg', cwd: 'src/a', argv: ['make'], sync: true });
  for (const bad of [{ target: 'other', argv: ['x'] }, { target: 'bygg', cwd: '../up', argv: ['x'] }, { target: 'bygg', cwd: '/abs', argv: ['x'] }, { target: 'bygg', argv: [] }, { target: 'bygg', argv: ['a\0b'] }, { target: 'bygg', argv: ['x'], host: 'evil' }, { target: '__proto__', argv: ['x'] }])
    assert.throws(() => validateRemoteRequest(bad, remote), JSON.stringify(bad));
  assert.equal(remoteFolder(parseSshDestination('ssh://box/~/pis/proj'), 'web'), 'pis/proj-slot-web');
  assert.equal(remoteFolder(parseSshDestination('ssh://box/srv/proj/')), '/srv/proj');
  assert.deepEqual(parseArgs(['--no-sync', 'bygg', 'make', '-j8']), { target: 'bygg', argv: ['make', '-j8'], sync: false });
  assert.throws(() => parseArgs(['bygg']), /usage/);
  assert.equal(relativeFolder('/w/a/b', '/w/a'), 'b');
  assert.throws(() => relativeFolder('/elsewhere', '/w/a'), /inside/);
});

function fakes(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pis-remote-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const log = path.join(home, 'calls.log');
  const script = (name, body) => {
    const file = path.join(home, name);
    fs.writeFileSync(file, `#!${process.execPath}\nconst args = process.argv.slice(2);\nrequire('fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify({ program: ${JSON.stringify(name)}, args, env: Object.keys(process.env).sort() }) + '\\n');\n${body}\n`, { mode: 0o700 });
    return file;
  };
  // ssh: the folder check answers 3 for a folder named "taken"; otherwise prints and exits 7.
  const ssh = script('ssh', `const command = args.at(-1);
    if (command.startsWith('set -e')) process.exit(command.includes('taken') ? 3 : 0);
    process.stdout.write('built on box\\r\\nline 2\\r\\n'); process.exit(7);`);
  const rsync = script('rsync', `process.stdout.write('sent 2 files\\n');`);
  const calls = () => fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  return { home, ssh, rsync, calls };
}

function runClient(args, env, cwd) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [client, ...args], { cwd, env: { PATH: process.env.PATH, ...env } });
    let out = '', err = '';
    child.stdout.on('data', c => { out += c; });
    child.stderr.on('data', c => { err += c; });
    child.on('close', code => resolve({ code, out, err }));
  });
}

test('pis-remote copies the workspace, then runs the command there over hardened ssh, and returns its output and exit code', async t => {
  const { home, ssh, rsync, calls } = fakes(t);
  const workspace = path.join(home, 'project'); fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  const config = { remote: { bygg: { to: 'ssh://m@box:2222/~/pis/proj', exclude: ['node_modules/'] }, taken: { to: 'ssh://m@box/taken' } } };
  const server = await startRemoteServer(config, { workspace, slot: 'web', ssh, rsync, hostHome: home });
  t.after(() => server.close());
  const env = { PIS_REMOTE_SOCKET: path.join(server.directory, 'remote.sock'), PIS_REMOTE_WORKSPACE: workspace };
  const result = await runClient(['bygg', 'make', "it's", 'test'], env, path.join(workspace, 'src'));
  assert.equal(result.code, 7, result.err);
  assert.equal(result.out, 'sent 2 files\nbuilt on box\nline 2\n');
  const [check, copy, run] = calls();
  assert.equal(check.program, 'ssh');
  assert.ok(check.args.includes('-T') && check.args.at(-1).includes("d='pis/proj-slot-web'") && check.args.at(-1).includes('.pis-remote'));
  assert.equal(copy.program, 'rsync');
  for (const arg of ['--links', '--delete', '--protect-args', '--filter=P /.pis-remote', '--filter=:- .gitignore', '--exclude=/.git', '--exclude=node_modules/']) assert.ok(copy.args.includes(arg), arg);
  assert.ok(!copy.args.includes('--copy-links') && !copy.args.includes('-L'), 'symlinks are never followed');
  assert.deepEqual(copy.args.slice(-2), [`${workspace}/`, 'm@box:pis/proj-slot-web/']);
  assert.match(copy.args[copy.args.indexOf('-e') + 1], /-F \/dev\/null .*StrictHostKeyChecking=yes.*-p 2222/);
  assert.equal(run.program, 'ssh');
  assert.ok(run.args.includes('-tt'));
  assert.equal(run.args.at(-1), `cd 'pis/proj-slot-web/src' && exec 'make' 'it'\\''s' 'test'`);
  for (const option of ['BatchMode=yes', 'StrictHostKeyChecking=yes', 'ClearAllForwardings=yes', 'ProxyCommand=none']) assert.ok(run.args.includes(option), option);
  assert.deepEqual(run.env.filter(key => !['SSH_AUTH_SOCK'].includes(key)).filter(key => !/^_|^PWD$|^SHLVL$/.test(key)), ['HOME', 'LANG', 'PATH', 'TERM'], 'no sandbox or host environment leaks to ssh');

  // The folder is checked once per launch; --no-sync skips the copy.
  const again = await runClient(['--no-sync', 'bygg', 'ls'], env, workspace);
  assert.equal(again.code, 7);
  assert.deepEqual(calls().slice(3).map(call => call.program), ['ssh']);
  // A non-empty folder pis did not create is never mirrored into.
  const refused = await runClient(['taken', 'ls'], env, workspace);
  assert.equal(refused.code, 3);
  assert.equal(calls().filter(call => call.program === 'rsync').length, 1);
  // Unknown machine, outside the workspace.
  assert.match((await runClient(['other', 'ls'], env, workspace)).err, /Unknown remote machine other; configured: bygg, taken/);
  assert.match((await runClient(['bygg', 'ls'], env, home)).err, /from inside/);
  assert.match((await runClient(['bygg', 'ls'], {}, workspace)).err, /no remote machines/);
});

test('launch arguments: socket mount and environment only when remote machines are configured', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pis-remote-launch-'));
  try {
    const config = { ...defaults('abc12', root, 'app'), credentials: { env: [] }, remote: { bygg: { to: 'ssh://m@box/~/pis/proj' } } };
    const store = { projectDir: () => root, agentDir: () => root };
    const args = launchArgs(store, config, ['pi'], { cwd: root, image: 'test', remoteRun: { directory: '/tmp/pis-remote-x', workspace: root } }).args.join(' ');
    for (const part of ['PIS_REMOTE_SOCKET=/pis/remote/remote.sock', `PIS_REMOTE_WORKSPACE=${root}`, '/tmp/pis-remote-x:/pis/remote:ro', 'PIS_REMOTE_TARGETS=bygg: ssh://m@box/~/pis/proj']) assert.ok(args.includes(part), part);
    assert.ok(!launchArgs(store, config, ['pi'], { cwd: root, image: 'test' }).args.join(' ').includes('PIS_REMOTE'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
