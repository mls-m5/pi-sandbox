// Remote machines for the agent's work (builds, tests) while the agent itself stays here.
// The host user configures targets (`remote` in the project configuration). Inside the sandbox
// `pis-remote NAME COMMAND...` asks the host over a per-launch socket; the host mirrors the
// agent's workspace to the target folder with rsync and runs the command there with ssh, using
// the host's SSH agent/keys, which never enter the container. Output streams back.
//
// This gives the agent a shell on that account: use a dedicated build account/machine.
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { assert, privateDir } from './util.js';
import { parseSshDestination, PUBLISH_NAME, sshOptions } from './host-publish.js';

const MAX_TARGETS = 8;
const MAX_ARGS = 256;
const MAX_REQUEST = 64 * 1024;
const MAX_CONCURRENT = 4;
const MARKER = '.pis-remote';
const UNSAFE_TEXT = /[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

/** Project configuration: { NAME: { to: "ssh://user@host/path", exclude?: [...], description? } } */
export function validateRemoteTargets(remote) {
  assert(
    remote && typeof remote === 'object' && !Array.isArray(remote),
    'remote must be an object of named machines.',
  );
  const names = Object.keys(remote);
  assert(names.length <= MAX_TARGETS, `remote allows at most ${MAX_TARGETS} machines.`);
  for (const name of names) {
    assert(PUBLISH_NAME.test(name), `remote.${name}: names use lowercase letters, digits and dashes.`);
    const target = remote[name];
    assert(
      target &&
        typeof target === 'object' &&
        !Array.isArray(target) &&
        Object.keys(target).every((key) => ['to', 'exclude', 'description'].includes(key)),
      `remote.${name} allows only to, exclude and description.`,
    );
    const destination = parseSshDestination(target.to);
    assert(
      destination.remotePath !== '.' && destination.remotePath.split('/').filter(Boolean).length >= 1,
      `remote.${name}.to must name a folder for pis (e.g. ssh://user@host/~/pis/project), not the home folder itself.`,
    );
    assert(
      target.exclude === undefined ||
        (Array.isArray(target.exclude) &&
          target.exclude.length <= 64 &&
          target.exclude.every(
            (item) => typeof item === 'string' && item.length > 0 && item.length <= 200 && !UNSAFE_TEXT.test(item),
          )),
      `remote.${name}.exclude must be a list of rsync patterns.`,
    );
    assert(
      target.description === undefined ||
        (typeof target.description === 'string' &&
          target.description.length <= 200 &&
          !UNSAFE_TEXT.test(target.description)),
      `remote.${name}.description must be a short single line.`,
    );
  }
}

export function remoteTargetsText(remote) {
  return Object.entries(remote)
    .map(([name, target]) => `${name}: ${target.to}${target.description ? ` - ${target.description}` : ''}`)
    .join('; ');
}

/** Remote folder of an agent: the target folder, or TARGET-slot-NAME for a slot. */
export function remoteFolder(destination, slot) {
  const base = destination.remotePath.replace(/\/+$/, '');
  return slot ? `${base}-slot-${slot}` : base;
}

const quote = (text) => `'${String(text).replaceAll("'", "'\\''")}'`;

/** The sandbox's request: a configured target, a workspace-relative folder and the command. */
export function validateRemoteRequest(data, remote) {
  assert(
    data &&
      typeof data === 'object' &&
      !Array.isArray(data) &&
      Object.keys(data).every((key) => ['target', 'cwd', 'argv', 'sync'].includes(key)),
    'Invalid remote request.',
  );
  assert(
    typeof data.target === 'string' && remote && Object.hasOwn(remote, data.target),
    `Unknown remote machine${typeof data.target === 'string' ? ` ${data.target.slice(0, 40)}` : ''}; configured: ${Object.keys(remote || {}).join(', ') || 'none'}.`,
  );
  const cwd = data.cwd === undefined ? '.' : data.cwd;
  assert(typeof cwd === 'string' && cwd.length <= 1024 && !cwd.includes('\0'), 'Invalid folder.');
  const normalized = path.posix.normalize(cwd);
  assert(
    !path.posix.isAbsolute(normalized) && normalized !== '..' && !normalized.startsWith('../'),
    'The folder must be inside the workspace.',
  );
  assert(
    Array.isArray(data.argv) &&
      data.argv.length >= 1 &&
      data.argv.length <= MAX_ARGS &&
      data.argv.every((arg) => typeof arg === 'string' && arg.length <= 16384 && !arg.includes('\0')),
    'Give a command, e.g. pis-remote NAME make test.',
  );
  assert(data.sync === undefined || typeof data.sync === 'boolean', 'Invalid sync flag.');
  return { target: data.target, cwd: normalized, argv: data.argv, sync: data.sync !== false };
}

function rsyncArguments(workspace, destination, folder, exclude, ssh) {
  const remoteHost = destination.user ? `${destination.user}@${destination.host}` : destination.host;
  return [
    '--recursive',
    '--links', // symlinks are copied as links, never followed
    '--perms',
    '--times',
    '--delete', // a mirror of the workspace; gitignored and excluded files on the far side stay
    '--protect-args',
    `--filter=P /${MARKER}`,
    '--filter=:- .gitignore',
    '--exclude=/.git',
    '--exclude=/.worktrees/',
    ...exclude.map((pattern) => `--exclude=${pattern}`),
    '-e',
    ssh,
    '--',
    `${workspace}/`,
    `${remoteHost}:${folder}/`,
  ];
}

/**
 * Per-launch socket server. workspace: the folder mirrored (project root, or a slot's worktree);
 * slot: names the slot's own remote folder. Programs are injectable for tests.
 */
export async function startRemoteServer(
  config,
  { workspace, slot, ssh = '/usr/bin/ssh', rsync = '/usr/bin/rsync', spawnImpl = spawn, hostHome = os.homedir() } = {},
) {
  validateRemoteTargets(config.remote);
  const directory = fs.mkdtempSync('/tmp/pis-remote-');
  privateDir(directory);
  const socketPath = path.join(directory, 'remote.sock');
  const prepared = new Set(); // remote folders checked/created in this launch
  const children = new Set();
  let running = 0;
  const env = { PATH: '/usr/bin:/bin', HOME: hostHome, TERM: 'dumb', LANG: 'C.UTF-8' };
  if (process.env.SSH_AUTH_SOCK) env.SSH_AUTH_SOCK = process.env.SSH_AUTH_SOCK;

  const runProgram = (program, args, onOutput) =>
    new Promise((resolve) => {
      const child = spawnImpl(program, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
      children.add(child);
      child.stdout?.on('data', (chunk) => onOutput(chunk));
      child.stderr?.on('data', (chunk) => onOutput(chunk));
      child.once('error', () => resolve(127));
      child.once('close', (code, signal) => {
        children.delete(child);
        resolve(code ?? 128 + (os.constants.signals[signal] || 1));
      });
      return child;
    });

  async function handle(request, send, cancelled) {
    const target = config.remote[request.target];
    const destination = parseSshDestination(target.to);
    const folder = remoteFolder(destination, slot);
    const remoteHost = destination.user ? `${destination.user}@${destination.host}` : destination.host;
    const sshArgs = sshOptions(destination, hostHome);
    if (!prepared.has(folder)) {
      // Never mirror (with --delete) into a folder that has other content: pis marks its own.
      const check = `set -e; d=${quote(folder)}; if [ -e "$d" ] && [ ! -e "$d/${MARKER}" ] && [ -n "$(ls -A "$d" 2>/dev/null)" ]; then echo "pis: $d exists, is not empty and was not created by pis; refusing to mirror into it." >&2; exit 3; fi; mkdir -p "$d"; touch "$d/${MARKER}"`;
      const code = await runProgram(ssh, [...sshArgs, '-T', remoteHost, '--', check], (chunk) => send({ t: 'o', d: chunk.toString('utf8') }));
      if (cancelled()) return;
      if (code !== 0) return send({ t: 'x', c: code, m: code === 3 ? undefined : `ssh to ${request.target} failed (exit ${code}); check that its host key is in ~/.ssh/known_hosts and your key works.` });
      prepared.add(folder);
    }
    if (request.sync) {
      const code = await runProgram(
        rsync,
        rsyncArguments(workspace, destination, folder, target.exclude || [], [ssh, ...sshArgs].join(' ')),
        (chunk) => send({ t: 'o', d: chunk.toString('utf8') }),
      );
      if (cancelled()) return;
      if (code !== 0) return send({ t: 'x', c: code, m: `Copying the workspace to ${request.target} failed (rsync exit ${code}); the command was not run.` });
    }
    const dir = request.cwd === '.' ? folder : `${folder}/${request.cwd}`;
    // -tt: the remote command gets a terminal, so ending the connection (Ctrl-C) also ends it there.
    const command = `cd ${quote(dir)} && exec ${request.argv.map(quote).join(' ')}`;
    const code = await runProgram(ssh, [...sshArgs, '-tt', '-o', 'LogLevel=ERROR', remoteHost, '--', command], (chunk) =>
      send({ t: 'o', d: chunk.toString('utf8').replaceAll('\r\n', '\n') }),
    );
    if (!cancelled()) send({ t: 'x', c: code });
  }

  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    let data = '';
    let handled = false;
    let closed = false;
    socket.setEncoding('utf8');
    socket.on('error', () => {});
    socket.once('close', () => {
      closed = true;
    });
    const send = (frame) => {
      if (!closed && !socket.destroyed) socket.write(`${JSON.stringify(frame)}\n`);
    };
    socket.on('data', async (chunk) => {
      if (handled) {
        if (chunk.includes('"cancel"')) for (const child of children) child.kill('SIGTERM');
        return;
      }
      data += chunk;
      if (data.length > MAX_REQUEST) return socket.destroy();
      if (!data.includes('\n')) return;
      handled = true;
      let request;
      try {
        request = validateRemoteRequest(JSON.parse(data.slice(0, data.indexOf('\n'))), config.remote);
      } catch (error) {
        send({ t: 'x', c: 2, m: error.message });
        return socket.end();
      }
      if (running >= MAX_CONCURRENT) {
        send({ t: 'x', c: 2, m: `At most ${MAX_CONCURRENT} remote commands run at once.` });
        return socket.end();
      }
      running++;
      try {
        await handle(request, send, () => closed);
      } catch (error) {
        send({ t: 'x', c: 1, m: `pis-remote failed: ${error.message}` });
      } finally {
        running--;
        socket.end();
      }
    });
    socket.once('close', () => {
      // The client went away (Ctrl-C, tool timeout): stop what runs for it.
      if (handled) for (const child of children) child.kill('SIGTERM');
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.off('error', reject);
      resolve();
    });
  });
  fs.chmodSync(socketPath, 0o600);
  return {
    directory,
    async close() {
      for (const child of children) child.kill('SIGTERM');
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(directory, { recursive: true, force: true });
    },
  };
}

export const REMOTE_HELP = (text) =>
  `[pis] Remote machines for heavy work (builds, tests): ${text}. Run \`pis-remote NAME COMMAND [ARGS...]\` from your workspace; pis copies your workspace to that machine first (without .git and gitignored files; build output there is kept) and runs the command there, from the same relative folder, printing its output and exit code. Add --no-sync to skip the copy. Files are copied only to the machine, never back. Edit files here, not over pis-remote. Use it for slow or heavy commands; quick ones can run here.`;
