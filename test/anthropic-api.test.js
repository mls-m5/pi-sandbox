import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { Store } from '../src/store.js';
import { parse } from '../src/cli.js';
import { validate } from '../src/config.js';
import { API_PRESETS, promptApiProfile, readApiProfile, saveApiProfile } from '../src/api-auth.js';
import { prepareProxy } from '../src/proxy-runtime.js';
import { CLAUDE_API_MODEL, claudeApiArgs, launchArgs } from '../src/container.js';
import { anthropicHeaders } from '../src/proxy.js';

function terminal(answers) {
  const input = new EventEmitter();
  input.isTTY = true;
  input.setRawMode = () => {};
  input.resume = () => { const answer = answers.shift(); if (answer !== undefined) setImmediate(() => input.emit('data', Buffer.from(`${answer}\r`))); };
  input.pause = () => {};
  let text = '';
  const output = { isTTY: true, write(value) { text += value; return true; } };
  return { input, output, text: () => text };
}

test('--claude-api parsing and default Pi model', () => {
  assert.equal(parse(['--claude-api']).claudeApi, true);
  assert.equal(parse(['--claude-api', '--bash']).claudeApi, true);
  for (const bad of [['--claude-api', '--claude'], ['--claude-api', '--agent', 'pi'], ['--claude-api', '--list'], ['--claude-api', '--claude-api']])
    assert.throws(() => parse(bad), /claude-api|Repeated/, bad.join(' '));
  assert.deepEqual(claudeApiArgs([]), ['--model', CLAUDE_API_MODEL]);
  assert.deepEqual(claudeApiArgs(['--model', 'anthropic/claude-sonnet-5-5']), ['--model', 'anthropic/claude-sonnet-5-5']);
  assert.deepEqual(claudeApiArgs(['--model=sonnet']), ['--model=sonnet']);
  assert.deepEqual(claudeApiArgs(['-p', 'hi']), ['--model', CLAUDE_API_MODEL, '-p', 'hi']);
});

test('only documented Anthropic version/beta headers pass through', () => {
  assert.deepEqual(anthropicHeaders({}), { 'anthropic-version': '2023-06-01' });
  assert.deepEqual(anthropicHeaders({ 'anthropic-version': '2024-01-01', 'anthropic-beta': 'a-1,b-2' }), { 'anthropic-version': '2024-01-01', 'anthropic-beta': 'a-1,b-2' });
  assert.deepEqual(anthropicHeaders({ 'anthropic-version': 'x\r\nevil: 1', 'anthropic-beta': 'a;b' }), { 'anthropic-version': '2023-06-01' });
});

test('Anthropic Console key: login refuses subscription tokens; proxy swaps x-api-key and allows only Messages routes', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pis-anthropic-test-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const root = path.join(home, 'project'); fs.mkdirSync(root);
  const store = new Store(path.join(home, 'store'));
  const config = await store.register(root);
  config.credentials.proxy = { provider: 'anthropic', models: [] };
  validate(config, { storage: store.root });
  assert.equal(API_PRESETS.anthropic.url, 'https://api.anthropic.com/v1');
  await assert.rejects(saveApiProfile(store, 'anthropic', API_PRESETS.anthropic.url, 'sk-ant-oat01-subscription-token'), /subscription token/);
  await assert.rejects(prepareProxy(store, config), /pis --login anthropic/);
  const key = 'sk-ant-usr01-real-secret-only-on-host';
  const tty = terminal(['', key]);
  await promptApiProfile(store, 'anthropic', tty);
  assert.ok(!tty.text().includes(key));
  assert.equal(readApiProfile(store, 'anthropic').key, key);

  let forwarded = 0;
  const upstream = http.createServer((req, res) => {
    forwarded++;
    assert.match(req.url, /^\/v1\/messages(\/count_tokens)?(\?beta=true)?$/);
    assert.equal(req.headers['x-api-key'], key);
    assert.equal(req.headers.authorization, undefined);
    assert.equal(req.headers['anthropic-version'], '2023-06-01');
    assert.equal(req.headers['anthropic-beta'], 'fine-grained-tool-streaming-2025-05-14');
    assert.equal(req.headers['x-other'], undefined);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(`event: message_stop\ndata: {"echo":"${key}"}\n\n`);
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(async () => { upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve)); });
  const proxy = await prepareProxy(store, config, { upstream: `http://127.0.0.1:${upstream.address().port}` });
  t.after(() => proxy.close());
  const providers = JSON.parse(fs.readFileSync(path.join(proxy.directory, 'models.json'))).providers;
  assert.equal(providers.anthropic.baseUrl, 'http://127.0.0.1:43127'); // the SDK appends /v1/messages
  assert.equal(JSON.parse(fs.readFileSync(path.join(proxy.directory, 'auth.json'))).anthropic.key, proxy.token);
  const invocation = launchArgs(store, config, ['pi'], { cwd: root, image: 'test', proxy }).args.join(' ');
  assert.ok(invocation.includes(`ANTHROPIC_API_KEY=${proxy.token}`));
  assert.ok(!invocation.includes(key));
  assert.ok(!invocation.includes('ANTHROPIC_UNIX_SOCKET'), 'never the Claude subscription proxy');

  const request = (url, headers = { 'x-api-key': proxy.token }) => new Promise((resolve, reject) => {
    const req = http.request({ socketPath: path.join(proxy.directory, 'api.sock'), path: url, method: 'POST', headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', 'anthropic-beta': 'fine-grained-tool-streaming-2025-05-14', 'x-other': 'untrusted', ...headers } }, res => {
      let body = ''; res.on('data', chunk => { body += chunk; }); res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject); req.end(JSON.stringify({ model: 'claude-opus-5-5', messages: [] }));
  });
  const ok = await request('/v1/messages?beta=true');
  assert.equal(ok.status, 200);
  assert.ok(!ok.body.includes(key), 'the key is redacted from responses');
  assert.equal((await request('/v1/messages/count_tokens')).status, 200);
  assert.equal((await request('/v1/messages', { authorization: `Bearer ${proxy.token}` })).status, 200);
  assert.equal((await request('/v1/messages', { 'x-api-key': 'wrong' })).status, 401);
  assert.equal((await request('/v1/complete')).status, 403);
  assert.equal((await request('/v1/chat/completions')).status, 403);
  assert.equal((await request('/v1/messages/batches')).status, 403);
  assert.equal(forwarded, 3);
});

test('CLI: pis --claude-api launches Pi with the anthropic proxy even when the project uses Codex', async t => {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const cli = fileURLToPath(new URL('../bin/pis.js', import.meta.url));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pis-claude-api-cli-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const root = path.join(home, 'project'); fs.mkdirSync(root);
  const store = new Store(path.join(home, 'store'));
  const registered = await store.register(root, 'app');
  assert.equal(store.load(registered.id).credentials.proxy.provider, 'openai-codex');
  const key = 'sk-ant-usr01-cli-secret-only-on-host';
  await saveApiProfile(store, 'anthropic', API_PRESETS.anthropic.url, key);
  const bin = path.join(home, 'bin'); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'podman'), `#!${process.execPath}
    const args = process.argv.slice(2);
    if (args[0] === 'info') console.log(JSON.stringify({host:{security:{rootless:true,selinuxEnabled:false},serviceIsRemote:false}}));
    else if (args[0] === 'image' && args[1] === 'exists') process.exitCode = 0;
    else if (args[0] === 'run') console.log(JSON.stringify(args));
    else if (args[0] === 'container') process.exitCode = 1;
  `, { mode: 0o700 });
  const result = spawnSync(process.execPath, [cli, '--claude-api'], {
    cwd: root, encoding: 'utf8', timeout: 15000,
    env: { ...process.env, PIS_HOME: store.root, PIS_AUTO_PRUNE: '0', PIS_AUTO_UPDATE: '0', PATH: `${bin}:${process.env.PATH}` },
  });
  assert.equal(result.status, 0, result.stderr);
  const args = JSON.parse(result.stdout.trim().split('\n').at(-1));
  assert.ok(args.includes('PIS_PROXY_PROVIDER=anthropic'), 'anthropic proxy, not the project Codex proxy');
  assert.ok(args.some(arg => /^ANTHROPIC_API_KEY=sk-pis-/.test(arg)));
  assert.ok(!args.join(' ').includes(key));
  assert.deepEqual(args.slice(args.lastIndexOf('pi')).slice(-2), ['--model', CLAUDE_API_MODEL]);
  assert.equal(store.load(registered.id).credentials.proxy.provider, 'openai-codex', 'project configuration unchanged');
});
