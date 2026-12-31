import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { imageCommand } from '../src/runtime/image-entry.mjs';

// The extension imports typebox, which exists only next to Pi in the image: load copies of the
// runtime files next to a minimal stand-in.
async function load(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pis-pi-keep-going-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const name of ['pi-keep-going.mjs', 'claude-keep-going.mjs'])
    fs.copyFileSync(new URL(`../src/runtime/${name}`, import.meta.url), path.join(dir, name));
  const typebox = path.join(dir, 'node_modules', 'typebox');
  fs.mkdirSync(typebox, { recursive: true });
  fs.writeFileSync(path.join(typebox, 'package.json'), '{"name":"typebox","type":"module","main":"index.js"}');
  fs.writeFileSync(path.join(typebox, 'index.js'), 'const f = (kind) => (...args) => ({ kind, args });\nexport const Type = { Object: f("object"), Array: f("array"), String: f("string"), Union: f("union"), Literal: f("literal") };\n');
  return import(path.join(dir, 'pi-keep-going.mjs'));
}

function fakePi() {
  const handlers = {}, tools = {}, commands = {}, notes = [];
  return {
    pi: {
      on: (event, handler) => { handlers[event] = handler; },
      registerTool: (tool) => { tools[tool.name] = tool; },
      registerCommand: (name, command) => { commands[name] = command; },
    },
    handlers, tools, commands, notes,
  };
}

const assistant = (text, stopReason = 'stop') => ({ role: 'assistant', stopReason, content: [{ type: 'thinking', thinking: 'x' }, { type: 'text', text }] });
const todoEntry = (todos) => ({ type: 'message', message: { role: 'toolResult', toolName: 'todo_write', details: { todos } } });

test('Pi keep-going: off unless enabled; the todo tool keeps the list in the session', async (t) => {
  const keep = await load(t);
  const off = fakePi();
  keep.default(off.pi, { env: {} });
  assert.deepEqual(Object.keys(off.handlers), [], 'nothing is registered without PIS_KEEP_GOING=1');

  const on = fakePi();
  keep.default(on.pi, { env: { PIS_KEEP_GOING: '1' } });
  const result = await on.tools.todo_write.execute('id', { todos: [{ content: 'Build', status: 'completed' }, { content: '  Test\nit ', status: 'in_progress' }, { content: 'Odd', status: 'bogus' }] });
  assert.deepEqual(result.details.todos, [{ content: 'Build', status: 'completed' }, { content: 'Test it', status: 'in_progress' }, { content: 'Odd', status: 'pending' }]);
  assert.match(result.content[0].text, /1\/3 completed/);
  // The latest list on the branch counts.
  assert.deepEqual(keep.currentTodos([todoEntry([{ content: 'a', status: 'pending' }]), { type: 'message', message: { role: 'user' } }, todoEntry([{ content: 'b', status: 'completed' }])]), [{ content: 'b', status: 'completed' }]);
  assert.deepEqual(keep.openTodos([{ content: 'b', status: 'completed' }, { content: 'c', status: 'pending' }]), [{ id: '1', subject: 'c', status: 'pending' }]);
  assert.equal(keep.lastAssistantText([assistant('first'), { role: 'toolResult' }, assistant('last\nPIS-DONE')]), 'last\nPIS-DONE');
  assert.equal(keep.lastAssistantText([assistant('quota', 'error')]), undefined);
  // The rules reach the model once per run through the prompt guidelines.
  const guidelines = [];
  on.handlers.before_agent_start({ messageType: 'user', systemPromptOptions: { promptGuidelines: guidelines } });
  on.handlers.before_agent_start({ messageType: 'user', systemPromptOptions: { promptGuidelines: guidelines } });
  assert.deepEqual(guidelines, [keep.RULES]);
});

test('Pi keep-going: the same rules as Claude through agent_before_settle', async (t) => {
  const keep = await load(t);
  const { pi, handlers } = fakePi();
  keep.default(pi, { env: { PIS_KEEP_GOING: '1', PIS_KEEP_GOING_MAX: '3' } });
  let branch = [];
  const notes = [];
  const ctx = { hasUI: true, ui: { notify: (text) => notes.push(text) }, sessionManager: { getBranch: () => branch } };
  const settle = (text, extra = {}) =>
    handlers.agent_before_settle({ outcome: 'completed', continue: false, entries: [], context: { canContinue: true, contextMessages: [assistant(text)] }, ...extra }, ctx);
  const reason = (result) => result?.entries?.at(-1)?.content;

  // Not done yet: continue in the same run.
  let result = settle('Implemented part 1.');
  assert.equal(result.continue, true);
  assert.equal(result.entries[0].customType, 'pis-keep-going');
  assert.match(reason(result), /Do not stop yet/);
  // PIS-DONE with unfinished items continues; with an empty list it stops.
  branch = [todoEntry([{ content: 'Write docs', status: 'pending' }])];
  assert.match(reason(settle('Done.\nPIS-DONE')), /still has 1:\n- \[pending\] Write docs/);
  // The bound (3 here) ends it with a notice.
  assert.equal(settle('more').continue, true);
  assert.equal(settle('more'), undefined);
  assert.match(notes.at(-1), /stopped after 3/);
  handlers.before_agent_start({ messageType: 'user', systemPromptOptions: { promptGuidelines: [] } });
  branch = [todoEntry([{ content: 'Write docs', status: 'completed' }])];
  assert.equal(settle('All done.\nPIS-DONE'), undefined);
  // PIS-ASK: first asks for other work meanwhile, the next one stops; a user prompt starts over.
  assert.match(reason(settle('Which database?\nPIS-ASK')), /other work in this task/);
  assert.equal(settle('Still need it.\nPIS-ASK'), undefined);
  handlers.before_agent_start({ messageType: 'user', systemPromptOptions: { promptGuidelines: [] } });
  assert.match(reason(settle('Which database?\nPIS-ASK')), /other work in this task/);
  // PIS-WAIT: Pi has no background work pis can see, so it continues.
  assert.match(reason(settle('Waiting.\nPIS-WAIT')), /not available here/);
  // Errors (quota), aborts, another handler's continuation, no UI, or a run that cannot continue: nothing.
  assert.equal(settle('x', { outcome: 'error' }), undefined);
  assert.equal(settle('x', { outcome: 'aborted' }), undefined);
  assert.equal(settle('x', { continue: true }), undefined);
  assert.equal(settle('x', { context: { canContinue: false, contextMessages: [assistant('x')] } }), undefined);
  assert.equal(handlers.agent_before_settle({ outcome: 'completed', continue: false, entries: [], context: { contextMessages: [assistant('x')] } }, { ...ctx, hasUI: false }), undefined);
});

test('the image loads the Pi keep-going extension only when the launch enables it', () => {
  assert.ok(imageCommand(['pi'], [], { PIS_KEEP_GOING: '1' }).includes('/opt/pis/pi-keep-going.mjs'));
  assert.ok(!imageCommand(['pi'], [], {}).includes('/opt/pis/pi-keep-going.mjs'));
});
