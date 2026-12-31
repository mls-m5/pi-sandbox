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

const RULES = `End a reply with exactly one of these as its final line: ${STOP_WORD} when the whole task is done and verified (only with no unfinished items on your task list; pis checks it), ${ASK_WORD} when you cannot continue without the user's answer or input (ask your question above it), ${WAIT_WORD} only while your own background agents or background shells are still running (they wake you when they finish). Keep your task list (todos/tasks) current.`;
export const START_CONTEXT = `[pis keep-going] This session runs in keep-going mode: when you stop, pis asks you to continue. ${RULES}`;
export const CONTINUE_REASON = `[pis keep-going] Do not stop yet. If anything in the task remains (implementation, tests, verification, cleanup, committing), continue working on it now. ${RULES}`;
export const ASK_REASON = `[pis keep-going] Before stopping for the user's answer: is there other work in this task you can do meanwhile without that answer (other items, tests, docs, preparing both alternatives)? If so, do it now. If not, or when that is done, ask again and end with ${ASK_WORD}; then you may stop.`;
export const WAIT_REASON = `[pis keep-going] ${WAIT_WORD} is only for waiting on your own background agents or shells, and none of them is running now. Continue the task, or end with ${STOP_WORD} (done) or ${ASK_WORD} (you need the user).`;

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
 * From Claude's transcript: its task list (the latest TodoWrite list plus TaskCreate/TaskUpdate/
 * TaskList tasks) and its background work still running (Bash run_in_background, async agents,
 * monitors, workflows, until their <task-notification> or TaskStop).
 * -> { open: [{ id, subject, status }], running: [id] }
 */
export function transcriptState(file, maxBytes = 32 * 1024 * 1024) {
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
    return { open: [], running: [] };
  }
  let todos = [];
  const tasks = new Map();
  const background = new Map(); // id -> description, for running background shells/agents/monitors
  const created = new Map(); // tool_use id -> subject, until its result names the task id
  const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').slice(0, 200);
  for (const line of text.split('\n')) {
    // Finished background work: <task-notification> with a final status (the line is JSON text).
    for (const [, id, status] of line.matchAll(/<task-id>([^<]{1,200})<\/task-id>[\s\S]*?<status>([a-z_]{1,40})<\/status>/g))
      if (status !== 'running') background.delete(id);
    if (!/todo|task|async_launched|agentId/i.test(line)) continue;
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
    const run = entry?.toolUseResult;
    if (run && typeof run === 'object' && entry.type === 'user') {
      const id = run.backgroundTaskId ?? (run.status === 'async_launched' || run.status === 'remote_launched' ? (run.agentId ?? run.taskId) : undefined) ?? (typeof run.taskId === 'string' && 'timeoutMs' in run ? run.taskId : undefined);
      if (typeof id === 'string') background.set(id, clean(run.description ?? id));
      if (typeof run.task_id === 'string' && typeof run.message === 'string') background.delete(run.task_id); // TaskStop
    }
    // TaskList shows the whole list: it replaces what was pieced together.
    if (Array.isArray(entry?.toolUseResult?.tasks) && entry.toolUseResult.tasks.every((task) => task && typeof task === 'object' && 'status' in task)) {
      tasks.clear();
      for (const task of entry.toolUseResult.tasks)
        tasks.set(String(task.id), { id: String(task.id), subject: clean(task.subject), status: task.status });
    }
  }
  return {
    open: [...todos, ...tasks.values()].filter((task) => task.status !== 'completed'),
    running: [...background.keys()],
  };
}

/** Unfinished items of Claude's task list (see transcriptState). */
export const openTasks = (file) => transcriptState(file).open;

export function tasksReason(open) {
  const list = open
    .slice(0, 20)
    .map((task) => `- [${task.status}] ${task.subject || `task ${task.id}`}`)
    .join('\n');
  return `[pis keep-going] ${STOP_WORD} is only allowed when your task list is empty of unfinished items, and it still has ${open.length}:\n${list}\nContinue with them now. Mark an item completed only when it is really done; delete one that is no longer part of the task. If you need the user's answer or input to go on, ask and end with ${ASK_WORD} instead.`;
}

/**
 * Pure decision used by tests: hook event + last reply + state -> hook output and the new state.
 * state: { count: continuations in a row, nudged: PIS-ASK was already answered with ASK_REASON }.
 * open/running come from the transcript. Unknown text never forces a continuation.
 */
const CLAUDE_TEXTS = {
  continue: CONTINUE_REASON,
  ask: ASK_REASON,
  wait: WAIT_REASON,
  tasks: (open) => tasksReason(open),
};

export function decide({ event, text, count = 0, nudged = false, max = DEFAULT_MAX, open = [], running = [], texts = CLAUDE_TEXTS }) {
  if (event === 'SessionStart')
    return { count: 0, nudged: false, output: { hookSpecificOutput: { hookEventName: event, additionalContext: START_CONTEXT } } };
  if (event === 'UserPromptSubmit') return { count: 0, nudged: false };
  if (event !== 'Stop') return { count, nudged };
  if (text === undefined || FAILURE.test(text.trim())) return { count: 0, nudged };
  const block = (reason) =>
    count >= max
      ? { count: 0, nudged, output: { systemMessage: `pis keep-going: stopped after ${max} continuations in a row.` } }
      : { count: count + 1, nudged, output: { decision: 'block', reason } };
  if (saysAsk(text)) {
    // The first PIS-ASK: look for other work first. The next one stops.
    if (nudged) return { count: 0, nudged };
    return { ...block(texts.ask), nudged: true };
  }
  if (saysDone(text)) return open.length ? block(texts.tasks(open)) : { count: 0, nudged };
  // Idle while own background work runs; the count is kept, so waiting is not a way around it.
  if (saysWaiting(text)) return running.length ? { count, nudged } : block(texts.wait);
  return block(texts.continue);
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
  const nudgedFile = file.replace(/\.count$/, '.asked');
  const nudged = fs.existsSync(nudgedFile);
  const needsTranscript = event === 'Stop' && text !== undefined && (saysDone(text) || saysWaiting(text));
  const { open, running } = needsTranscript ? transcriptState(hook.transcript_path) : { open: [], running: [] };
  const result = decide({ event, text, count: readCount(file), nudged, max, open, running });
  try {
    fs.mkdirSync(COUNTER_DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, String(result.count));
    if (result.nudged) fs.writeFileSync(nudgedFile, '1');
    else fs.rmSync(nudgedFile, { force: true });
  } catch {
    /* A lost counter only resets the bound for this session. */
  }
  if (result.output)
    await new Promise((resolve) => process.stdout.write(`${JSON.stringify(result.output)}\n`, resolve));
}

if (import.meta.url === `file://${process.argv[1]}`) main().then(() => process.exit(0));
