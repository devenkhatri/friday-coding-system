// One typed builder per shared type the thread reads, each with a plausible
// default and every field overridable - the same shape as
// packages/server/src/test/fixtures.ts, kept here because that file is
// server-only and cannot be imported from the web. fixtures.ts composes these
// into the named scenarios docs/task-page-plan.md lists; nothing here is
// scenario-specific, so reach for these directly when a test needs one row that
// does not fit a named scenario.

import type {
  Activity,
  Attachment,
  Comment,
  EvidenceSet,
  Followup,
  Question,
  Run,
  RunMessage,
  StageState,
  Task,
  TaskUpdate,
} from '../../../api';

// A fixed clock, offset in whole seconds, so every timestamp in a scenario reads
// as "this many seconds after the task was created" instead of a wall of
// unrelated-looking ISO strings.
const BASE = Date.parse('2026-09-01T09:00:00.000Z');
export function at(offsetSeconds: number): string {
  return new Date(BASE + offsetSeconds * 1000).toISOString();
}

export function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    effort_level: 'standard',
    autopilot: null,
    id: 1,
    project_id: 1,
    parent_id: null,
    title: 'Add CSV export to the reports page',
    description: 'Let a project admin download the current report as a CSV file, next to the existing Print button.',
    status: 'backlog',
    priority: 'P2',
    assignee_id: null,
    workflow_id: 1,
    repo_ids: [1],
    due_date: null,
    position: 0,
    label_ids: [],
    created_by: 2,
    created_at: at(0),
    updated_at: null,
    task_number: 42,
    spec_version: 1,
    ...overrides,
  };
}

export function makeStage(overrides: Partial<StageState> = {}): StageState {
  return {
    id: 'plan',
    title: 'Plan',
    status: 'pending',
    summary: '',
    session_id: null,
    attempts: 0,
    model: 'sonnet',
    started_at: null,
    finished_at: null,
    ...overrides,
  };
}

export function makeRun(overrides: Partial<Run> = {}): Run {
  return {
    id: 100,
    run_number: 1,
    task_id: 1,
    project_id: 1,
    repo_id: 1,
    workflow_id: 1,
    workflow_name: 'Feature',
    status: 'running',
    stage_index: 0,
    stages: [makeStage()],
    branch: 'friday/42',
    worktree: '/tmp/friday/42',
    base_branch: 'main',
    pr_url: null,
    cost_usd: 0.4,
    error: null,
    started_at: at(0),
    finished_at: null,
    input: null,
    context_chars: 4000,
    scope: 'repo',
    workspace: null,
    ...overrides,
  };
}

export function makeQuestion(overrides: Partial<Question> = {}): Question {
  return {
    id: 1,
    task_id: 1,
    run_id: 100,
    stage_id: 'plan',
    stage_index: 0,
    kind: 'gate',
    question: 'Review the "Plan" stage output.',
    options: ['Approve and continue', 'Request changes (add a note)', 'Abort run'],
    context: 'Gate on stage "Plan"',
    full_text: null,
    plan_questions: null,
    answer: null,
    answered_by: null,
    created_at: at(60),
    answered_at: null,
    ...overrides,
  };
}

export function makeAttachment(overrides: Partial<Attachment> = {}): Attachment {
  return {
    id: 1,
    owner_kind: 'task',
    owner_id: 1,
    bucket: null,
    kind: 'input',
    sha256: '0'.repeat(64),
    filename: 'screenshot.png',
    media_type: 'image/png',
    bytes: 24_000,
    title: null,
    created_by: 2,
    created_at: at(0),
    run_id: null,
    stage_id: null,
    round: null,
    set_id: null,
    // Already said, and not as part of a message of its own: the file a person
    // attached when they filed the ticket, which is what most fixtures mean.
    sent_at: at(0),
    message_id: null,
    ...overrides,
  };
}

export function makeEvidenceSet(overrides: Partial<EvidenceSet> = {}): EvidenceSet {
  return {
    id: 1,
    task_id: 1,
    run_id: 100,
    stage_id: 'verify',
    round: null,
    status: 'passed',
    flow: 'Sign in and export a report',
    target: { kind: 'web', url: 'http://localhost:4600' },
    video_attachment_id: null,
    steps: [{ name: 'Sign in', at: 0, status: 'passed', error: null, attachment_id: null }],
    summary: 'Signed in, opened Reports, downloaded the CSV.',
    started_at: at(0),
    finished_at: at(30),
    created_at: at(30),
    ...overrides,
  };
}

export function makeComment(overrides: Partial<Comment> = {}): Comment {
  return {
    id: 1,
    task_id: 1,
    kind: 'user',
    user_id: 2,
    user_name: 'Ana',
    avatar_color: '#6e8bff',
    body: 'Looks good to me.',
    created_at: at(0),
    can_delete: true,
    ...overrides,
  };
}

export function makeActivity(overrides: Partial<Activity> = {}): Activity {
  return {
    id: 1,
    task_id: 1,
    user_id: null,
    user_name: null,
    type: 'status_changed',
    data: { from: 'ready', to: 'running' },
    created_at: at(0),
    ...overrides,
  };
}

export function makeUpdate(overrides: Partial<TaskUpdate> = {}): TaskUpdate {
  return {
    id: 1,
    task_id: 1,
    body: 'Also handle the empty-report case.',
    source: 'manual',
    run_id: null,
    status: 'open',
    folded_into_version: null,
    created_by: 2,
    user_name: 'Ana',
    created_at: at(0),
    folded_at: null,
    ...overrides,
  };
}

export function makeFollowup(overrides: Partial<Followup> = {}): Followup {
  return {
    id: 1,
    task_id: 1,
    instruction: 'Make the Export CSV button blue.',
    status: 'pending',
    run_id: null,
    user_name: 'Ana',
    created_at: at(0),
    finished_at: null,
    ...overrides,
  };
}

export function makeRunMessage(overrides: Partial<RunMessage> = {}): RunMessage {
  return {
    id: 1,
    run_id: 100,
    stage_id: 'implement',
    role: 'implementer',
    body: 'Also make the button blue please.',
    mode: 'now',
    status: 'delivered',
    created_at: at(0),
    sent_at: at(0),
    delivered_at: at(0),
    author_name: 'Ana',
    ...overrides,
  };
}
