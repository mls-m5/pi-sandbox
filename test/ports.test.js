import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { assertPortsFree, mergePorts, parsePort, parsePorts, portsInstructions, publishArgs } from '../src/ports.js';
import { defaults, validate } from '../src/config.js';
import { parse } from '../src/cli.js';
import { launchArgs } from '../src/container.js';
import { Store } from '../src/store.js';

test('port syntax: PORT, HOST:CONTAINER (host first), lan: prefix', () => {
  assert.deepEqual(parsePort(5173), { host: 5173, container: 5173, lan: false });
  assert.deepEqual(parsePort('40034:2034'), { host: 40034, container: 2034, lan: false });
  assert.deepEqual(parsePort('lan:8000'), { host: 8000, container: 8000, lan: true });
  assert.deepEqual(parsePort('lan:8080:80'), { host: 8080, container: 80, lan: true });
  for (const bad of ['80', '0', '70000', '5173:0', '5173:70000', 'x', '1.2.3.4:5173:80', '5173/udp', ' -p', 'lan', '', null, 5173.5])
    assert.throws(() => parsePort(bad), /port/i, String(bad));
  assert.deepEqual(parsePorts('5173,40034:2034'.split(',')).map(port => port.host), [5173, 40034]);
  assert.throws(() => parsePorts(['5173', '5173:80']), /twice/);
  assert.throws(() => parsePorts('5173'), /list/);
  assert.throws(() => parsePorts(Array(33).fill(0).map((_, i) => 2000 + i)), /at most/);
  assert.deepEqual(mergePorts(parsePorts([5173, 8080]), parsePorts(['8080:3000'])).map(port => `${port.host}:${port.container}`), ['5173:5173', '8080:3000']);
  assert.deepEqual(publishArgs(parsePorts(['40034:2034', 'lan:8000'])), ['--publish', '127.0.0.1:40034:2034/tcp', '--publish', '0.0.0.0:8000:8000/tcp']);
  assert.equal(portsInstructions([]), undefined);
  const text = portsInstructions(parsePorts(['40034:2034']));
  for (const part of ['container port 2034', 'http://localhost:40034', '0.0.0.0']) assert.ok(text.includes(part), part);
});

test('configuration: ports, slot ports, no host port shared by main and a slot; inert example', () => {
  const config = defaults('abc12', '/work/app', 'app');
  assert.deepEqual(config.examples.ports, [5173, '8080:3000', 'lan:8000']);
  assert.equal(config.ports, undefined, 'no port is opened unless configured');
  validate({ ...config, ports: [5173, '8080:3000'], slots: { web: { ports: ['5174:5173'] } } }, { paths: false });
  assert.throws(() => validate({ ...config, ports: [80] }, { paths: false }), /1024/);
  assert.throws(() => validate({ ...config, ports: '5173' }, { paths: false }), /list/);
  assert.throws(() => validate({ ...config, ports: [5173], slots: { web: { ports: ['5173:3000'] } } }, { paths: false }), /both main and slot web/);
  assert.throws(() => validate({ ...config, slots: { web: { ports: ['x'] } } }, { paths: false }), /Invalid port/);
});

test('--ports parsing and launch arguments', () => {
  assert.equal(parse(['--ports', '5173,40034:2034']).ports, '5173,40034:2034');
  assert.equal(parse(['--ports=lan:8000', '--claude']).ports, 'lan:8000');
  for (const bad of [['--ports', '80'], ['--ports'], ['--ports', '5173', '--ports', '5174'], ['--list', '--ports', '5173']])
    assert.throws(() => parse(bad), /port|value|Repeated|launch option/i, bad.join(' '));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pis-ports-'));
  try {
    const config = { ...defaults('abc12', root, 'app'), credentials: { env: [] } };
    const store = { root, projectDir: () => root, agentDir: () => root };
    const args = launchArgs(store, config, ['pi'], { cwd: root, image: 'test', ports: parsePorts(['40034:2034']) }).args;
    assert.ok(args.join(' ').includes('--publish 127.0.0.1:40034:2034/tcp'));
    assert.ok(!launchArgs(store, config, ['pi'], { cwd: root, image: 'test' }).args.includes('--publish'));
    assert.throws(() => launchArgs(store, config, ['pi'], { cwd: root, image: 'test', network: 'none', ports: parsePorts([5173]) }), /network/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a host port already in use gives a clear error before Podman starts', async t => {
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const busy = server.address().port;
  if (busy >= 1024) await assert.rejects(assertPortsFree([{ host: busy, container: 80, lan: false }]), /already in use/);
  await assertPortsFree([{ host: 5173, container: 5173, lan: false }], { listen: async () => null });
  await assert.rejects(assertPortsFree([{ host: 5173, container: 5173, lan: true }], { listen: async () => 'EACCES' }), /Cannot open port 5173 .*EACCES/);
});

test('CLI: configured and --ports ports reach podman and the agent prompt', async t => {
  const cli = fileURLToPath(new URL('../bin/pis.js', import.meta.url));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pis-ports-cli-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const root = path.join(home, 'project'); fs.mkdirSync(root);
  const store = new Store(path.join(home, 'store'));
  const registered = await store.register(root, 'app');
  const original = store.load(registered.id, false);
  const config = structuredClone(original);
  delete config.credentials.proxy;
  config.ports = ['45173:5173'];
  await store.save(config, original);
  const bin = path.join(home, 'bin'); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'podman'), `#!${process.execPath}
    const args = process.argv.slice(2);
    if (args[0] === 'info') console.log(JSON.stringify({host:{security:{rootless:true,selinuxEnabled:false},serviceIsRemote:false}}));
    else if (args[0] === 'image' && args[1] === 'exists') process.exitCode = 0;
    else if (args[0] === 'run') console.log(JSON.stringify(args));
    else if (args[0] === 'container') process.exitCode = 1;
  `, { mode: 0o700 });
  const result = spawnSync(process.execPath, [cli, '--ports', '46000:2034'], {
    cwd: root, encoding: 'utf8', timeout: 15000,
    env: { ...process.env, PIS_HOME: store.root, PIS_AUTO_PRUNE: '0', PIS_AUTO_UPDATE: '0', PATH: `${bin}:${process.env.PATH}` },
  });
  assert.equal(result.status, 0, result.stderr);
  const args = JSON.parse(result.stdout.trim().split('\n').at(-1));
  const joined = args.join(' ');
  assert.ok(joined.includes('--publish 127.0.0.1:45173:5173/tcp'), joined);
  assert.ok(joined.includes('--publish 127.0.0.1:46000:2034/tcp'));
  assert.ok(joined.includes('http://localhost:46000'), 'the agent is told the address');
  assert.match(result.stderr, /pis: ports: http:\/\/localhost:45173 -> container 5173, http:\/\/localhost:46000 -> container 2034/);
  assert.deepEqual(store.load(registered.id).ports, ['45173:5173'], '--ports is not saved');
});
