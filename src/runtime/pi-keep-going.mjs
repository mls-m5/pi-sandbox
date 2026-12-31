// Image-owned Pi extension for keepGoing (pis --keep-going / "keepGoing": true with Pi/Codex).
// The same rules as the Claude hook (claude-keep-going.mjs): a reply that stops must end with
// PIS-DONE (only with an empty task list), PIS-ASK (the first time pis asks for other work
// meanwhile, the next one stops) or PIS-WAIT (Pi has no background work pis can see, so it
// continues). Otherwise Pi continues in the same run via agent_before_settle. It adds a
// todo_write tool whose list lives in the session (tool result details), so it follows branches.
// It touches no host socket and can approve nothing. Bounded by PIS_KEEP_GOING_MAX (default 20).
import { Type } from 'typebox';
import { ASK_WORD, DEFAULT_MAX, STOP_WORD, WAIT_WORD, decide } from './claude-keep-going.mjs';

export const TOOL = 'todo_write';
export const MESSAGE_TYPE = 'pis-keep-going';

export const RULES = `[pis keep-going] This session runs in keep-going mode: when you stop, pis asks you to continue. Keep a task list with the ${TOOL} tool (send the whole list each time; statuses pending, in_progress, completed). End a reply that stops with exactly one of these as its final line: ${STOP_WORD} when the whole task is done and verified (only when no item of your task list is unfinished; pis checks it), ${ASK_WORD} when you cannot continue without the user's answer or input (ask your question above it). Do not wait or sleep for anything; ${WAIT_WORD} is not available here.`;

const TEXTS = {
  continue: `[pis keep-going] Do not stop yet. If anything in the task remains (implementation, tests, verification, cleanup, committing), continue working on it now. End with ${STOP_WORD} only when the whole task is done and your ${TOOL} list has no unfinished items, or with ${ASK_WORD} when you need the user's answer or input.`,
  ask: `[pis keep-going] Before stopping for the user's answer: is there other work in this task you can do meanwhile without that answer (other items, tests, docs, preparing both alternatives)? If so, do it now. If not, or when that is done, ask again and end with ${ASK_WORD}; then you may stop.`,
  wait: `[pis keep-going] ${WAIT_WORD} is not available here: nothing runs in the background for you. Continue the task, or end with ${STOP_WORD} (done) or ${ASK_WORD} (you need the user).`,
  tasks: (open) =>
    `[pis keep-going] ${STOP_WORD} is only allowed when your ${TOOL} list has no unfinished items, and it still has ${open.length}:\n${open
      .slice(0, 20)
      .map((task) => `- [${task.status}] ${task.subject}`)
      .join('\n')}\nContinue with them now. Mark an item completed only when it is really done; remove one that is no longer part of the task (send the list without it). If you need the user's answer or input to go on, ask and end with ${ASK_WORD} instead.`,
};

const STATUSES = ['pending', 'in_progress', 'completed'];

/** The latest todo_write list on the current branch. */
export function currentTodos(branch) {
  let todos = [];
  for (const entry of branch || []) {
    const message = entry?.type === 'message' ? entry.message : undefined;
    if (message?.role !== 'toolResult' || message.toolName !== TOOL) continue;
    if (Array.isArray(message.details?.todos)) todos = message.details.todos;
  }
  return todos;
}

export const openTodos = (todos) =>
  todos
    .filter((todo) => todo?.status !== 'completed')
    .map((todo, index) => ({ id: String(index + 1), subject: String(todo?.content ?? '').slice(0, 200), status: todo?.status }));

/** Text of the last assistant message; undefined when the run did not end with one. */
export function lastAssistantText(messages) {
  for (let i = (messages?.length ?? 0) - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role !== 'assistant') continue;
    if (message.stopReason === 'error' || message.stopReason === 'aborted') return undefined;
    if (typeof message.content === 'string') return message.content;
    const texts = (Array.isArray(message.content) ? message.content : [])
      .filter((part) => part?.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text);
    return texts.length ? texts.join('\n') : undefined;
  }
  return undefined;
}

export function todoResult(params) {
  const todos = (Array.isArray(params?.todos) ? params.todos : []).slice(0, 100).map((todo) => ({
    content: String(todo?.content ?? '').replace(/\s+/g, ' ').trim().slice(0, 500),
    status: STATUSES.includes(todo?.status) ? todo.status : 'pending',
  }));
  const done = todos.filter((todo) => todo.status === 'completed').length;
  const text = todos.length
    ? `Task list (${done}/${todos.length} completed):\n${todos.map((todo) => `[${todo.status === 'completed' ? 'x' : todo.status === 'in_progress' ? '~' : ' '}] ${todo.content}`).join('\n')}`
    : 'Task list cleared.';
  return { content: [{ type: 'text', text }], details: { todos } };
}

export default function (pi, { env = process.env } = {}) {
  if (env.PIS_KEEP_GOING !== '1') return;
  const max = Number(env.PIS_KEEP_GOING_MAX) > 0 ? Number(env.PIS_KEEP_GOING_MAX) : DEFAULT_MAX;
  let count = 0;
  let nudged = false;

  pi.registerTool({
    name: TOOL,
    label: 'Task list',
    description: `Write your task list for the current work: send the WHOLE list every time (it replaces the previous one). Use it for multi-step work; keep exactly one item in_progress while you work on it and mark items completed as soon as they are done. pis keep-going lets you end with ${STOP_WORD} only when no item is unfinished.`,
    parameters: Type.Object({
      todos: Type.Array(
        Type.Object({
          content: Type.String({ description: 'What needs to be done' }),
          status: Type.Union([Type.Literal('pending'), Type.Literal('in_progress'), Type.Literal('completed')]),
        }),
        { maxItems: 100 },
      ),
    }),
    async execute(_id, params) {
      return todoResult(params);
    },
  });

  pi.on('before_agent_start', (event) => {
    // A run started by the user (a prompt) resets the bound and the PIS-ASK nudge.
    if (event.messageType === 'user') {
      count = 0;
      nudged = false;
    }
    const guidelines = event.systemPromptOptions?.promptGuidelines;
    if (Array.isArray(guidelines) && !guidelines.includes(RULES)) guidelines.push(RULES);
  });

  pi.on('agent_before_settle', (event, ctx) => {
    // Errors (quota, network) and aborts (Escape) never continue; neither do non-interactive runs.
    if (event.outcome !== 'completed' || event.continue || !ctx.hasUI) return;
    if (event.context?.canContinue === false) return;
    const text = lastAssistantText(event.context?.contextMessages);
    const open = openTodos(currentTodos(ctx.sessionManager.getBranch()));
    const result = decide({ event: 'Stop', text, count, nudged, max, open, running: [], texts: TEXTS });
    count = result.count;
    nudged = result.nudged;
    if (result.output?.systemMessage) {
      try {
        ctx.ui.notify(result.output.systemMessage, 'info');
      } catch {}
      return;
    }
    if (result.output?.decision !== 'block') return;
    return {
      entries: [
        ...event.entries,
        { type: 'custom_message', customType: MESSAGE_TYPE, content: result.output.reason, display: true },
      ],
      continue: true,
    };
  });

  pi.registerCommand('todos', {
    description: 'Show the agent task list (pis keep-going).',
    handler: async (_args, ctx) => {
      const todos = currentTodos(ctx.sessionManager.getBranch());
      ctx.ui.notify(todoResult({ todos }).content[0].text, 'info');
    },
  });
}
