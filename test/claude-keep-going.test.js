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
  ASK_REASON,
  WAIT_REASON,
  openTasks,
  transcriptState,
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
  assert.deepEqual(going, { count: 1, nudged: false, output: { decision: 'block', reason: CONTINUE_REASON } });
  assert.deepEqual(decide({ event: 'Stop', text: `ok\n${STOP_WORD}`, count: 5 }), { count: 0, nudged: false });
  // PIS-WAIT: idle only while own background work runs (count kept); otherwise continue.
  assert.deepEqual(decide({ event: 'Stop', text: 'Started 3 subagents.\nPIS-WAIT', count: 4, running: ['a1'] }), { count: 4, nudged: false });
  assert.equal(decide({ event: 'Stop', text: 'Waiting.\nPIS-WAIT', count: 4 }).output.reason, WAIT_REASON);
  assert.equal(decide({ event: 'Stop', text: 'I will say PIS-WAIT later.\nmore', count: 0 }).output.decision, 'block');
  assert.match(CONTINUE_REASON, /PIS-WAIT/);
  assert.match(CONTINUE_REASON, /PIS-ASK/);
  assert.deepEqual(decide({ event: 'Stop', text: undefined, count: 2 }), { count: 0, nudged: false });
  assert.deepEqual(decide({ event: 'Stop', text: 'API Error: 529 overloaded', count: 1 }), { count: 0, nudged: false });
  assert.deepEqual(decide({ event: 'Stop', text: 'Claude AI usage limit reached|1700000000', count: 1 }), { count: 0, nudged: false });
  const capped = decide({ event: 'Stop', text: 'more', count: DEFAULT_MAX });
  assert.equal(capped.count, 0);
  assert.equal(capped.output.decision, undefined);
  assert.match(capped.output.systemMessage, /stopped after 20/);
  assert.equal(decide({ event: 'Stop', text: 'more', count: 2, max: 2 }).output.decision, undefined);
  // The user's own prompt resets the bound and the PIS-ASK nudge; SessionStart explains the rules.
  assert.deepEqual(decide({ event: 'UserPromptSubmit', count: 7, nudged: true }), { count: 0, nudged: false });
  assert.match(decide({ event: 'SessionStart' }).output.hookSpecificOutput.additionalContext, new RegExp(STOP_WORD));
});

test('PIS-ASK first asks for other work meanwhile, the next PIS-ASK stops; PIS-DONE needs an empty task list', () => {
  const ask = decide({ event: 'Stop', text: 'Which database?\nPIS-ASK', count: 0 });
  assert.deepEqual(ask, { count: 1, nudged: true, output: { decision: 'block', reason: ASK_REASON } });
  assert.deepEqual(decide({ event: 'Stop', text: 'Still need the database choice.\nPIS-ASK', count: 1, nudged: true }), { count: 0, nudged: true });
  assert.equal(decide({ event: 'Stop', text: 'I will say PIS-ASK.\nmore', count: 0 }).output.decision, 'block');
  const open = [{ id: '2', subject: 'Test', status: 'pending' }];
  const done = decide({ event: 'Stop', text: `done\n${STOP_WORD}`, count: 0, open });
  assert.equal(done.output.decision, 'block');
  assert.match(done.output.reason, /still has 1:\n- \[pending\] Test/);
  assert.equal(decide({ event: 'Stop', text: `Really done.\n${STOP_WORD}`, count: 1, open }).output.decision, 'block', 'no way around open items but the bound');
  assert.equal(decide({ event: 'Stop', text: `x\n${STOP_WORD}`, count: DEFAULT_MAX, open }).output.decision, undefined);
  assert.deepEqual(decide({ event: 'Stop', text: `x\n${STOP_WORD}`, count: 0, open: [] }), { count: 0, nudged: false });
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
    assert.deepEqual(decide({ event: 'Stop', text: lastAssistantText(file), count: 0 }), { count: 0, nudged: false });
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

test('task list and running background work are read from the transcript; the hook process keeps its state', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pis-keep-going-tasks-'));
  const session = `tasks-${process.pid}-${Date.now()}`;
  try {
    const file = path.join(dir, 't.jsonl');
    const use = (name, input, id = name) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
    const result = (id, toolUseResult) => ({ type: 'user', toolUseResult, message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } });
    const notify = (id, status) => ({ type: 'user', message: { content: `<task-notification>\n<task-id>${id}</task-id>\n<status>${status}</status>\n</task-notification>` } });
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
    assert.deepEqual(transcriptState(path.join(dir, 'missing.jsonl')), { open: [], running: [] });
    // Background work: shells, async agents and monitors run until notified or stopped.
    write([
      result('b1', { stdout: '', backgroundTaskId: 'shell1' }),
      result('b2', { status: 'async_launched', agentId: 'agent1', description: 'review', prompt: 'x', outputFile: '/tmp/x' }),
      result('b3', { taskId: 'mon1', timeoutMs: 300000 }),
      result('b4', { stdout: '', backgroundTaskId: 'shell2' }),
      notify('shell1', 'completed'),
      result('s', { message: 'stopped', task_id: 'mon1', task_type: 'monitor' }),
    ]);
    assert.deepEqual(transcriptState(file).running.sort(), ['agent1', 'shell2']);
    write([result('b1', { stdout: '', backgroundTaskId: 'shell1' }), notify('shell1', 'failed')]);
    assert.deepEqual(transcriptState(file).running, []);

    // The hook process: PIS-ASK nudges once, until the user's prompt; PIS-WAIT needs running work.
    const run = (input) => spawnSync(process.execPath, [script], { input: JSON.stringify(input), encoding: 'utf8', env: { PATH: process.env.PATH } });
    const stop = (message) => ({ hook_event_name: 'Stop', session_id: session, transcript_path: file, last_assistant_message: message });
    assert.equal(JSON.parse(run(stop('Which one?\nPIS-ASK')).stdout).reason, ASK_REASON);
    assert.equal(run(stop('Which one?\nPIS-ASK')).stdout, '', 'the second PIS-ASK stops');
    run({ hook_event_name: 'UserPromptSubmit', session_id: session });
    assert.equal(JSON.parse(run(stop('Which one?\nPIS-ASK')).stdout).reason, ASK_REASON, 'a new prompt starts over');
    assert.equal(JSON.parse(run(stop('Waiting.\nPIS-WAIT')).stdout).reason, WAIT_REASON);
    write([result('b1', { stdout: '', backgroundTaskId: 'shell9' })]);
    assert.equal(run(stop('Waiting.\nPIS-WAIT')).stdout, '');
    write([use('TodoWrite', { todos: [{ content: 'Update docs', status: 'pending', activeForm: 'x' }] }, 'b')]);
    assert.match(JSON.parse(run(stop(`x\n${STOP_WORD}`)).stdout).reason, /Update docs/);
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
