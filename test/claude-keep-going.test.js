import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  CONTINUE_REASON,
  DEFAULT_MAX,
  STOP_WORD,
  decide,
  lastAssistantText,
  openTasks,
  tasksKey,
  saysDone,
} from '../src/runtime/claude-keep-going.mjs';
import { claudeSettings } from '../src/claude-code.js';
import { defaults, validate } from '../src/config.js';

const script = fileURLToPath(new URL('../src/runtime/claude-keep-going.mjs', import.meta.url));

test('only a final line that is exactly the stop word ends keep-going', () => {
  assert.equal(saysDone(`All tests pass.\n\n${STOP_WORD}\n`), true);
  assert.equal(saysDone(`Done.\n**${STOP_WORD}**`), true);
  assert.equal(saysDone(`I will say ${STOP_WORD} when finished.\nNext: tests.`), false);
  assert.equal(saysDone(`${STOP_WORD} soon`), false);
  assert.equal(saysDone(''), false);
  assert.equal(saysDone(undefined), false);
});

test('Stop continues until the stop word, bounded, and failures or unknown text never continue', () => {
  const going = decide({ event: 'Stop', text: 'Implemented part 1.', count: 0 });
  assert.deepEqual(going, { count: 1, output: { decision: 'block', reason: CONTINUE_REASON } });
  assert.deepEqual(decide({ event: 'Stop', text: `ok\n${STOP_WORD}`, count: 5 }), { count: 0 });
  // PIS-WAIT: idle while own subagents/background tasks run; no continuation, count kept.
  assert.deepEqual(decide({ event: 'Stop', text: 'Started 3 subagents.\nPIS-WAIT', count: 4 }), { count: 4 });
  assert.equal(decide({ event: 'Stop', text: 'I will say PIS-WAIT later.\nmore', count: 0 }).output.decision, 'block');
  assert.match(CONTINUE_REASON, /PIS-WAIT/);
  assert.deepEqual(decide({ event: 'Stop', text: undefined, count: 2 }), { count: 0 });
  assert.deepEqual(decide({ event: 'Stop', text: 'API Error: 529 overloaded', count: 1 }), { count: 0 });
  assert.deepEqual(decide({ event: 'Stop', text: 'Claude AI usage limit reached|1700000000', count: 1 }), { count: 0 });
  const capped = decide({ event: 'Stop', text: 'more', count: DEFAULT_MAX });
  assert.equal(capped.count, 0);
  assert.equal(capped.output.decision, undefined);
  assert.match(capped.output.systemMessage, /stopped after 20/);
  assert.equal(decide({ event: 'Stop', text: 'more', count: 2, max: 2 }).output.decision, undefined);
  // The user's own prompt resets the bound; SessionStart explains the rule in advance.
  assert.deepEqual(decide({ event: 'UserPromptSubmit', count: 7 }), { count: 0 });
  assert.match(decide({ event: 'SessionStart' }).output.hookSpecificOutput.additionalContext, new RegExp(STOP_WORD));
});

test('the last assistant text is read from the transcript tail, skipping tool entries and bad lines', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pis-keep-going-'));
  try {
    const file = path.join(dir, 't.jsonl');
    const lines = [
      { type: 'user', message: { role: 'user', content: 'do it' } },
      { type: 'assistant', message: { content: [{ type: 'text', text: 'first' }] } },
      'not json',
      { type: 'assistant', message: { content: [{ type: 'text', text: 'line a' }, { type: 'tool_use', name: 'Bash' }, { type: 'text', text: STOP_WORD }] } },
      { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read' }] } },
      { type: 'system', subtype: 'stop_hook_summary' },
    ];
    fs.writeFileSync(file, lines.map((line) => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n') + '\n');
    assert.equal(lastAssistantText(file), `line a\n${STOP_WORD}`);
    assert.equal(lastAssistantText(path.join(dir, 'missing.jsonl')), undefined);
    // A usage-limit/API failure recorded by Claude Code must read as a failure, not as "not done".
    fs.appendFileSync(file, JSON.stringify({ type: 'assistant', isApiErrorMessage: true, message: { model: '<synthetic>', content: [{ type: 'text', text: 'You have hit your limit' }] } }) + '\n');
    assert.deepEqual(decide({ event: 'Stop', text: lastAssistantText(file), count: 0 }), { count: 0 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the hook process blocks a stop and counts consecutive continuations per session', () => {
  const run = (input) =>
    spawnSync(process.execPath, [script], { input: JSON.stringify(input), encoding: 'utf8', env: { PATH: process.env.PATH, PIS_KEEP_GOING_MAX: '2' } });
  const session = `test-${process.pid}-${Date.now()}`;
  const stop = { hook_event_name: 'Stop', session_id: session, last_assistant_message: 'still working' };
  try {
    assert.equal(JSON.parse(run(stop).stdout).decision, 'block');
    assert.equal(JSON.parse(run(stop).stdout).decision, 'block');
    assert.match(JSON.parse(run(stop).stdout).systemMessage, /stopped after 2/);
    assert.equal(run({ ...stop, last_assistant_message: `x\n${STOP_WORD}` }).stdout, '');
    assert.equal(run('garbage').stdout, '');
  } finally {
    fs.rmSync(`/tmp/pis-keep-going/${session}.count`, { force: true });
  }
});

test('PIS-DONE with unfinished items on Claude\'s task list continues once per set of items', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pis-keep-going-tasks-'));
  const session = `tasks-${process.pid}-${Date.now()}`;
  try {
    const file = path.join(dir, 't.jsonl');
    const use = (name, input, id = name) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
    const result = (id, toolUseResult) => ({ type: 'user', toolUseResult, message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } });
    const write = (lines) => fs.writeFileSync(file, lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
    // TodoWrite: the latest list counts.
    write([
      use('TodoWrite', { todos: [{ content: 'old', status: 'pending', activeForm: 'x' }] }, 'a'),
      use('TodoWrite', { todos: [{ content: 'Write tests', status: 'completed', activeForm: 'x' }, { content: 'Update docs', status: 'in_progress', activeForm: 'x' }] }, 'b'),
    ]);
    assert.deepEqual(openTasks(file).map((task) => [task.subject, task.status]), [['Update docs', 'in_progress']]);
    // Task tools: created ids come from the results; updates and deletions apply; TaskList replaces.
    write([
      use('TaskCreate', { subject: 'Build', description: '' }, 'c1'), result('c1', { task: { id: '1', subject: 'Build' } }),
      use('TaskCreate', { subject: 'Test', description: '' }, 'c2'), result('c2', { task: { id: '2', subject: 'Test' } }),
      use('TaskCreate', { subject: 'Drop me', description: '' }, 'c3'), result('c3', { task: { id: '3', subject: 'Drop me' } }),
      use('TaskUpdate', { taskId: '1', status: 'completed' }, 'u1'),
      use('TaskUpdate', { taskId: '3', status: 'deleted' }, 'u3'),
    ]);
    assert.deepEqual(openTasks(file).map((task) => task.subject), ['Test']);
    write([result('l', { tasks: [{ id: '7', subject: 'Listed', status: 'pending', blockedBy: [] }, { id: '8', subject: 'Done', status: 'completed', blockedBy: [] }] })]);
    assert.deepEqual(openTasks(file).map((task) => task.subject), ['Listed']);
    assert.deepEqual(openTasks(path.join(dir, 'missing.jsonl')), []);

    // The decision: open items block PIS-DONE once; the same items asked again let it stop.
    const open = [{ id: '2', subject: 'Test', status: 'pending' }];
    const first = decide({ event: 'Stop', text: `done\n${STOP_WORD}`, count: 0, open });
    assert.equal(first.output.decision, 'block');
    assert.match(first.output.reason, /1 unfinished item:\n- \[pending\] Test/);
    assert.deepEqual(decide({ event: 'Stop', text: `Test is blocked on the user.\n${STOP_WORD}`, count: 1, open, asked: first.asked }), { count: 0 });
    assert.equal(decide({ event: 'Stop', text: `x\n${STOP_WORD}`, count: 0, open: [...open, { id: '9', subject: 'New', status: 'pending' }], asked: first.asked }).output.decision, 'block', 'new open items ask again');
    assert.deepEqual(decide({ event: 'Stop', text: `x\n${STOP_WORD}`, count: DEFAULT_MAX, open }), { count: 0 }, 'the bound still applies');
    assert.deepEqual(decide({ event: 'Stop', text: `x\n${STOP_WORD}`, count: 0, open: [] }), { count: 0 });
    // Needing the user's input always stops, open items or not.
    assert.deepEqual(decide({ event: 'Stop', text: 'Which database should I use?\nPIS-ASK', count: 3, open }), { count: 0 });
    assert.equal(decide({ event: 'Stop', text: 'I will say PIS-ASK.\nmore', count: 0 }).output.decision, 'block');
    assert.match(CONTINUE_REASON, /PIS-ASK/);

    // The hook process reads the transcript and remembers what it asked, until the user's prompt.
    write([use('TodoWrite', { todos: [{ content: 'Update docs', status: 'pending', activeForm: 'x' }] }, 'b')]);
    const run = (input) => spawnSync(process.execPath, [script], { input: JSON.stringify(input), encoding: 'utf8', env: { PATH: process.env.PATH } });
    const stop = { hook_event_name: 'Stop', session_id: session, transcript_path: file, last_assistant_message: `x\n${STOP_WORD}` };
    assert.match(JSON.parse(run(stop).stdout).reason, /Update docs/);
    assert.equal(run(stop).stdout, '', 'answered for the same items: may stop');
    run({ hook_event_name: 'UserPromptSubmit', session_id: session });
    assert.equal(JSON.parse(run(stop).stdout).decision, 'block', 'a new prompt starts over');
    assert.equal(typeof tasksKey(open), 'string');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    for (const ext of ['count', 'asked']) fs.rmSync(`/tmp/pis-keep-going/${session}.${ext}`, { force: true });
  }
});

test('settings combine network and keep-going hooks; keepGoing is an optional boolean', () => {
  assert.equal(claudeSettings(), '{}');
  const keep = JSON.parse(claudeSettings({ keepGoing: true })).hooks;
  assert.deepEqual(Object.keys(keep).sort(), ['SessionStart', 'Stop', 'UserPromptSubmit']);
  assert.match(keep.Stop[0].hooks[0].command, /claude-keep-going\.mjs$/);
  const both = JSON.parse(claudeSettings({ network: true, keepGoing: true })).hooks;
  assert.equal(both.Stop.length, 3);
  assert.equal(both.PostToolUse.length, 1);
  const config = defaults('abc12', '/work/project', 'app');
  validate({ ...config, keepGoing: true }, { paths: false });
  assert.throws(() => validate({ ...config, keepGoing: 'yes' }, { paths: false }), /keepGoing/);
});
