// Working state fixtures: running and waiting states.

import type { RunEvent, TaskDetail } from '../../../../api';
import { at, makeQuestion, makeRun, makeRunMessage, makeStage, makeTask } from '../fixtureRows';
import { emptyDetail, PLAN_GATE_QUESTIONS, PLAN_OVERVIEW_TEXT } from './shared';

// Plan already approved (gate: 'auto', or approved earlier), Implement now
// running with a reachable agent. Pair this with workingLiveEvents() for the
// events array buildThread's second argument expects.
export function workingLive(overrides: Partial<TaskDetail> = {}): TaskDetail {
  const run = makeRun({
    status: 'running',
    started_at: at(60),
    stage_index: 1,
    stages: [
      makeStage({
        id: 'plan',
        title: 'Plan',
        status: 'done',
        summary: 'Plan: add a CSV export next to Print.',
        started_at: at(60),
        finished_at: at(120),
      }),
      makeStage({ id: 'implement', title: 'Implement', status: 'running', started_at: at(120) }),
      makeStage({ id: 'test', title: 'Test', status: 'pending' }),
    ],
  });
  const message = makeRunMessage({
    id: 5,
    run_id: run.id,
    stage_id: 'implement',
    body: 'Also make the button blue please.',
    created_at: at(132),
    sent_at: at(132),
    delivered_at: at(132),
  });
  return emptyDetail({
    task: makeTask({ status: 'running' }),
    runs: [run],
    activeRun: run,
    messages: [message],
    ...overrides,
  });
}

/** The event stream for workingLive()'s run - see face.ts for how it is read. */
export function workingLiveEvents(): RunEvent[] {
  return [
    { type: 'stage_start', ts: at(120), stage: 'implement', title: 'Implement', model: 'sonnet' },
    { type: 'tool', ts: at(125), name: 'Read', detail: 'src/pages/Report.tsx' },
    { type: 'text', ts: at(130), text: 'Looking at how Print is wired up.' },
    { type: 'tool', ts: at(135), name: 'Edit', detail: 'src/pages/Report.tsx' },
    { type: 'text', ts: at(140), text: 'Sure, adding a blue Export CSV button next to Print.' },
    { type: 'tool', ts: at(145), name: 'Write', detail: 'src/pages/Report.test.tsx' },
    { type: 'text', ts: at(150), text: 'Running the tests now.' },
  ];
}

/** Plan finished; a human gate is open with an unanswered plan overview. */
export function waitingOnPlanGate(overrides: Partial<TaskDetail> = {}): TaskDetail {
  const run = makeRun({
    status: 'waiting',
    stage_index: 0,
    stages: [
      makeStage({
        id: 'plan',
        title: 'Plan',
        status: 'done',
        summary: 'Add a CSV export next to Print.',
        started_at: at(0),
        finished_at: at(60),
      }),
    ],
  });
  const question = makeQuestion({
    id: 10,
    run_id: run.id,
    stage_id: 'plan',
    stage_index: 0,
    kind: 'gate',
    full_text: PLAN_OVERVIEW_TEXT,
    plan_questions: PLAN_GATE_QUESTIONS,
    created_at: at(60),
  });
  return emptyDetail({
    task: makeTask({ status: 'waiting' }),
    runs: [run],
    activeRun: run,
    questions: [question],
    ...overrides,
  });
}

/** A stage's check ran out its rounds and failed the attempt; "retry?" is open. */
export function waitingOnFailure(overrides: Partial<TaskDetail> = {}): TaskDetail {
  const run = makeRun({
    status: 'waiting',
    started_at: at(60),
    stage_index: 1,
    stages: [
      makeStage({
        id: 'plan',
        title: 'Plan',
        status: 'done',
        summary: 'Add a CSV export next to Print.',
        started_at: at(60),
        finished_at: at(120),
      }),
      makeStage({
        id: 'test',
        title: 'Test',
        status: 'failed',
        summary: 'npm test failed: 2 suites red.',
        started_at: at(120),
        finished_at: at(240),
      }),
    ],
  });
  const question = makeQuestion({
    id: 11,
    run_id: run.id,
    stage_id: 'test',
    stage_index: 1,
    kind: 'failure',
    question: 'The "Test" stage failed: npm test failed: 2 suites red.',
    options: ['Retry stage', 'Abort run'],
    context: 'Stage failure',
    created_at: at(240),
  });
  return emptyDetail({
    task: makeTask({ status: 'waiting' }),
    runs: [run],
    activeRun: run,
    questions: [question],
    ...overrides,
  });
}

/** The agent asked its own free-form question mid-stage. */
export function waitingOnAgentQuestion(overrides: Partial<TaskDetail> = {}): TaskDetail {
  const run = makeRun({
    status: 'waiting',
    started_at: at(60),
    stage_index: 1,
    stages: [
      makeStage({
        id: 'plan',
        title: 'Plan',
        status: 'done',
        summary: 'Add a CSV export next to Print.',
        started_at: at(60),
        finished_at: at(120),
      }),
      makeStage({ id: 'implement', title: 'Implement', status: 'waiting', started_at: at(120) }),
    ],
  });
  const question = makeQuestion({
    id: 12,
    run_id: run.id,
    stage_id: 'implement',
    stage_index: 1,
    kind: 'agent',
    question: 'Should the export button say "Export CSV" or just "Export"?',
    options: ['Export CSV', 'Export'],
    context: '',
    created_at: at(210),
  });
  return emptyDetail({
    task: makeTask({ status: 'waiting' }),
    runs: [run],
    activeRun: run,
    questions: [question],
    ...overrides,
  });
}
