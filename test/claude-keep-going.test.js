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
