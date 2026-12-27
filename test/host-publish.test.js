import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import {
  approvePublish,
  parseSshDestination,
  preparePublish,
  rsyncArgs,
  validatePublishRequest,
  validatePublishTargets,
} from '../src/host-publish.js';
import { defaults, validate } from '../src/config.js';
import { startAptRequestServer } from '../src/apt-requests.js';
import { launchArgs, publishTargetsText } from '../src/container.js';
import { callTool } from '../src/runtime/claude-host-mcp.mjs';

test('ssh destinations are strict and never option-like', () => {
  assert.deepEqual(parseSshDestination('ssh://deploy@example.com/var/www/site'), {
    user: 'deploy', host: 'example.com', port: undefined, remotePath: '/var/www/site', url: 'ssh://deploy@example.com/var/www/site',
  });
  assert.equal(parseSshDestination('ssh://example.com:2222/~/public_html').remotePath, 'public_html');
  assert.equal(parseSshDestination('ssh://example.com:2222/~/public_html').port, 2222);
  assert.equal(parseSshDestination('ssh://h.se/~').remotePath, '.');
  for (const bad of [
    'scp://h/x', 'ssh://-oProxyCommand=x/y', 'ssh://-l@h/x', 'ssh://h/x y', 'ssh://h/../etc', 'ssh://h/a/./b',
    'ssh://h/', 'ssh://h', 'ssh://h:0/x', 'ssh://h:70000/x', 'ssh://u:pw@h/x', 'ssh://h/x;rm', 'ssh://h/a/~/b', "ssh://h/a'b", 'ssh://h/x?y',
  ])
    assert.throws(() => parseSshDestination(bad), /destination/i, bad);
});

test('publish targets in the project configuration are validated', () => {
  const config = defaults('abc12', '/work/app', 'app');
  assert.equal(config.examples.publish.site.to, 'ssh://deploy@example.com/var/www/site', 'inert example in every config');
  assert.equal(config.publish, undefined, 'nothing is published unless the user configures it');
  assert.throws(() => validate({ ...config, examples: { ...config.examples, publish: { Bad: {} } } }, { paths: false }), /publish/);
  validate({ ...config, publish: { site: { from: 'dist', to: 'ssh://u@h.se/var/www', delete: true, description: 'Web site' } } }, { paths: false });
  for (const publish of [
    { Site: { from: 'dist', to: 'ssh://h/x' } },
    { site: { from: '/abs', to: 'ssh://h/x' } },
    { site: { from: '../up', to: 'ssh://h/x' } },
    { site: { from: 'a/../b', to: 'ssh://h/x' } },
    { site: { from: 'dist', to: 'https://h/x' } },
    { site: { from: 'dist', to: 'ssh://h/x', delete: 'yes' } },
    { site: { from: 'dist', to: 'ssh://h/x', command: 'x' } },
    { site: { from: 'dist' } },
    [],
  ])
    assert.throws(() => validatePublishTargets(publish), /publish|destination/i, JSON.stringify(publish));
});

test('the sandbox can only name a configured target with a reason', () => {
  const config = { publish: { site: { from: 'dist', to: 'ssh://h/x' } } };
  assert.deepEqual(validatePublishRequest({ type: 'publish', target: 'site', reason: ' new build ' }, config), { type: 'publish', target: 'site', reason: 'new build' });
  for (const bad of [
    { type: 'publish', target: 'other', reason: 'x' },
    { type: 'publish', target: 'site', reason: '' },
    { type: 'publish', target: 'site', reason: 'a‮b' },
    { type: 'publish', target: 'site', reason: 'x', to: 'ssh://evil/x' },
    { type: 'publish', target: '__proto__', reason: 'x' },
  ])
    assert.throws(() => validatePublishRequest(bad, config), JSON.stringify(bad));
  assert.throws(() => validatePublishRequest({ type: 'publish', target: 'site', reason: 'x' }, {}), /Unknown/);
});

test('rsync runs on the host with hardened ssh, without following symlinks, and the approval shows what happens', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pis-publish-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'dist/css'), { recursive: true });
  fs.writeFileSync(path.join(root, 'dist/index.html'), 'hello');
  fs.writeFileSync(path.join(root, 'dist/css/a.css'), 'body{}');
  fs.symlinkSync('/etc/passwd', path.join(root, 'dist/leak'));
  fs.symlinkSync('dist', path.join(root, 'linked'));
  const fakeRsync = path.join(root, 'rsync'); fs.writeFileSync(fakeRsync, '');
  const config = { root, publish: { site: { from: 'dist', to: 'ssh://deploy@example.com:2222/var/www/site', delete: true }, linked: { from: 'linked', to: 'ssh://h/x' }, missing: { from: 'nope', to: 'ssh://h/x' } } };
  const calls = [];
  const spawnImpl = (cmd, args, options) => { calls.push({ cmd, args, options }); const child = new EventEmitter(); setImmediate(() => child.emit('exit', 0)); return child; };
  const publish = preparePublish(config, { type: 'publish', target: 'site', reason: 'release' }, { spawnImpl, rsync: fakeRsync });
  assert.equal(publish.files, 2);
  assert.equal(publish.bytes, 11);
  assert.equal(publish.skipped, 1);
  assert.equal(publish.deleteExtra, true);
  await publish.run();
  const { args, options } = calls[0];
  assert.equal(calls[0].cmd, fakeRsync);
  assert.ok(!args.includes('--links') && !args.includes('-a') && !args.includes('--copy-links'), 'symlinks are never sent or followed');
  assert.ok(args.includes('--delete') && args.includes('--protect-args'));
  assert.deepEqual(args.slice(-3), ['--', './', 'deploy@example.com:/var/www/site/']);
  assert.equal(options.cwd, path.join(root, 'dist'), 'rsync runs from inside the checked folder');
  const ssh = args[args.indexOf('-e') + 1];
  for (const option of ['-F /dev/null', 'BatchMode=yes', 'StrictHostKeyChecking=yes', 'ProxyCommand=none', '-p 2222']) assert.ok(ssh.includes(option), option);
  assert.deepEqual(Object.keys(options.env).filter(key => key !== 'SSH_AUTH_SOCK').sort(), ['HOME', 'PATH']);
  assert.throws(() => preparePublish(config, { target: 'linked' }, { rsync: fakeRsync }), /symlink/);
  // Swapped for a symlink after the approval (e.g. by a slot): nothing is copied.
  const late = preparePublish(config, { type: 'publish', target: 'site', reason: 'x' }, { spawnImpl, rsync: fakeRsync });
  fs.renameSync(path.join(root, 'dist'), path.join(root, 'dist-real'));
  fs.symlinkSync('/etc', path.join(root, 'dist'));
  const before = calls.length;
  await assert.rejects(late.run(), /changed after the approval/);
  assert.equal(calls.length, before);
  fs.rmSync(path.join(root, 'dist')); fs.renameSync(path.join(root, 'dist-real'), path.join(root, 'dist'));
  assert.throws(() => preparePublish(config, { target: 'missing' }, { rsync: fakeRsync }), /does not exist/);
  assert.throws(() => preparePublish(config, { target: 'site' }, { rsync: path.join(root, 'no-rsync') }), /rsync/);
  assert.ok(!rsyncArgs('/s', parseSshDestination('ssh://h/x')).includes('--delete'));

  const approve = async answer => {
    const input = new PassThrough(), output = new PassThrough(); let text = '';
    output.on('data', chunk => { text += chunk; });
    const pending = approvePublish(publish, { input, output, code: '42' });
    input.write(`${answer}\n`);
    return { approved: await pending, text };
  };
  const yes = await approve('42');
  assert.equal(yes.approved, true);
  for (const part of ['site', 'ssh://deploy@example.com:2222/var/www/site', 'Files: 2', 'WILL BE DELETED', 'release', 'untrusted']) assert.ok(yes.text.includes(part), part);
  assert.equal((await approve('')).approved, false);
  assert.equal((await approve('24')).approved, false);
});

test('proposal socket, launch environment and Claude MCP tool', async t => {
  const config = { ...defaults('abc12', '/work/app', 'app'), credentials: { env: [] }, publish: { site: { from: 'dist', to: 'ssh://h.se/var/www', description: 'Web site' } } };
  assert.equal(publishTargetsText(config.publish), 'site: dist/ -> ssh://h.se/var/www - Web site');
  const server = await startAptRequestServer(config, undefined);
  t.after(() => server.close());
  const socket = path.join(server.directory, 'request.sock');
  const env = { PIS_APT_SOCKET: socket, PIS_PUBLISH_TARGETS: publishTargetsText(config.publish) };
  let stopped = 0;
  const unknown = await callTool({ name: 'request_host_publish', arguments: { target: 'other', reason: 'x' } }, env, () => stopped++);
  assert.equal(unknown.isError, true);
  assert.equal((await callTool({ name: 'request_host_publish', arguments: { target: 'site', reason: 'x' } }, { PIS_APT_SOCKET: socket }, () => stopped++)).isError, true, 'not offered without targets');
  const ok = await callTool({ name: 'request_host_publish', arguments: { target: 'site', reason: 'new build' } }, env, () => stopped++);
  assert.ok(!ok.isError, JSON.stringify(ok));
  assert.equal(stopped, 1);
  assert.deepEqual(server.proposal, { type: 'publish', target: 'site', reason: 'new build' });

  const gitOnly = await startAptRequestServer(config, undefined, { gitOnly: true });
  t.after(() => gitOnly.close());
  assert.equal((await callTool({ name: 'request_host_publish', arguments: { target: 'site', reason: 'x' } }, { ...env, PIS_APT_SOCKET: path.join(gitOnly.directory, 'request.sock'), PIS_HOST_GIT_ONLY: '1' }, () => {})).isError, true);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pis-publish-launch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = { root, projectDir: () => root, agentDir: () => root };
  const run = (aptRequests) => launchArgs(store, { ...config, root }, ['pi'], { cwd: root, image: 'test', aptRequests }).args;
  assert.ok(run({ directory: '/tmp/x' }).includes(`PIS_PUBLISH_TARGETS=${env.PIS_PUBLISH_TARGETS}`));
  assert.ok(!run({ directory: '/tmp/x', gitOnly: true }).some(arg => arg.startsWith('PIS_PUBLISH_TARGETS')), 'slots/followers cannot publish');
  assert.ok(!run(undefined).some(arg => arg.startsWith('PIS_PUBLISH_TARGETS')));
});
