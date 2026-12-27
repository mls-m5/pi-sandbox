// Host-approved publishing of a project folder to an ssh:// destination with rsync.
// The targets (source folder, destination, delete flag) are host configuration; the sandbox can
// only name one of them and give an untrusted reason. The host stops the sandbox, shows exactly
// what will be copied where, asks for a fresh two-digit code and then runs rsync itself with the
// host user's SSH agent/keys, which never enter the container.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { assert, within } from './util.js';

const RSYNC = '/usr/bin/rsync';
const SSH = '/usr/bin/ssh';
export const PUBLISH_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;
const MAX_TARGETS = 16;
const MAX_FILES = 200_000;
const UNSAFE_TEXT = /[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

/**
 * ssh://[user@]host[:port]/absolute/path or ssh://[user@]host[:port]/~/path-in-home.
 * Strict character sets: nothing reaches a shell, and no option-looking user/host.
 */
export function parseSshDestination(input) {
  assert(typeof input === 'string' && input.length <= 1024, 'Publish destination is invalid.');
  const match =
    /^ssh:\/\/(?:([A-Za-z0-9._][A-Za-z0-9._-]{0,63})@)?([A-Za-z0-9][A-Za-z0-9.-]{0,252}|\[[0-9A-Fa-f:]{2,39}\])(?::([1-9][0-9]{0,4}))?(\/[A-Za-z0-9._~+/-]*)$/.exec(
      input,
    );
  assert(
    match,
    'Publish destination must look like ssh://user@host/path/to/folder (optional :port; letters, digits and ._~+-/ in the path).',
  );
  const [, user, host, port, rawPath] = match;
  assert(!port || Number(port) <= 65535, 'Publish destination port is invalid.');
  const segments = rawPath.split('/').slice(1);
  assert(
    segments.every((segment) => segment !== '.' && segment !== '..'),
    'Publish destination path must not contain . or .. segments.',
  );
  const home = segments[0] === '~';
  assert(!segments.slice(1).includes('~'), 'Publish destination may use ~ (the remote home) only first in the path.');
  const remotePath = home ? segments.slice(1).join('/') || '.' : rawPath;
  assert(remotePath !== '/', 'Publish destination must not be the remote root folder.');
  return { user, host, port: port ? Number(port) : undefined, remotePath, url: input };
}

function validateFrom(from) {
  assert(
    typeof from === 'string' &&
      from.length > 0 &&
      from.length <= 512 &&
      !path.isAbsolute(from) &&
      !UNSAFE_TEXT.test(from),
    'publish.*.from must be a relative folder in the project.',
  );
  const normalized = path.posix.normalize(from).replace(/\/$/, '');
  assert(
    normalized === from.replace(/\/$/, '') &&
      normalized !== '..' &&
      !normalized.startsWith('../'),
    'publish.*.from must be a normalized folder inside the project (no .. segments).',
  );
  return normalized;
}

/** Project configuration: { NAME: { from, to, delete? } }. */
export function validatePublishTargets(publish) {
  assert(
    publish && typeof publish === 'object' && !Array.isArray(publish),
    'publish must be an object of named targets.',
  );
  const names = Object.keys(publish);
  assert(names.length <= MAX_TARGETS, `publish allows at most ${MAX_TARGETS} targets.`);
  for (const name of names) {
    assert(PUBLISH_NAME.test(name), `publish.${name}: names use lowercase letters, digits and dashes (max 32).`);
    const target = publish[name];
    assert(
      target &&
        typeof target === 'object' &&
        !Array.isArray(target) &&
        Object.keys(target).every((key) => ['from', 'to', 'delete', 'description'].includes(key)),
      `publish.${name} allows only from, to, delete and description.`,
    );
    validateFrom(target.from);
    parseSshDestination(target.to);
    assert(
      target.delete === undefined || typeof target.delete === 'boolean',
      `publish.${name}.delete must be true or false.`,
    );
    assert(
      target.description === undefined ||
        (typeof target.description === 'string' &&
          target.description.length <= 200 &&
          !UNSAFE_TEXT.test(target.description)),
      `publish.${name}.description must be a short single line.`,
    );
  }
}

/** The sandbox's proposal: only a configured target name and a reason. */
export function validatePublishRequest(data, config) {
  assert(
    data &&
      data.type === 'publish' &&
      Object.keys(data).every((key) => ['type', 'target', 'reason'].includes(key)),
    'Invalid publish request.',
  );
  assert(
    typeof data.target === 'string' &&
      PUBLISH_NAME.test(data.target) &&
      config.publish &&
      Object.hasOwn(config.publish, data.target),
    'Unknown publish target.',
  );
  assert(
    typeof data.reason === 'string' &&
      data.reason.trim().length > 0 &&
      data.reason.length <= 500 &&
      !UNSAFE_TEXT.test(data.reason),
    'Invalid reason.',
  );
  return { type: 'publish', target: data.target, reason: data.reason.trim() };
}

/** Regular files and bytes that rsync will send; symlinks and special files are skipped. */
function survey(dir) {
  let files = 0,
    bytes = 0,
    skipped = 0;
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile()) {
        files++;
        bytes += fs.lstatSync(full).size;
        assert(files <= MAX_FILES, `Publish source has more than ${MAX_FILES} files.`);
      } else skipped++;
    }
  }
  return { files, bytes, skipped };
}

/**
 * ssh arguments (without the program): the same hardening as the host Git push. No host ssh
 * config, aliases, proxies or forwardings; a known host key and the host's agent/default
 * identities are required.
 */
export function sshOptions(destination, hostHome = os.homedir()) {
  const knownHosts = path.join(hostHome, '.ssh', 'known_hosts');
  assert(!/['"\s\\]/.test(knownHosts), 'Host home path must not contain quotes, spaces or backslashes.');
  return [
    '-F', '/dev/null',
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=yes',
    '-o', 'ClearAllForwardings=yes',
    '-o', 'PermitLocalCommand=no',
    '-o', 'ProxyCommand=none',
    '-o', 'ProxyJump=none',
    '-o', `UserKnownHostsFile=${knownHosts}`,
    ...(destination.port ? ['-p', String(destination.port)] : []),
  ];
}

function sshCommand(destination, hostHome) {
  return [SSH, ...sshOptions(destination, hostHome)].join(' ');
}

/** rsync argument array (exported for tests). Trailing slash: copy the folder's contents. */
export function rsyncArgs(source, destination, { deleteExtra = false, hostHome = os.homedir() } = {}) {
  const remoteHost = destination.user ? `${destination.user}@${destination.host}` : destination.host;
  return [
    '--recursive',
    '--times',
    '--chmod=D755,F644',
    '--protect-args',
    '--human-readable',
    '--itemize-changes',
    ...(deleteExtra ? ['--delete'] : []),
    '-e',
    sshCommand(destination, hostHome),
    '--',
    `${source}/`,
    `${remoteHost}:${destination.remotePath}${destination.remotePath.endsWith('/') ? '' : '/'}`,
  ];
}

export function preparePublish(config, proposal, { spawnImpl = spawn, rsync = RSYNC } = {}) {
  const target = config.publish?.[proposal.target];
  assert(target, 'Unknown publish target.');
  const destination = parseSshDestination(target.to);
  const root = fs.realpathSync(config.root);
  const source = path.resolve(root, validateFrom(target.from));
  assert(
    within(root, source) || source === root,
    'Publish source must be inside the registered project.',
  );
  let real;
  try {
    real = fs.realpathSync(source);
  } catch {
    throw new Error(`Publish source ${target.from} does not exist.`);
  }
  assert(real === source, 'Publish source must not be or pass through a symlink.');
  assert(fs.statSync(source).isDirectory(), 'Publish source must be a folder.');
  assert(fs.existsSync(rsync), `Publishing needs rsync on the host (${rsync}) and on the server.`);
  const counts = survey(source);
  // rsync runs from inside the folder on "./": after the approval the source is checked again,
  // because slots may change the project folder while the user reads the dialog.
  const args = rsyncArgs('.', destination, { deleteExtra: target.delete === true });
  const recheck = () => {
    let now;
    try {
      now = fs.realpathSync(source);
    } catch {
      now = undefined;
    }
    assert(
      now === source && fs.lstatSync(source).isDirectory(),
      'The publish source changed after the approval (now missing or a symlink); nothing was copied.',
    );
  };
  return {
    name: proposal.target,
    reason: proposal.reason,
    from: target.from,
    source,
    url: target.to,
    deleteExtra: target.delete === true,
    ...counts,
    async run() {
      const env = { PATH: '/usr/bin:/bin', HOME: os.homedir() };
      if (process.env.SSH_AUTH_SOCK) env.SSH_AUTH_SOCK = process.env.SSH_AUTH_SOCK;
      recheck();
      return new Promise((resolve, reject) => {
        const child = spawnImpl(rsync, args, { cwd: source, env, stdio: 'inherit' });
        child.once('error', () => reject(new Error('Cannot start rsync on the host.')));
        child.once('exit', (code) =>
          code === 0
            ? resolve()
            : reject(new Error(`rsync exited with ${code}; the destination may be partly updated. No automatic retry was made.`)),
        );
      });
    },
  };
}

function size(bytes) {
  const units = ['B', 'KiB', 'MiB', 'GiB'];
  let value = bytes,
    unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${unit ? value.toFixed(1) : value} ${units[unit]}`;
}

export async function approvePublish(
  publish,
  { input = process.stdin, output = process.stderr, code = String(randomInt(10, 100)) } = {},
) {
  const color =
    Boolean(output.isTTY) && process.env.NO_COLOR === undefined && process.env.TERM !== 'dumb';
  const style = (text, sgr) => (color ? `\x1b[${sgr}m${text}\x1b[0m` : text);
  const width = Number.isFinite(output.columns) ? Math.max(1, Math.min(500, output.columns)) : 80;
  const rule = style('─'.repeat(width), '31');
  output.write(
    `\n${rule}\n${style('pis · Publish approval', '1')}\n\nTarget: ${publish.name}\nFrom: ${publish.from}/ (${publish.source})\n${style('To:', '1')} ${publish.url}\nFiles: ${publish.files} (${size(publish.bytes)})${publish.skipped ? `, ${publish.skipped} symlink(s)/special file(s) skipped` : ''}\n${publish.deleteExtra ? style('Files on the server that are not in the folder WILL BE DELETED (delete: true).', '1;31') : 'Existing files on the server are overwritten; nothing is deleted.'}\n\n${style('Reason supplied by the sandbox (untrusted):', '2')}\n  ${publish.reason}\n\nrsync runs on the host with your SSH agent/keys (strict host-key check, no ssh config).\nAfter success the agent restarts and continues (uses model tokens).\n${rule}\n`,
  );
  const prompt = createInterface({ input, output });
  try {
    return (
      (
        await prompt.question(
          `Type ${style(code, '1;36')} to publish (Enter or any other answer declines): `,
        )
      ).trim() === code
    );
  } finally {
    prompt.close();
  }
}
