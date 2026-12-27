import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { pipeline } from 'node:stream';
import { assert, atomicWrite, run, withLock, within } from './util.js';
import { SecretRedactor } from './proxy.js';
import { recordClaudeUsage } from './claude-usage.js';
import { readTerminalLine } from './terminal-input.js';

// Official npm package, which installs Anthropic's unmodified native binary.
export const CLAUDE_VERSION = '2.1.328';
export const CLAUDE_UPSTREAM = 'https://api.anthropic.com';
// Claude Code's own host-held-credential mode: model calls use this Unix socket and a
// fixed non-secret placeholder token; the host side supplies the real OAuth token.
export const CLAUDE_SOCKET = '/pis/proxy/claude.sock';
export const CLAUDE_PLACEHOLDER_TOKEN = 'ssh-placeholder';
export const CLAUDE_SANDBOX_BASE_URL = 'http://pis-claude-proxy.invalid';
const OAUTH_BETA = 'oauth-2025-04-20';
const MAX_PROFILE_BYTES = 64 * 1024;
const ROUTE = /^\/v1\/messages(?:\/count_tokens)?(?:\?beta=true)?$/;
const FORWARDED_REQUEST_HEADERS = new Set([
  'anthropic-version',
  'anthropic-beta',
  'anthropic-dangerous-direct-browser-access',
  'user-agent',
  'x-app',
  'x-claude-code-session-id',
  'x-client-request-id',
  'content-encoding',
  'accept',
]);
const FORWARDED_RESPONSE_HEADERS = new Set([
  'content-type',
  'request-id',
  'retry-after',
  'x-should-retry',
]);

function privateDirectory(dir) {
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const stat = fs.lstatSync(dir);
  assert(
    stat.isDirectory() && !stat.isSymbolicLink() && stat.uid === process.getuid(),
    'Claude state/auth directory must be owned by you and not a symlink.',
  );
  fs.chmodSync(dir, 0o700);
  return dir;
}

/** Per-project Claude home (sessions, settings, history). Never holds the host token. */
export function claudeState(store, id, slot) {
  const project = store.agentDir(id, slot);
  assert(fs.realpathSync(project) === project, 'Claude project storage must not contain symlinks.');
  const home = privateDirectory(path.join(project, 'claude-state'));
  const config = privateDirectory(path.join(home, '.claude'));
  return { home, config, legacyCredential: path.join(config, '.credentials.json') };
}

/** A small private JSON object file, read without following links; undefined when absent. */
function readPrivateJson(file) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    assert(
      stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid() && stat.size <= 4 * 1024 * 1024,
      'unsafe',
    );
    const value = JSON.parse(fs.readFileSync(fd, 'utf8'));
    assert(value !== null && typeof value === 'object' && !Array.isArray(value), 'unsafe');
    return value;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * A slot has its own empty Claude home, so Claude Code would show its first-run screens (theme,
 * notes, folder trust), which nobody sees in a background session. Carry over only what the user
 * already chose in the main agent's home: onboarding done, the theme, and trust for this project
 * folder (only when the main agent trusted it). Nothing else is copied.
 */
export function seedSlotOnboarding(store, id, slot, root, extraPaths = []) {
  if (!slot) return false;
  const slotFile = path.join(claudeState(store, id, slot).config, '.claude.json');
  let current, main;
  try {
    current = readPrivateJson(slotFile) || {};
    main = readPrivateJson(path.join(store.projectDir(id), 'claude-state', '.claude', '.claude.json'));
  } catch {
    return false; // unsafe or invalid files are left alone; Claude then asks as usual
  }
  if (!main?.hasCompletedOnboarding) return false;
  const seeded = structuredClone(current);
  if (!seeded.hasCompletedOnboarding) {
    seeded.hasCompletedOnboarding = true;
    if (typeof main.lastOnboardingVersion === 'string')
      seeded.lastOnboardingVersion = main.lastOnboardingVersion;
    if (typeof main.theme === 'string' && main.theme.length <= 64) seeded.theme = main.theme;
  }
  // Trust: the project folder, and folders inside it such as the slot's worktree, only when
  // the main agent trusted the project folder.
  if (main.projects?.[root]?.hasTrustDialogAccepted === true)
    for (const dir of [root, ...extraPaths.filter((dir) => dir && within(root, dir))]) {
      if (seeded.projects?.[dir]?.hasTrustDialogAccepted === true) continue;
      seeded.projects = { ...seeded.projects, [dir]: { ...seeded.projects?.[dir], hasTrustDialogAccepted: true } };
    }
  if (JSON.stringify(seeded) === JSON.stringify(current)) return false;
  atomicWrite(slotFile, `${JSON.stringify(seeded, null, 2)}\n`);
  return true;
}

/** Refresh pis attribution defaults under the project lock, preserving other settings. */
export function prepareClaudeSettings(store, id, { disableAttribution = true, slot } = {}) {
  const state = claudeState(store, id, slot);
  if (!disableAttribution) return state;
  const file = path.join(state.config, 'settings.json');
  const message = 'Cannot prepare sandbox Claude settings (invalid or unsafe settings.json).';
  let settings = {},
    fd;
  try {
    try {
      fd = fs.openSync(
        file,
        fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
      );
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (fd !== undefined) {
      const stat = fs.fstatSync(fd);
      assert(
        stat.isFile() &&
          stat.nlink === 1 &&
          stat.uid === process.getuid() &&
          stat.size <= 1024 * 1024,
        message,
      );
      settings = JSON.parse(fs.readFileSync(fd, 'utf8'));
    }
    const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
    assert(object(settings), message);
    assert(settings.attribution === undefined || object(settings.attribution), message);
  } catch {
    throw new Error(message);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  const attribution = { ...settings.attribution, commit: '', pr: '', sessionUrl: false };
  if (JSON.stringify(settings.attribution) !== JSON.stringify(attribution)) {
    atomicWrite(file, `${JSON.stringify({ ...settings, attribution }, null, 2)}\n`);
  }
  return state;
}

function authDirectory(store) {
  return privateDirectory(path.join(store.root, 'auth'));
}

function tokenPath(store) {
  return path.join(authDirectory(store), 'claude-oauth-token.json');
}

// Advisory only: setup-token tokens are normally about 108 characters (not a documented contract).
export const CLAUDE_TOKEN_SUSPICIOUS_LENGTH = 90;

export function validateClaudeToken(token) {
  assert(
    typeof token === 'string' && /^[\x21-\x7e]{20,4096}$/.test(token),
    'Invalid Claude token: paste the complete single-line token printed by claude setup-token.',
  );
  // API keys would be billed per token. Only subscription OAuth tokens are accepted.
  assert(
    !token.startsWith('sk-ant-api'),
    'This is an Anthropic API key (billed per token), not a subscription token. Use the token printed by claude setup-token.',
  );
  assert(
    token.startsWith('sk-ant-oat'),
    'Expected a Claude subscription OAuth token (sk-ant-oat…) printed by claude setup-token.',
  );
  return token;
}

/** Returns the saved global token, or undefined. Never mounted or copied into sandboxes. */
export function readClaudeToken(store) {
  const file = tokenPath(store);
  let fd;
  try {
    fd = fs.openSync(
      file,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw new Error('Cannot read host Claude login (invalid or unsafe file).');
  }
  try {
    const stat = fs.fstatSync(fd);
    assert(
      stat.isFile() &&
        stat.nlink === 1 &&
        stat.uid === process.getuid() &&
        (stat.mode & 0o077) === 0 &&
        stat.size <= MAX_PROFILE_BYTES,
      'Unsafe file.',
    );
    const record = JSON.parse(fs.readFileSync(fd, 'utf8'));
    assert(
      record &&
        record.version === 1 &&
        record.provider === 'claude' &&
        Object.keys(record).every((key) => ['version', 'provider', 'token'].includes(key)),
      'Invalid record.',
    );
    return validateClaudeToken(record.token);
  } catch {
    throw new Error(
      'Cannot read host Claude login (invalid or unsafe file). Run pis --login claude.',
    );
  } finally {
    fs.closeSync(fd);
  }
}

export async function saveClaudeToken(store, token) {
  validateClaudeToken(token);
  const file = tokenPath(store);
  await withLock(`${file}.lock`, async () => {
    readClaudeToken(store); // Reject unsafe existing files before replacement.
    atomicWrite(file, `${JSON.stringify({ version: 1, provider: 'claude', token })}\n`);
  });
}

export async function logoutClaudeToken(store) {
  const file = tokenPath(store);
  await withLock(`${file}.lock`, async () => {
    readClaudeToken(store);
    fs.rmSync(file, { force: true });
  });
}

/** Removes real-token copies left by the earlier per-project login design. */
// Removes only the old per-project login copies (sandbox .credentials.json and the host snapshot);
// sessions, settings and the global token are untouched. The caller must hold the project lock.
export function purgeLegacyClaudeCredentials(store, id) {
  const state = claudeState(store, id);
  const removed = [state.legacyCredential, path.join(authDirectory(store), `claude-${id}.json`)]
    .filter((file) => {
      try {
        fs.lstatSync(file);
        return true;
      } catch {
        return false;
      }
    })
    .map((file) => (fs.rmSync(file, { force: true }), file));
  return removed.length;
}

export async function removeLegacyClaudeCredentials(store, id) {
  return store.projectLock(id, async () => purgeLegacyClaudeCredentials(store, id));
}

export function hasLegacyClaudeCredential(store, id) {
  try {
    fs.lstatSync(path.join(store.projectDir(id), 'claude-state', '.claude', '.credentials.json'));
    return true;
  } catch {
    return false;
  }
}

export function claudeLoginEnvironment(configDir, source = process.env) {
  const env = { ...source };
  for (const key of Object.keys(env)) {
    if (
      /^(ANTHROPIC_|CLAUDE_|PIS_PROXY_)/.test(key) ||
      ['OPENAI_API_KEY', 'BERGET_API_KEY', 'MISTRAL_API_KEY', 'NODE_OPTIONS', 'NODE_PATH'].includes(
        key,
      )
    )
      delete env[key];
  }
  return { ...env, CLAUDE_CONFIG_DIR: configDir, DISABLE_UPDATES: '1' };
}

function hostClaudeExecutable(store, binary) {
  assert(
    path.isAbsolute(binary),
    'PIS_CLAUDE_BIN must be an absolute path to the official host Claude Code executable.',
  );
  let executable;
  try {
    executable = fs.realpathSync(binary);
    fs.accessSync(executable, fs.constants.X_OK);
  } catch {
    return undefined;
  }
  const shared = [
    store.projectsDir,
    ...store
      .all()
      .flatMap((project) => [project.root, ...project.mounts.map((mount) => mount.source)]),
  ];
  assert(
    !shared.some((dir) => within(dir, executable)),
    'Host Claude executable must not come from a sandbox-writable project, mount or state directory.',
  );
  return executable;
}

/**
 * Global host login. Optionally runs official `claude setup-token` in a fresh
 * host-only config directory (no repository settings/hooks, no existing login),
 * then reads the printed long-lived subscription token at a hidden prompt.
 */
export async function loginClaude(
  store,
  {
    execute = run,
    binary = process.env.PIS_CLAUDE_BIN || path.join(os.homedir(), '.local/bin/claude'),
    input = process.stdin,
    output = process.stdout,
  } = {},
) {
  assert(
    input.isTTY && output.isTTY && input.setRawMode,
    'Run pis --login claude interactively in a host terminal.',
  );
  const ask = (prompt, options) =>
    readTerminalLine({
      input,
      output,
      prompt,
      hidden: false,
      cancelError: 'Login cancelled.',
      ...options,
    });
  const executable = hostClaudeExecutable(store, binary);
  if (executable) {
    const answer = (
      await ask('Run official "claude setup-token" on this host now? [Y/n]: ')
    ).toLowerCase();
    if (answer !== 'n') {
      const auth = authDirectory(store);
      const temporary = fs.mkdtempSync(path.join(auth, 'claude-login-'));
      fs.chmodSync(temporary, 0o700);
      try {
        const code = await execute(executable, ['setup-token'], {
          cwd: temporary,
          env: claudeLoginEnvironment(temporary),
        });
        assert(code === 0, 'claude setup-token failed; the saved Claude login was not changed.');
      } finally {
        fs.rmSync(temporary, { recursive: true, force: true });
      }
    }
  } else {
    output.write(
      'Official host Claude Code was not found (~/.local/bin/claude or PIS_CLAUDE_BIN).\nRun "claude setup-token" wherever Claude Code is installed, then paste the token.\n',
    );
  }
  const token = (
    await ask('Paste the token printed by claude setup-token (hidden): ', {
      hidden: true,
      maxBytes: 4096,
    })
  ).trim();
  validateClaudeToken(token);
  // A token cut at the end of a wrapped terminal line is accepted by the format check but then
  // rejected by Anthropic with 401. Tokens printed by setup-token are normally ~100+ characters.
  if (token.length < CLAUDE_TOKEN_SUSPICIOUS_LENGTH) {
    output.write(
      `\nThe pasted token is only ${token.length} characters, shorter than a normal setup-token (about 108). A token cut off at the end of a wrapped terminal line is rejected by Anthropic (401). Widen the terminal, run the command again and copy the whole token.\n`,
    );
    const answer = (await ask('Save this short token anyway? [y/N]: ')).toLowerCase();
    assert(answer === 'y', 'Login cancelled; the saved Claude login was not changed.');
  }
  await saveClaudeToken(store, token);
}

export function claudeNeedsLogin(args = []) {
  return (
    !['auth', 'doctor', 'mcp', 'install', 'update'].includes(args[0]) &&
    !args.some((arg) => ['--help', '-h', '--version', '-v'].includes(arg))
  );
}

// Image-owned MCP server exposing only typed host proposals (never approvals) and, when the
// project is in a message network, the agent-to-agent message tools.
export function claudeHostMcpConfig({ apt = true, net = false } = {}) {
  return JSON.stringify({
    mcpServers: {
      'pis-host': {
        type: 'stdio',
        command: '/usr/local/bin/node',
        args: ['/opt/pis/claude-host-mcp.mjs'],
        env: {
          ...(apt ? { PIS_APT_SOCKET: '/pis/apt/request.sock' } : {}),
          ...(net ? { PIS_NET_SOCKET: '/pis/net/net.sock' } : {}),
        },
      },
    },
  });
}
export const CLAUDE_HOST_MCP_CONFIG = claudeHostMcpConfig();

// Hooks deliver queued network messages to Claude Code at its natural boundaries: after each tool
// call, with each prompt, and when it would otherwise stop (then it keeps working on them). The
// socket path comes from the container environment set by pis; nothing here can approve actions.
export function claudeSettings({ network = false, keepGoing = false } = {}) {
  const hook = [
    { type: 'command', command: '/usr/local/bin/node /opt/pis/claude-network-hook.mjs', timeout: 10 },
  ];
  // Background watcher: wakes an idle Claude (exit code 2) when messages are queued, instead of
  // restarting the container. The host's restart wake remains the fallback if this does nothing.
  const rewake = [
    {
      type: 'command',
      command: '/usr/local/bin/node /opt/pis/claude-network-rewake.mjs',
      asyncRewake: true,
      timeout: 86400,
      rewakeMessage: '[pis-network]',
    },
  ];
  // keepGoing: asks Claude to continue whenever it stops, until it ends with the stop word.
  const keep = [
    { type: 'command', command: '/usr/local/bin/node /opt/pis/claude-keep-going.mjs', timeout: 10 },
  ];
  const hooks = {};
  const add = (event, entry) => (hooks[event] ||= []).push(entry);
  if (network) {
    add('PostToolUse', { matcher: '*', hooks: hook });
    add('UserPromptSubmit', { hooks: hook });
    add('UserPromptSubmit', { hooks: rewake });
    add('Stop', { hooks: hook });
    add('Stop', { hooks: rewake });
    add('SessionStart', { hooks: rewake });
  }
  if (keepGoing) for (const event of ['SessionStart', 'UserPromptSubmit', 'Stop']) add(event, { hooks: keep });
  return Object.keys(hooks).length ? JSON.stringify({ hooks }) : '{}';
}

export const claudeNetworkSettings = () => claudeSettings({ network: true });

const CLAUDE_SESSION_OR_NONINTERACTIVE = new Set([
  '-c',
  '--continue',
  '-r',
  '--resume',
  '--session-id',
  '--from-pr',
  '--fork-session',
  '-p',
  '--print',
  '--help',
  '-h',
  '--version',
  '-v',
]);

/**
 * True when this project's Claude home already holds a session for the working
 * directory. Claude stores them as <config>/projects/<cwd with non-alphanumerics -> '-'>/*.jsonl;
 * if that layout differs we simply never add --continue (a new session), never fail.
 */
export function claudeHasSession(store, id, cwd, slot) {
  try {
    const dir = path.join(
      store.agentDir(id, slot),
      'claude-state',
      '.claude',
      'projects',
      cwd.replace(/[^a-zA-Z0-9]/g, '-'),
    );
    return fs.readdirSync(dir).some((name) => name.endsWith('.jsonl'));
  } catch {
    return false;
  }
}

/**
 * Like Pi, continue the latest session by default. Explicit session selection,
 * print/management commands, --fresh and a project without a saved session start
 * Claude exactly as given.
 */
export function claudeCommand(args = [], { fresh = false, hasSession = false, model } = {}) {
  const management = ['auth', 'doctor', 'mcp', 'install', 'update'].includes(args[0]);
  // The project's default model (claudeModel) unless the user chose one for this launch.
  const modelArgs =
    model &&
    model !== 'default' &&
    !management &&
    !args.some(
      (arg) =>
        ['--model', '--version', '-v', '--help', '-h'].includes(arg) || arg.startsWith('--model='),
    )
      ? ['--model', model]
      : [];
  const explicit =
    management ||
    args.some(
      (arg) =>
        CLAUDE_SESSION_OR_NONINTERACTIVE.has(arg) ||
        arg.startsWith('--resume=') ||
        arg.startsWith('--session-id=') ||
        arg.startsWith('--print='),
    );
  return [
    'claude',
    ...modelArgs,
    ...(hasSession && !fresh && !explicit ? ['--continue'] : []),
    ...args,
  ];
}

function apiError(res, status, type, message, headers = {}) {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(status, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
    connection: 'close',
    ...headers,
  });
  res.end(JSON.stringify({ type: 'error', error: { type, message: `pis proxy: ${message}` } }));
}

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    let size = 0,
      chunks = [],
      failed = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes && !failed) {
        failed = true;
        chunks = [];
        reject(Object.assign(new Error('Request body too large.'), { status: 413 }));
      }
      if (!failed) chunks.push(chunk);
    });
    req.on('end', () => {
      if (!failed) resolve(Buffer.concat(chunks));
    });
    req.on('error', () => reject(new Error('Request interrupted.')));
    req.on('aborted', () => reject(new Error('Request interrupted.')));
  });
}

function headerValue(value) {
  return typeof value === 'string' && /^[\x20-\x7e]{1,4096}$/.test(value) ? value : undefined;
}

export function upstreamRequestHeaders(incoming, token, length) {
  const headers = {};
  for (const [name, value] of Object.entries(incoming)) {
    if (!FORWARDED_REQUEST_HEADERS.has(name) && !name.startsWith('x-stainless-')) continue;
    const valid = headerValue(value);
    if (valid !== undefined) headers[name] = valid;
  }
  const betas = (headers['anthropic-beta'] || '')
    .split(',')
    .map((beta) => beta.trim())
    .filter(Boolean);
  if (!betas.includes(OAUTH_BETA)) betas.push(OAUTH_BETA);
  return {
    ...headers,
    'anthropic-version': headers['anthropic-version'] || '2023-06-01',
    'anthropic-beta': betas.join(','),
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
    'accept-encoding': 'identity',
    'content-length': length,
  };
}

/**
 * Host-only Claude model proxy. The sandbox reaches it only through a private
 * mounted Unix socket. It forwards Messages API calls to the fixed Anthropic
 * origin with the subscription token; there is never an API-key fallback.
 * No headers, payloads or credentials are logged. `upstream` is for local tests.
 */
export async function startClaudeProxy({
  socketPath,
  token,
  upstream,
  maxRequests = 20_000,
  maxConcurrent = 16,
  maxBodyBytes = 32 * 1024 * 1024,
  idleTimeoutMs = 600_000,
  onResponseHeaders,
  onEvent,
}) {
  validateClaudeToken(token);
  const origin = new URL(upstream || CLAUDE_UPSTREAM);
  assert(
    origin.pathname === '/' &&
      !origin.username &&
      !origin.password &&
      !origin.search &&
      (origin.protocol === 'https:' ||
        (upstream && origin.protocol === 'http:' && origin.hostname === '127.0.0.1')),
    'Claude upstream must be the fixed HTTPS origin.',
  );
  const request = origin.protocol === 'https:' ? https.request : http.request;
  const active = new Set(),
    sockets = new Set(),
    refused = new Set();
  let concurrent = 0,
    used = 0;

  async function handle(req, res) {
    if (req.method !== 'POST' || !ROUTE.test(req.url)) {
      const route = `${req.method} ${req.url
        .split('?')[0]
        .replace(/[^A-Za-z0-9/_.-]/g, '_')
        .slice(0, 80)}`;
      onEvent?.(`refused ${route} (not a model route; answered 404 locally)`);
      if (refused.size < 32) refused.add(route);
      return apiError(res, 404, 'not_found_error', 'Only Claude model calls are forwarded.');
    }
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || ''))
      return apiError(res, 415, 'invalid_request_error', 'JSON content type required.');
    if (concurrent >= maxConcurrent)
      return apiError(res, 429, 'rate_limit_error', 'Local concurrency limit reached.', {
        'retry-after': '1',
      });
    if (used >= maxRequests)
      return apiError(
        res,
        429,
        'rate_limit_error',
        'Local request budget for this launch is exhausted. Restart pis.',
        {
          'x-should-retry': 'false',
        },
      );
    concurrent++;
    let outgoing,
      finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      concurrent--;
      if (outgoing) {
        active.delete(outgoing);
        outgoing.destroy();
      }
    };
    res.once('close', finish);
    let payload;
    try {
      payload = await readBody(req, maxBodyBytes);
    } catch (error) {
      return apiError(
        res,
        error.status || 400,
        'invalid_request_error',
        error.status === 413 ? 'Request body too large.' : 'Interrupted request.',
      );
    }
    if (finished || res.destroyed) return;
    if (used >= maxRequests)
      return apiError(
        res,
        429,
        'rate_limit_error',
        'Local request budget for this launch is exhausted. Restart pis.',
        {
          'x-should-retry': 'false',
        },
      );
    used++;
    outgoing = request(
      new URL(req.url, origin.origin),
      // Never forwards client Host, credentials, cookies, proxy or forwarding headers.
      { method: 'POST', headers: upstreamRequestHeaders(req.headers, token, payload.length) },
      (upstreamResponse) => {
        const status = upstreamResponse.statusCode || 502;
        if (status >= 300 && status < 400) {
          upstreamResponse.destroy();
          return apiError(res, 502, 'api_error', 'Upstream redirect refused.');
        }
        const encoding = upstreamResponse.headers['content-encoding'];
        if (encoding && encoding !== 'identity') {
          upstreamResponse.destroy();
          return apiError(res, 502, 'api_error', 'Unsupported upstream content encoding.');
        }
        if (onEvent) {
          // Diagnostics only: status, request id and, for errors, Anthropic's error type/message.
          const route = req.url.split('?')[0].replace(/[^A-Za-z0-9/_.-]/g, '_').slice(0, 80);
          const requestId = String(upstreamResponse.headers['request-id'] || '-').replace(
            /[^A-Za-z0-9_-]/g,
            '',
          );
          const line = `POST ${route} -> ${status} request-id=${requestId}`;
          if (status < 400) onEvent(line);
          else {
            let body = '';
            upstreamResponse.on('data', (chunk) => {
              if (body.length < 2048) body += chunk.toString('utf8');
            });
            upstreamResponse.on('end', () => {
              let detail = '';
              try {
                const error = JSON.parse(body).error;
                detail = ` error=${String(error.type)}: ${String(error.message)}`;
              } catch {
                detail = ' error=(unparsed body)';
              }
              onEvent(
                `${line}${detail.split(token).join('[REDACTED]').replace(/[^\x20-\x7e]/g, '?').slice(0, 260)}`,
              );
            });
          }
        }
        try {
          onResponseHeaders?.(upstreamResponse.headers, status);
        } catch {
          // Usage caching is best effort and must never affect model traffic.
        }
        const headers = { 'cache-control': 'no-store' };
        for (const [name, value] of Object.entries(upstreamResponse.headers)) {
          if (!FORWARDED_RESPONSE_HEADERS.has(name) && !name.startsWith('anthropic-ratelimit-'))
            continue;
          const valid = headerValue(value);
          if (valid !== undefined) headers[name] = valid;
        }
        if (res.destroyed || res.writableEnded) return upstreamResponse.destroy();
        res.writeHead(status, headers);
        // Error bodies are forwarded too: Claude needs Anthropic's error types
        // (overload, rate limit, context length). The token is still redacted.
        pipeline(upstreamResponse, new SecretRedactor(token), res, () => finish());
      },
    );
    active.add(outgoing);
    outgoing.setTimeout(idleTimeoutMs, () => {
      apiError(res, 504, 'api_error', 'Upstream idle timeout.');
      outgoing.destroy();
    });
    outgoing.on('error', () => apiError(res, 502, 'api_error', 'Anthropic connection failed.'));
    outgoing.end(payload);
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch(() => apiError(res, 502, 'api_error', 'Proxy request failed.'));
  });
  server.requestTimeout = 120_000;
  server.headersTimeout = 30_000;
  server.maxHeadersCount = 100;
  server.maxConnections = 128;
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  server.on('connect', (_req, socket) => socket.destroy());
  server.on('upgrade', (_req, socket) => socket.destroy());
  server.on('clientError', (_error, socket) => socket.destroy());
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.off('error', reject);
      resolve();
    });
  });
  fs.chmodSync(socketPath, 0o600);
  return {
    refused: () => [...refused],
    requests: () => used,
    async close() {
      for (const outgoing of active) outgoing.destroy();
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(socketPath, { force: true });
    },
  };
}

/**
 * Diagnostic log: one line per event, no headers, bodies, prompts or tokens. It records the token
 * KIND (e.g. oat01) and how long ago the host login file was saved, which tells an expired or
 * replaced token from a proxy problem.
 */
export function claudeProxyLogger(store, token) {
  const file = path.join(store.root, 'claude-proxy.log');
  const write = (line) => {
    try {
      if (fs.existsSync(file) && fs.statSync(file).size > 256 * 1024) fs.rmSync(file);
      fs.appendFileSync(file, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 });
    } catch {
      // Diagnostics must never affect model traffic.
    }
  };
  let saved = 'unknown';
  try {
    saved = `${Math.max(0, Math.floor((Date.now() - fs.statSync(tokenPath(store)).mtimeMs) / 86400000))} day(s) ago`;
  } catch {}
  write(
    `proxy started: token kind=${token.match(/^sk-ant-(oat\d+)-/)?.[1] || 'unknown'}, length=${token.length}, login file saved ${saved}`,
  );
  return write;
}

/**
 * Explicit host check (pis --claude-check): ONE token-counting request (no completion, no
 * generated tokens) with the saved subscription token and the same headers the proxy sends. It
 * tells a rejected token (401) from one Anthropic accepts, independent of Claude Code. Only the
 * status, request id and Anthropic's error type are returned; never the token or any body.
 */
export async function checkClaudeToken(store, { upstream } = {}) {
  const token = readClaudeToken(store);
  assert(token, 'No Claude login saved. Run pis --login claude on the host.');
  const origin = new URL(upstream || CLAUDE_UPSTREAM);
  assert(
    origin.protocol === 'https:' || (upstream && origin.hostname === '127.0.0.1'),
    'Claude upstream must be the fixed HTTPS origin.',
  );
  const payload = Buffer.from(
    JSON.stringify({ model: 'claude-haiku-5-5', messages: [{ role: 'user', content: 'hi' }] }),
  );
  const request = origin.protocol === 'https:' ? https.request : http.request;
  return new Promise((resolve, reject) => {
    const req = request(
      new URL('/v1/messages/count_tokens?beta=true', origin.origin),
      {
        method: 'POST',
        headers: upstreamRequestHeaders({ 'user-agent': 'pis-claude-check' }, token, payload.length),
        timeout: 20_000,
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => {
          if (body.length < 4096) body += chunk.toString('utf8');
        });
        res.on('end', () => {
          let errorType;
          try {
            errorType = String(JSON.parse(body).error?.type || '').replace(/[^A-Za-z0-9_]/g, '');
          } catch {}
          resolve({
            status: res.statusCode || 0,
            requestId: String(res.headers['request-id'] || '').replace(/[^A-Za-z0-9_-]/g, ''),
            ...(errorType ? { errorType } : {}),
            tokenKind: token.match(/^sk-ant-(oat\d+)-/)?.[1] || 'unknown',
            tokenLength: token.length,
          });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', () => reject(new Error('Could not reach Anthropic (network or timeout).')));
    req.end(payload);
  });
}

/** Starts a per-launch Claude proxy in a private short runtime directory. */
export async function prepareClaudeProxy(store, { upstream, onResponse } = {}) {
  const token = readClaudeToken(store);
  assert(token, 'No Claude login saved. Run pis --login claude on the host.');
  // PIS_CLAUDE_PROXY_DEBUG=1: content-free proxy events in $PIS_HOME/claude-proxy.log.
  const onEvent =
    process.env.PIS_CLAUDE_PROXY_DEBUG === '1' ? claudeProxyLogger(store, token) : undefined;
  // Fixed short parent avoids AF_UNIX path-length limits.
  const directory = fs.mkdtempSync('/tmp/pis-claude-');
  fs.chmodSync(directory, 0o700);
  try {
    const proxy = await startClaudeProxy({
      socketPath: path.join(directory, path.basename(CLAUDE_SOCKET)),
      token,
      upstream,
      onResponseHeaders: (headers, status) => {
        recordClaudeUsage(store, headers);
        onResponse?.(status, headers);
      },
      onEvent,
    });
    return {
      provider: 'claude',
      directory,
      refused: proxy.refused,
      requests: proxy.requests,
      async close() {
        try {
          onEvent?.(`proxy closed after ${proxy.requests()} forwarded request(s)`);
          await proxy.close();
        } finally {
          fs.rmSync(directory, { recursive: true, force: true });
        }
      },
    };
  } catch (error) {
    fs.rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}
