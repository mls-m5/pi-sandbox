// Image-owned Claude Code hook for keepGoing (SessionStart, UserPromptSubmit, Stop).
// When Claude tries to stop, it is asked to continue unless its last reply ends with the stop
// word. It touches no host socket and can approve nothing; it only reads Claude's own transcript.
// Bounded: at most PIS_KEEP_GOING_MAX consecutive continuations without a user prompt.
import fs from 'node:fs';
import path from 'node:path';

export const STOP_WORD = 'PIS-DONE';
export const WAIT_WORD = 'PIS-WAIT';
export const ASK_WORD = 'PIS-ASK';
export const DEFAULT_MAX = 20;
const COUNTER_DIR = '/tmp/pis-keep-going';

export const START_CONTEXT = `[pis keep-going] This session runs in keep-going mode: when you stop, pis asks you to continue. When the whole task is done and verified, end your reply with a final line containing exactly ${STOP_WORD}. Keep your task list (todos/tasks) current: pis checks it when you write ${STOP_WORD} and asks you to continue with unfinished items or say why they stay open. When you cannot continue without the user's answer or input (a decision, a missing fact, access), ask your question and end with a final line containing exactly ${ASK_WORD} instead; that always stops. If you are only waiting for background work you started that will notify you when it finishes (subagents, background tasks), end with a final line containing exactly ${WAIT_WORD} instead of sleeping.`;
export const CONTINUE_REASON = `[pis keep-going] Do not stop yet. If anything in the task remains (implementation, tests, verification, cleanup, committing), continue working on it now. When the whole task is done and verified, end your reply with a final line containing exactly ${STOP_WORD}; if you cannot continue without the user's answer or input, ask and end with a final line containing exactly ${ASK_WORD}. If you are only waiting for background work you started that will notify you when it finishes (subagents, background tasks), end with a final line containing exactly ${WAIT_WORD} instead of sleeping.`;

/** The last non-empty line of the reply is exactly the stop word (quotes elsewhere do not count). */
function lastLine(text) {
  if (typeof text !== 'string') return undefined;
  const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
  return lines.at(-1)?.replace(/^[`*_]+|[`*_]+$/g, '');
}

export function saysDone(text) {
  return lastLine(text) === STOP_WORD;
}

/** Needs the user's answer or input: always stops, whatever the task list says. */
export function saysAsk(text) {
  return lastLine(text) === ASK_WORD;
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
 * Claude's own task list from its transcript: the latest TodoWrite list plus tasks from
 * TaskCreate/TaskUpdate/TaskList. Returns the unfinished items ({ id, subject, status }).
 */
export function openTasks(file, maxBytes = 32 * 1024 * 1024) {
  let text;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const length = Math.min(size, maxBytes);
      const buffer = Buffer.alloc(length);
      fs.readSync(fd, buffer, 0, length, size - length);
      text = buffer.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return [];
  }
  let todos = [];
  const tasks = new Map();
  const created = new Map(); // tool_use id -> subject, until its result names the task id
  const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').slice(0, 200);
  for (const line of text.split('\n')) {
    if (!/todo|task/i.test(line)) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const content = Array.isArray(entry?.message?.content) ? entry.message.content : [];
    for (const part of content) {
      if (part?.type === 'tool_use' && part.input && typeof part.input === 'object') {
        if (part.name === 'TodoWrite' && Array.isArray(part.input.todos))
          todos = part.input.todos.map((todo, index) => ({ id: `todo-${index + 1}`, subject: clean(todo?.content), status: todo?.status }));
        else if (part.name === 'TaskCreate') created.set(part.id, clean(part.input.subject));
        else if (part.name === 'TaskUpdate' && typeof part.input.taskId === 'string') {
          const task = tasks.get(part.input.taskId) || { id: part.input.taskId, subject: '', status: 'pending' };
          if (part.input.subject) task.subject = clean(part.input.subject);
          if (part.input.status === 'deleted') tasks.delete(task.id);
          else {
            if (part.input.status) task.status = part.input.status;
            tasks.set(task.id, task);
          }
        }
      }
      if (part?.type === 'tool_result' && created.has(part.tool_use_id)) {
        const id = entry.toolUseResult?.task?.id ?? /#(\w+)/.exec(JSON.stringify(part.content ?? ''))?.[1];
        if (id !== undefined && !tasks.has(String(id)))
          tasks.set(String(id), { id: String(id), subject: created.get(part.tool_use_id), status: 'pending' });
        created.delete(part.tool_use_id);
      }
    }
    // TaskList shows the whole list: it replaces what was pieced together.
    if (Array.isArray(entry?.toolUseResult?.tasks) && entry.toolUseResult.tasks.every((task) => task && typeof task === 'object' && 'status' in task)) {
      tasks.clear();
      for (const task of entry.toolUseResult.tasks)
        tasks.set(String(task.id), { id: String(task.id), subject: clean(task.subject), status: task.status });
    }
  }
  return [...todos, ...tasks.values()].filter((task) => task.status !== 'completed');
}

export function tasksReason(open) {
  const list = open
    .slice(0, 20)
    .map((task) => `- [${task.status}] ${task.subject || `task ${task.id}`}`)
    .join('\n');
  return `[pis keep-going] You wrote ${STOP_WORD}, but your task list still has ${open.length} unfinished item${open.length === 1 ? '' : 's'}:\n${list}\nContinue with them now. For any item that should not be done now, update the list (mark it completed when it is really done, or delete it) and state in one line why you stop with it open; then end with ${STOP_WORD} again. If you need the user's answer or input to go on, ask and end with ${ASK_WORD} instead.`;
}

/** Same open items as last time pis asked: Claude has answered for them, so it may stop. */
export const tasksKey = (open) => open.map((task) => `${task.id}:${task.status}:${task.subject}`).sort().join('\n');

/**
 * Pure decision used by tests: hook input + last reply + consecutive count -> hook output and the
 * new count. Unknown text never forces a continuation (fail towards stopping, not spending).
 * open: unfinished items of Claude's task list; asked: the open items pis already asked about.
 */
export function decide({ event, text, count = 0, max = DEFAULT_MAX, open = [], asked }) {
  if (event === 'SessionStart')
    return { count: 0, output: { hookSpecificOutput: { hookEventName: event, additionalContext: START_CONTEXT } } };
  if (event === 'UserPromptSubmit') return { count: 0 };
  if (event !== 'Stop') return { count };
  if (text !== undefined && saysAsk(text)) return { count: 0 };
  if (text !== undefined && saysDone(text) && open.length && tasksKey(open) !== asked && count < max)
    return { count: count + 1, asked: tasksKey(open), output: { decision: 'block', reason: tasksReason(open) } };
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
  const askedFile = file.replace(/\.count$/, '.asked');
  let asked;
  try {
    asked = fs.readFileSync(askedFile, 'utf8');
  } catch {}
  const open = event === 'Stop' && text !== undefined && saysDone(text) ? openTasks(hook.transcript_path) : [];
  const result = decide({ event, text, count: readCount(file), max, open, asked });
  try {
    fs.mkdirSync(COUNTER_DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, String(result.count));
    if (result.asked !== undefined) fs.writeFileSync(askedFile, result.asked);
    else if (event === 'UserPromptSubmit') fs.rmSync(askedFile, { force: true });
  } catch {
    /* A lost counter only resets the bound for this session. */
  }
  if (result.output)
    await new Promise((resolve) => process.stdout.write(`${JSON.stringify(result.output)}\n`, resolve));
}

if (import.meta.url === `file://${process.argv[1]}`) main().then(() => process.exit(0));
