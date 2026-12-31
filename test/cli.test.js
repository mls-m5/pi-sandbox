import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { parse } from '../src/cli.js';
import { fakeCodexCredential } from './fixtures/codex.js';

const cli = fileURLToPath(new URL('../bin/pis.js', import.meta.url));
function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pis-cli-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'app'); fs.mkdirSync(root);
  const env = { ...process.env, PIS_HOME: path.join(base, 'storage'), OPENAI_API_KEY: 'never-print-this-secret' };
  const invoke = (args, options = {}) => spawnSync(process.execPath, [cli, ...args], { cwd: root, env, encoding: 'utf8', ...options });
  return { base, root, env, invoke };
}

test('unsupported Node versions fail before loading modern built-ins or initializing storage', t => {
  const { env } = fixture(t);
  for (const version of ['18.17.1', '20.19.0', '22.18.0']) {
    const preload = `data:text/javascript,${encodeURIComponent(`Object.defineProperty(process.versions, 'node', { value: '${version}' });`)}`;
    const rejected = spawnSync(process.execPath, ['--import', preload, cli, '--help'], { env, encoding: 'utf8' });
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, /Node.js 22.19 or newer is required/);
    assert.ok(rejected.stderr.includes(version));
    assert.doesNotMatch(rejected.stderr, /SyntaxError|ModuleJob|zstdDecompressSync/);
  }
  assert.ok(!fs.existsSync(env.PIS_HOME));
});

test('CLI parsing forwards arguments and rejects ambiguous combinations', () => {
  assert.deepEqual(parse(['--fresh', '--', '-p', 'hello']), { action: 'run', mode: 'pi', fresh: true, args: ['-p', 'hello'] });
  assert.equal(parse(['--project=abc12', '--bash']).project, 'abc12');
  assert.equal(parse(['--exec', '--', 'printf', '%s', 'hello']).mode, 'exec');
  assert.deepEqual(parse(['--login', 'custom']), { action: 'login', mode: 'pi', fresh: false, args: [], target: 'custom' });
  assert.equal(parse(['--logout', 'berget']).action, 'logout');
  assert.equal(parse(['--login-status']).action, 'login-status');
  for (const args of [['--wat'], ['--name', 'app'], ['--exec'], ['--bash', '--fresh'], ['--bash', '--', 'args'], ['--new', '--list'], ['--new', '--project', 'x'], ['--project'], ['--fresh', '--build'], ['--bash', '--exec'], ['--edit', '--', '-p']]) {
    assert.throws(() => parse(args), undefined, args.join(' '));
  }
});

test('help does not initialize storage and registration/show/list/check work', t => {
  const { env, invoke } = fixture(t);
  const help = invoke(['--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /pi --tui-mode regular --continue/);
  assert.ok(!fs.existsSync(env.PIS_HOME));
  assert.equal(invoke([]).status, 1);
  const created = invoke(['--new', '--name', 'example']);
  assert.equal(created.status, 0, created.stderr);
  assert.match(created.stdout, /Registered [a-z0-9]{5} \(example\)/);
  const show = invoke(['--show']);
  assert.equal(show.status, 0, show.stderr);
  const effective = JSON.parse(show.stdout);
  assert.equal(effective.config.name, 'example');
  assert.deepEqual(effective.piCommand, ['pi', '--tui-mode', 'regular', '--continue']);
  assert.equal(effective.mounts.length, 1);
  assert.deepEqual(effective.credentialVariables, []);
  assert.deepEqual(effective.credentialSource, { kind: 'host-oauth', provider: 'openai-codex', present: false });
  assert.ok(!show.stdout.includes(env.OPENAI_API_KEY));
  assert.match(invoke(['--list']).stdout, /example/);
  assert.equal(invoke(['--check']).status, 0);
  assert.match(invoke(['--extensions-list']).stdout, /npm:pi-web-access@0\.40\.0/);
  const status = invoke(['--login-status']);
  assert.equal(status.status, 0, status.stderr);
  assert.deepEqual(JSON.parse(status.stdout).find(entry => entry.provider === 'berget'), { provider: 'berget', profilePresent: false, credentialPresent: false });
  assert.equal(JSON.parse(status.stdout).find(entry => entry.provider === 'openai').credentialPresent, false);
  assert.ok(!status.stdout.includes('environmentPresent'));
  assert.ok(!status.stdout.includes(env.OPENAI_API_KEY));
});

test('help contains copyable extra Codex login/pool/resume examples and their safety distinctions', t => {
  const { env, invoke } = fixture(t);
  const help = invoke(['--help']);
  assert.equal(help.status, 0, help.stderr);
  for (const command of [
    'pis --login-codex --codex-account extra',
    'pis --codex-accounts',
    'pis --codex-use extra',
    'pis --codex-use default',
    'pis --codex-auto-switch off',
    'pis --codex-auto-switch default,extra',
    'pis --auto-wait-codex',
  ]) {
    assert.ok(help.stdout.includes(`  ${command}\n`), command);
    assert.doesNotThrow(() => parse(command.split(' ').slice(1)));
  }
  assert.match(help.stdout, /HOST terminal, not inside Pi/);
  assert.match(help.stdout, /private browser window/);
  assert.match(help.stdout, /Replace default/);
  assert.match(help.stdout, /Automatic switching is OFF by default/);
  assert.match(help.stdout, /confirmed exhausted quota AND verified available quota/);
  assert.match(help.stdout, /global for Codex projects/);
  assert.match(help.stdout, /in-flight request keeps its original account/);
  assert.match(help.stdout, /Selecting outside the automatic pool stays/);
  assert.match(help.stdout, /Account switching is NOT automatic resumption/);
  assert.ok(!help.stdout.includes(env.OPENAI_API_KEY));
  assert.equal(fs.existsSync(env.PIS_HOME), false, 'Reading help must not log in or initialize storage.');
});

test('editor saves valid changes and retains invalid drafts without damaging config', t => {
  const { base, env, invoke } = fixture(t);
  assert.equal(invoke(['--new']).status, 0);
  const before = JSON.parse(invoke(['--show']).stdout);
  const editor = path.join(base, 'editor.mjs');
  fs.writeFileSync(editor, `import fs from 'node:fs';\nconst file = process.argv.at(-1);\nconst c = JSON.parse(fs.readFileSync(file));\nc.image.packages.push('curl');\nfs.writeFileSync(file, JSON.stringify(c));\n`);
  env.VISUAL = `"${process.execPath}" "${editor}"`;
  let edited = invoke(['--edit']);
  assert.equal(edited.status, 0, edited.stderr);
  assert.deepEqual(JSON.parse(invoke(['--show']).stdout).config.image.packages, ['build-essential', 'python3', 'curl']);
  const valid = fs.readFileSync(before.configurationFile, 'utf8');
  fs.writeFileSync(editor, `import fs from 'node:fs'; fs.writeFileSync(process.argv.at(-1), '{invalid');`);
  edited = invoke(['--edit']);
  assert.equal(edited.status, 1);
  assert.match(edited.stderr, /Draft retained/);
  assert.equal(fs.readFileSync(before.configurationFile, 'utf8'), valid);
  assert.ok(fs.readdirSync(path.dirname(before.configurationFile)).some(file => file.startsWith('edit-')));
});

test('Codex import/logout work without a project and show never displays host credentials', t => {
  const { base, invoke } = fixture(t);
  const credential = fakeCodexCredential();
  const source = path.join(base, 'host-pi.json');
  fs.writeFileSync(source, JSON.stringify({ 'openai-codex': credential }));
  assert.equal(parse(['--login-codex']).action, 'login-codex');
  assert.throws(() => parse(['--login-codex', '--project', 'example']));
  assert.throws(() => parse(['--import-codex']));
  const imported = invoke(['--import-codex', source]);
  assert.equal(imported.status, 0, imported.stderr);
  assert.ok(!imported.stdout.includes(credential.access));
  assert.ok(!imported.stdout.includes(credential.refresh));
  assert.equal(invoke(['--new']).status, 0);
  let shown = JSON.parse(invoke(['--show']).stdout);
  shown.config.credentials = { env: [], proxy: { provider: 'openai-codex' } };
  fs.writeFileSync(shown.configurationFile, JSON.stringify(shown.config));
  shown = JSON.parse(invoke(['--show']).stdout);
  assert.deepEqual(shown.credentialVariables, []);
  assert.deepEqual(shown.credentialSource, { kind: 'host-oauth', provider: 'openai-codex', present: true });
  assert.ok(!JSON.stringify(shown).includes(credential.access));
  assert.equal(invoke(['--logout-codex']).status, 0);
  assert.equal(JSON.parse(invoke(['--show']).stdout).credentialSource.present, false);
});

test('unknown options recommend explicit argument forwarding', t => {
  const { invoke } = fixture(t);
  const result = invoke(['--model', 'example']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Pass Pi\/Claude arguments after --/);
});

test('--wait selects the usage-limit wait of the agent in use', async () => {
  const { parse, waitMode } = await import('../src/cli.js');
  assert.equal(parse(['--wait']).wait, true);
  assert.equal(parse(['--claude', '--wait']).agent, 'claude');
  for (const bad of [['--wait', '--wait-claude'], ['--wait', '--auto-wait-codex'], ['--wait', '--list'], ['--wait', '--bash']])
    assert.throws(() => parse(bad), /--wait/, bad.join(' '));
  assert.deepEqual(waitMode({ agent: 'claude', credentials: { proxy: { provider: 'openai-codex' } } }), { waitClaude: true });
  assert.deepEqual(waitMode({ agent: 'pi', credentials: { proxy: { provider: 'openai-codex' } } }), { autoWaitCodex: true });
  assert.throws(() => waitMode({ agent: 'pi', credentials: { proxy: { provider: 'berget' } } }), /--wait needs Claude/);
  const { configWait } = await import('../src/cli.js');
  const codex = { wait: true, agent: 'pi', credentials: { proxy: { provider: 'openai-codex' } } };
  assert.deepEqual(configWait(codex, parse([])), { autoWaitCodex: true, waitFromConfig: true });
  assert.deepEqual(configWait({ ...codex, agent: 'claude' }, parse([])), { waitClaude: true, waitFromConfig: true });
  assert.deepEqual(configWait({ ...codex, wait: false }, parse([])), {});
  assert.deepEqual(configWait({ ...codex, credentials: { proxy: { provider: 'berget' } } }, parse([])), {}, 'no wait for other providers, no error');
  for (const args of [['--bash'], ['--exec', '--', 'ls'], ['--list'], ['--auto-wait-codex']]) assert.deepEqual(configWait(codex, parse(args)), {}, args.join(' '));
});
