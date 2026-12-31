import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/store.js';
import { defaults, validate } from '../src/config.js';
import { parse } from '../src/cli.js';
import {
  BRACKETED_PASTE_OFF,
  BRACKETED_PASTE_ON,
  agentCommand,
  followMainAgent,
  parseAgents,
  parseAgentsOption,
  runningPid,
  sessionBackend,
  startAgents,
  stopAgents,
} from '../src/sessions.js';

const cli = fileURLToPath(new URL('../bin/pis.js', import.meta.url));
const util = new URL('../src/util.js', import.meta.url).href;

test('agent lists: slot names or TYPE:COUNT (codex = pi), none, limits', () => {
  assert.deepEqual(parseAgentsOption('claude:1,codex:2,web'), [
    { name: 'claude-1', agent: 'claude' }, { name: 'codex-1', agent: 'pi' }, { name: 'codex-2', agent: 'pi' }, { name: 'web' },
  ]);
  assert.deepEqual(parseAgentsOption('pi:2').map(a => a.name), ['pi-1', 'pi-2']);
  assert.deepEqual(parseAgents(['none']), []);
  for (const bad of ['gpt:1', 'claude:0', 'claude:1,claude-1', 'main', 'Web', 'pi:17', 'x y'])
    assert.throws(() => parseAgentsOption(bad), /agents/, bad);
  const config = defaults('abc12', '/work/app', 'app');
  validate({ ...config, autostart: ['claude:1', 'web'], sessions: 'dtach' }, { paths: false });
  assert.throws(() => validate({ ...config, autostart: 'claude:1' }, { paths: false }), /autostart/);
  assert.throws(() => validate({ ...config, sessions: 'screen' }, { paths: false }), /sessions/);
  assert.equal(parse(['--up', '--agents', 'claude:1']).action, 'up');
  assert.equal(parse(['--attach']).target, 'main');
  assert.equal(parse(['--attach', 'codex-2']).target, 'codex-2');
  for (const bad of [['--attach', 'x', '--slot', 'y'], ['--slot', 'a', '--agents', 'pi:1'], ['--ps', '--fresh'], ['--down', '--', 'x']])
    assert.throws(() => parse(bad), bad.join(' '));
});

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pis-sessions-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const bin = path.join(home, 'bin'); fs.mkdirSync(bin);
  const runtime = path.join(home, 'run'); fs.mkdirSync(runtime, { mode: 0o700 });
  const log = path.join(home, 'calls.log');
  // Fake dtach: records its arguments; -n leaves a socket that answers connections.
  fs.writeFileSync(path.join(bin, 'dtach'), `#!${process.execPath}
    const fs = require('fs'), net = require('net'), { spawn } = require('child_process');
    const args = process.argv.slice(2);
    fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, session: process.env.PIS_SESSION, follow: process.env.PIS_FOLLOW_PID }) + '\\n');
    if (args[0] === '-n') {
      const child = spawn(process.execPath, ['-e', 'const s=require("net").createServer().listen(process.argv[1]); setTimeout(()=>{s.close();process.exit(0)}, 60000)', args[1]], { detached: true, stdio: 'ignore' });
      child.unref();
      const until = Date.now() + 3000;
      while (!fs.existsSync(args[1]) && Date.now() < until) {}
    }
  `, { mode: 0o700 });
  fs.writeFileSync(path.join(bin, 'podman'), `#!${process.execPath}
    const args = process.argv.slice(2);
    require('fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify({ podman: args.slice(0, 3) }) + '\\n');
    if (args[0] === 'info') console.log(JSON.stringify({host:{security:{rootless:true,selinuxEnabled:false},serviceIsRemote:false}}));
    else if (args[0] === 'image' && args[1] === 'exists') process.exitCode = 0;
    else if (args[0] === 'container') process.exitCode = 1;
  `, { mode: 0o700 });
  const env = { ...process.env, PATH: `${bin}:/usr/bin:/bin`, XDG_RUNTIME_DIR: runtime, PIS_AUTO_PRUNE: '0', PIS_AUTO_UPDATE: '0' };
  delete env.TMUX;
  const calls = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  return { home, bin, runtime, env, calls };
}

/** Run the pis CLI with a pseudo-terminal (autostart only happens in interactive launches). */
function runWithTty(args, options) {
  const script = `import os, pty, sys, subprocess
pid, fd = pty.fork()
if pid == 0:
    os.execvp(sys.argv[1], sys.argv[1:])
out = b''
while True:
    try:
        data = os.read(fd, 65536)
    except OSError:
        break
    if not data:
        break
    out += data
_, status = os.waitpid(pid, 0)
sys.stdout.write(out.decode('utf8', 'replace'))
sys.exit(os.waitstatus_to_exitcode(status))`;
  return spawnSync('python3', ['-c', script, process.execPath, cli, ...args], { encoding: 'utf8', timeout: 30000, ...options });
}

test('a normal launch starts autostart slots in the background after its image is ready, creating TYPE:COUNT slots', async t => {
  const { home, env, calls } = fixture(t);
  const root = path.join(home, 'project'); fs.mkdirSync(root);
  const store = new Store(path.join(home, 'store'));
  const registered = await store.register(root, 'app');
  const original = store.load(registered.id, false);
  const config = structuredClone(original);
  delete config.credentials.proxy;
  config.autostart = ['claude:1', 'codex:1'];
  await store.save(config, original);
  const result = runWithTty([], { cwd: root, env: { ...env, PIS_HOME: store.root } });
  assert.equal(result.status, 0, result.stdout);
  const saved = store.load(registered.id);
  assert.deepEqual(saved.slots, { 'claude-1': { agent: 'claude' }, 'codex-1': { agent: 'pi' } });
  const starts = calls().filter(call => call.args?.[0] === '-n');
  assert.deepEqual(starts.map(call => call.session), [`pis-${registered.id}-claude-1`, `pis-${registered.id}-codex-1`]);
  const first = starts[0].args;
  assert.deepEqual(first.slice(2, 4), ['-r', 'winch']);
  assert.deepEqual(first.slice(-4), ['--project', registered.id, '--slot', 'claude-1']);
  assert.ok(starts.every(call => Number(call.follow) > 0), 'slots follow the main agent');
  const order = calls().map(call => call.podman ? `podman ${call.podman.join(' ')}` : `dtach ${call.args[0]}`);
  assert.ok(order.indexOf('dtach -n') > order.findIndex(entry => entry.startsWith('podman image exists')), 'slots start after the image check');
  assert.match(result.stdout, /started in the background: claude-1, codex-1/);
  // --agents none: no slots this time.
  const before = calls().length;
  assert.equal(runWithTty(['--agents', 'none'], { cwd: root, env: { ...env, PIS_HOME: store.root } }).status, 0);
  assert.equal(calls().slice(before).filter(call => call.args?.[0] === '-n').length, 0);
});

test('pis --up, --ps, --attach and --down', async t => {
  const { home, env, calls } = fixture(t);
  const root = path.join(home, 'project'); fs.mkdirSync(root);
  const store = new Store(path.join(home, 'store'));
  const registered = await store.register(root, 'app');
  const run = args => spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8', timeout: 30000, env: { ...env, PIS_HOME: store.root } });
  const up = run(['--up', '--agents', 'claude:1']);
  assert.equal(up.status, 0, up.stderr);
  const start = calls().find(call => call.args?.[0] === '-n');
  assert.equal(start.session, `pis-${registered.id}-main`);
  assert.deepEqual(start.args.slice(-4), ['--project', registered.id, '--agents', 'claude:1']);
  assert.equal(store.load(registered.id).slots['claude-1'].agent, 'claude');
  const ps = run(['--ps']);
  assert.equal(ps.status, 0, ps.stderr);
  assert.match(ps.stdout, /main\s+pi\s+starting\/ended/);
  assert.match(ps.stdout, /claude-1\s+claude\s+stopped/);
  const attach = run(['--attach']);
  assert.equal(attach.status, 0, attach.stderr);
  assert.deepEqual(calls().at(-1).args.slice(0, 1), ['-a']);
  assert.match(run(['--attach', 'claude-1']).stderr, /claude-1 is not running/);

  // A running agent (a pis process holding the slot lock) is stopped by --down with SIGTERM.
  const config = store.load(registered.id);
  const lock = path.join(store.agentDir(config.id, 'claude-1'), 'agent.lock');
  fs.mkdirSync(path.dirname(lock), { recursive: true, mode: 0o700 });
  const holder = spawn(process.execPath, ['--input-type=module', '-e', `
    const { withLock } = await import(${JSON.stringify(util)});
    const alive = setInterval(() => {}, 1000);
    await withLock(${JSON.stringify(lock)}, () => new Promise(resolve => { process.on('SIGTERM', resolve); console.log('ready'); }));
    clearInterval(alive);
  `], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => holder.kill('SIGKILL'));
  await new Promise(resolve => holder.stdout.once('data', resolve));
  assert.equal(runningPid(store, config, 'claude-1'), holder.pid);
  assert.match(run(['--ps']).stdout, new RegExp(`claude-1\\s+claude\\s+terminal \\(pid ${holder.pid}\\)`));
  const down = run(['--down']);
  assert.equal(down.status, 0, down.stdout + down.stderr);
  assert.match(down.stdout, /Stopped: claude-1/);
  assert.equal(runningPid(store, config, 'claude-1'), undefined);
});

test('backends, stop and the slot watchdog', async t => {
  const { env } = fixture(t);
  assert.equal(sessionBackend('auto', env).name, 'dtach');
  assert.throws(() => sessionBackend('tmux', { PATH: '/nonexistent' }), /tmux is not installed/);
  assert.throws(() => sessionBackend('auto', { PATH: '/nonexistent' }), /dtach or tmux/);
  const config = { id: 'abc12', root: '/work/app', slots: { web: {} } };
  assert.deepEqual(agentCommand(config, 'web').slice(-4), ['--project', 'abc12', '--slot', 'web']);
  const started = [];
  const backend = { exists: async () => false, start: async name => started.push(name) };
  const store = { projectDir: () => '/nonexistent', agentDir: () => '/nonexistent' };
  const messages = [];
  process.env.XDG_RUNTIME_DIR = env.XDG_RUNTIME_DIR;
  assert.deepEqual(await startAgents(store, config, [{ name: 'web' }], { backend, notify: m => messages.push(m) }), ['web']);
  assert.deepEqual(started, ['pis-abc12-web']);
  assert.deepEqual(await stopAgents(store, config, ['web']), { stopped: ['web'], stillRunning: [] });
  // Watchdog: when the followed process is gone, the slot stops itself with SIGTERM.
  const kills = [];
  const timer = followMainAgent({ PIS_FOLLOW_PID: '999999' }, { intervalMs: 10, kill: (pid, signal) => { kills.push([pid, signal]); if (signal === 0) throw Object.assign(new Error('gone'), { code: 'ESRCH' }); } });
  await new Promise(resolve => setTimeout(resolve, 50));
  clearInterval(timer);
  assert.deepEqual(kills.filter(([, signal]) => signal === 'SIGTERM'), [[process.pid, 'SIGTERM']]);
  assert.equal(followMainAgent({}), undefined);
  // EPERM (the pid belongs to another user now) and a changed start time both count as gone.
  for (const [kill, identity] of [
    [(pid, signal) => { if (signal === 0) throw Object.assign(new Error('perm'), { code: 'EPERM' }); kills.push([pid, signal]); }, () => ({})],
    [(pid, signal) => { if (signal !== 0) kills.push([pid, signal]); }, () => ({ startTime: '2' })],
  ]) {
    kills.length = 0;
    const watch = followMainAgent({ PIS_FOLLOW_PID: '4242', PIS_FOLLOW_START: '1' }, { intervalMs: 10, kill, identity });
    await new Promise(resolve => setTimeout(resolve, 50));
    clearInterval(watch);
    assert.deepEqual(kills, [[process.pid, 'SIGTERM']]);
  }
  // One slot that cannot start does not stop the others; a missing backend only warns.
  const notes = [];
  const flaky = { exists: async () => false, start: async name => { if (name.endsWith('bad')) throw new Error('boom'); } };
  const ok = [];
  assert.deepEqual(await startAgents(store, { ...config, slots: { bad: {}, web: {} } }, [{ name: 'bad' }, { name: 'web' }], { backend: flaky, notify: m => notes.push(m), onStarted: n => ok.push(n) }), ['web']);
  assert.deepEqual(ok, ['web']);
  assert.match(notes.join('\n'), /could not start bad in the background: boom/);
  assert.deepEqual(await startAgents(store, { ...config, sessions: 'tmux' }, [{ name: 'web' }], { notify: m => notes.push(m) }).catch(e => e.message), process.env.PATH.split(':').some(d => fs.existsSync(path.join(d, 'tmux'))) ? ['web'] : []);
});

test('dtach attach turns bracketed paste on for the agent and off after detaching', async t => {
  const { bin, home, runtime } = fixture(t);
  const before = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_RUNTIME_DIR = runtime;
  t.after(() => { if (before === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = before; });
  const log = path.join(home, 'dtach.log');
  fs.writeFileSync(path.join(bin, 'dtach'), `#!${process.execPath}
    require('fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n');
  `, { mode: 0o700 });
  const backend = sessionBackend('dtach', { PATH: bin });
  const written = [];
  await backend.attach('pis-abc12-main', { output: { isTTY: true, write: (text) => written.push(text) } });
  assert.deepEqual(written, [BRACKETED_PASTE_ON, BRACKETED_PASTE_OFF]);
  assert.equal(JSON.parse(fs.readFileSync(log, 'utf8').trim())[0], '-a');
  const piped = [];
  await backend.attach('pis-abc12-main', { output: { isTTY: false, write: (text) => piped.push(text) } });
  assert.deepEqual(piped, [], 'no terminal codes into a pipe');
});

test('matmux backend: detached start through env, names list, attach by name', async t => {
  const { bin, home } = fixture(t);
  const log = path.join(home, 'matmux.log');
  fs.writeFileSync(path.join(bin, 'matmux'), `#!${process.execPath}
    const args = process.argv.slice(2);
    require('fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
    if (args[0] === '--list') console.log('pis-abc12-main\\nother');
  `, { mode: 0o700 });
  const backend = sessionBackend('matmux', { PATH: bin });
  assert.equal(backend.name, 'matmux');
  assert.equal(sessionBackend('auto', { PATH: bin }).name, 'dtach', 'auto never picks matmux');
  assert.equal(await backend.exists('pis-abc12-main'), true);
  assert.equal(await backend.exists('pis-abc12-web'), false);
  await backend.start('pis-abc12-web', ['/usr/bin/node', '/x/pis.js', '--project', 'abc12', '--slot', 'web'], { cwd: home, env: { PIS_SESSION: 'pis-abc12-web', PIS_FOLLOW_PID: '42', PATH: '/usr/bin', SECRET: 'no' } });
  await backend.attach('pis-abc12-web');
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const start = calls.find(args => args[0] === '--new');
  assert.deepEqual(start.slice(0, 8), ['--new', '--detached', '--name', 'pis-abc12-web', '--cwd', home, '--', '/usr/bin/env']);
  assert.ok(start.includes('PIS_SESSION=pis-abc12-web') && start.includes('PIS_FOLLOW_PID=42'));
  assert.ok(!start.some(arg => arg.startsWith('SECRET=')), 'only pis variables are forwarded');
  assert.deepEqual(start.slice(-2), ['--slot', 'web']);
  assert.deepEqual(calls.at(-1), ['--attach', 'pis-abc12-web']);
  assert.throws(() => sessionBackend('matmux', { PATH: '/nonexistent' }), /matmux is not on PATH/);
});
