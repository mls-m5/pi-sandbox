import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { Store } from './store.js';
import { pruneImages } from './prune.js';
import { unlockLocks } from './locks.js';
import {
  updatesAction,
  scheduleUpdates,
  readUpdateState,
  updateSourceKey,
  managedPlan,
} from './updates.js';
import {
  getCodexUsage,
  hasCodexCredential,
  importCodexCredential,
  loginCodex,
  logoutCodex,
  codexAccountName,
  readCodexAccountsPolicy,
  codexAccountsStatus,
  useCodexAccount,
  setCodexAutoSwitch,
  renameCodexAccount,
} from './codex-auth.js';
import {
  apiProfileStatus,
  promptApiProfile,
  logoutApiProfile,
  readApiProfile,
} from './api-auth.js';
import { RESERVED_SLOTS, SLOT_PATTERN, validate } from './config.js';
import {
  CLAUDE_VERSION,
  checkClaudeToken,
  claudeCommand,
  claudeNeedsLogin,
  loginClaude,
  logoutClaudeToken,
  readClaudeToken,
  removeLegacyClaudeCredentials,
} from './claude-code.js';
import { readTerminalLine } from './terminal-input.js';
import { parsePortsOption } from './ports.js';
import {
  agentStatus,
  followMainAgent,
  parseAgents,
  parseAgentsOption,
  runningPid,
  sessionBackend,
  sessionError,
  sessionName,
  startAgents,
  stopAgents,
} from './sessions.js';
import {
  createEnvironment,
  environmentDir,
  environmentName,
  environmentProjects,
  listEnvironments,
  readEnvironment,
  resolveEnvironment,
  saveEnvironment,
} from './environments.js';
import { forgetProject } from './forget.js';
import { readClaudeUsage } from './claude-usage.js';
import {
  CONTAINER_HOME,
  BASE_IMAGE,
  PI_VERSION,
  imagePlan,
  inspectPodman,
  launch,
  claudeApiArgs,
  claudeApiConfig,
  ensureImage,
  piCommand,
} from './container.js';
import {
  assert,
  directory,
  processIdentity,
  readJson,
  run,
  splitCommand,
  within,
  writeJson,
} from './util.js';

export const HELP = `pis — project-scoped Pi sandbox (Linux / rootless Podman)

Usage:
  pis [--project ID_OR_NAME] [--agent pi|claude] [--fresh] [-- AGENT_ARGS...]
  pis [--project ID_OR_NAME] --claude [-- CLAUDE_ARGS...] # same as --agent claude
  pis [--project ID_OR_NAME] [--claude] --wait # on a usage limit (Claude or Codex), wait for reset, continue
  pis [--project ID_OR_NAME] --claude --wait-claude # same as --wait for Claude
  pis [--project ID_OR_NAME] --claude --keep-going # ask Claude to continue until it says PIS-DONE
  pis [--project ID_OR_NAME] [--claude] --slot NAME # another agent in the same folder (own history; talks only to the main agent)
  pis [--project ID_OR_NAME] --ports 5173,40034:2034,lan:8000 # also forward these ports for this launch
  pis [--project ID_OR_NAME] [--agents claude:1,codex:2,web] # also start these slots in the background
  pis [--project ID_OR_NAME] --up [--agents LIST] # main agent and its slots, all in the background
  pis [--project ID_OR_NAME] --attach [NAME]      # open a background agent (main or a slot)
  pis [--project ID_OR_NAME] --ps | --down        # list / stop all agents of the project
  pis [--project ID_OR_NAME] --wait-codex # wait for quota, resume saved Pi task
  pis [--project ID_OR_NAME] [--fresh] --auto-wait-codex [-- PI_ARGS...] # same as --wait for Codex
  pis --login claude                 # global Claude subscription token (setup-token)
  pis --logout claude                # remove the saved Claude token (not revoked)
  pis --logout-claude                # also removes this project's old per-project copies
  pis [--project ID_OR_NAME] --bash
  pis [--project ID_OR_NAME] --exec -- PROGRAM [ARGS...]
  pis --new [--name NAME] [--from PROJECT]  # --from copies another project's settings
  pis --list
  pis --env-new NAME [--from PROJECT] # shared environment; --from copies its image and moves it in
  pis --env-list                    # environments, owners and followers
  pis --env-edit NAME               # shared packages/extraInstructions/extensions/owners
  pis [--project ID_OR_NAME] --env-use NAME [--owner] # join (owners may request packages)
  pis [--project ID_OR_NAME] --env-leave # back to the project's own image settings
  pis --relocate ID_OR_NAME
  pis --forget ID_OR_NAME           # delete a project's registration, sessions and image tags
  pis [--project ID_OR_NAME] --edit | --check | --show | --build | --rebuild
  pis [--project ID_OR_NAME] --rebuild-defaults
  pis [--project ID_OR_NAME] --extensions-list
  pis [--project ID_OR_NAME] --updates on|all|latest|off|status|check|rollback
  pis --doctor
  pis --prune [--dry-run]           # old pis images only; no project data
  pis [--project ID_OR_NAME] --unlock [--dry-run] # recover only proven stale locks
  pis --login-codex [--codex-account NAME] # add/re-authenticate a host profile
  pis --import-codex FILE [--codex-account NAME]
  pis --logout-codex [--codex-account NAME] # remove only that local profile
  pis --codex-usage [--codex-account NAME] # sanitized quota, no auto-switch
  pis --claude-check                 # test the saved Claude token with one token-count request
  pis --claude-usage                 # cached Claude 5h/7d usage seen by the proxy
  pis --codex-accounts               # aliases, active account, explicit pool
  pis --codex-use NAME               # change live proxies' subsequent requests
  pis --codex-rename NEW [--codex-account OLD] # rename without signing in again
  pis --codex-auto-switch off|on|NAME,NAME # opt-in quota-confirmed switching
  pis --login-mistral               # global Mistral API-key profile
  pis --logout-mistral
  pis --claude-api                   # Pi on the Anthropic API (Console key, e.g. Max API credits)
  pis --login openai|berget|mistral|anthropic|custom|ollama|claude
  pis --logout openai|berget|mistral|anthropic|custom|ollama|claude
  pis --login-status

By default runs pi --tui-mode regular --continue; --fresh starts without continuation (but keeps regular TUI mode). Explicit Pi TUI/session options override defaults.
--wait-codex checks host usage (then sleeps until 5 min after the reset) before starting Pi, then sends a continuation
prompt to the latest saved session (uses model quota). No --fresh or trailing args.
--wait-codex alone does not monitor a running session. Ctrl-C cancels startup wait.
--auto-wait-codex monitors terminal Pi sessions: after a quota-like model failure,
the host must confirm exhaustion, then waits and continues the SAME session.
Escape, new input/session/model changes or /codex-auto off cancel pending resume.
Auto mode needs extensions and saved sessions; print/JSON/RPC are unsupported.
Agent arguments belong after --. Explicit Pi session selectors override continuation.
--ports LIST: open ports from this computer into the sandbox for this launch (adds to "ports"
in pis --edit; same syntax). Comma-separated, no spaces:
  5173            your localhost:5173 -> container port 5173
  40034:2034      your localhost:40034 -> container port 2034 (HOST:CONTAINER, yours first, like podman -p)
  lan:8000        also reachable from other computers on your network (binds all interfaces)
Host ports 1024-65535. The agent is told the ports and to serve on 0.0.0.0. Slots use slots.NAME.ports.
Background agents ("autostart" in pis --edit, or --agents LIST for one launch; "none" = no slots):
  claude:2        slots claude-1 and claude-2 running Claude Code (created on first use)
  codex:3 / pi:3  slots codex-1..3 (or pi-1..3) running Pi with the project's provider
  web             an existing slot by name (its agent is slots.web.agent)
A normal pis starts them in the background once its image is ready and stops them when it
ends (restarts after approvals do not count); they also stop by themselves if it disappears.
pis --up runs the main agent in the background too. Attach with pis --attach [NAME]
(dtach: Ctrl-\\ leaves it running; tmux: Ctrl-b d). Approval questions (push, packages)
appear in that agent's session: attach to answer them. Needs dtach or tmux
("sessions": "auto" | "dtach" | "tmux" | "matmux"; dtach and matmux keep your terminal's scrolling).
--wait-claude: when Claude hits its usage limit (HTTP 429 with a reset time >= 1 min away,
seen by the host proxy) and makes no successful request for 30 s, pis stops the agent, waits
until reset + 5 min (Ctrl-C cancels) and restarts it with --continue and a fixed notice. It also
waits at startup if the cached usage shows an exhausted window. No extra upstream requests.
Claude starts a new session by default; use --claude -- --continue to resume.
--login claude runs official host "claude setup-token" (~/.local/bin/claude or
PIS_CLAUDE_BIN) and saves the subscription token on the host for all projects.
Claude containers get only a placeholder and a private Unix socket; the host proxy
adds the token to model calls. API keys (per-token billing) are refused.
--new registers the current directory; it does not start a conversation.
--edit uses $VISUAL, $EDITOR, or vim and saves only valid JSON configuration.
--show prints effective settings and mounts without credential values.
--rebuild disables build cache. Runtime containers are disposable (--rm).
--rebuild-defaults explicitly adds missing default Pi extensions (even to []),
preserves custom extensions and existing version pins, then rebuilds without cache.
It does not reset credentials, mounts, apt packages or other explicit choices.
Run on the host; no agent/model starts. Added sources remain saved if build fails.
Old pis images are cleaned in the background after builds by default.
--prune previews with --dry-run; keeps current/previous, recent and used images.
PIS_AUTO_PRUNE=0 disables automatic cleanup; project data is never pruned.
--unlock checks registry/prune-worker/Codex-auth locks and current project/update locks on the host.
Live/unknown owners and project containers are never force-stopped or unlocked.
--updates on enables daily background Pi patch/unpinned npm image checks
(and retains any prior 'all' pin-movement choice);
--updates all also opts exact npm pins into compatible updates. No sources are rewritten.
--updates latest is all plus new Pi minor releases (1.10 -> 1.11), each at least 7 days old.
Checked candidates activate only on later launches. Off freezes the active release.
Check prepares a candidate now (may build); rollback switches images and disables updates.
Git/state-installed plugins and Claude updates are not managed. PIS_AUTO_UPDATE=0
suppresses background checks/activation. --rebuild rebuilds the declared baseline.

Storage: $PIS_HOME, otherwise $XDG_DATA_HOME/pis or ~/.local/share/pis.
New projects use the global host Codex OAuth proxy. Existing projects are unchanged.
Run --login-codex (or --import-codex ~/.pi/agent/auth.json / ~/.codex/auth.json) once;
the selected sign-in is shared by every Codex project under this PIS_HOME.
Without --codex-account, login/import/logout/usage/rename address the selected profile
(legacy sign-in is named default). Adding another profile does not switch it.
Auto-switch on snapshots currently saved profiles; newly added accounts are NOT
joined automatically. Prefer an explicit ordered NAME,NAME pool. Only enroll
accounts authorized to receive the same project/history. No API-key fallback,
no blind upstream replay, and no switching on auth/network/ordinary 429 errors.

Codex examples — run in a HOST terminal, not inside Pi or pis --bash:
  # Add a DIFFERENT Codex account under the local alias extra:
  pis --login-codex --codex-account extra
  # List saved aliases, the selected account and the automatic pool:
  pis --codex-accounts
  # Switch manually (subsequent requests in live Codex proxies):
  pis --codex-use extra
  # Switch back to the original account:
  pis --codex-use default
  # Explicitly enable automatic switching between these accounts:
  pis --codex-auto-switch default,extra

Use a private browser window/session if login otherwise selects your first account.
Replace default above if your original account has another alias. An alias alone
creates no extra quota. Automatic switching is OFF by default; merely adding a
login does not enable it or add that account to an existing pool.
Manual selection affects subsequent requests across Codex projects in this
PIS_HOME; an in-flight request keeps its original account. It does not require
automatic switching to be enabled. Selecting outside the automatic pool stays
manual until you select a pool member again; a selected pool member can still
switch automatically when its quota is exhausted. Disable that policy with:
  pis --codex-auto-switch off
Automatic switching requires confirmed exhausted quota AND verified available quota on
another enrolled account. The selection/pool is global for Codex projects in the
same PIS_HOME; both accounts must be authorized for the same prompts/history/tools.

Account switching is NOT automatic resumption of an already stopped chat.
For automatic continuation in terminal Pi, opt in separately when starting it:
  pis --auto-wait-codex
This requires saved sessions/extensions and host-confirmed exhaustion/availability.
It sends one continuation prompt (uses model quota), not a replay of the original
prompt/tools.

API providers: run --login openai|berget|mistral|custom|ollama, then set
credentials.proxy.provider to that provider. Host login profiles are selected
automatically; no keyEnv/environment-key source is supported.
Mistral also accepts --login-mistral. Custom endpoints use --login custom.
--claude-api: Pi on the Anthropic API for this launch (no --edit needed), with the Console
API key from pis --login anthropic (e.g. the monthly API credits of a Claude Max plan) and
model anthropic/claude-opus-5-5 unless you pass --model after --. Never the Claude
subscription token: that one is only for Claude Code (pis --claude).
Only an explicit trusted host profile can select a custom destination.
--login ollama stores a keyless loopback HTTP /v1 profile on the agent host;
enter installed tool-capable model IDs and actual configured context limits.
No live connection/model test, LAN access or public-custom URL relaxation.
Never run as root. Mounted files are accessible to the sandbox.
`;

// Tab-separated: ID, name, root (+ [missing]), network, environment ('-' when none).
// Columns are only appended.
export function formatProjectList(projects, exists = fs.existsSync) {
  return projects.length
    ? projects
        .map(
          (p) =>
            `${p.id}\t${p.name || '-'}\t${p.root}${exists(p.root) ? '' : ' [missing]'}\t${p.network || '-'}\t${p.environment || '-'}`,
        )
        .join('\n')
    : 'No registered projects. Run pis --new in a project directory.';
}

export function parse(argv) {
  const separator = argv.indexOf('--');
  const wrapper = separator === -1 ? argv : argv.slice(0, separator);
  const args = separator === -1 ? [] : argv.slice(separator + 1);
  const options = { action: 'run', mode: 'pi', fresh: false, args };
  let action, mode;
  for (let i = 0; i < wrapper.length; i++) {
    const token = wrapper[i];
    const equals = token.indexOf('=');
    const key = equals === -1 ? token : token.slice(0, equals);
    if (
      [
        '--project',
        '--agent',
        '--slot',
        '--ports',
        '--agents',
        '--name',
        '--from',
        '--codex-account',
        '--codex-use',
        '--codex-rename',
        '--codex-auto-switch',
        '--relocate',
        '--forget',
        '--import-codex',
        '--login',
        '--logout',
        '--updates',
        '--env-new',
        '--env-edit',
        '--env-use',
      ].includes(key)
    ) {
      const value = equals === -1 ? wrapper[++i] : token.slice(equals + 1);
      assert(value && !value.startsWith('-'), `${key} requires a value.`);
      if (
        [
          '--relocate',
          '--forget',
          '--import-codex',
          '--login',
          '--logout',
          '--updates',
          '--codex-use',
          '--codex-rename',
          '--codex-auto-switch',
          '--env-new',
          '--env-edit',
          '--env-use',
        ].includes(key)
      ) {
        assert(!action, 'Choose only one management action.');
        action = key.slice(2);
        options.target = value;
      } else {
        const property = key === '--codex-account' ? 'codexAccount' : key.slice(2);
        assert(
          options[property] === undefined,
          `Repeated option: ${key === '--agent' ? '--claude/--agent' : key}`,
        );
        options[property] = value;
      }
    } else if (key === '--owner' && equals === -1) {
      assert(!options.owner, 'Repeated option: --owner');
      options.owner = true;
    } else if (key === '--dry-run' && equals === -1) {
      assert(!options.dryRun, 'Repeated option: --dry-run');
      options.dryRun = true;
    } else if (key === '--auto-wait-codex' && equals === -1) {
      assert(!options.autoWaitCodex, 'Repeated option: --auto-wait-codex');
      options.autoWaitCodex = true;
    } else if (key === '--keep-going' && equals === -1) {
      assert(!options.keepGoing, 'Repeated option: --keep-going');
      options.keepGoing = true;
    } else if (key === '--wait' && equals === -1) {
      assert(!options.wait, 'Repeated option: --wait');
      options.wait = true;
    } else if (key === '--wait-claude' && equals === -1) {
      assert(!options.waitClaude, 'Repeated option: --wait-claude');
      options.waitClaude = true;
    } else if (key === '--wait-codex' && equals === -1) {
      assert(!options.waitCodex, 'Repeated option: --wait-codex');
      options.waitCodex = true;
    } else if (key === '--claude-api' && equals === -1) {
      assert(!options.claudeApi, 'Repeated option: --claude-api');
      options.claudeApi = true;
    } else if (key === '--claude' && equals === -1) {
      assert(options.agent === undefined, 'Repeated option: --claude/--agent');
      options.agent = 'claude';
    } else if (key === '--fresh' && equals === -1) {
      assert(!options.fresh, 'Repeated option: --fresh');
      options.fresh = true;
    } else if (key === '--attach') {
      // Optional value: --attach [NAME] or --attach=NAME (default: the main agent).
      assert(!action, 'Choose only one management action.');
      action = 'attach';
      const value =
        equals !== -1
          ? token.slice(equals + 1)
          : wrapper[i + 1] && !wrapper[i + 1].startsWith('-')
            ? wrapper[++i]
            : 'main';
      assert(
        value === 'main' || (SLOT_PATTERN.test(value) && !RESERVED_SLOTS.includes(value)),
        '--attach NAME: main or a slot name.',
      );
      options.target = value;
    } else if (['--bash', '--exec'].includes(key) && equals === -1) {
      assert(!mode, 'Choose either --bash or --exec.');
      mode = key.slice(2);
    } else if (
      [
        '--new',
        '--up',
        '--down',
        '--ps',
        '--list',
        '--env-list',
        '--env-leave',
        '--edit',
        '--check',
        '--show',
        '--build',
        '--rebuild',
        '--rebuild-defaults',
        '--extensions-list',
        '--doctor',
        '--prune',
        '--unlock',
        '--login-codex',
        '--logout-codex',
        '--login-claude',
        '--logout-claude',
        '--login-mistral',
        '--logout-mistral',
        '--codex-usage',
        '--claude-usage',
        '--claude-check',
        '--codex-accounts',
        '--login-status',
        '--help',
        '-h',
        '--version',
      ].includes(key) &&
      equals === -1
    ) {
      assert(!action, 'Choose only one management action.');
      action = key === '-h' ? 'help' : key.slice(2);
    } else
      throw new Error(
        `Unknown pis option: ${token}. Pass Pi/Claude arguments after --; see pis --help.`,
      );
  }
  options.action = action || 'run';
  options.mode = mode || 'pi';
  assert(
    action !== 'updates' ||
      ['on', 'all', 'latest', 'off', 'status', 'check', 'rollback'].includes(options.target),
    'Use --updates on|all|latest|off|status|check|rollback.',
  );
  if (options.codexAccount !== undefined) {
    codexAccountName(options.codexAccount);
    assert(
      ['login-codex', 'import-codex', 'logout-codex', 'codex-usage', 'codex-rename'].includes(
        action,
      ),
      '--codex-account is only valid with Codex login/import/logout/usage/rename. Use --codex-use to select globally.',
    );
  }
  if (['codex-use', 'codex-rename'].includes(action)) codexAccountName(options.target);
  if (action === 'codex-auto-switch' && !['on', 'off'].includes(options.target)) {
    const names = options.target.split(',');
    names.forEach(codexAccountName);
    assert(
      names.length >= 2 && names.length <= 16 && new Set(names).size === names.length,
      'Choose 2–16 distinct Codex profile names, or on/off.',
    );
  }
  assert(
    options.agent === undefined || ['pi', 'claude'].includes(options.agent),
    '--agent must be pi or claude.',
  );
  assert(
    !options.agent || !action || ['show', 'build', 'rebuild', 'check'].includes(action),
    '--agent is only valid for launches, --show, --check, --build or --rebuild. Set project.agent via --edit for a persistent choice.',
  );
  assert(
    !options.autoWaitCodex || (!action && !mode && (!options.agent || options.agent === 'pi')),
    '--auto-wait-codex is only valid for a normal Pi launch.',
  );
  assert(
    !options.waitCodex ||
      (!action &&
        !mode &&
        !options.fresh &&
        !args.length &&
        (!options.agent || options.agent === 'pi')),
    '--wait-codex is only valid for a normal Pi launch without --fresh or trailing arguments.',
  );
  assert(
    !options.keepGoing || (!action && !mode && options.agent !== 'pi'),
    '--keep-going is only valid for a normal Claude launch.',
  );
  assert(
    !options.wait ||
      (!action && !mode && !options.waitClaude && !options.waitCodex && !options.autoWaitCodex),
    '--wait is only valid for a normal launch and replaces --wait-claude/--auto-wait-codex.',
  );
  assert(
    !options.waitClaude || (!action && !mode && options.agent !== 'pi'),
    '--wait-claude is only valid for a normal Claude launch.',
  );
  assert(
    !options.claudeApi || (!action && options.agent === undefined),
    '--claude-api starts Pi on the Anthropic API (pis --login anthropic); it is a launch option and cannot be combined with --claude/--agent.',
  );
  assert(!options.name || action === 'new', '--name is only valid with --new.');
  if (options.agents !== undefined) {
    assert(
      ['run', 'up'].includes(options.action) && !options.slot && options.mode === 'pi',
      '--agents is for starting the main agent (pis or pis --up), not slots or management commands.',
    );
    parseAgentsOption(options.agents);
  }
  assert(
    !['up', 'down', 'ps', 'attach'].includes(options.action) || (!options.slot && !options.fresh && !args.length),
    '--up, --down, --ps and --attach take no --slot, --fresh or agent arguments (use --attach NAME for a slot).',
  );
  if (options.ports !== undefined) {
    assert(!action, '--ports is a launch option, not valid with management commands.');
    parsePortsOption(options.ports);
  }
  assert(
    !options.slot ||
      (!action && SLOT_PATTERN.test(options.slot) && !RESERVED_SLOTS.includes(options.slot)),
    '--slot NAME starts an agent slot (lowercase letters, digits, dashes; max 16, not "main" or "update"); not valid with management commands.',
  );
  assert(
    !options.from || ['new', 'env-new'].includes(action),
    '--from is only valid with --new or --env-new.',
  );
  assert(!options.owner || action === 'env-use', '--owner is only valid with --env-use.');
  if (['env-new', 'env-edit', 'env-use'].includes(action)) environmentName(options.target);
  assert(
    !options.dryRun || ['prune', 'unlock'].includes(action),
    '--dry-run is only valid with --prune or --unlock.',
  );
  assert(!mode || !action, 'Shell/exec modes cannot be combined with management actions.');
  assert(!options.fresh || (!action && !mode), '--fresh is only valid when running an agent.');
  assert(
    !args.length || (!action && mode !== 'bash'),
    'Trailing arguments are only valid for an agent or --exec.',
  );
  assert(mode !== 'exec' || args.length > 0, '--exec requires a command after --.');
  assert(
    !options.project ||
      ![
        'new',
        'list',
        'env-new',
        'env-list',
        'env-edit',
        'relocate',
        'forget',
        'doctor',
        'prune',
        'login-codex',
        'logout-codex',
        'login-mistral',
        'logout-mistral',
        'login-claude',
        'codex-usage',
        'claude-usage',
        'claude-check',
        'codex-accounts',
        'codex-use',
        'codex-rename',
        'codex-auto-switch',
        'import-codex',
        'login',
        'logout',
        'login-status',
        'help',
        'version',
      ].includes(action),
    '--project is not valid with this action.',
  );
  return options;
}

function edit(store, original) {
  return editJson(original, {
    dir: store.projectDir(original.id),
    save: (candidate) => store.save(candidate, original),
    saved: store.configPath(original.id),
  });
}

async function editJson(original, { dir, save, saved: savedPath }) {
  const [editor, ...editorArgs] = splitCommand(process.env.VISUAL || process.env.EDITOR || 'vim');
  const draft = path.join(dir, `edit-${randomBytes(6).toString('hex')}.json`);
  writeJson(draft, original);
  let saved = false;
  try {
    while (true) {
      const code = await run(editor, [...editorArgs, draft]);
      assert(code === 0, `Editor exited with status ${code}. Draft retained at ${draft}`);
      try {
        const candidate = readJson(draft);
        await save(candidate);
        saved = true;
        console.log(`Saved ${savedPath}`);
        return 0;
      } catch (error) {
        console.error(`pis: ${error.message}`);
        if (!process.stdin.isTTY || !process.stdout.isTTY)
          throw new Error(`Configuration was not saved. Draft retained at ${draft}`);
        const prompt = createInterface({ input: process.stdin, output: process.stdout });
        let response;
        try {
          response = await prompt.question('Reopen draft, discard, or keep draft? [r/d/k] ');
        } finally {
          prompt.close();
        }
        if (response.toLowerCase() === 'r') continue;
        if (response.toLowerCase() === 'd') {
          fs.rmSync(draft, { force: true });
          return 1;
        }
        throw new Error(`Configuration was not saved. Draft retained at ${draft}`);
      }
    }
  } finally {
    if (saved) fs.rmSync(draft, { force: true });
  }
}

/** --wait picks the agent's own usage-limit wait: Claude's, or Codex's in-session auto-wait. */
export function waitMode(config) {
  if (config.agent === 'claude') return { waitClaude: true };
  if (config.credentials?.proxy?.provider === 'openai-codex') return { autoWaitCodex: true };
  throw new Error(
    '--wait needs Claude (--claude) or a Pi project using Codex (credentials.proxy.provider "openai-codex").',
  );
}

/** "wait": true in the project: the same wait at every normal start, skipped where it cannot run. */
export function configWait(config, options) {
  if (
    config.wait !== true ||
    options.action !== 'run' ||
    options.mode !== 'pi' ||
    options.waitClaude ||
    options.autoWaitCodex
  )
    return {};
  try {
    return { ...waitMode(config), waitFromConfig: true };
  } catch {
    return {};
  }
}

export async function main(argv = process.argv.slice(2)) {
  process.umask(0o077);
  const options = parse(argv);
  if (options.action === 'help') {
    console.log(HELP);
    return 0;
  }
  if (options.action === 'version') {
    console.log('pis 0.1.0');
    return 0;
  }
  assert(process.platform === 'linux', 'pis supports Linux only.');
  assert(process.getuid() !== 0, 'Run pis as your normal user, not root or sudo.');
  const store = new Store();
  const cwd = directory(process.cwd());
  if (options.action === 'unlock')
    return unlockLocks(store, { cwd, project: options.project, dryRun: Boolean(options.dryRun) });
  if (options.action === 'prune') {
    const result = await pruneImages(store, { dryRun: Boolean(options.dryRun) });
    console.log(JSON.stringify({ dryRun: Boolean(options.dryRun), ...result }, null, 2));
    return result.failed.length ? 1 : 0;
  }
  if (
    (options.action === 'login' && options.target === 'claude') ||
    options.action === 'login-claude'
  ) {
    await loginClaude(store);
    console.log(
      'Saved the Claude subscription token on the host (shared by all Claude projects; never mounted).\nStart Claude Code with pis --claude, or set "agent": "claude" via pis --edit.',
    );
    return 0;
  }
  if (options.action === 'logout' && options.target === 'claude') {
    await logoutClaudeToken(store);
    console.log('Removed the saved Claude token from this host. It is not revoked at Anthropic.');
    return 0;
  }
  if (options.action === 'login' || options.action === 'login-mistral') {
    const provider = options.action === 'login-mistral' ? 'mistral' : options.target;
    await promptApiProfile(store, provider);
    console.log(
      provider === 'anthropic'
        ? 'Saved host Anthropic API-key profile. Start Pi on it with pis --claude-api.'
        : `Saved host ${provider} ${provider === 'ollama' ? 'local model' : 'API-key'} profile. Set credentials.proxy.provider to ${provider} in pis --edit; its login profile is selected automatically. Remove any obsolete keyEnv field.`,
    );
    return 0;
  }
  if (options.action === 'logout' || options.action === 'logout-mistral') {
    const provider = options.action === 'logout-mistral' ? 'mistral' : options.target;
    await logoutApiProfile(store, provider);
    console.log(
      provider === 'ollama'
        ? 'Removed local Ollama profile; the Ollama server and installed models are unchanged.'
        : `Removed host ${provider} API-key profile (the key is not revoked at the provider).`,
    );
    return 0;
  }
  if (options.action === 'login-status') {
    const codexPresent = hasCodexCredential(store);
    console.log(
      JSON.stringify(
        [
          ...apiProfileStatus(store),
          {
            provider: 'claude',
            profilePresent: Boolean(readClaudeToken(store)),
            credentialPresent: Boolean(readClaudeToken(store)),
          },
          {
            provider: 'openai-codex',
            profilePresent: codexPresent,
            credentialPresent: codexPresent,
            ...codexAccountsStatus(store),
          },
        ],
        null,
        2,
      ),
    );
    return 0;
  }
  if (options.action === 'codex-accounts') {
    console.log(JSON.stringify(codexAccountsStatus(store), null, 2));
    return 0;
  }
  if (options.action === 'codex-use') {
    await useCodexAccount(store, options.target);
    console.log(
      `Selected host Codex profile ${options.target}. Subsequent requests in all Codex projects use it; in-flight requests are unchanged.`,
    );
    return 0;
  }
  if (options.action === 'codex-rename') {
    console.log(
      JSON.stringify(
        await renameCodexAccount(
          store,
          options.codexAccount || readCodexAccountsPolicy(store).active,
          options.target,
        ),
        null,
        2,
      ),
    );
    return 0;
  }
  if (options.action === 'codex-auto-switch') {
    console.log(JSON.stringify(await setCodexAutoSwitch(store, options.target), null, 2));
    return 0;
  }
  if (options.action === 'login-codex') {
    const account = options.codexAccount || readCodexAccountsPolicy(store).active;
    const controller = new AbortController();
    const cancel = () => controller.abort();
    process.on('SIGINT', cancel);
    process.on('SIGTERM', cancel);
    try {
      await loginCodex(store, { signal: controller.signal, account });
    } finally {
      process.off('SIGINT', cancel);
      process.off('SIGTERM', cancel);
    }
    console.log(
      `Codex sign-in saved as host profile ${account}. Use --codex-accounts to list, --codex-use NAME to select. Adding a profile does not expand an automatic pool.`,
    );
    return 0;
  }
  if (options.action === 'import-codex') {
    await importCodexCredential(store, options.target, { account: options.codexAccount });
    console.log(
      'Codex OAuth sign-in copied to private host storage. Original file unchanged.\nAvoid concurrent token refresh by the original client; a dedicated pis --login-codex session is recommended.',
    );
    return 0;
  }
  if (options.action === 'logout-codex') {
    const account = options.codexAccount || readCodexAccountsPolicy(store).active;
    await logoutCodex(store, { account });
    console.log(
      `Removed local Codex profile ${account}; other profiles remain. Tokens are not revoked. If it was active, select another profile explicitly with --codex-use.`,
    );
    return 0;
  }
  if (options.action === 'claude-check') {
    const result = await checkClaudeToken(store);
    console.log(
      `Token kind ${result.tokenKind}, ${result.tokenLength} characters. Anthropic answered HTTP ${result.status}${result.errorType ? ` (${result.errorType})` : ''}${result.requestId ? `, request ${result.requestId}` : ''}.\n` +
        (result.status === 401 || result.errorType === 'authentication_error'
          ? 'The saved token is REJECTED. Run pis --login claude and paste the complete token (compare its length with the one printed by claude setup-token).'
          : result.status >= 200 && result.status < 300
            ? 'The saved token is accepted.'
            : 'The token passed authentication (not a 401), but the request itself was refused; this is not a login problem.'),
    );
    return result.status === 401 || result.errorType === 'authentication_error' ? 1 : 0;
  }
  if (options.action === 'claude-usage') {
    console.log(JSON.stringify(readClaudeUsage(store)));
    return 0;
  }
  if (options.action === 'codex-usage') {
    console.log(JSON.stringify(await getCodexUsage(store, { account: options.codexAccount })));
    return 0;
  }
  if (options.action === 'doctor') {
    const info = inspectPodman();
    console.log(
      `Node: ${process.version}\nPodman: ${info.version.Version} (local, rootless)\nUID:GID: ${process.getuid()}:${process.getgid()}\nRuntime: ${info.host.ociRuntime?.name}\nCgroups: ${info.host.cgroupVersion}\nSELinux: ${info.host.security.selinuxEnabled ? 'enabled (shared project labels)' : 'disabled on host'}\nStorage: ${store.root}\nBase image: ${BASE_IMAGE}\nPi: ${PI_VERSION}\nRootless Podman is operational.`,
    );
    return 0;
  }
  if (options.action === 'new') {
    const config = await store.register(cwd, options.name, options.from);
    console.log(
      `Registered ${config.id}${config.name ? ` (${config.name})` : ''}: ${config.root}\nConfiguration: ${store.configPath(config.id)}${options.from ? `\nSettings copied from ${options.from} (image, mounts, credentials, extensions, updates, agent); sessions and state are not copied. The first start builds the image.` : ''}\nRun pis --edit to customize, then pis to start.`,
    );
    return 0;
  }
  if (options.action === 'list') {
    const all = await store.lock(async () => {
      const all = store.all();
      store.index(all);
      return all;
    });
    console.log(formatProjectList(all));
    return 0;
  }
  if (options.action === 'forget') {
    assert(
      process.stdin.isTTY && process.stdout.isTTY,
      'pis --forget needs an interactive terminal for confirmation.',
    );
    const result = await forgetProject(store, options.target, {
      confirm: async ({ id, name, root, storage }) => {
        console.log(
          `This permanently deletes the pis registration, configuration and ALL sandbox state (sessions, history, backups) of:\n  ${id}${name ? ` (${name})` : ''}\n  ${storage}\nThe project source folder ${root}, its mounts and host credentials are NOT touched.`,
        );
        const answer = await readTerminalLine({
          output: process.stdout,
          prompt: `Type the project ID (${id}) to confirm, anything else cancels: `,
          hidden: false,
          cancelError: 'Cancelled; nothing was removed.',
        });
        return answer.trim() === id;
      },
    });
    console.log(
      `Forgot ${result.id}${result.name ? ` (${result.name})` : ''}. Source folder untouched.\n` +
        (result.images.checked
          ? `Image tags removed: ${result.images.removed.length}${result.images.failed.length ? `; could not remove ${result.images.failed.length} (in use?)` : ''}.`
          : 'Podman was not available; remove any localhost/pis-' + result.id + ':* images manually if wanted.'),
    );
    return 0;
  }
  if (options.action === 'env-list') {
    const projects = store.all();
    console.log(
      JSON.stringify(
        listEnvironments(store).map((env) => {
          const users = environmentProjects(projects, env.name);
          const label = (p) => p.name || p.id;
          return {
            name: env.name,
            owners: users.filter((p) => env.owners.includes(p.id)).map(label),
            followers: users.filter((p) => !env.owners.includes(p.id)).map(label),
            ownersNotUsing: env.owners.filter((id) => !users.some((p) => p.id === id)),
            messages: env.messages,
            packages: env.image.packages,
            extensions: env.extensions,
          };
        }),
        null,
        2,
      ),
    );
    return 0;
  }
  if (options.action === 'env-new') {
    const from = options.from ? store.select(cwd, options.from) : undefined;
    assert(
      !from?.environment,
      `${options.from} already uses environment ${from?.environment}; copy that environment with pis --env-edit instead.`,
    );
    const env = await createEnvironment(store, options.target, { from });
    if (from) await store.save({ ...from, environment: env.name }, from);
    console.log(
      from
        ? `Created environment ${env.name} from ${from.name || from.id} (image packages, extraInstructions, extensions). ${from.name || from.id} now uses it as owner; its own image settings are kept but unused.\nOther projects join with pis --env-use ${env.name} [--owner]. Edit with pis --env-edit ${env.name}.`
        : `Created environment ${env.name} with default packages and extensions and no owners.\nJoin with pis --env-use ${env.name} [--owner]; edit with pis --env-edit ${env.name}.`,
    );
    return 0;
  }
  if (options.action === 'env-edit') {
    const original = readEnvironment(store, options.target);
    return editJson(original, {
      dir: environmentDir(store, original.name),
      save: (candidate) => saveEnvironment(store, candidate, original),
      saved: path.join(environmentDir(store, original.name), 'environment.json'),
    });
  }
  if (options.action === 'relocate') {
    const config = await store.relocate(options.target, cwd);
    console.log(`Relocated ${config.id}: ${config.root}`);
    return 0;
  }
  const selected = store.select(cwd, options.project);
  let config = await store.refresh(selected.id);
  if (options.action === 'env-use' || options.action === 'env-leave') {
    const target = options.action === 'env-use' ? options.target : undefined;
    const next = target ? readEnvironment(store, target) : undefined;
    const previous = config.environment;
    // Ownership lives in the environment file; drop it from an environment being left.
    if (previous && previous !== target) {
      const old = readEnvironment(store, previous);
      if (old.owners.includes(config.id))
        await saveEnvironment(store, { ...old, owners: old.owners.filter((id) => id !== config.id) }, old);
    }
    const updated = { ...config };
    if (target) updated.environment = target;
    else delete updated.environment;
    if (previous !== target) await store.save(updated, config);
    if (next) {
      const wantOwner = Boolean(options.owner);
      if (wantOwner !== next.owners.includes(config.id))
        await saveEnvironment(
          store,
          {
            ...next,
            owners: wantOwner
              ? [...next.owners, config.id]
              : next.owners.filter((id) => id !== config.id),
          },
          next,
        );
    }
    console.log(
      target
        ? `${config.name || config.id} uses environment ${target} as ${options.owner ? 'owner (may request apt packages for all its projects)' : 'follower (no package requests; ask an owner)'}. Takes effect at the next start; its own image settings are kept but unused.`
        : previous
          ? `${config.name || config.id} left environment ${previous} and uses its own image settings again from the next start.`
          : `${config.name || config.id} does not use an environment.`,
    );
    return 0;
  }
  if (options.action === 'updates') {
    assert(
      !config.environment || options.target === 'status',
      `Managed updates are not available for projects in a shared environment (${config.environment}) yet.`,
    );
    const result = await updatesAction(store, config, options.target);
    console.log(JSON.stringify(result, null, 2));
    if (['on', 'all'].includes(options.target))
      scheduleUpdates(store, store.load(config.id, false));
    return result.failed ? 1 : 0;
  }
  if (options.action === 'logout-claude') {
    await logoutClaudeToken(store);
    const removed = await removeLegacyClaudeCredentials(store, config.id);
    console.log(
      `Removed the saved host Claude token${removed ? ` and ${removed} old per-project credential file(s)` : ''}. Sessions remain; tokens are not revoked at Anthropic.`,
    );
    return 0;
  }
  if (options.slot && !config.slots?.[options.slot]) {
    // Starting an unknown slot declares it (no role, full write access); edit with pis --edit.
    const updated = { ...config, slots: { ...config.slots, [options.slot]: {} } };
    await store.save(updated, config);
    config = store.load(config.id);
    console.error(
      `pis: created agent slot ${options.slot} for ${config.name || config.id}. Set its role and write folders with pis --edit (slots.${options.slot}).`,
    );
  }
  if (['up', 'down', 'ps', 'attach'].includes(options.action))
    return backgroundAction(store, config, options);
  // Autostart slots (configuration or --agents) for a normal interactive main-agent launch.
  const autostart =
    options.action === 'run' &&
    options.mode === 'pi' &&
    !options.slot &&
    process.stdin.isTTY &&
    process.stdout.isTTY
      ? options.agents !== undefined
        ? parseAgentsOption(options.agents)
        : parseAgents(config.autostart || [])
      : [];
  if (autostart.length) config = await declareSlots(store, config, autostart);
  if (options.slot) followMainAgent();
  const slotAgent = options.slot ? config.slots[options.slot].agent : undefined;
  if (options.agent || slotAgent) config = { ...config, agent: options.agent || slotAgent };
  if (options.action === 'edit') return edit(store, config);
  if (options.claudeApi) {
    // Also applied by launch() after it re-reads the project (claudeApiConfig); never saved.
    config = claudeApiConfig(config);
    if (options.mode === 'pi') options.args = claudeApiArgs(options.args);
  }
  validate(config, { storage: store.root });
  const projectConfig = config;
  const resolved = resolveEnvironment(store, config);
  config = resolved.config;
  if (options.action === 'extensions-list') {
    console.log(
      config.extensions.length
        ? `Image extension install sources:\n${config.extensions.join('\n')}`
        : 'No image extensions configured (extensions: []).',
    );
    return 0;
  }
  if (options.action === 'check') {
    console.log(`Valid: ${store.configPath(config.id)}`);
    return 0;
  }
  if (options.action === 'show') {
    let plan = imagePlan(config),
      managedUpdate = null;
    try {
      const state = readUpdateState(store, config.id);
      if (
        !config.environment &&
        config.agent === 'pi' &&
        state?.sourceKey === updateSourceKey(config)
      ) {
        plan = managedPlan(config, state.active);
        managedUpdate = {
          active: state.active,
          candidate: state.candidate,
          lastError: state.lastError,
        };
      }
    } catch {
      managedUpdate = { status: 'invalid-state', fallback: 'declared-image' };
    }
    const workdir = within(config.root, cwd) ? cwd : config.root;
    const isClaude = config.agent === 'claude';
    const isCodex = !isClaude && config.credentials.proxy?.provider === 'openai-codex';
    const credentialVariables = [];
    const credentialSource = isClaude
      ? { kind: 'host-oauth-proxy', provider: 'claude', present: Boolean(readClaudeToken(store)) }
      : isCodex
        ? { kind: 'host-oauth', provider: 'openai-codex', present: hasCodexCredential(store) }
        : config.credentials.proxy
          ? {
              kind:
                config.credentials.proxy.provider === 'ollama'
                  ? 'host-local-model'
                  : 'host-api-key',
              provider: config.credentials.proxy.provider,
              present: Boolean(readApiProfile(store, config.credentials.proxy.provider)),
            }
          : undefined;
    console.log(
      JSON.stringify(
        {
          config: projectConfig,
          configurationFile: store.configPath(config.id),
          ...(resolved.environment
            ? {
                environment: {
                  name: resolved.environment.name,
                  role: resolved.role,
                  image: config.image,
                  extensions: config.extensions,
                },
              }
            : {}),
          image: plan.image,
          piVersion: plan.piVersion,
          managedUpdate,
          workingDirectory: workdir,
          containerHome: CONTAINER_HOME,
          agentCommand: isClaude ? claudeCommand() : piCommand(),
          piCommand: piCommand(),
          claudeVersion: CLAUDE_VERSION,
          mounts: [
            { source: config.root, target: config.root, access: 'read-write' },
            ...config.mounts.map((m) => ({
              source: m.source,
              target: m.source,
              access: m.access || 'read-only',
            })),
          ],
          credentialVariables,
          credentialSource,
        },
        null,
        2,
      ),
    );
    return 0;
  }
  if (
    config.agent === 'claude' &&
    options.action === 'run' &&
    options.mode === 'pi' &&
    claudeNeedsLogin(options.args) &&
    !readClaudeToken(store)
  ) {
    assert(
      process.stdin.isTTY && process.stdout.isTTY,
      'No Claude login saved. Run pis --login claude on the host.',
    );
    const answer = await readTerminalLine({
      output: process.stdout,
      prompt: 'No Claude login saved on this host. Log in now? [Y/n]: ',
      hidden: false,
      cancelError: 'Login cancelled.',
    });
    assert(answer.toLowerCase() !== 'n', 'No Claude login saved. Run pis --login claude.');
    await loginClaude(store);
  }
  assert(
    !options.keepGoing || config.agent === 'claude',
    '--keep-going needs the Claude agent (--claude or project agent claude).',
  );
  const waitOptions = options.wait ? waitMode(config) : configWait(config, options);
  assert(
    !options.waitClaude || config.agent === 'claude',
    '--wait-claude needs the Claude agent (--claude or project agent claude).',
  );
  let started = [];
  const onImageReady = autostart.length
    ? async (resolvedConfig) => {
        // Images of other agent types (a Claude slot in a Pi project) are built here, under the
        // main agent's project lock, so slots never wait for or race the build.
        const types = [
          ...new Set(
            autostart
              .map(({ name }) => projectConfig.slots[name].agent || projectConfig.agent)
              .filter((agent) => agent !== resolvedConfig.agent),
          ),
        ];
        // A failure here (a build, a missing dtach) never stops the main agent from starting.
        for (const agent of types)
          try {
            await ensureImage(store, { ...resolvedConfig, agent });
          } catch (error) {
            console.error(`pis: could not build the ${agent} image for the slots: ${error.message}`);
          }
        await startAgents(
          store,
          projectConfig,
          autostart.filter(({ name }) => !started.includes(name)),
          {
            follow: { pid: process.pid, startTime: processIdentity().startTime },
            onStarted: (name) => started.push(name),
          },
        );
      }
    : undefined;
  try {
    return await launch(store, projectConfig, {
      ...options,
      ...waitOptions,
      onImageReady,
    cwd,
    rebuild: ['rebuild', 'rebuild-defaults'].includes(options.action),
    addDefaultExtensions: options.action === 'rebuild-defaults',
    buildOnly: ['build', 'rebuild', 'rebuild-defaults'].includes(options.action),
    });
  } finally {
    if (started.length) {
      console.error(`pis: stopping the slots started with the main agent: ${started.join(', ')}…`);
      await stopAgents(store, projectConfig, started);
    }
  }
}

/** Create slots named in an autostart list that do not exist yet (TYPE:COUNT names them). */
async function declareSlots(store, config, agents) {
  const missing = agents.filter(({ name }) => !config.slots?.[name]);
  if (!missing.length) return config;
  const updated = {
    ...config,
    slots: {
      ...config.slots,
      ...Object.fromEntries(missing.map(({ name, agent }) => [name, agent ? { agent } : {}])),
    },
  };
  await store.save(updated, config);
  console.error(
    `pis: created agent slot${missing.length === 1 ? '' : 's'} ${missing.map(({ name }) => name).join(', ')}. Set roles and write folders with pis --edit (slots).`,
  );
  return store.load(config.id);
}

async function backgroundAction(store, config, options) {
  if (options.action === 'ps') {
    let backend;
    try {
      backend = sessionBackend(config.sessions);
    } catch {}
    const rows = await agentStatus(store, config, backend);
    for (const row of rows)
      console.log(
        `${row.name.padEnd(17)} ${row.agent.padEnd(7)} ${row.state}${row.pid ? ` (pid ${row.pid})` : ''}${row.error ? ` - last start failed: ${row.error}` : ''}`,
      );
    console.log(
      `\nbackground: attach with pis --attach NAME; terminal: runs in a terminal of its own.${backend ? '' : ' (dtach/tmux not installed)'}`,
    );
    return 0;
  }
  if (options.action === 'down') {
    const names = ['main', ...Object.keys(config.slots || {})].filter((name) =>
      runningPid(store, config, name),
    );
    if (!names.length) {
      console.log('No agent of this project is running.');
      return 0;
    }
    // Slots first, so the main agent does not also try to stop them.
    const slots = names.filter((name) => name !== 'main');
    const result = await stopAgents(store, config, slots);
    const main = names.includes('main') ? await stopAgents(store, config, ['main']) : { stopped: [], stillRunning: [] };
    const stopped = [...result.stopped, ...main.stopped];
    const left = [...result.stillRunning, ...main.stillRunning];
    console.log(`Stopped: ${stopped.join(', ') || 'none'}.${left.length ? ` Still running after 20 s: ${left.join(', ')} (try again, or pis --attach NAME).` : ''}`);
    return left.length ? 1 : 0;
  }
  const backend = sessionBackend(config.sessions);
  if (options.action === 'up') {
    const agents = options.agents !== undefined ? parseAgentsOption(options.agents) : parseAgents(config.autostart || []);
    if (agents.length) config = await declareSlots(store, config, agents);
    const mainPid = runningPid(store, config, 'main');
    if (!mainPid) {
      await startAgents(store, config, [{ name: 'main', agents: options.agents }], { backend });
      console.log(`The main agent starts in the background${agents.length ? ` and starts ${agents.map(({ name }) => name).join(', ')}` : ''}. Attach with pis --attach (${backend.detachHint}).`);
    } else {
      // The main agent runs (in a terminal or session): add the missing slots, tied to it.
      const started = await startAgents(store, config, agents, {
        backend,
        follow: { pid: mainPid, startTime: processIdentity(mainPid).startTime },
      });
      console.log(started.length ? `The main agent already runs; started ${started.join(', ')}.` : 'The main agent and its slots already run.');
    }
    return 0;
  }
  // attach
  const name = options.target;
  assert(name === 'main' || config.slots?.[name], `Unknown agent ${name}; pis --ps lists them.`);
  const session = sessionName(config, name);
  if (!(await backend.exists(session))) {
    const pid = runningPid(store, config, name);
    throw new Error(
      pid
        ? `${name} runs in a terminal of its own (pid ${pid}), not in the background.`
        : `${name} is not running.${sessionError(session) ? ` Its last background start failed: ${sessionError(session)}` : ''} Start it with pis --up${name === 'main' ? '' : ` (or pis --slot ${name})`}.`,
    );
  }
  console.error(`pis: attaching to ${name}; ${backend.detachHint}.`);
  return backend.attach(session);
}
