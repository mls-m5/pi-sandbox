// Generated beside project.json so JSON-aware editors can describe new fields.
import { DEFAULT_EXTENSIONS } from './extensions.js';
export const SCHEMA_REFERENCE = './project.schema.json';
export const HINTS = {
  credentials:
    'New projects default to openai-codex host OAuth. Use pis --login openai|berget|mistral|anthropic|custom|ollama, then select that provider (ollama is keyless host-loopback only); its matching host profile is used automatically. No keys/environment-key sources belong in project configuration. Omit proxy for credential-free launches. Direct credential forwarding is disabled; env must be []. Examples below are inert.',
  extensions:
    'Pi install sources baked into the image, e.g. npm:pi-web-access@0.40.0. Use [] to disable defaults. Changes rebuild the image; no source paths or -e flags are needed.',
  updates:
    'Opt in once with pis --updates on (or all to include exact npm pins, or latest to also follow Pi minor releases). Only tested Pi patch/npm image updates activate on later launches. Off freezes the current managed release; rollback disables automatic updates.',
  network:
    'Optional message network: give projects the same network name (see examples.network). Running terminal Pi sessions receive messages automatically unless networkPush is false. Incoming messages can use model tokens; an idle Claude with queued messages is restarted unless networkWake is false. Delete network for no messaging. See docs/network.md.',
  image:
    'packages are apt names; extraInstructions are trusted single-line RUN instructions. Never put credentials here.',
  mounts:
    'Explicit extra directories at identical absolute paths. Access defaults to read-only. The project root is already shared read-write.',
  examples:
    'Documentation only: copy a value into its active field to enable it. Missing defaults/hints are restored and JSON is formatted when loaded or saved with pis --edit.',
};

export const PROJECT_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  title: 'pis project configuration',
  type: 'object',
  additionalProperties: false,
  required: ['version', 'id', 'root', 'image', 'mounts', 'credentials', 'extensions'],
  properties: {
    $schema: { const: SCHEMA_REFERENCE },
    version: { const: 1 },
    agent: {
      enum: ['pi', 'claude'],
      default: 'pi',
      description:
        'claude runs official Claude Code with separate state. Its subscription token stays on the host (pis --login claude) and is added by a Claude-only host proxy; credentials.proxy remains Pi-only.',
    },
    network: {
      type: 'string',
      pattern: '^[a-z0-9][a-z0-9-]{0,31}$',
      description:
        'Optional message network. Projects with the same name can exchange short messages. A running terminal Pi reacts automatically unless networkPush is false; this can use model tokens. Omit network for no messaging. Example: "team-a".',
    },
    claudeModel: {
      type: 'string',
      default: 'opus',
      description:
        'Claude only: model passed as --model at every start, e.g. "opus", "sonnet", "opus[1m]" or a full model ID. "default" leaves the choice to Claude Code. A --model after -- wins for one launch; /model inside Claude lasts until the next start.',
    },
    claudeDisableAttribution: {
      type: 'boolean',
      default: true,
      description:
        'Claude only: refresh attribution.commit/pr as empty strings and attribution.sessionUrl as false in sandbox user settings before each launch. Set false to leave settings untouched; previously written values remain until you edit sandbox Claude settings.',
    },
    environment: {
      type: 'string',
      pattern: '^[a-z0-9][a-z0-9-]{0,31}$',
      description:
        'Optional shared environment (pis --env-use NAME). Image packages, extraInstructions and extensions then come from the environment (pis --env-edit NAME); this project\'s own image and extensions are kept but unused until pis --env-leave.',
    },
    hostGitIdentity: {
      type: 'boolean',
      default: true,
      description:
        'Give the sandbox the host global Git user.name/user.email as lowest-precedence defaults, refreshed at each launch. A sandbox ~/.gitconfig or repository setting overrides them. Nothing else from the host Git configuration is copied. Set false to disable.',
    },
    slots: {
      type: 'object',
      description:
        'Optional agent slots: extra agents in this project folder, started with pis --slot NAME (created here automatically). Each slot has its own sessions/history, talks only to the main agent and cannot request apt packages. See docs/slots.md.',
      additionalProperties: {
        type: 'object',
        additionalProperties: false,
        properties: {
          role: { type: 'string', maxLength: 2000, description: 'Role text added to the slot agent\'s system prompt.' },
          write: {
            type: 'array',
            items: { type: 'string' },
            description: 'Folders (relative to the project) the slot may write. When set, the rest of the project is mounted read-only except .git. Omit for full write access.',
          },
          agent: { enum: ['pi', 'claude'], description: 'Agent for this slot; defaults to the project agent.' },
          worktree: {
            type: 'boolean',
            default: true,
            description: 'Own Git worktree .worktrees/NAME on branch slot/NAME (created inside the slot\'s container from the current HEAD; reused when it exists). The slot starts there; the folder stays writable even with a write list. false: work in the project folder.',
          },
          remote: {
      type: 'object',
      description:
        'Machines for heavy work (builds, tests). Inside the sandbox, pis-remote NAME COMMAND copies the agent\'s workspace to the machine (rsync over ssh, without .git and gitignored files, mirror into a folder pis marks as its own) and runs COMMAND there with your SSH keys, which never enter the container. The agent gets a shell on that account: use a dedicated build account. Example: { "bygg": { "to": "ssh://mattias@byggdator/~/pis/proj" } }. See docs/remote.md.',
      additionalProperties: {
        type: 'object',
        additionalProperties: false,
        required: ['to'],
        properties: {
          to: { type: 'string', pattern: '^ssh://', description: 'ssh://[user@]host[:port]/folder (or /~/folder in the home). Slots use FOLDER-slot-NAME. The host key must be in ~/.ssh/known_hosts; rsync is needed on both sides.' },
          exclude: { type: 'array', items: { type: 'string' }, description: 'Extra rsync exclude patterns, e.g. ["node_modules/"].' },
          description: { type: 'string', description: 'Shown to the agent.' },
        },
      },
    },
    autostart: {
      type: 'array',
      maxItems: 16,
      items: { type: 'string', pattern: '^([a-z]+:[0-9]{1,2}|[a-z0-9][a-z0-9-]{0,15})$' },
      description:
        'Agent slots that start in the background when the main agent starts, and stop when it ends. Entries are slot names or TYPE:COUNT (pi, codex = pi, claude), e.g. ["claude:1", "codex:2", "web"]; claude:2 means slots claude-1 and claude-2, created on first use. pis --agents replaces the list for one launch; pis --up starts the main agent in the background too. Attach with pis --attach NAME. Needs dtach or tmux. See docs/background.md.',
    },
    sessions: {
      enum: ['auto', 'dtach', 'tmux', 'matmux'],
      default: 'auto',
      description: 'Program for background agents: dtach (keeps your terminal\'s own scrolling), tmux, matmux (matterm, needs matmux scripting support), or auto (dtach, else tmux).',
    },
    ports: {
            type: 'array',
            maxItems: 32,
            items: {
              anyOf: [
                { type: 'integer', minimum: 1024, maximum: 65535 },
                { type: 'string', pattern: '^(lan:)?[0-9]{1,5}(:[0-9]{1,5})?$' },
              ],
            },
            description: 'Ports for this slot (same syntax as the top-level ports; the main agent\'s ports are not used by slots).',
          },
        },
      },
    },
    ports: {
      type: 'array',
      maxItems: 32,
      items: {
        anyOf: [
          { type: 'integer', minimum: 1024, maximum: 65535 },
          { type: 'string', pattern: '^(lan:)?[0-9]{1,5}(:[0-9]{1,5})?$' },
        ],
      },
      description:
        'Ports you can open from this computer while the agent runs, e.g. [5173, "8080:3000", "lan:8000"]. PORT = same number on both sides; HOST:CONTAINER = your port first, then the container\'s (like podman/docker -p). Bound to 127.0.0.1 (http://localhost:PORT); "lan:" also allows other computers on your network. The agent is told to serve on 0.0.0.0. pis --ports adds ports for one launch. See docs/ports.md.',
    },
    publish: {
      type: 'object',
      description:
        'Named publish targets the agent may REQUEST with request_host_publish (it can only name one). The host stops the agent, shows folder, destination, file count and delete mode, and asks for a two-digit code; then rsync runs on the host with your SSH agent/keys (strict known_hosts, no ssh config). Example: { "site": { "from": "dist", "to": "ssh://deploy@example.com/var/www/site" } }. See docs/host-actions.md.',
      propertyNames: { pattern: '^[a-z0-9][a-z0-9-]{0,31}$' },
      additionalProperties: {
        type: 'object',
        additionalProperties: false,
        required: ['from', 'to'],
        properties: {
          from: { type: 'string', description: 'Folder in the project, relative (for example "dist"). Its contents are copied; symlinks are skipped.' },
          to: { type: 'string', pattern: '^ssh://', description: 'ssh://[user@]host[:port]/absolute/path or ssh://host/~/path-in-home. The host key must already be in ~/.ssh/known_hosts. rsync is needed on both sides.' },
          delete: { type: 'boolean', default: false, description: 'Also delete files on the server that are not in the folder (rsync --delete). Shown in red in the approval.' },
          description: { type: 'string', description: 'Shown to the agent in the tool description.' },
        },
      },
    },
    sharedTools: {
      type: 'boolean',
      default: true,
      description:
        'Mount a shared toolchain folder at /pis/tools (for large downloads such as emsdk). Writable for the main agent (in a shared environment: its owners), read-only for slots and followers. Each tool may ship /pis/tools/NAME/env.sh, which every bash sources. Set false to disable. See docs/shared-tools.md.',
    },
    shadowStatsAccess: {
      type: 'boolean',
      default: false,
      description:
        'Only pism: allow the main Pi agent to read aggregate shadow statistics for this run and across all projects in the registry. This JavaScript CLI preserves the setting but grants no access.',
    },
    keepGoing: {
      type: 'boolean',
      default: false,
      description:
        'Claude and Pi/Codex: whenever the agent stops, ask it to continue until its reply ends with a line PIS-DONE (task done; only with no unfinished items on its task list) or PIS-ASK (it needs your answer or input; the first time pis asks it to do other work meanwhile, the second stops). PIS-WAIT idles only while its own background agents or shells run (Claude). Pi gets a todo_write task-list tool for this. At most 20 continuations in a row; your own prompt resets the count. Uses model tokens. Same as pis --keep-going for one launch.',
    },
    codexCompactTokens: {
      oneOf: [{ type: 'integer', minimum: 20000, maximum: 2000000 }, { const: false }],
      description:
        'Codex projects: compact the conversation before it reaches this many tokens, for models whose context window would otherwise pass it. Left out: 22000 below each model\'s price limit from Pi\'s model list (272k for current GPT models, so GPT-6.2 Sol and other 500k models compact from 250k; 272k models such as Astra keep Pi\'s own limit, which is already lower). false: Pi\'s own limits. Your own entries in the sandbox Pi settings.json win.',
    },
    extensionDefaults: {
      oneOf: [{ type: 'integer', minimum: 1 }, { const: false }],
      description:
        'How many rounds of pis default Pi extensions this project has seen. When pis adds a new default (e.g. pi-codex-tools), the main agent\'s next start adds it once to "extensions" and raises this number, so removing it there keeps it removed. false: never add new defaults. Missing in older projects means 1.',
    },
    wait: {
      type: 'boolean',
      default: false,
      description:
        'On a usage limit, wait for the reset and continue by itself, at every normal start (main agent and background slots): Codex projects get --auto-wait-codex (the host confirms the quota is spent, waits until 5 min after the reset, then sends one continuation), Claude gets --wait-claude. Launches where it cannot run (print mode, --exec, no terminal) start without it. Same as pis --wait for one launch. Uses model quota when it continues.',
    },
    networkPush: {
      type: 'boolean',
      default: true,
      description:
        'With network set, a running terminal Pi checks for messages automatically. An idle Pi can start a model turn and use tokens. Set false to disable live delivery. No effect in Claude Code, print, or web RPC mode.',
    },
    networkWake: {
      type: 'boolean',
      default: true,
      description:
        'Claude only, with network and networkPush: when Claude has been idle at its prompt for about a minute and messages are queued, pis stops it and restarts it with --continue so it reads them. Any text you were typing is lost and a model turn is used. Set false to disable.',
    },
    id: {
      type: 'string',
      pattern: '^[a-z0-9]{5}$',
      description: 'Managed project identity; do not edit.',
    },
    name: { type: 'string', pattern: '^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$' },
    root: {
      type: 'string',
      description: 'Canonical project root; use pis --relocate to change it.',
    },
    image: {
      type: 'object',
      additionalProperties: false,
      properties: {
        packages: {
          type: 'array',
          items: { type: 'string' },
          default: [],
          description: 'Additional apt packages.',
        },
        extraInstructions: {
          type: 'array',
          items: { type: 'string' },
          default: [],
          description:
            'Trusted single-line RUN instructions, without continuation or build mounts.',
        },
      },
    },
    mounts: {
      type: 'array',
      default: [],
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['source'],
        properties: {
          source: { type: 'string' },
          access: { enum: ['read-only', 'read-write'], default: 'read-only' },
        },
      },
    },
    credentials: {
      type: 'object',
      additionalProperties: false,
      description: HINTS.credentials,
      properties: {
        env: {
          type: 'array',
          maxItems: 0,
          default: [],
          description: 'Must be empty. Real credentials are available only to the host proxy.',
        },
        proxy: {
          type: 'object',
          additionalProperties: false,
          required: ['provider'],
          properties: {
            provider: {
              enum: ['openai', 'berget', 'mistral', 'anthropic', 'custom', 'ollama', 'openai-codex'],
              description: 'API-key, host OAuth or explicitly configured local Ollama proxy.',
            },
            profile: {
              enum: ['openai', 'berget', 'mistral', 'anthropic', 'custom', 'ollama'],
              description:
                'Optional legacy alias matching the provider; login profile is selected automatically. Never stores a key.',
            },
            models: {
              type: 'array',
              items: { type: 'string' },
              default: [],
              description:
                'Exact model allowlist; empty allows any model except Ollama, which defaults to its configured host-profile models.',
            },
            discoverModels: {
              type: 'boolean',
              default: true,
              description:
                'Berget only: fetch the public catalogue once at launch, without credentials. False uses bundled chat models.',
            },
            modelOverrides: {
              type: 'object',
              maxProperties: 100,
              description:
                'Berget only: explicit model metadata, not a request allowlist. Set both token limits from verified provider information.',
              propertyNames: { pattern: '^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,127}$' },
              additionalProperties: {
                type: 'object',
                additionalProperties: false,
                required: ['contextWindow', 'maxTokens'],
                properties: {
                  contextWindow: { type: 'integer', minimum: 1, maximum: 10000000 },
                  maxTokens: { type: 'integer', minimum: 1, maximum: 10000000 },
                  reasoning: { type: 'boolean' },
                  input: {
                    type: 'array',
                    minItems: 1,
                    maxItems: 2,
                    uniqueItems: true,
                    items: { enum: ['text', 'image'] },
                    contains: { const: 'text' },
                  },
                },
              },
            },
            maxRequests: { type: 'integer', minimum: 1, maximum: 100000, default: 1000 },
            maxConcurrent: { type: 'integer', minimum: 1, maximum: 64, default: 4 },
          },
          allOf: [
            {
              if: { properties: { provider: { const: 'openai-codex' } } },
              then: { not: { required: ['profile'] } },
            },
            {
              if: { properties: { provider: { not: { const: 'berget' } } } },
              then: {
                not: {
                  anyOf: [{ required: ['discoverModels'] }, { required: ['modelOverrides'] }],
                },
              },
            },
          ],
        },
      },
    },
    updates: {
      type: 'object',
      additionalProperties: false,
      description: HINTS.updates,
      properties: {
        enabled: { type: 'boolean', default: false },
        includePinnedExtensions: {
          type: 'boolean',
          default: false,
          description:
            'Explicit consent to follow compatible updates of exact image npm pins without rewriting their declared sources.',
        },
        piMinor: {
          type: 'boolean',
          default: false,
          description:
            'Also follow new Pi minor releases of the same major (e.g. 1.10 -> 1.11), not only patches; set by pis --updates latest. Same 7-day minimum age, separate build and probe, activation at a later launch.',
        },
      },
    },
    extensions: {
      type: 'array',
      uniqueItems: true,
      default: DEFAULT_EXTENSIONS,
      description: HINTS.extensions,
      items: { type: 'string', pattern: '^npm:' },
    },
    examples: { type: 'object', description: 'Inert examples; never executed or mounted.' },
    hints: {
      type: 'object',
      additionalProperties: false,
      description: 'Wrapper-generated documentation.',
      properties: Object.fromEntries(
        Object.entries(HINTS).map(([key, value]) => [key, { type: 'string', default: value }]),
      ),
    },
  },
};
