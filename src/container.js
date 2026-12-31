import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { assert, atomicWrite, directory, privateDir, run, withLock, within } from './util.js';
import { prepareProxy } from './proxy-runtime.js';
import {
  CODEX_RESUME_NOTICE,
  validateCodexWait,
  requireSavedPiSession,
  waitForCodexOnHost,
} from './codex-wait.js';
import { startCodexAutoServer, validateCodexAuto } from './codex-auto.js';
import {
  CLAUDE_PLACEHOLDER_TOKEN,
  CLAUDE_SANDBOX_BASE_URL,
  CLAUDE_SOCKET,
  claudeCommand,
  claudeHasSession,
  claudeNeedsLogin,
  prepareClaudeSettings,
  seedSlotOnboarding,
  hasLegacyClaudeCredential,
  purgeLegacyClaudeCredentials,
  prepareClaudeProxy,
  claudeHostMcpConfig,
  claudeSettings,
  readClaudeToken,
} from './claude-code.js';
import { schedulePrune } from './prune.js';
import { prepareGitPush, approveGitPush } from './git-push.js';
import { approvePublish, preparePublish } from './host-publish.js';
import { GIT_IDENTITY_FILE, prepareGitIdentity } from './git-identity.js';
import {
  addEnvironmentPackages,
  environmentDir,
  environmentProjects,
  resolveEnvironment,
} from './environments.js';
import {
  formatMessages,
  effectiveNetwork,
  formatWakeNotice,
  markDelivered,
  networkEvent,
  pendingMessages,
  slotIdentity,
  startNetworkServer,
  startWakeWatcher,
} from './network.js';
import { startAptRequestServer, applyAptProposal, approveAptProposal } from './apt-requests.js';
import {
  CLAUDE_RESUME_NOTICE,
  CLAUDE_WAIT_MAX_FRUITLESS,
  cachedClaudeLimit,
  startLimitWatcher,
  waitForClaudeReset,
} from './claude-wait.js';
import { imagePlan } from './image-plan.js';
import { EXTENSION_DEFAULTS, newDefaultExtensions, withDefaultExtensions } from './extensions.js';
import { REMOTE_HELP, remoteTargetsText, startRemoteServer } from './remote-run.js';
import {
  assertPortsFree,
  mergePorts,
  parsePorts,
  parsePortsOption,
  portsInstructions,
  publishArgs,
} from './ports.js';
export { BASE_IMAGE, PI_VERSION, containerfile, imagePlan } from './image-plan.js';

export const CONTAINER_HOME = '/pis/home';
const COMMANDS = new Set([
  'install',
  'remove',
  'uninstall',
  'update',
  'list',
  'config',
  'auth',
  'mcp',
]);
const SESSION_OPTIONS = new Set([
  '-c',
  '--continue',
  '-r',
  '--resume',
  '--session',
  '--session-id',
  '--fork',
  '--no-session',
]);

/** One line per configured publish target for the agent's tool description (names only matter). */
export function publishTargetsText(publish) {
  return Object.entries(publish)
    .map(([name, target]) => `${name}: ${target.from}/ -> ${target.to}${target.delete ? ' (mirror, deletes extra files)' : ''}${target.description ? ` - ${target.description}` : ''}`)
    .join('; ');
}

/**
 * pis --claude-api for one launch: Pi with the anthropic API-key proxy (host Console key). Never
 * the Claude subscription proxy, which serves Claude Code alone. Not saved.
 */
export function claudeApiConfig(config) {
  return {
    ...config,
    agent: 'pi',
    credentials: {
      ...config.credentials,
      proxy: { provider: 'anthropic', models: [], maxRequests: 1000, maxConcurrent: 4 },
    },
  };
}

/** Pi model used by pis --claude-api unless the arguments choose one. */
export const CLAUDE_API_MODEL = 'anthropic/claude-opus-5-5';

/** Trailing Pi arguments for pis --claude-api: Opus via the anthropic provider by default. */
export function claudeApiArgs(args = []) {
  const beforeSeparator = args.slice(0, args.indexOf('--') === -1 ? args.length : args.indexOf('--'));
  const choosesModel = beforeSeparator.some(
    (arg) => ['--model', '--models', '--provider'].includes(arg.split('=')[0]),
  );
  return COMMANDS.has(args[0]) || choosesModel ? args : ['--model', CLAUDE_API_MODEL, ...args];
}

export function piCommand(args = [], fresh = false) {
  const beforeSeparator = args.slice(
    0,
    args.indexOf('--') === -1 ? args.length : args.indexOf('--'),
  );
  const selectsSession = beforeSeparator.some((arg) => SESSION_OPTIONS.has(arg.split('=')[0]));
  const selectsTuiMode = beforeSeparator.some(
    (arg) => arg === '--tui-mode' || arg.startsWith('--tui-mode='),
  );
  // Management subcommands do not accept conversation/TUI defaults.
  const defaults = COMMANDS.has(args[0])
    ? []
    : [
        ...(!selectsTuiMode ? ['--tui-mode', 'regular'] : []),
        ...(!fresh && !selectsSession ? ['--continue'] : []),
      ];
  return ['pi', ...defaults, ...args];
}

// A message network is offered only to launches that actually run an agent task.
function runsAgentTask(options, isClaude) {
  if (options.mode !== 'pi' || options.stdio) return false;
  const management = isClaude ? ['auth', 'doctor', 'mcp', 'install', 'update'] : [...COMMANDS];
  return (
    !management.includes(options.args[0]) &&
    !options.args.some((arg) =>
      ['--help', '-h', '--version', '-v', '--list-models', '--export'].includes(arg),
    )
  );
}

export function interactiveOutput(command) {
  if (command[0] === 'claude')
    return (
      !command
        .slice(1)
        .some(
          (arg) =>
            ['-p', '--print', '--help', '-h', '--version', '-v'].includes(arg) ||
            arg.startsWith('--print='),
        ) && !['auth', 'doctor', 'mcp', 'install', 'update'].includes(command[1])
    );
  if (command[0] !== 'pi') return true;
  const args = command.slice(1);
  const end = args.indexOf('--');
  const options = end === -1 ? args : args.slice(0, end);
  return !options.some(
    (arg, index) =>
      ['-p', '--print', '--export', '--help', '-h', '--version', '-v', '--list-models'].includes(
        arg,
      ) ||
      /^--mode=(json|rpc)$/.test(arg) ||
      (arg === '--mode' && ['json', 'rpc'].includes(options[index + 1])),
  );
}

export function inspectPodman() {
  assert(process.platform === 'linux', 'pis supports Linux only.');
  assert(process.getuid?.() !== 0, 'Run pis as your normal user, not root or sudo.');
  const result = spawnSync('podman', ['info', '--format', 'json'], { encoding: 'utf8' });
  if (result.error) throw new Error(`Podman is unavailable: ${result.error.message}`);
  assert(result.status === 0, `Cannot query Podman: ${result.stderr.trim()}`);
  let info;
  try {
    info = JSON.parse(result.stdout);
  } catch {
    throw new Error('Podman returned invalid info JSON.');
  }
  assert(info.host?.security?.rootless === true, 'pis requires rootless Podman.');
  assert(
    info.host.serviceIsRemote !== true,
    'Remote Podman is unsupported; same-path mounts require local Podman.',
  );
  return info;
}

export function podmanEnvironment(config) {
  const env = { ...process.env };
  delete env.OPENAI_API_KEY;
  delete env.BERGET_API_KEY;
  delete env.MISTRAL_API_KEY;
  for (const key of Object.keys(env)) if (/^(ANTHROPIC_|CLAUDE_)/.test(key)) delete env[key];
  return env;
}

export async function ensureImage(store, config, { rebuild = false } = {}) {
  const plan = imagePlan(config);
  // Several projects may build one environment at the same time: each build gets its own
  // private context directory (identical content, same tag), removed afterwards.
  const dir = config.environment
    ? environmentDir(store, config.environment)
    : store.projectDir(config.id);
  privateDir(dir);
  const context = config.environment
    ? fs.mkdtempSync(path.join(dir, 'build-'))
    : path.join(dir, 'build');
  try {
    return await buildPlan(store, config, plan, dir, context, rebuild);
  } finally {
    if (config.environment) fs.rmSync(context, { recursive: true, force: true });
  }
}

async function buildPlan(store, config, plan, dir, context, rebuild) {
  privateDir(context);
  assert(
    fs.readdirSync(context).every((file) => Object.hasOwn(plan.files, file)),
    `Unexpected files in generated build context: ${context}. Move them elsewhere before building.`,
  );
  atomicWrite(path.join(dir, 'Containerfile'), plan.content);
  for (const [file, content] of Object.entries(plan.files)) {
    fs.mkdirSync(path.dirname(path.join(context, file)), { recursive: true, mode: 0o700 });
    atomicWrite(path.join(context, file), content);
  }
  const exists = spawnSync('podman', ['image', 'exists', plan.image], {
    env: podmanEnvironment(config),
  });
  if (exists.error) throw exists.error;
  assert([0, 1].includes(exists.status), 'Cannot check whether the sandbox image exists.');
  if (rebuild || exists.status !== 0) {
    console.error(`pis: building ${plan.image}`);
    const code = await run(
      'podman',
      [
        'build',
        '--layers',
        '--http-proxy=false',
        ...(rebuild ? ['--no-cache'] : []),
        '--tag',
        plan.image,
        '--file',
        path.join(context, 'Containerfile'),
        context,
      ],
      { env: podmanEnvironment(config), stdio: ['ignore', 2, 2] },
    );
    assert(code === 0, `Image build failed (exit ${code}).`);
    plan.built = true;
    schedulePrune(store);
  }
  return plan;
}

export function launchArgs(
  store,
  config,
  command,
  {
    cwd,
    image,
    proxy,
    aptRequests,
    codexAuto,
    messageNetwork,
    remoteRun,
    piKeepGoing = false,
    gitIdentity,
    startupStarted,
    network,
    slot,
    write,
    worktree,
    tools,
    ports = [],
    selinux = false,
    tty = Boolean(process.stdin.isTTY && process.stdout.isTTY && interactiveOutput(command)),
    stdinIsTTY = Boolean(process.stdin.isTTY),
    uid = process.getuid(),
    gid = process.getgid(),
    name = `pis-${config.id}-${slot ? `${slot}-` : ''}${randomBytes(5).toString('hex')}`,
  } = {},
) {
  assert(
    config.credentials.env.length === 0,
    'Direct credential forwarding is no longer supported; configure credentials.proxy.',
  );
  assert(network === undefined || network === 'none', 'Unsupported internal network override.');
  assert(!(network === 'none' && ports.length), 'Forwarded ports need the container network.');
  const workdir = within(config.root, cwd) ? cwd : config.root;
  const isClaude = config.agent === 'claude';
  const claudeProxy = proxy?.provider === 'claude';
  assert(
    !isClaude ||
      ((!proxy || claudeProxy) && (!aptRequests?.gitOnly || aptRequests.follower) && !codexAuto),
    'Claude Code does not use Pi proxy/quota sockets or the web Git-only socket.',
  );
  // The Claude subscription proxy is only ever offered to official Claude Code.
  assert(
    isClaude || !claudeProxy,
    'The Claude subscription proxy is only available to Claude Code.',
  );
  const home = slot
    ? path.join(store.projectDir(config.id), 'slots', slot)
    : store.projectDir(config.id);
  const state = path.join(home, isClaude ? 'claude-state' : 'state');
  const sharedLabel = selinux ? ',z' : '';
  const privateLabel = selinux ? ',Z' : '';
  // Print/JSON Pi modes read piped stdin to EOF. When the host input is a
  // terminal, do not turn it into an open pipe that makes a one-shot task wait.
  const rpc = command.some(
    (arg, index) => arg === '--mode=rpc' || (arg === '--mode' && command[index + 1] === 'rpc'),
  );
  const openStdin = !stdinIsTTY || interactiveOutput(command) || rpc;
  const args = [
    'run',
    '--rm',
    '--init',
    '--name',
    name,
    ...(network ? ['--network=none'] : []),
    ...publishArgs(ports),
    ...(openStdin ? ['--interactive'] : []),
    ...(tty ? ['--tty'] : []),
    '--userns=keep-id',
    '--user',
    `${uid}:${gid}`,
    '--cap-drop=all',
    '--security-opt=no-new-privileges',
    '--http-proxy=false',
    '--workdir',
    workdir,
    '--env',
    `HOME=${CONTAINER_HOME}`,
    '--env',
    `PI_CODING_AGENT_DIR=${CONTAINER_HOME}/.pi/agent`,
    '--env',
    `PI_CODING_AGENT_SESSION_DIR=${CONTAINER_HOME}/.pi/agent/sessions`,
    '--env',
    'PI_SKIP_VERSION_CHECK=1',
    ...(worktree
      ? [
          '--env',
          `PIS_SLOT_REPO=${config.root}`,
          '--env',
          `PIS_SLOT_WORKTREE=${worktree.dir}`,
          '--env',
          `PIS_SLOT_BRANCH=${worktree.branch}`,
        ]
      : []),
    ...projectMounts(
      config.root,
      write && worktree && !write.includes(worktree.relative) ? [...write, worktree.relative] : write,
      sharedLabel,
    ),
    '--volume',
    `${state}:${CONTAINER_HOME}:rw${privateLabel}`,
  ];
  if (tools)
    args.push('--volume', `${tools.dir}:${TOOLS_DIR}:${tools.writable ? 'rw' : 'ro'}${sharedLabel}`);
  for (const mount of config.mounts)
    args.push(
      '--volume',
      `${mount.source}:${mount.source}:${mount.access === 'read-write' ? 'rw' : 'ro'}${sharedLabel}`,
    );
  if (gitIdentity)
    args.push(
      '--env',
      `GIT_CONFIG_SYSTEM=${GIT_IDENTITY_FILE}`,
      '--volume',
      `${gitIdentity}:${GIT_IDENTITY_FILE}:ro${privateLabel}`,
    );
  if (isClaude)
    args.push('--env', `CLAUDE_CONFIG_DIR=${CONTAINER_HOME}/.claude`, '--env', 'DISABLE_UPDATES=1');
  if (claudeProxy)
    // Fixed non-secret values; the real subscription token stays in the host proxy.
    args.push(
      '--env',
      `ANTHROPIC_UNIX_SOCKET=${CLAUDE_SOCKET}`,
      '--env',
      `ANTHROPIC_BASE_URL=${CLAUDE_SANDBOX_BASE_URL}`,
      '--env',
      `CLAUDE_CODE_OAUTH_TOKEN=${CLAUDE_PLACEHOLDER_TOKEN}`,
      '--env',
      'CLAUDE_CODE_OAUTH_401_WAIT_MS=0',
      '--volume',
      `${proxy.directory}:/pis/proxy:ro${sharedLabel}`,
    );
  if (startupStarted) args.push('--env', `PIS_STARTUP_STARTED=${startupStarted}`);
  if (aptRequests)
    args.push(
      '--env',
      'PIS_APT_SOCKET=/pis/apt/request.sock',
      '--volume',
      `${aptRequests.directory}:/pis/apt:ro${sharedLabel}`,
    );
  if (aptRequests?.gitOnly) args.push('--env', 'PIS_HOST_GIT_ONLY=1');
  else if (aptRequests && config.publish && Object.keys(config.publish).length)
    args.push('--env', `PIS_PUBLISH_TARGETS=${publishTargetsText(config.publish)}`);
  const networkPush =
    config.network &&
    config.networkPush !== false &&
    !isClaude &&
    command[0] === 'pi' &&
    interactiveOutput(command) &&
    !rpc;
  if (messageNetwork)
    args.push(
      '--env',
      'PIS_NET_SOCKET=/pis/net/net.sock',
      '--volume',
      `${messageNetwork.directory}:/pis/net:ro${sharedLabel}`,
      ...(networkPush ? ['--env', 'PIS_NET_PUSH=1'] : []),
    );
  if (remoteRun)
    args.push(
      '--env',
      'PIS_REMOTE_SOCKET=/pis/remote/remote.sock',
      '--env',
      `PIS_REMOTE_TARGETS=${remoteTargetsText(config.remote)}`,
      '--env',
      `PIS_REMOTE_WORKSPACE=${remoteRun.workspace}`,
      '--volume',
      `${remoteRun.directory}:/pis/remote:ro${sharedLabel}`,
    );
  if (piKeepGoing) args.push('--env', 'PIS_KEEP_GOING=1');
  if (codexAuto)
    args.push(
      '--env',
      'PIS_CODEX_AUTO_SOCKET=/pis/codex-auto/wait.sock',
      '--volume',
      `${codexAuto.directory}:/pis/codex-auto:ro${sharedLabel}`,
    );
  if (!isClaude && config.credentials.proxy) {
    assert(proxy, 'Proxy-enabled launches require an active host proxy.');
    const isCodex = config.credentials.proxy.provider === 'openai-codex';
    args.push(
      '--env',
      `PIS_PROXY_TOKEN=${proxy.token}`,
      '--env',
      `PIS_PROXY_BASE_URL=${proxy.baseUrl}`,
      '--env',
      `PIS_PROXY_PROVIDER=${proxy.provider}`,
      ...(isCodex
        ? ['--env', `PIS_CODEX_COMPACT=${config.codexCompactTokens === false ? 'off' : (config.codexCompactTokens ?? 'price')}`]
        : []),
      '--env',
      `OPENAI_API_KEY=${isCodex ? '' : proxy.token}`,
      '--env',
      `OPENAI_BASE_URL=${isCodex ? '' : proxy.baseUrl}`,
      '--env',
      `BERGET_API_KEY=${proxy.provider === 'berget' ? proxy.token : ''}`,
      '--env',
      `BERGET_BASE_URL=${proxy.provider === 'berget' ? proxy.baseUrl : ''}`,
      '--env',
      `MISTRAL_API_KEY=${proxy.provider === 'mistral' ? proxy.token : ''}`,
      '--env',
      `ANTHROPIC_API_KEY=${proxy.provider === 'anthropic' ? proxy.token : ''}`,
      '--volume',
      `${proxy.directory}:/pis/proxy:ro${sharedLabel}`,
      '--volume',
      `${proxy.directory}/models.json:${CONTAINER_HOME}/.pi/agent/models.json:ro${sharedLabel}`,
      '--volume',
      `${proxy.directory}/auth.json:${CONTAINER_HOME}/.pi/agent/auth.json:ro${sharedLabel}`,
    );
  }
  // Pi extensions' own usage reports (e.g. install telemetry) stay off in the sandbox.
  args.push('--env', 'PI_TELEMETRY=0');
  for (const variable of ['TERM', 'COLORTERM'])
    if (process.env[variable]) args.push('--env', variable);
  args.push(
    '--entrypoint',
    '/usr/local/bin/node',
    image,
    ...(proxy && !claudeProxy ? ['/pis/proxy/entry.mjs', '/usr/local/bin/node'] : []),
    '/opt/pis/image-entry.mjs',
    ...command,
  );
  return { args, name, workdir };
}

export function restartOptions(options, installedPackages = [], actionNotice) {
  // Do not replay an initial prompt, --fresh or management/session-creation flags.
  // Only the host-approved names are included, never the sandbox's explanation.
  const notice =
    actionNotice ||
    (installedPackages.length
      ? `[pis] The user approved the apt packages ${installedPackages.join(', ')}. The sandbox image has now been built successfully with these packages and the agent has restarted. Continue the previous task using the newly available tools; you do not need to request these packages again.`
      : undefined);
  return {
    ...options,
    mode: 'pi',
    fresh: false,
    rebuild: false,
    buildOnly: false,
    waitCodex: false,
    waitClaudeStartup: false,
    installedPackages: [...installedPackages],
    args: ['--continue', ...(notice ? [notice] : [])],
  };
}

export async function launch(store, config, options) {
  while (true) {
    const result = await launchOnce(store, config, options);
    if (result?.type !== RESTART) return result;
    // launchOnce has released the project lock and closed all old sockets.
    options = { ...restartOptions(options, result.packages, result.notice), ...result.options };
  }
}

const RESTART = Symbol('restart-after-approved-packages');

/**
 * The project folder mount. With a slot's write list the folder is read-only except .git (so
 * the slot can commit and add worktrees) and the listed folders.
 */
export function projectMounts(root, write, label = '') {
  if (!write) return ['--volume', `${root}:${root}:rw${label}`];
  const mounts = ['--volume', `${root}:${root}:ro${label}`];
  const git = path.join(root, '.git');
  if (fs.existsSync(git) && fs.lstatSync(git).isDirectory())
    mounts.push('--volume', `${git}:${git}:rw${label}`);
  // Other agents can write the project folder: a write folder (or a component of it) swapped
  // for a symlink would mount whatever it points to. Checked here, right before podman run.
  for (const folder of write) {
    const target = projectFolder(root, folder, { create: true });
    mounts.push('--volume', `${target}:${target}:rw${label}`);
  }
  return mounts;
}

/**
 * ROOT/RELATIVE as a real folder inside the project: every component must be a directory and
 * none a symlink (no component may lead outside). create: make missing components (one at a
 * time, never through a link). Returns the absolute path.
 */
export function projectFolder(root, relative, { create = false } = {}) {
  const base = fs.realpathSync(root);
  const parts = path.posix.normalize(relative).split('/').filter((part) => part && part !== '.');
  assert(parts.length && !parts.includes('..'), `Invalid project folder ${relative}.`);
  let dir = base;
  for (const part of parts) {
    dir = path.join(dir, part);
    if (create)
      try {
        fs.mkdirSync(dir, { mode: 0o755 });
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
    let stat;
    try {
      stat = fs.lstatSync(dir);
    } catch {
      throw new Error(`Project folder ${relative} does not exist.`);
    }
    assert(
      stat.isDirectory() && !stat.isSymbolicLink(),
      `Project folder ${relative} must be a real folder; ${path.relative(base, dir)} is a symlink or file. Nothing was mounted.`,
    );
  }
  return dir;
}

export const TOOLS_DIR = '/pis/tools';

const hasRemote = (config) => Boolean(config.remote && Object.keys(config.remote).length);

/**
 * A slot's own Git worktree (slots.NAME.worktree, default on): .worktrees/NAME on branch
 * slot/NAME, for projects whose root is an ordinary Git repository. undefined otherwise.
 */
export function slotWorktree(config, slot) {
  if (!slot || config.slots?.[slot]?.worktree === false) return undefined;
  try {
    const git = fs.lstatSync(path.join(config.root, '.git'));
    if (!git.isDirectory()) return undefined;
  } catch {
    return undefined;
  }
  return {
    dir: path.join(config.root, '.worktrees', slot),
    relative: `.worktrees/${slot}`,
    branch: `slot/${slot}`,
  };
}

/**
 * Host side: only create the empty folders (never run Git here; the repository's hooks and
 * configuration are untrusted). The container's entry adds the worktree with Git.
 */
function prepareSlotWorktree(root, worktree) {
  projectFolder(root, worktree.relative, { create: true });
}

/**
 * The shared toolchain folder: per environment (owners write) or per project (main agent
 * writes); slots and followers read. Undefined when disabled.
 */
export function sharedTools(store, config, { environment, role, slot } = {}) {
  if (config.sharedTools === false) return undefined;
  const dir = environment
    ? path.join(environmentDir(store, environment.name), 'tools')
    : path.join(store.projectDir(config.id), 'tools');
  return { dir, writable: !slot && (!environment || role === 'owner') };
}

/** System-prompt note about /pis/tools for the agent's access level. */
export function toolsInstructions(tools, { environment, main } = {}) {
  if (!tools) return undefined;
  const scope = environment
    ? `all projects in shared environment ${environment.name}`
    : `this project's main agent and its agent slots`;
  if (!tools.writable)
    return `[pis] ${TOOLS_DIR} holds shared toolchains (for example emsdk) installed by ${environment ? 'an owner of the environment' : `the main agent (${main})`}; it is read-only for you and active in every bash through each tool's env.sh. Do not download such toolchains yourself: ask ${environment ? 'an owner' : 'the main agent'} by message to install what you need. Emscripten: if a build fails because a cache file is missing or the cache is read-only, message ${environment ? 'an owner' : 'the main agent'} with the missing library/port name and the emcc flags so it builds it into the shared cache; do not copy the cache unless you are blocked.`;
  return `[pis] ${TOOLS_DIR} is a shared toolchain folder for ${scope}; you may write it, the others only read it. Install large toolchains there (one folder per tool, e.g. ${TOOLS_DIR}/emsdk) instead of in your home or the project, and add ${TOOLS_DIR}/NAME/env.sh that exports what the tool needs and APPENDS to PATH (every bash sources it). For emsdk: install and activate it in ${TOOLS_DIR}/emsdk; read-only agents cannot add anything to its cache, so fill it: embuilder build ALL, plus the ports the project uses (e.g. embuilder build sdl2), or run the project's real web build once with the same flags. Write env.sh with export EMSDK=${TOOLS_DIR}/emsdk EM_CONFIG=${TOOLS_DIR}/emsdk/.emscripten, PATH="$PATH:${TOOLS_DIR}/emsdk:${TOOLS_DIR}/emsdk/upstream/emscripten" and [ -w ${TOOLS_DIR}/emsdk ] || export EM_FROZEN_CACHE=1 (read-only agents then get a clear "cache file is missing" error instead of a read-only failure). When another agent reports a missing library, build it into the cache. Others may be using a tool while you change it: add new versions beside old ones rather than deleting in place.`;
}

/** Text appended to the system prompt of a slot agent, or of a main agent that has slots. */
export function slotInstructions(config, slot) {
  const main = config.name || config.id;
  const slots = config.slots || {};
  if (slot) {
    const { role, write } = slots[slot] || {};
    return [
      `[pis] You are agent slot "${slot}" of project ${main}. Other agents (the main agent and possibly other slots) work in this same folder at the same time.`,
      role ? `Your role: ${role}` : '',
      `The main agent ("${main}") leads the work: take your tasks from its messages and do what it asks, within your role and these rules. If the user talks to you directly, the user's instructions come first. When you have no task, wait for a message instead of starting work of your own.`,
      write
        ? `You may write only in: ${write.join(', ')} (and .git). The rest of the project is read-only for you.`
        : "Change only files that belong to your task; do not touch or revert other agents' changes.",
      slotWorktree(config, slot)
        ? `You work in your own Git worktree ${slotWorktree(config, slot).dir} on branch ${slotWorktree(config, slot).branch} (pis sets it up at start and starts you there; if the start messages said it could not, tell the main agent). Edit and commit only there. Never commit to, merge into or switch branches of the main working tree: only the main agent merges your branch.`
        : 'For commits, use your own git worktree and branch inside a folder you may write. Never commit to, merge into or switch branches of the main working tree: only the main agent merges your work.',
      `You can message only the main agent ("${main}") with send_message. Send it a short note when your work is ready to merge or when you need something (for example an apt package); do not chat.`,
      'You cannot push or request host actions (packages, pushes, publishing): the main agent merges your branch and pushes.',
    ]
      .filter(Boolean)
      .join('\n');
  }
  const names = Object.keys(slots);
  if (!names.length) return undefined;
  return [
    `[pis] This project has agent slots working in the same folder: ${names
      .map((name) => `${main}/${name}${slots[name].role ? ` (${slots[name].role.slice(0, 200)})` : ''}`)
      .join('; ')}.`,
    `They commit on their own worktrees/branches (by default .worktrees/NAME on branch slot/NAME, e.g. slot/${names[0]}); you are the only agent that merges their work into the main working tree. They can message only you; reach them with send_message by name.`,
    'You lead them: they wait for tasks from your messages and follow them. Give each a concrete, self-contained task (what to do, which files or branch, when to report back).',
  ].join('\n');
}

/** A slot never builds while another agent may hold the project lock, unless it can take it. */
async function slotImage(store, config, options) {
  const plan = imagePlan(config);
  const exists = spawnSync('podman', ['image', 'exists', plan.image], {
    env: podmanEnvironment(config),
  });
  if (exists.error) throw exists.error;
  if (exists.status === 0) return plan;
  try {
    return await store.projectLock(config.id, () => ensureImage(store, config, options));
  } catch (error) {
    if (error.code !== 'PIS_LOCKED') throw error;
    throw new Error(
      `The image for this slot (${plan.image}) is not built yet and the main agent holds the project lock. Stop the main agent or run pis --build${config.agent === 'claude' ? ' --claude' : ''} when it is not running, then start the slot again.`,
    );
  }
}

async function launchOnce(store, config, options) {
  let built = false,
    maintenanceReady = false;
  const slot = options.slot;
  options.startupProgress?.('project_lock');
  // A slot has its own lock and home; the main agent keeps the project lock.
  const lockAgent = slot
    ? (action) => {
        privateDir(path.join(store.projectDir(config.id), 'slots'));
        const dir = store.agentDir(config.id, slot);
        privateDir(dir);
        return withLock(path.join(dir, 'agent.lock'), action);
      }
    : (action) => store.projectLock(config.id, action);
  return lockAgent(
      async () => {
        // Re-read and validate after acquiring exclusivity (configuration may have changed).
        config = store.load(config.id);
        // A per-launch --claude/--agent override must never be saved or break stale-config checks.
        const storedConfig = config;
        if (options.agent) config = { ...config, agent: options.agent };
        if (options.claudeApi) config = claudeApiConfig(config);
        const slotConfig = slot ? config.slots?.[slot] : undefined;
        if (slot) {
          assert(slotConfig, `Unknown agent slot ${slot}; start it with pis --slot ${slot} to create it.`);
          if (!options.agent && slotConfig.agent) config = { ...config, agent: slotConfig.agent };
          if (options.waitFromConfig) options.autoWaitCodex = false; // Codex slots: no auto-wait yet
          assert(
            !options.waitCodex && !options.autoWaitCodex && !options.buildOnly,
            'Agent slots do not support --wait-codex, --auto-wait-codex or build commands.',
          );
          for (const folder of slotConfig.write || [])
            projectFolder(config.root, folder, { create: true });
          const worktree = slotWorktree(config, slot);
          if (worktree) {
            prepareSlotWorktree(config.root, worktree);
            // The slot starts in its worktree unless the user is already somewhere inside it.
            if (!within(worktree.dir, options.cwd) && options.cwd !== worktree.dir)
              options = { ...options, cwd: worktree.dir };
          }
        }
        const isClaude = config.agent === 'claude';
        if (options.addDefaultExtensions)
          assert(
            !isClaude &&
              !options.agent &&
              options.buildOnly &&
              options.rebuild &&
              options.mode === 'pi',
            'Default-extension rebuild requires the configured Pi agent and build-only mode.',
          );
        if (options.autoWaitCodex)
          try {
            validateCodexAuto(config, options, piCommand(options.args, options.fresh));
          } catch (error) {
            if (!options.waitFromConfig) throw error;
            options.autoWaitCodex = false; // "wait" in the project: this launch cannot wait
          }
        if (options.waitCodex) {
          validateCodexWait(config, options);
          requireSavedPiSession(store, config.id);
          const status = await waitForCodexOnHost(store, options.codexWait);
          if (status !== 0) return status;
          const current = store.load(config.id);
          assert(
            isDeepStrictEqual(
              config,
              options.agent ? { ...current, agent: options.agent } : current,
            ),
            'Project configuration changed while waiting; no agent was started. Run pis --wait-codex again.',
          );
          requireSavedPiSession(store, config.id);
          options = restartOptions(options, [], CODEX_RESUME_NOTICE);
        }
        if (options.waitClaude && options.waitClaudeStartup !== false && isClaude && !options.buildOnly) {
          const limit = cachedClaudeLimit(store);
          if (limit !== null && limit > Date.now()) {
            const waited = await waitForClaudeReset(limit, options.claudeWait);
            if (!waited.ok) return waited.exitCode;
            const current = store.load(config.id);
            assert(
              isDeepStrictEqual(config, options.agent ? { ...current, agent: options.agent } : current),
              'Project configuration changed while waiting; no agent was started.',
            );
            options = restartOptions(options, [], CLAUDE_RESUME_NOTICE);
          }
        }
        // A shared environment supplies image/extensions; storedConfig stays the project file.
        const resolved = resolveEnvironment(store, config);
        const { environment } = resolved;
        config = resolved.config;
        const follower = resolved.role === 'follower';
        const claudeToken = isClaude && !options.buildOnly ? readClaudeToken(store) : undefined;
        assert(
          !isClaude ||
            options.buildOnly ||
            options.mode !== 'pi' ||
            !claudeNeedsLogin(options.args) ||
            claudeToken,
          'No Claude login saved. Run pis --login claude on the host.',
        );
        directory(config.root);
        const startupStarted = Date.now();
        const showProgress = !options.stdio && process.stderr.isTTY;
        const progress = (message) => {
          if (showProgress)
            console.error(
              `pis: [${((Date.now() - startupStarted) / 1000).toFixed(1)}s] ${message}`,
            );
        };
        progress('Checking Podman and sandbox image…');
        options.startupProgress?.('checking_engine');
        const info = inspectPodman();
        // New pis default extensions reach older projects once (the main agent saves them).
        if (!slot && !environment && !options.addDefaultExtensions) {
          const stored = store.load(config.id, false);
          const added = newDefaultExtensions(stored.extensions, stored.extensionDefaults);
          if (stored.extensionDefaults !== false && (stored.extensionDefaults ?? 1) < EXTENSION_DEFAULTS) {
            const updated = {
              ...stored,
              extensions: [...stored.extensions, ...added],
              extensionDefaults: EXTENSION_DEFAULTS,
            };
            await store.save(updated, stored);
            config = { ...config, extensions: updated.extensions, extensionDefaults: EXTENSION_DEFAULTS };
            if (added.length)
              console.error(
                `pis: added the new default Pi extension${added.length > 1 ? 's' : ''} ${added.join(', ')} to this project. Remove it from "extensions" in pis --edit to turn it off; it is not added again ("extensionDefaults": false stops future additions).`,
              );
          }
        }
        if (options.addDefaultExtensions) {
          assert(
            !environment,
            `This project uses environment ${config.environment}; edit its extensions with pis --env-edit ${config.environment}.`,
          );
          const extensions = withDefaultExtensions(config.extensions);
          if (!isDeepStrictEqual(extensions, config.extensions) || config.extensionDefaults !== EXTENSION_DEFAULTS) {
            const updated = { ...config, extensions, extensionDefaults: EXTENSION_DEFAULTS };
            await store.save(updated, config);
            config = updated;
            console.error(
              'pis: missing default Pi extensions saved; rebuilding the declared image without cache.',
            );
          }
        }
        const { selectUpdateImage, scheduleUpdates } = await import('./updates.js');
        // Managed updates are per project and not environment-aware yet. A slot uses the
        // release the main agent activated; only the main agent activates (when no slot runs).
        const managed =
          options.rebuild || environment
            ? undefined
            : await selectUpdateImage(store, config, { activate: !slot });
        options.startupProgress?.('preparing_image');
        const plan =
          managed ||
          (slot && !environment
            ? await slotImage(store, config, options)
            : await ensureImage(store, config, options));
        built = Boolean(plan.built);
        progress('Image ready.');
        options.startupProgress?.('image_ready');
        // The main agent starts its autostart slots once its image exists (also after restarts;
        // slots that already run are skipped).
        if (!slot && options.onImageReady && !options.buildOnly) await options.onImageReady(config);
        maintenanceReady = !slot;
        if (!config.environment && !slot) scheduleUpdates(store, config);
        if (options.installedPackages?.length) {
          assert(
            options.installedPackages.every((pkg) => config.image.packages.includes(pkg)),
            'Approved package configuration changed before restart; no installation notice was sent.',
          );
          progress('Packages ready. Resuming Pi and notifying the agent to continue the task…');
        }
        if (options.buildOnly) return 0;
        // Messages that arrived while no agent ran are delivered once, as one clearly marked
        // prompt, only when the user supplied no prompt of their own. Otherwise they stay queued.
        // Projects without a network get a private one (main + slots); a slot has its own address.
        config = { ...config, network: effectiveNetwork(config) };
        const netConfig = slot ? slotIdentity(config, slot) : config;
        const networkOn = Boolean(config.network) && runsAgentTask(options, isClaude);
        const pending =
          networkOn && options.args.length === 0 ? pendingMessages(store, netConfig) : [];
        const agentArgs = pending.length
          ? [
              formatMessages(
                netConfig,
                pending.map((entry) => entry.message),
                { startup: true },
              ),
            ]
          : options.args;
        const command =
          options.mode === 'bash'
            ? ['bash', '-i']
            : options.mode === 'exec'
              ? options.args
              : isClaude
                ? claudeCommand(agentArgs, {
                    fresh: options.fresh,
                    model: config.claudeModel,
                    hasSession: claudeHasSession(
                      store,
                      config.id,
                      within(config.root, options.cwd) ? options.cwd : config.root,
                      slot,
                    ),
                  })
                : piCommand(agentArgs, options.fresh);
        if (isClaude) {
          prepareClaudeSettings(store, config.id, {
            disableAttribution: config.claudeDisableAttribution !== false,
            slot,
          });
          if (
            slot &&
            seedSlotOnboarding(store, config.id, slot, config.root, [
              slotWorktree(config, slot)?.dir,
            ])
          )
            progress('Claude first-run choices (onboarding, theme, folder trust) taken from the main agent.');
          if (!slot && hasLegacyClaudeCredential(store, config.id)) {
            if (claudeToken) {
              // A stale login inside the sandbox can override the proxy placeholder and fail with
              // 401. The host token (via the proxy) is the only supported credential.
              purgeLegacyClaudeCredentials(store, config.id);
              console.error(
                'pis: removed an old per-project Claude login from the sandbox state; the host token via the proxy is used. Sessions are kept. The old token is not revoked at Anthropic.',
              );
            } else
              console.error(
                'pis: warning: an old per-project Claude login with REAL tokens is still in this sandbox state and no host login is saved. Run pis --login claude, then it is removed at the next start.',
              );
          }
        } else privateDir(path.join(store.agentDir(config.id, slot), 'state'));
        const tools = sharedTools(store, config, { environment, role: resolved.role, slot });
        if (tools) privateDir(tools.dir);
        // The main agent's ports are not given to slots (both may run at once).
        const ports = mergePorts(
          parsePorts((slot ? slotConfig.ports : config.ports) || []),
          options.ports ? parsePortsOption(options.ports) : [],
        );
        if (ports.length) {
          await assertPortsFree(ports);
          console.error(
            `pis: ports: ${ports
              .map(({ host, container, lan }) => `${lan ? `${host} (all interfaces)` : `http://localhost:${host}`} -> container ${container}`)
              .join(', ')}`,
          );
        }
        // Slot role and merge rules (or, for a main agent with slots, who its slots are), and
        // the shared toolchain folder.
        const instructions = runsAgentTask(options, isClaude)
          ? [
              slotInstructions(config, slot),
              toolsInstructions(tools, { environment, main: config.name || config.id }),
              portsInstructions(ports),
              hasRemote(config) ? REMOTE_HELP(remoteTargetsText(config.remote)) : undefined,
            ]
              .filter(Boolean)
              .join('\n\n') || undefined
          : undefined;
        if (instructions) command.splice(1, 0, '--append-system-prompt', instructions);
        // Claude can only propose host actions through the image-owned MCP server; the
        // user still approves on the host after the container has stopped.
        // Slots propose nothing to the host (no packages, pushes or publishing): the main agent
        // merges their work and pushes.
        const claudeHostRequests =
          isClaude &&
          !slot &&
          options.mode === 'pi' &&
          interactiveOutput(command) &&
          !options.stdio &&
          process.stdin.isTTY &&
          process.stdout.isTTY &&
          process.stderr.isTTY;
        const keepGoing =
          isClaude &&
          (options.keepGoing || config.keepGoing === true) &&
          options.mode === 'pi' &&
          interactiveOutput(command);
        // Pi/Codex: the same rules through the image-owned pi-keep-going extension.
        const piKeepGoing =
          !isClaude &&
          (options.keepGoing || config.keepGoing === true) &&
          options.mode === 'pi' &&
          interactiveOutput(command);
        if (isClaude && (claudeHostRequests || networkOn || keepGoing))
          command.splice(
            1,
            0,
            '--mcp-config',
            claudeHostMcpConfig({ apt: Boolean(claudeHostRequests), net: networkOn }),
            // Always followed by a flag: --mcp-config takes several values and would otherwise
            // swallow a positional prompt that comes next.
            '--settings',
            claudeSettings({ network: networkOn && config.networkPush !== false, keepGoing }),
          );
        let proxy,
          invocation,
          remoteRun,
          aptRequests,
          codexAuto,
          messageNetwork,
          wake,
          limitWatch,
          status,
          proposal,
          containerStopped = false;
        try {
          // Proxy and package proposal sockets are separate. Package proposals cannot
          // carry a host approval; the user is prompted only after Podman exits.
          if (isClaude && claudeToken) {
            progress('Preparing Claude subscription proxy…');
            proxy = await prepareClaudeProxy(store, {
              upstream: options.claudeUpstream,
              onResponse: (status, headers) => limitWatch?.observe(status, headers),
            });
          } else if (!isClaude && config.credentials.proxy) {
            progress(`Preparing ${config.credentials.proxy.provider} credential proxy…`);
            options.startupProgress?.('preparing_proxy');
            proxy = await prepareProxy(store, config, {
              slot,
              upstream: options.proxyUpstream,
              codexAuthFetch: options.codexAuthFetch,
              bergetCatalogFetch: options.bergetCatalogFetch,
            });
            if (proxy.catalog)
              progress(
                `Berget catalogue: ${proxy.catalog.source}, ${proxy.catalog.count} chat models${proxy.catalog.defaultsUsed ? ' (local token budgets; verify provider limits or set modelOverrides)' : ''}.`,
              );
          }
          if (options.autoWaitCodex) codexAuto = await startCodexAutoServer(store);
          // Remote machines (remote in the configuration): the agent's workspace is mirrored
          // there and commands run there over ssh with the host's keys, never in the container.
          if (hasRemote(config) && options.mode !== 'exec') {
            const workspace = slotWorktree(config, slot)?.dir || config.root;
            remoteRun = { ...(await startRemoteServer(config, { workspace, slot })), workspace };
          }
          const piOptions = command.slice(
            1,
            command.indexOf('--') === -1 ? command.length : command.indexOf('--'),
          );
          // Environment followers keep Git push proposals but cannot propose packages.
          if (claudeHostRequests)
            aptRequests = await startAptRequestServer(config, store, {
              gitOnly: follower,
              follower,
            });
          if (networkOn)
            messageNetwork = await startNetworkServer(netConfig, store, {
              idle: isClaude && agentArgs.length === 0,
            });
          if (
            !isClaude &&
            !slot &&
            options.mode === 'pi' &&
            !piOptions.includes('--no-session') &&
            interactiveOutput(command) &&
            !options.stdio &&
            process.stdin.isTTY &&
            process.stdout.isTTY &&
            process.stderr.isTTY
          )
            aptRequests = await startAptRequestServer(config, store, {
              gitOnly: follower,
              follower,
            });
          const launchOptions = {
            cwd: options.cwd,
            image: plan.image,
            proxy,
            aptRequests,
            codexAuto,
            messageNetwork,
            remoteRun,
            piKeepGoing,
            gitIdentity: prepareGitIdentity(store, config),
            startupStarted: showProgress ? startupStarted : undefined,
            network: options.network,
            slot,
            write: slotConfig?.write,
            worktree: slotWorktree(config, slot),
            tools,
            ports,
            selinux: info.host.security.selinuxEnabled,
          };
          // Validate the invocation before consuming any messages.
          invocation = launchArgs(store, config, command, launchOptions);
          if (pending.length) {
            // Only the atomic claim's winners belong in the start prompt. A sender may have
            // recalled a cached entry while sockets/proxies were being prepared.
            const claimed = markDelivered(store, netConfig, pending);
            const promptIndex = command.indexOf(agentArgs[0]);
            command.splice(
              promptIndex,
              1,
              ...(claimed.length ? [formatMessages(netConfig, claimed, { startup: true })] : []),
            );
            invocation = launchArgs(store, config, command, {
              ...launchOptions,
              name: invocation.name,
            });
            console.error(
              `pis: network ${config.network}: delivering ${claimed.length} queued message${claimed.length === 1 ? '' : 's'} to the agent at start.`,
            );
          }
          progress('Starting container (first start after a build can take longer)…');
          options.startupProgress?.('starting_container');
          const stopContainer = () =>
            new Promise((resolve) => {
              const child = spawn('podman', ['stop', '--time', '5', invocation.name], {
                stdio: 'ignore',
              });
              child.on('error', resolve);
              child.on('close', resolve);
            });
          // Interactive Claude cannot be pushed to. When it has reported idle (Stop hook) with
          // messages queued, stop it so the restart below can feed it the messages.
          if (
            isClaude &&
            messageNetwork &&
            config.networkWake !== false &&
            config.networkPush !== false &&
            interactiveOutput(command)
          )
            wake = startWakeWatcher({
              server: messageNetwork,
              onFire: () => networkEvent(store, netConfig, 'wake: idle with queued messages, stopping'),
              ...(options.wakeTiming || {}), // test-only knob; not reachable from the CLI
              hasMessages: () => pendingMessages(store, netConfig, 1).length > 0,
              stopContainer,
            });
          if (isClaude && options.waitClaude && interactiveOutput(command))
            limitWatch = startLimitWatcher({
              stopContainer,
              onFire: (resetAt) =>
                console.error(
                  `pis: Claude usage limit reached (reset ${new Date(resetAt).toISOString()}); stopping the agent to wait.`,
                ),
              ...(options.claudeWatchTiming || {}), // test-only knob
            });
          status = await run('podman', invocation.args, {
            env: podmanEnvironment(config),
            stdio: options.stdio || 'inherit',
          });
          proposal = aptRequests?.proposal;
        } finally {
          wake?.stop();
          limitWatch?.stop();
          // Covers interrupted attached clients that leave their container running.
          if (invocation) {
            spawnSync('podman', ['rm', '--force', '--time', '1', invocation.name], {
              stdio: 'ignore',
              timeout: 15_000,
            });
            // Do not prompt while a failed cleanup might leave the sandbox alive.
            const exists = spawnSync('podman', ['container', 'exists', invocation.name], {
              stdio: 'ignore',
              timeout: 15_000,
            });
            containerStopped = exists.status === 1;
          }
          if (aptRequests) await aptRequests.close();
          if (messageNetwork) await messageNetwork.close();
          if (codexAuto) await codexAuto.close();
          if (remoteRun) await remoteRun.close();
          if (proxy) {
            const refused = proxy.refused?.() || [];
            if (refused.length && process.env.PIS_CLAUDE_PROXY_DEBUG === '1')
              console.error(`pis: Claude proxy refused non-model routes: ${refused.join(', ')}`);
            await proxy.close();
          }
        }
        if (limitWatch?.fired && !proposal) {
          assert(containerStopped, 'Cannot confirm sandbox shutdown; no restart was performed.');
          const fruitless = limitWatch.succeeded === 0 ? (options.claudeFruitless || 0) + 1 : 0;
          if (fruitless > CLAUDE_WAIT_MAX_FRUITLESS) {
            console.error(
              'pis: the Claude limit was hit again without any successful request; not waiting again. Start pis --claude --wait-claude to retry.',
            );
            return status;
          }
          const waited = await waitForClaudeReset(limitWatch.resetAt, options.claudeWait);
          if (!waited.ok) return waited.exitCode;
          return {
            type: RESTART,
            packages: [],
            notice: CLAUDE_RESUME_NOTICE,
            options: { waitClaudeStartup: false, claudeFruitless: fruitless },
          };
        }
        if (wake?.fired && !proposal) {
          assert(containerStopped, 'Cannot confirm sandbox shutdown; no restart was performed.');
          const claimed = markDelivered(store, netConfig, pendingMessages(store, netConfig));
          if (claimed.length) {
            console.error(
              `pis: network ${config.network}: Claude was idle with ${claimed.length} queued message${claimed.length === 1 ? '' : 's'}; restarting it with --continue so it reads them.`,
            );
            networkEvent(store, netConfig, `wake: restarting with ${claimed.length}`);
            return { type: RESTART, packages: [], notice: formatWakeNotice(netConfig, claimed) };
          }
        }
        if (proposal) {
          assert(
            containerStopped,
            'Cannot confirm sandbox shutdown; no host action was performed.',
          );
          if (proposal.type === 'publish') {
            const publish = preparePublish(config, proposal);
            if (await approvePublish(publish)) {
              await publish.run();
              console.error(`pis: published ${publish.from}/ to ${publish.url}. Restarting the agent…`);
              return {
                type: RESTART,
                packages: [],
                notice: `[pis] The user approved publish target "${publish.name}". rsync reported success copying ${publish.from}/ (${publish.files} files) to ${publish.url}. The agent has restarted. Continue the previous task; do not repeat this publish.`,
              };
            }
            console.error('pis: publish declined; nothing was copied.');
            return status;
          }
          if (proposal.type === 'git-push') {
            const push = await prepareGitPush(config, proposal);
            try {
              if (await approveGitPush(push)) {
                await push.push();
                const tracked = push.updateTracking();
                const trackingName = push.tracking?.slice('refs/remotes/'.length);
                console.error(
                  `pis: host Git push succeeded${tracked ? `; ${trackingName} updated` : ''}. Restarting the agent…`,
                );
                return {
                  type: RESTART,
                  packages: [],
                  notice: `[pis] The user approved a host Git push. Git reported success pushing commit ${push.commit} to ${push.url}, branch ${push.ref}.${tracked ? ` The remote-tracking ref ${trackingName} now points to that commit.` : ''} The agent has restarted. Continue the previous task; do not repeat this push.`,
                };
              }
              console.error('pis: Git push declined; no host push was executed.');
            } finally {
              push.close();
            }
            return status;
          }
          const affected = environment
            ? environmentProjects(store.all(), environment.name).map((p) => p.name || p.id)
            : undefined;
          if (
            await approveAptProposal(proposal, {
              environment: environment && { name: environment.name, projects: affected },
            })
          ) {
            if (environment) {
              await addEnvironmentPackages(store, environment, proposal.packages);
              console.error(
                `pis: packages added to environment ${environment.name} (${affected.length} project${affected.length === 1 ? '' : 's'}). Rebuilding and restarting with the latest session…`,
              );
            } else {
              await applyAptProposal(store, storedConfig, proposal);
              console.error(
                `pis: packages added to ${store.configPath(config.id)}. Rebuilding and restarting Pi with the latest session…`,
              );
            }
            return { type: RESTART, packages: [...proposal.packages] };
          } else console.error('pis: package request declined; configuration unchanged.');
        }
        return status;
      },
    )
    .finally(async () => {
      if (built) schedulePrune(store);
      if (maintenanceReady) {
        const { scheduleUpdates } = await import('./updates.js');
        if (!config.environment) scheduleUpdates(store, config);
      }
    });
}
