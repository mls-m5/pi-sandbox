// Background agents: the main agent and its slots run in detached terminal sessions (dtach or
// tmux on the host) that the user attaches to later. A session runs the ordinary pis command,
// so approvals, restarts and cleanup work exactly as in a foreground terminal.
// Running state comes from the agents' own locks (project.lock, slots/NAME/agent.lock), which
// record the pis process; stopping sends it SIGTERM, which stops its container normally.
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { assert, processIdentity, run } from './util.js';
import { inspectLock } from './locks.js';
import { RESERVED_SLOTS, SLOT_PATTERN } from './config.js';

export const SESSION_BACKENDS = ['auto', 'dtach', 'tmux', 'matmux'];
const AGENT_TYPES = { pi: 'pi', codex: 'pi', claude: 'claude' };
const MAX_AGENTS = 16;
const PIS_BIN = fileURLToPath(new URL('../bin/pis.js', import.meta.url));

/**
 * Autostart list (configuration or --agents): slot names, or TYPE:COUNT (pi, codex = pi,
 * claude) which names slots TYPE-1..TYPE-COUNT. "none" alone means no slots.
 * Returns [{ name, agent? }] where agent is set only for TYPE:COUNT entries.
 */
export function parseAgents(items, label = 'autostart') {
  assert(Array.isArray(items), `${label} must be a list such as ["claude:1", "codex:2", "web"].`);
  if (items.length === 1 && items[0] === 'none') return [];
  const agents = [];
  for (const item of items) {
    assert(typeof item === 'string', `${label} entries must be strings.`);
    const count = /^([a-z]+):([0-9]{1,2})$/.exec(item);
    if (count) {
      const [, type, n] = count;
      assert(AGENT_TYPES[type], `${label}: unknown agent type ${type} (use pi, codex or claude).`);
      assert(Number(n) >= 1, `${label}: ${item} needs a count of at least 1.`);
      for (let i = 1; i <= Number(n); i++)
        agents.push({ name: `${type}-${i}`, agent: AGENT_TYPES[type] });
    } else {
      assert(
        SLOT_PATTERN.test(item) && !RESERVED_SLOTS.includes(item),
        `${label}: "${item.slice(0, 40)}" is neither a slot name nor TYPE:COUNT (e.g. claude:2).`,
      );
      agents.push({ name: item });
    }
  }
  const names = agents.map((agent) => agent.name);
  assert(new Set(names).size === names.length, `${label} names a slot twice.`);
  assert(agents.length <= MAX_AGENTS, `${label} allows at most ${MAX_AGENTS} slots.`);
  return agents;
}

export const parseAgentsOption = (value) => parseAgents(value.split(','), '--agents');

export function sessionName(config, agent = 'main') {
  return `pis-${config.id}-${agent}`;
}

/** A private folder: created 0700, and refused when it is a symlink or not ours. */
function ownPrivateDir(dir) {
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const stat = fs.lstatSync(dir);
  assert(
    stat.isDirectory() && !stat.isSymbolicLink() && stat.uid === process.getuid(),
    `${dir} must be your own folder, not a symlink.`,
  );
  fs.chmodSync(dir, 0o700);
  return dir;
}

function sessionDir() {
  // /tmp is shared: the fallback folder must be ours (someone else could have created it).
  const base = process.env.XDG_RUNTIME_DIR || ownPrivateDir(path.join(os.tmpdir(), `pis-${process.getuid()}`));
  return ownPrivateDir(path.join(base, 'pis-sessions'));
}

function findProgram(name, env = process.env) {
  for (const dir of (env.PATH || '').split(':').filter(Boolean)) {
    const file = path.join(dir, name);
    try {
      fs.accessSync(file, fs.constants.X_OK);
      return file;
    } catch {}
  }
  return undefined;
}

function exitCode(program, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { stdio: 'ignore', ...options });
    child.once('error', reject);
    child.once('exit', (code) => resolve(code ?? 1));
  });
}

function dtachBackend(program) {
  const socket = (name) => path.join(sessionDir(), `${name}.sock`);
  const alive = (name) =>
    new Promise((resolve) => {
      const file = socket(name);
      if (!fs.existsSync(file)) return resolve(false);
      const probe = net.createConnection(file);
      probe.once('connect', () => {
        probe.destroy();
        resolve(true);
      });
      probe.once('error', () => {
        fs.rmSync(file, { force: true }); // a stale socket of a dtach that is gone
        resolve(false);
      });
    });
  return {
    name: 'dtach',
    detachHint: 'Ctrl-\\ leaves it running',
    exists: alive,
    async start(name, command, { cwd, env }) {
      const code = await exitCode(program, ['-n', socket(name), '-r', 'winch', ...command], {
        cwd,
        env,
      });
      assert(code === 0, `dtach could not start ${name}.`);
    },
    // dtach does not replay terminal modes the agent set before this attach. Both agents' TUIs
    // use bracketed paste, so turn it on here: otherwise every pasted line arrives as Enter and
    // Pi submits each one separately. Turned off again when detached (the shell sets its own).
    async attach(name, { output = process.stdout } = {}) {
      const tty = Boolean(output.isTTY);
      if (tty) output.write(BRACKETED_PASTE_ON);
      try {
        return await run(program, ['-a', socket(name), '-r', 'winch']);
      } finally {
        if (tty) output.write(BRACKETED_PASTE_OFF);
      }
    },
  };
}

export const BRACKETED_PASTE_ON = '\x1b[?2004h';
export const BRACKETED_PASTE_OFF = '\x1b[?2004l';

function tmuxBackend(program) {
  const target = (name) => `=${name}`;
  return {
    name: 'tmux',
    detachHint: 'Ctrl-b d leaves it running',
    exists: async (name) => (await exitCode(program, ['has-session', '-t', target(name)])) === 0,
    async start(name, command, { cwd, env }) {
      const vars = ['PIS_SESSION', 'PIS_FOLLOW_PID', 'PIS_FOLLOW_START']
        .filter((key) => env[key])
        .flatMap((key) => ['-e', `${key}=${env[key]}`]);
      const code = await exitCode(
        program,
        ['new-session', '-d', '-s', name, '-c', cwd, ...vars, ...command],
        { cwd, env },
      );
      assert(code === 0, `tmux could not start ${name}.`);
    },
    attach: (name) =>
      run(program, [
        process.env.TMUX ? 'switch-client' : 'attach-session',
        '-t',
        target(name),
      ]),
  };
}

// matmux (matterm >= 6a3080d): --new --detached, --list --names, --attach NAME. Its daemon does
// not take the starting client's environment, so pis's variables go through /usr/bin/env.
function matmuxBackend(program) {
  const names = async () =>
    new Promise((resolve) => {
      const child = spawn(program, ['--list', '--names'], { stdio: ['ignore', 'pipe', 'ignore'] });
      let out = '';
      child.stdout.on('data', (chunk) => {
        out += chunk;
      });
      child.once('error', () => resolve([]));
      child.once('exit', (code) => resolve(code === 0 ? out.split('\n').filter(Boolean) : []));
    });
  return {
    name: 'matmux',
    detachHint: 'Ctrl+B d leaves it running',
    exists: async (name) => (await names()).includes(name),
    async start(name, command, { cwd, env }) {
      const vars = ['PIS_SESSION', 'PIS_FOLLOW_PID', 'PIS_FOLLOW_START', 'SSH_AUTH_SOCK', 'PATH']
        .filter((key) => env[key])
        .map((key) => `${key}=${env[key]}`);
      const code = await exitCode(
        program,
        ['--new', '--detached', '--name', name, '--cwd', cwd, '--', '/usr/bin/env', ...vars, ...command],
        { cwd, env },
      );
      assert(code === 0, `matmux could not start ${name}.`);
    },
    attach: (name) => run(program, ['--attach', name]),
  };
}

/** The session program: the configured one, or dtach, else tmux (matmux only when chosen). */
export function sessionBackend(setting = 'auto', env = process.env) {
  assert(SESSION_BACKENDS.includes(setting), 'sessions must be "auto", "dtach", "tmux" or "matmux".');
  for (const name of setting === 'auto' ? ['dtach', 'tmux'] : [setting]) {
    const program = findProgram(name, env);
    if (program)
      return name === 'dtach'
        ? dtachBackend(program)
        : name === 'tmux'
          ? tmuxBackend(program)
          : matmuxBackend(program);
  }
  throw new Error(
    setting === 'auto'
      ? 'Background agents need dtach or tmux on this computer: sudo apt install dtach'
      : setting === 'matmux'
        ? 'sessions is "matmux" but matmux is not on PATH (install it from matterm).'
        : `sessions is "${setting}" but ${setting} is not installed (sudo apt install ${setting}).`,
  );
}

const errorFile = (session) => path.join(sessionDir(), `${session}.error`);

/** Why a background agent ended with an error (shown by pis --ps and --attach). */
export function recordSessionError(session, message) {
  assert(/^pis-[a-z0-9-]+$/.test(session), 'Invalid session name.');
  fs.writeFileSync(errorFile(session), `${String(message).slice(0, 2000)}\n`, { mode: 0o600 });
}

export function sessionError(session) {
  try {
    return fs.readFileSync(errorFile(session), 'utf8').trim();
  } catch {
    return undefined;
  }
}

/** Lock file of an agent: the main agent's project lock or a slot's agent lock. */
function lockFile(store, config, agent) {
  return agent === 'main'
    ? path.join(store.projectDir(config.id), 'project.lock')
    : path.join(store.agentDir(config.id, agent), 'agent.lock');
}

/** pid of the pis process running this agent, or undefined. */
export function runningPid(store, config, agent) {
  const state = inspectLock(lockFile(store, config, agent));
  return state.status === 'locked' ? state.pid : undefined;
}

export function agentNames(config) {
  return ['main', ...Object.keys(config.slots || {})];
}

/** Command that runs one agent in a session (a normal pis launch of the project). */
export function agentCommand(config, agent, { agentType, agents } = {}) {
  return [
    process.execPath,
    PIS_BIN,
    '--project',
    config.id,
    ...(agent === 'main' ? [] : ['--slot', agent]),
    ...(agentType === 'claude' ? ['--claude'] : agentType === 'pi' ? ['--agent', 'pi'] : []),
    ...(agents ? ['--agents', agents] : []),
  ];
}

/** Start agents that are not running in background sessions. Returns the names started. */
export async function startAgents(
  store,
  config,
  list,
  { backend, follow, notify = console.error, onStarted = () => {} } = {},
) {
  const started = [];
  const failed = [];
  try {
    backend ||= sessionBackend(config.sessions);
  } catch (error) {
    notify(`pis: cannot start ${list.map(({ name }) => name).join(', ')} in the background: ${error.message}`);
    return started;
  }
  for (const { name, agentType, agents } of list) {
    // One agent that cannot start never stops the others (or the main agent).
    try {
      if (runningPid(store, config, name)) continue;
      const session = sessionName(config, name);
      if (await backend.exists(session)) continue; // already starting in a session
      fs.rmSync(errorFile(session), { force: true });
      const env = { ...process.env, PIS_SESSION: session };
      if (follow) {
        env.PIS_FOLLOW_PID = String(follow.pid);
        if (follow.startTime) env.PIS_FOLLOW_START = follow.startTime;
      }
      await backend.start(session, agentCommand(config, name, { agentType, agents }), {
        cwd: config.root,
        env,
      });
      started.push(name);
      onStarted(name);
    } catch (error) {
      failed.push(name);
      try {
        recordSessionError(sessionName(config, name), error.message);
      } catch {}
      notify(`pis: could not start ${name} in the background: ${error.message}`);
    }
  }
  if (started.length)
    notify(
      `pis: started in the background: ${started.join(', ')} (pis --attach NAME; pis --ps lists them).`,
    );
  return started;
}

/** SIGTERM to the agents' pis processes; waits until their locks are free. */
export async function stopAgents(store, config, names, { timeoutMs = 20_000 } = {}) {
  const pending = new Map();
  for (const name of names) {
    const pid = runningPid(store, config, name);
    if (!pid || pid === process.pid) continue;
    try {
      process.kill(pid, 'SIGTERM');
      pending.set(name, pid);
    } catch {}
  }
  const deadline = Date.now() + timeoutMs;
  while (pending.size && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    for (const name of [...pending.keys()])
      if (!runningPid(store, config, name)) pending.delete(name);
  }
  return { stopped: names.filter((name) => !pending.has(name)), stillRunning: [...pending.keys()] };
}

/**
 * In an autostarted slot: stop this pis (SIGTERM, which stops its container) when the main
 * agent's pis process is gone. Restarts after approvals keep that process, so they do not count.
 */
export function followMainAgent(
  env = process.env,
  { intervalMs = 5000, kill = process.kill, identity = processIdentity } = {},
) {
  const pid = Number(env.PIS_FOLLOW_PID);
  if (!Number.isInteger(pid) || pid <= 1) return undefined;
  const timer = setInterval(() => {
    let gone = false;
    try {
      kill(pid, 0);
      const start = env.PIS_FOLLOW_START;
      const now = start && identity(pid).startTime;
      if (now && now !== start) gone = true; // the pid now belongs to another process
    } catch (error) {
      // ESRCH: gone. EPERM: the pid belongs to another user now, so the main agent is gone.
      gone = error.code === 'ESRCH' || error.code === 'EPERM';
    }
    if (gone) {
      clearInterval(timer);
      console.error('pis: the main agent has ended; stopping this slot.');
      kill(process.pid, 'SIGTERM');
    }
  }, intervalMs);
  timer.unref();
  return timer;
}

/** Rows for pis --ps. */
export async function agentStatus(store, config, backend) {
  const rows = [];
  for (const name of agentNames(config)) {
    const pid = runningPid(store, config, name);
    const session = sessionName(config, name);
    const inSession = backend ? await backend.exists(session) : false;
    rows.push({
      error: pid || inSession ? undefined : sessionError(session),
      name,
      agent: name === 'main' ? config.agent : config.slots[name].agent || config.agent,
      state: pid ? (inSession ? 'background' : 'terminal') : inSession ? 'starting/ended' : 'stopped',
      pid,
    });
  }
  return rows;
}
