// A stand-in for the Claude Code CLI that models the one thing the other two
// fakes leave out: the CLI's own `--max-turns` accounting, and how many turns
// the task editor actually spends when a screenshot is attached to the draft.
//
// Captured from the real editor transcripts on this machine, all three drafts
// that had a file staged next to them (data/runs/task-draft-{60,61,63}.jsonl):
//
//   plain text draft   -> 1-3 tool calls (a Grep, maybe a Glob), then the
//                         FRIDAY_TASK_DRAFT marker. Well inside the budget.
//   screenshot attached-> turn 1 is the Read of the staged image, and every
//                         turn after it is the editor hunting for the screen in
//                         the code: Grep "New Task", Grep "WHAT DO YOU WANT
//                         DONE", Glob **/NewTask*, Grep the file it found, Read
//                         around the line... Drafts 60 and 63 landed the marker
//                         on turn 10 exactly; draft 61 needed an 11th and the
//                         CLI stopped it:
//                           {"type":"result","subtype":"error_max_turns",
//                            "terminal_reason":"max_turns","num_turns":11}
//                         with no `result` text at all.
//
// So the fake decides its turn count from the prompt: a prompt carrying an
// "## Attached files" section spends SCREENSHOT_TURNS, a plain one spends
// PLAIN_TURNS, and `--max-turns` is enforced the way the CLI enforces it - the
// run stops on the turn that would exceed the budget and writes an
// error_max_turns result with no draft in it.
import fs from 'node:fs';

const argv = process.argv.slice(2);
const flagValue = name => {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
};

const maxTurns = Number(flagValue('--max-turns')) || Infinity;

// What draft 61 needed and did not get. 60 and 63 fit in exactly 10, so the
// bug reproduces at the boundary rather than by a wide margin.
const SCREENSHOT_TURNS = 11;
const PLAIN_TURNS = 3;

const sessionId = 'fake-turns-session-1';
const write = obj => process.stdout.write(JSON.stringify({ session_id: sessionId, ...obj }) + '\n');
const assistant = block => write({ type: 'assistant', message: { role: 'assistant', content: [block] } });
const toolUse = (name, input) =>
  assistant({ type: 'tool_use', id: `tu-${Math.random().toString(16).slice(2)}`, name, input });

const DRAFT = {
  title: 'Fix the doubled border on the auto-mode textarea',
  description:
    '## Context\nThe screenshot shows a doubled green border.\n\n## Acceptance criteria\n- One border ring, not two.',
  priority: 'P2',
  workflow_id: null,
  repo_ids: [],
  label_ids: [],
};

write({ type: 'system', subtype: 'init', argv, tools: ['Read', 'Glob', 'Grep'], cwd: process.cwd() });

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', d => {
  buf += d;
});
process.stdin.on('end', () => {
  run(buf);
});

function run(prompt) {
  const attached = prompt.includes('## Attached files');
  const wanted = attached ? SCREENSHOT_TURNS : PLAIN_TURNS;

  // The staged file the prompt names, opened first - the turn a plain draft
  // never spends.
  const steps = [];
  if (attached) {
    const staged = (prompt.match(/^- (.+?)(?: - .*)? \((?:image|application|text|video)\/[\w.+-]+\)$/m) ?? [])[1];
    steps.push(() => toolUse('Read', { file_path: staged ?? '(the staged file)' }));
  }
  // ...then the hunt for the screen in the repo, one turn each.
  const hunt = [
    () => toolUse('Grep', { pattern: 'New Task', output_mode: 'files_with_matches' }),
    () => toolUse('Grep', { pattern: 'WHAT DO YOU WANT DONE', output_mode: 'files_with_matches' }),
    () => toolUse('Glob', { pattern: '**/NewTask*' }),
    () => toolUse('Grep', { pattern: 'Generate with AI', output_mode: 'files_with_matches' }),
    () => toolUse('Glob', { pattern: '**/*.tsx' }),
    () => toolUse('Grep', { pattern: 'what do you want done', '-i': true, output_mode: 'content' }),
    () => toolUse('Read', { file_path: 'Board.tsx', offset: 1150, limit: 100 }),
    () => toolUse('Grep', { pattern: 'PromptBox', output_mode: 'files_with_matches' }),
    () => toolUse('Grep', { pattern: 'border-emerald', output_mode: 'content' }),
    () => toolUse('Glob', { pattern: '**/*Modal*' }),
  ];
  while (steps.length < wanted - 1) steps.push(hunt[steps.length % hunt.length]);

  let turn = 0;
  const step = () => {
    // The CLI stops the moment a turn would take it past the budget, and says
    // so in the result rather than writing one.
    if (turn >= maxTurns) {
      write({
        type: 'result',
        subtype: 'error_max_turns',
        is_error: true,
        terminal_reason: 'max_turns',
        num_turns: turn + 1,
        total_cost_usd: 0.01,
        errors: [`Reached maximum number of turns (${maxTurns})`],
      });
      process.exit(0);
    }
    turn++;
    if (turn <= steps.length) {
      steps[turn - 1]();
      setTimeout(step, 10);
      return;
    }
    // The last turn is the reply that carries the draft.
    write({
      type: 'result',
      subtype: 'success',
      is_error: false,
      total_cost_usd: 0.01,
      num_turns: turn,
      result: `Rewrote the draft.\n\nFRIDAY_TASK_DRAFT ${JSON.stringify(DRAFT)}`,
    });
    process.exit(0);
  };
  step();
}

// Keep stdout flushed even when the parent kills us mid-write.
process.on('SIGTERM', () => {
  try {
    fs.fsyncSync(1);
  } catch {
    /* nothing to flush */
  }
  process.exit(1);
});
