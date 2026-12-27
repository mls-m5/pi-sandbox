// Image-owned client: pis-remote [--no-sync] NAME COMMAND [ARGS...]
// Sends the request to the host's per-launch socket and prints the streamed output. The host
// copies the workspace and runs the command on the configured machine; nothing else crosses.
import net from 'node:net';
import path from 'node:path';

const USAGE =
  'usage: pis-remote [--no-sync] NAME COMMAND [ARGS...]\n  runs COMMAND on the configured remote machine NAME after copying your workspace there';

export function parseArgs(argv) {
  let sync = true;
  const args = [...argv];
  while (args[0]?.startsWith('--')) {
    const flag = args.shift();
    if (flag === '--no-sync') sync = false;
    else if (flag === '--help') return { help: true };
    else if (flag === '--') break;
    else throw new Error(`unknown option ${flag}\n${USAGE}`);
  }
  if (args.length < 2) throw new Error(USAGE);
  return { target: args[0], argv: args.slice(1), sync };
}

/** The folder relative to the workspace (project root or the slot's worktree). */
export function relativeFolder(cwd, workspace) {
  const relative = path.relative(workspace, cwd);
  if (relative.startsWith('..') || path.isAbsolute(relative))
    throw new Error(`run pis-remote from inside ${workspace} (now in ${cwd}).`);
  return relative || '.';
}

async function main() {
  const env = process.env;
  if (!env.PIS_REMOTE_SOCKET) throw new Error('no remote machines are configured for this project (remote in pis --edit).');
  const request = parseArgs(process.argv.slice(2));
  if (request.help) {
    console.log(`${USAGE}\nmachines: ${env.PIS_REMOTE_TARGETS || '(none)'}`);
    return 0;
  }
  const cwd = relativeFolder(process.cwd(), env.PIS_REMOTE_WORKSPACE || process.cwd());
  return new Promise((resolve) => {
    const socket = net.createConnection(env.PIS_REMOTE_SOCKET);
    let buffer = '';
    let code = 1;
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(`${JSON.stringify({ ...request, cwd })}\n`));
    socket.on('data', (chunk) => {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        let frame;
        try {
          frame = JSON.parse(line);
        } catch {
          continue;
        }
        if (frame.t === 'o' && typeof frame.d === 'string') process.stdout.write(frame.d);
        if (frame.t === 'x') {
          if (typeof frame.m === 'string') process.stderr.write(`pis-remote: ${frame.m}\n`);
          code = Number.isInteger(frame.c) ? frame.c : 1;
        }
      }
    });
    socket.on('error', (error) => {
      process.stderr.write(`pis-remote: cannot reach the host (${error.message}).\n`);
      resolve(1);
    });
    socket.on('close', () => resolve(code));
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'])
      process.on(signal, () => {
        socket.destroy(); // the host stops the remote command when the connection ends
        resolve(130);
      });
  });
}

if (import.meta.url === `file://${process.argv[1]}`)
  main().then(
    (code) => process.exit(code),
    (error) => {
      process.stderr.write(`pis-remote: ${error.message}\n`);
      process.exit(2);
    },
  );
