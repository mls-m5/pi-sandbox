// Image-owned Claude Code hook for keepGoing (SessionStart, UserPromptSubmit, Stop).
// When Claude tries to stop, it is asked to continue unless its last reply ends with the stop
// word. It touches no host socket and can approve nothing; it only reads Claude's own transcript.
// Bounded: at most PIS_KEEP_GOING_MAX consecutive continuations without a user prompt.
import fs from 'node:fs';
import path from 'node:path';

export const STOP_WORD = 'PIS-DONE';
export const WAIT_WORD = 'PIS-WAIT';
export const DEFAULT_MAX = 20;
const COUNTER_DIR = '/tmp/pis-keep-going';

export const START_CONTEXT = `[pis keep-going] This session runs in keep-going mode: when you stop, pis asks you to continue. When the whole task is done and verified, or you cannot continue without the user's answer, end your reply with a final line containing exactly ${STOP_WORD} (and ask your question above it). If you are only waiting for background work you started that will notify you when it finishes (subagents, background tasks), end with a final line containing exactly ${WAIT_WORD} instead of sleeping.`;
export const CONTINUE_REASON = `[pis keep-going] Do not stop yet. If anything in the task remains (implementation, tests, verification, cleanup, committing), continue working on it now. When the whole task is done and verified, or you cannot continue without the user's answer, end your reply with a final line containing exactly ${STOP_WORD}. If you are only waiting for background work you started that will notify you when it finishes (subagents, background tasks), end with a final line containing exactly ${WAIT_WORD} instead of sleeping.`;

/** The last non-empty line of the reply is exactly the stop word (quotes elsewhere do not count). */
function lastLine(text) {
  if (typeof text !== 'string') return undefined;
  const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
  return lines.at(-1)?.replace(/^[`*_]+|[`*_]+$/g, '');
}

export function saysDone(text) {
  return lastLine(text) === STOP_WORD;
}

/** Waiting for its own background work (subagents/tasks), which wakes it when done. */
export function saysWaiting(text) {
  return lastLine(text) === WAIT_WORD;
}

// API/usage-limit failures must stop; pushing on would only burn requests.
const FAILURE = /^(API Error|Claude AI usage limit|.*usage limit reached|.*rate limit)/i;

function assistantText(entry) {
  const message = entry?.message;
  if (entry?.type !== 'assistant' || !message) return undefined;
  // Claude Code records failed requests (usage limits, overload) as synthetic assistant entries.
  if (entry.isApiErrorMessage === true || message.model === '<synthetic>') return 'API Error (synthetic)';
  if (typeof message.content === 'string') return message.content;
  if (!Array.isArray(message.content)) return undefined;
  const texts = message.content.filter((part) => part?.type === 'text').map((part) => part.text);
  return texts.length ? texts.join('\n') : undefined;
}

/** Last assistant text from a Claude transcript (JSONL); reads only the file's tail. */
export function lastAssistantText(file, maxBytes = 2 * 1024 * 1024) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const length = Math.min(size, maxBytes);
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, size - length);
    const lines = buffer.toString('utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].trim()) continue;
      let entry;
      try {
        entry = JSON.parse(lines[i]);
      } catch {
        continue;
      }
      const text = assistantText(entry);
      if (text !== undefined) return text;
    }
  } catch {
    /* Unreadable transcript: no text. */
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  return undefined;
}

/**
 * Pure decision used by tests: hook input + last reply + consecutive count -> hook output and the
 * new count. Unknown text never forces a continuation (fail towards stopping, not spending).
 */
export function decide({ event, text, count = 0, max = DEFAULT_MAX }) {
  if (event === 'SessionStart')
    return { count: 0, output: { hookSpecificOutput: { hookEventName: event, additionalContext: START_CONTEXT } } };
  if (event === 'UserPromptSubmit') return { count: 0 };
  if (event !== 'Stop') return { count };
  if (text === undefined || saysDone(text) || FAILURE.test(text.trim())) return { count: 0 };
  // Allowed to idle without a continuation; the count is kept, so waiting is not a way around it.
  if (saysWaiting(text)) return { count };
  if (count >= max) return { count: 0, output: { systemMessage: `pis keep-going: stopped after ${max} continuations without ${STOP_WORD}.` } };
  return { count: count + 1, output: { decision: 'block', reason: CONTINUE_REASON } };
}

function counterFile(sessionId) {
  return path.join(COUNTER_DIR, `${String(sessionId).replace(/[^A-Za-z0-9_-]/g, '_') || 'default'}.count`);
}

function readCount(file) {
  try {
    const value = Number(fs.readFileSync(file, 'utf8'));
    return Number.isInteger(value) && value >= 0 ? value : 0;
  } catch {
    return 0;
  }
}

async function main() {
  let input = '';
  for await (const chunk of process.stdin) {
    input += chunk;
    if (input.length > 1_000_000) return;
  }
  let hook;
  try {
    hook = JSON.parse(input);
  } catch {
    return;
  }
  const event = hook.hook_event_name;
  const file = counterFile(hook.session_id);
  const max = Number(process.env.PIS_KEEP_GOING_MAX) > 0 ? Number(process.env.PIS_KEEP_GOING_MAX) : DEFAULT_MAX;
  const text =
    event !== 'Stop'
      ? undefined
      : typeof hook.last_assistant_message === 'string'
        ? hook.last_assistant_message
        : lastAssistantText(hook.transcript_path);
  const result = decide({ event, text, count: readCount(file), max });
  try {
    fs.mkdirSync(COUNTER_DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, String(result.count));
  } catch {
    /* A lost counter only resets the bound for this session. */
  }
  if (result.output)
    await new Promise((resolve) => process.stdout.write(`${JSON.stringify(result.output)}\n`, resolve));
}

if (import.meta.url === `file://${process.argv[1]}`) main().then(() => process.exit(0));
