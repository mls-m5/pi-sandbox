// Image-owned bootstrap: packages are installed at build time, never on startup.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';

const PI_COMMANDS = new Set([
  'install',
  'remove',
  'uninstall',
  'update',
  'list',
  'config',
  'auth',
  'mcp',
]);

export function imageCommand(command, extensions, env = process.env) {
  if (!['pi', '/usr/local/bin/pi', '/usr/local/bin/pis-pi-real'].includes(command[0]))
    return command;
  command = ['/usr/local/bin/pis-pi-real', ...command.slice(1)];
  if (PI_COMMANDS.has(command[1])) return command;
  const args = command.slice(1);
  const end = args.indexOf('--');
  const options = end === -1 ? args : args.slice(0, end);
  if (options.includes('--no-extensions') || options.includes('-ne')) return command;
  const subagents = extensions.find((entry) => entry.name === 'pi-subagents');
  // A resumed transcript can remember this tool as removed. The per-launch host
  // opt-in therefore adds a fixed modifier, never an allowlist/config rewrite.
  // Explicit caller tool selections still win; --exclude-tools stays enforced by Pi.
  const explicitTools = options.some(
    (arg) => ['--tools', '-t', '--no-tools', '-nt'].includes(arg) || arg.startsWith('--tools='),
  );
  const activateHostGit = env.PIS_APT_SOCKET && env.PIS_HOST_GIT_ONLY === '1' && !explicitTools;
  return [
    command[0],
    ...extensions.flatMap((entry) => ['--extension', entry.path]),
    ...(subagents && !options.includes('--no-skills') && !options.includes('-ns')
      ? ['--skill', `${subagents.path}/skills`]
      : []),
    ...(env.PIS_APT_SOCKET ? ['--extension', '/opt/pis/request-apt.mjs'] : []),
    ...(env.PIS_NET_SOCKET ? ['--extension', '/opt/pis/network-tools.mjs'] : []),
    ...(env.PIS_CODEX_AUTO_SOCKET ? ['--extension', '/opt/pis/codex-auto.mjs'] : []),
    ...(env.PIS_KEEP_GOING === '1' ? ['--extension', '/opt/pis/pi-keep-going.mjs'] : []),
    ...(activateHostGit ? ['--tools', '+request_host_git'] : []),
    ...args,
  ];
}

export function initializeWebSettings(extensions, env = process.env) {
  if (!extensions.some((entry) => entry.name === 'pi-web-access')) return;
  const dir = env.PI_CODING_AGENT_DIR || path.join(env.HOME, '.pi/agent');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'web-search.json');
  let config = {};
  try {
    if (fs.existsSync(file)) config = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw new Error('Sandbox web-search.json must be valid JSON; it was not changed.');
  }
  if (!config || typeof config !== 'object' || Array.isArray(config))
    throw new Error('Sandbox web-search.json must be an object.');
  const defaults = { workflow: 'none', autoOpenBrowser: false };
  if (env.PIS_PROXY_PROVIDER) {
    defaults.openaiUseProviderBaseUrl = true;
    defaults.openaiSearchProviders = [env.PIS_PROXY_PROVIDER];
  }
  let changed = !fs.existsSync(file);
  for (const [key, value] of Object.entries(defaults)) {
    if (config[key] === undefined) {
      config[key] = value;
      changed = true;
    }
  }
  if (changed) {
    const temp = `${file}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(temp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
      fs.renameSync(temp, file);
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }
}

// Reject redirected parents without changing existing directory permissions.
function subagentDirectory(directory, create = false) {
  const { root } = path.parse(directory);
  let current = root;
  for (const part of directory.slice(root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      if (!create) return false;
      try {
        fs.mkdirSync(current, { mode: 0o700 });
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
      stat = fs.lstatSync(current);
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Unsafe directory.');
  }
  return true;
}

// Supply a per-process default, never rewrite the extension's user config.
export function subagentWorktreeEnvironment(command, extensions, source = process.env) {
  const env = { ...source };
  const args = command.slice(1),
    end = args.indexOf('--');
  const options = end === -1 ? args : args.slice(0, end);
  if (
    env.CLAUDE_CONFIG_DIR ||
    command[0] !== '/usr/local/bin/pis-pi-real' ||
    PI_COMMANDS.has(command[1]) ||
    options.some(
      (arg) =>
        ['--help', '-h', '--version', '-v', '--list-models', '--export'].includes(arg) ||
        arg.startsWith('--list-models='),
    ) ||
    options.includes('--no-extensions') ||
    options.includes('-ne') ||
    !extensions.some((entry) => entry.name === 'pi-subagents')
  )
    return env;
  try {
    const agentDir = env.PI_CODING_AGENT_DIR || path.join(env.HOME || os.homedir(), '.pi/agent');
    if (!path.isAbsolute(agentDir)) throw new Error('Invalid state path.');
    const directory = path.join(agentDir, 'extensions/subagent');
    let config = {};
    if (subagentDirectory(directory)) {
      let fd;
      try {
        fd = fs.openSync(
          path.join(directory, 'config.json'),
          fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
        );
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      if (fd !== undefined) {
        try {
          const stat = fs.fstatSync(fd);
          if (!stat.isFile() || stat.nlink !== 1 || stat.size > 65536)
            throw new Error('Unsafe config.');
          const buffer = Buffer.alloc(65537);
          let bytes = 0;
          while (bytes < buffer.length) {
            const count = fs.readSync(fd, buffer, bytes, buffer.length - bytes, null);
            if (!count) break;
            bytes += count;
          }
          if (bytes > 65536) throw new Error('Config too large.');
          config = JSON.parse(
            new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytes)),
          );
        } finally {
          fs.closeSync(fd);
        }
      }
    }
    if (!config || typeof config !== 'object' || Array.isArray(config))
      throw new Error('Invalid config.');
    if (
      config.worktreeProvider !== undefined &&
      !['native', 'auto', 'worktrunk'].includes(config.worktreeProvider)
    )
      throw new Error('Invalid provider.');
    if (
      config.worktreeBaseDir !== undefined &&
      (typeof config.worktreeBaseDir !== 'string' ||
        !config.worktreeBaseDir.trim() ||
        config.worktreeBaseDir.includes('\0'))
    )
      throw new Error('Invalid root.');
    if (config.worktreeProvider === 'worktrunk' && config.worktreeBaseDir !== undefined)
      throw new Error('Conflicting provider.');
    if (
      config.worktreeBaseDir !== undefined ||
      ['auto', 'worktrunk'].includes(config.worktreeProvider) ||
      env.PI_SUBAGENTS_WORKTREE_DIR?.trim()
    )
      return env;
    const root = path.join(agentDir, 'worktrees');
    subagentDirectory(root, true);
    const stat = fs.lstatSync(root);
    if (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0)
      throw new Error('Nonprivate root.');
    env.PI_SUBAGENTS_WORKTREE_DIR = root;
    return env;
  } catch {
    throw new Error(
      'Sandbox pi-subagents worktree configuration is unsafe or invalid; no config was changed.',
    );
  }
}

export function startupProgress(
  message,
  env = process.env,
  write = (text) => console.error(text),
  now = Date.now(),
) {
  const started = Number(env.PIS_STARTUP_STARTED);
  if (!Number.isFinite(started) || started <= 0) return;
  write(`pis: [${Math.max(0, (now - started) / 1000).toFixed(1)}s] ${message}`);
}

/**
 * A slot's own worktree (PIS_SLOT_WORKTREE on branch PIS_SLOT_BRANCH of PIS_SLOT_REPO), added
 * here inside the container: the host never runs Git in the shared repository. Existing
 * worktrees are reused; a folder with other content is left alone.
 */
export function prepareSlotWorktree(env = process.env, git = runGit, log = (text) => console.error(text)) {
  const { PIS_SLOT_REPO: repo, PIS_SLOT_WORKTREE: dir, PIS_SLOT_BRANCH: branch } = env;
  if (!repo || !dir || !branch) return 'none';
  if (fs.existsSync(path.join(dir, '.git'))) {
    if (git(['-C', dir, 'rev-parse', '--git-dir']) === 0) return 'exists';
    log(`pis: ${dir} has a .git file but is not a working Git worktree; fix or remove it (the slot works there as is).`);
    return 'broken';
  }
  let entries = [];
  try {
    entries = fs.readdirSync(dir);
  } catch {}
  if (entries.length) {
    log(`pis: ${dir} is not empty and not a Git worktree; left alone (the slot works there as is).`);
    return 'skipped';
  }
  // Never a global `git worktree prune`: this container cannot see the user's other worktrees
  // (outside the project, or in other agents' homes) and would drop their registrations.
  // Remove only a stale registration of exactly this folder.
  forgetStaleRegistration(repo, dir);
  const branchExists = git(['-C', repo, 'show-ref', '--verify', '--quiet', `refs/heads/${branch}`]) === 0;
  const added =
    git(['-C', repo, 'worktree', 'add', ...(branchExists ? [dir, branch] : ['-b', branch, dir])]) === 0;
  if (!added) {
    log(`pis: could not add the worktree ${dir} (branch ${branch}); the slot starts in an empty folder.`);
    return 'failed';
  }
  // Keep .worktrees/ out of everyone's git status (the exclude file is shared by all worktrees).
  try {
    const common = path.join(repo, '.git', 'info');
    fs.mkdirSync(common, { recursive: true });
    const exclude = path.join(common, 'exclude');
    const text = fs.existsSync(exclude) ? fs.readFileSync(exclude, 'utf8') : '';
    if (!text.split('\n').includes('/.worktrees/'))
      fs.appendFileSync(exclude, `${text && !text.endsWith('\n') ? '\n' : ''}/.worktrees/\n`);
  } catch {}
  log(`pis: created worktree ${dir} on branch ${branch}${branchExists ? '' : ' (new, from the current HEAD)'}.`);
  return 'created';
}

function forgetStaleRegistration(repo, dir) {
  const admin = path.join(repo, '.git', 'worktrees');
  let names = [];
  try {
    names = fs.readdirSync(admin);
  } catch {
    return;
  }
  for (const name of names) {
    try {
      const gitdir = fs.readFileSync(path.join(admin, name, 'gitdir'), 'utf8').trim();
      if (gitdir === path.join(dir, '.git') && !fs.existsSync(gitdir))
        fs.rmSync(path.join(admin, name), { recursive: true, force: true });
    } catch {}
  }
}

// Codex models whose input price rises above a token limit compact before it (Pi's
// compaction.modelOverrides). Windows and price tiers come from Pi's bundled model list in the
// image. PIS_CODEX_COMPACT: "price" (default: PRICE_MARGIN below the model's price limit), a token
// count (compact before it), or "off". Models that cannot pass the price limit (a window no larger
// than it, e.g. 272k Astra) or that Pi already compacts in time get no entry. Entries pis wrote are remembered in
// pis-compaction.json; an entry the user changed is never touched.
export const CODEX_CATALOGS = [
  '/usr/local/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/providers/data/openai-codex.json',
  '/usr/local/lib/node_modules/@earendil-works/pi-ai/dist/providers/data/openai-codex.json',
];
export const PRICE_MARGIN = 22_000; // one large turn of tool output; 272k -> compact from 250k
export const PI_RESERVE = 16_384; // Pi's default compaction.reserveTokens

/** The input-token limit above which a model's price rises (lowest tier), if any. */
export function priceLimit(model) {
  const limits = (Array.isArray(model?.cost?.tiers) ? model.cost.tiers : [])
    .map((tier) => tier?.inputTokensAbove)
    .filter((value) => Number.isSafeInteger(value) && value > 0);
  return limits.length ? Math.min(...limits) : undefined;
}

/** { "openai-codex/ID": reserveTokens } for models that would otherwise pass the limit. */
export function codexCompactionTargets(catalog, setting = 'price', piReserve = PI_RESERVE) {
  const targets = {};
  if (setting === 'off') return targets;
  for (const group of Object.values(catalog || {}))
    for (const model of Object.values(group || {})) {
      const window = model?.contextWindow;
      if (typeof model?.id !== 'string' || !Number.isSafeInteger(window) || window <= 0) continue;
      const price = priceLimit(model);
      const limit = setting === 'price' ? (price === undefined ? undefined : price - PRICE_MARGIN) : Number(setting);
      if (!Number.isSafeInteger(limit) || limit <= 0) continue;
      // A window no larger than the price limit never reaches it (272k Astra): Pi's own limit.
      if (setting === 'price' && window <= price) continue;
      if (window - piReserve <= limit) continue; // Pi compacts before the limit anyway
      targets[`openai-codex/${model.id}`] = window - limit;
    }
  return targets;
}

function readJsonObject(file) {
  if (!fs.existsSync(file)) return {};
  const value = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object');
  return value;
}

function writeJsonFile(file, value) {
  const temp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

// Pi settings pis fills in when missing (never overriding a value already there): queued
// steering/follow-up messages (typed while Pi works, or pis network messages) go to the model
// together in one request instead of one turn each.
export const PI_SETTING_DEFAULTS = { steeringMode: 'all', followUpMode: 'all' };

export function initializePiSettings(env = process.env) {
  const dir = env.PI_CODING_AGENT_DIR || path.join(env.HOME, '.pi/agent');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'settings.json');
  let settings;
  try {
    settings = readJsonObject(file);
  } catch {
    console.error('pis: sandbox Pi settings.json is not valid JSON; pis defaults were not applied.');
    return;
  }
  const missing = Object.entries(PI_SETTING_DEFAULTS).filter(([key]) => settings[key] === undefined);
  if (missing.length) writeJsonFile(file, { ...settings, ...Object.fromEntries(missing) });
}

export function initializeCompactionSettings(env = process.env, { catalogs = CODEX_CATALOGS } = {}) {
  if (env.PIS_PROXY_PROVIDER !== 'openai-codex' || env.PIS_CODEX_COMPACT === undefined) return;
  const setting = env.PIS_CODEX_COMPACT;
  if (!['price', 'off'].includes(setting) && !/^[1-9][0-9]{3,8}$/.test(setting)) return;
  const source = catalogs.find((file) => fs.existsSync(file));
  if (!source) return;
  const dir = env.PI_CODING_AGENT_DIR || path.join(env.HOME, '.pi/agent');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const settingsFile = path.join(dir, 'settings.json');
  const recordFile = path.join(dir, 'pis-compaction.json');
  let settings, record, catalog;
  try {
    catalog = JSON.parse(fs.readFileSync(source, 'utf8'));
    settings = readJsonObject(settingsFile);
    record = readJsonObject(recordFile);
  } catch {
    console.error('pis: sandbox Pi settings.json is not valid JSON; the Codex compaction limit was not applied.');
    return;
  }
  const written = record.written && typeof record.written === 'object' ? record.written : {};
  const compaction =
    settings.compaction && typeof settings.compaction === 'object' && !Array.isArray(settings.compaction)
      ? settings.compaction
      : {};
  const piReserve = Number.isSafeInteger(compaction.reserveTokens) ? compaction.reserveTokens : PI_RESERVE;
  const targets = codexCompactionTargets(catalog, setting, piReserve);
  const overrides =
    compaction.modelOverrides && typeof compaction.modelOverrides === 'object' && !Array.isArray(compaction.modelOverrides)
      ? { ...compaction.modelOverrides }
      : {};
  const ours = (key) => {
    const entry = overrides[key];
    if (entry === undefined) return true;
    return (
      Object.hasOwn(written, key) &&
      entry && typeof entry === 'object' && Object.keys(entry).length === 1 && entry.reserveTokens === written[key]
    );
  };
  const next = {};
  let changed = false;
  for (const key of new Set([...Object.keys(written), ...Object.keys(targets)])) {
    if (!ours(key)) continue; // the user's own value wins
    if (Object.hasOwn(targets, key)) {
      if (overrides[key]?.reserveTokens !== targets[key]) changed = true;
      overrides[key] = { reserveTokens: targets[key] };
      next[key] = targets[key];
    } else if (overrides[key] !== undefined) {
      delete overrides[key];
      changed = true;
    }
  }
  if (changed) {
    const updated = { ...compaction, modelOverrides: overrides };
    if (!Object.keys(overrides).length) delete updated.modelOverrides;
    writeJsonFile(settingsFile, { ...settings, compaction: updated });
  }
  if (JSON.stringify(next) !== JSON.stringify(written)) writeJsonFile(recordFile, { written: next });
}

function runGit(args) {
  const result = spawnSync('git', args, { stdio: ['ignore', 'ignore', 'inherit'] });
  return result.status ?? 1;
}

async function main() {
  startupProgress('Container started. Preparing sandbox settings…');
  prepareSlotWorktree();
  const extensions = JSON.parse(fs.readFileSync('/opt/pis/extensions.json', 'utf8'));
  if (!process.env.CLAUDE_CONFIG_DIR) {
    initializeWebSettings(extensions);
    initializePiSettings();
    initializeCompactionSettings();
  }
  const command = imageCommand(process.argv.slice(2), extensions);
  if (!command.length) throw new Error('No sandbox command.');
  if (command[0] === '/usr/local/bin/pis-pi-real' && command[1] === 'list') {
    console.log(
      `Image extensions (managed with pis --edit):\n${extensions.map((entry) => entry.source).join('\n') || '(none)'}\n\nAdditional sandbox-state packages:`,
    );
  }
  const env = subagentWorktreeEnvironment(command, extensions);
  const bridge = '--import=/opt/pis/fetch-bridge.mjs';
  if (
    env.PIS_PROXY_PROVIDER === 'openai-codex' &&
    !(env.NODE_OPTIONS || '').split(/\s+/).includes(bridge)
  )
    env.NODE_OPTIONS = `${env.NODE_OPTIONS || ''} ${bridge}`.trim();
  startupProgress(
    command[0] === '/usr/local/bin/pis-pi-real'
      ? `Loading Pi, session and extensions (${command.filter((arg) => arg === '--extension').length} explicit extensions). Startup may take seconds or longer on a cold start; there is no reliable ETA.`
      : 'Starting sandbox command…',
  );
  const child = spawn(command[0], command.slice(1), { stdio: 'inherit', env });
  const handlers = ['SIGINT', 'SIGTERM', 'SIGHUP'].map((signal) => {
    const handler = () => child.kill(signal);
    process.on(signal, handler);
    return [signal, handler];
  });
  try {
    process.exitCode = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) =>
        resolve(code ?? 128 + (os.constants.signals[signal] || 1)),
      );
    });
  } finally {
    handlers.forEach(([signal, handler]) => process.off(signal, handler));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`pis: ${error.message}`);
    process.exitCode = 1;
  });
}
