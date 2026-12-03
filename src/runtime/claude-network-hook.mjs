// Image-owned Claude Code hook (PostToolUse, UserPromptSubmit, Stop). It only READS the host-owned
// message socket (sender identity is fixed by the host) and hands queued messages to Claude as
// untrusted context. It never approves anything and is silent when there is nothing to deliver.
import net from 'node:net';

function request(socketPath, data) {
  return new Promise((resolve) => {
    const socket = net.createConnection(socketPath);
    let response = '';
    socket.setEncoding('utf8');
    socket.setTimeout(3000, () => socket.destroy());
    socket.on('connect', () => socket.end(`${JSON.stringify(data)}\n`));
    socket.on('data', (chunk) => {
      response += chunk;
      if (Buffer.byteLength(response) > 2 * 1024 * 1024) socket.destroy();
    });
    socket.on('end', () => {
      try {
        resolve(JSON.parse(response));
      } catch {
        resolve(undefined);
      }
    });
    socket.on('error', () => resolve(undefined));
    socket.on('close', () => resolve(undefined));
  });
}

/**
 * Hooks also fire for tool calls of Claude's subagents. Messages are for the main agent, and a
 * subagent's activity says nothing about whether the main agent is idle, so those are ignored.
 */
export function isSubagentHook(input) {
  return (
    (typeof input?.agent_id === 'string' && input.agent_id !== '') ||
    (typeof input?.transcript_path === 'string' && input.transcript_path.includes('/subagents/'))
  );
}

/** Pure mapping used by tests: hook event + received text -> hook JSON (or undefined). */
export function hookOutput(event, text) {
  if (event === 'Stop')
    // Keeps Claude working on the messages instead of going idle. Each message is delivered
    // once and the host rate limits senders, so this cannot loop without new messages.
    return { decision: 'block', reason: text };
  if (event === 'PostToolUse' || event === 'UserPromptSubmit')
    return { hookSpecificOutput: { hookEventName: event, additionalContext: text } };
  return undefined;
}

async function main() {
  const socketPath = process.env.PIS_NET_SOCKET;
  if (!socketPath) return;
  let input = '';
  for await (const chunk of process.stdin) {
    input += chunk;
    if (input.length > 1_000_000) return;
  }
  let event;
  try {
    const hook = JSON.parse(input);
    if (isSubagentHook(hook)) return;
    event = hook.hook_event_name;
  } catch {
    return;
  }
  const result = await request(socketPath, { op: 'receive' });
  const delivered = result?.ok && result.count > 0;
  // Idle/busy hint for the host's wake watcher: only a Stop with nothing to continue on is idle.
  await request(socketPath, { op: 'state', state: event === 'Stop' && !delivered ? 'idle' : 'busy' });
  if (!delivered) return;
  const output = hookOutput(event, result.text);
  // Flush the complete batch before main's explicit exit (large pipe writes are async).
  if (output)
    await new Promise((resolve, reject) => {
      process.stdout.write(`${JSON.stringify(output)}\n`, (error) =>
        error ? reject(error) : resolve(),
      );
    });
}

if (import.meta.url === `file://${process.argv[1]}`) main().then(() => process.exit(0));
