// The thread's own vocabulary: one card per thing that happened on a task, in the
// order it happened. Plain types only, like activityText.ts and planOverview.ts
// next door - buildThread.ts (the builder) is the only place that constructs these.
//
// See docs/task-page-plan.md, "The thread" table, for what each card shows on its
// face and under its Details disclosure; this is the data each card is built from.

import type {
  Activity,
  Attachment,
  Comment,
  EvidenceSet,
  Followup,
  ProposedFollowUp,
  Question,
  Run,
  RunMessage,
  StageState,
  Task,
  TaskUpdate,
} from '../../../api';

// The color a system line or its icon reads as. Mirrors the palette everywhere
// else on the page uses for ok/warn/danger, plus a quiet default for a line that
// is neither good nor bad news, just a record.
export type ThreadTone = 'ok' | 'warn' | 'danger' | 'muted';

// The spec as the person's first message. Later additions to the task that are
// not follow-ups sit under it as small addenda; a follow-up's own update belongs
// to that FollowupItem instead (source: 'followup' updates are excluded here).
export interface AskItem {
  kind: 'ask';
  at: string;
  key: string;
  task: Task;
  inputFiles: Attachment[];
  addenda: TaskUpdate[];
}

// A grey divider line naming a run, drawn only when a task has more than one
// (buildThread only emits these once total > 1, since a single-run task has
// nothing to disambiguate). Never emitted for a follow-up run.
export interface RunItem {
  kind: 'run';
  at: string;
  key: string;
  run: Run;
  index: number;
  total: number;
}

// A live stage's latest sentence and what it is doing right now, read backwards
// off the event stream the way Chat.tsx's activityLabel does. Both null once the
// stage stops being the live one (done, failed, or simply not the active run's
// current stage).
export interface StageFace {
  text: string | null;
  activity: string | null;
}

// One stage of a run: working, done, or failed. Pending stages belong to the
// progress strip, not the thread - they have not happened yet.
export interface StageItem {
  kind: 'stage';
  at: string;
  key: string;
  run: Run;
  stage: StageState;
  stageIndex: number;
  // Every question parked on this run+stage, in id order - a plan stage's gate
  // question(s) live here too, alongside an ordinary stage's check/failure ones.
  questions: Question[];
  openQuestion: Question | null;
  // Messages sent to this run while this stage was running. Also surfaced as
  // their own MessageItem below (see MessageItem's note on why both exist).
  messages: RunMessage[];
  evidence: Attachment[];
  sets: EvidenceSet[];
  live: boolean;
  face: StageFace;
  // The stage reads as the plan gate: it carries a 'gate' question, or its id or
  // title mentions "plan". Renaming the seeded stage titles is out of scope for
  // this program, so title matching is a deliberate fallback alongside the
  // question kind, not a substitute for it.
  isPlan: boolean;
}

// A message sent while Friday works, rendered as the person's own bubble. Emitted
// once per RunMessage in addition to being listed on that message's StageItem
// (`messages` above) - Step 3 renders whichever reads better in context (inline
// in the stage's transcript, or as its own bubble), and can safely use both
// without double-counting since they carry the same message id.
export interface MessageItem {
  kind: 'message';
  at: string;
  key: string;
  run: Run;
  message: RunMessage;
  // The files this message carried: what was staged in the box when it was sent.
  // They stay owned by the task - every later run still reads them - but they
  // are shown here, in the message that said them, rather than on the ask.
  files: Attachment[];
  // The agent's next words after this message was delivered - the reply Step 3
  // shows under the person's bubble. Only ever set for the active run; null for
  // a message on a finished run, one never delivered, or one delivered but not
  // yet answered.
  reply: string | null;
}

// A quick change asked for after a run finished (or before one ever started).
// The run it landed on may be null (queued, nothing has picked it up yet), and
// so may the update it wrote (older data, or one this task never recorded).
export interface FollowupItem {
  kind: 'followup';
  at: string;
  key: string;
  followup: Followup;
  run: Run | null;
  update: TaskUpdate | null;
  sets: EvidenceSet[];
}

// "Ready for your review": a finished run's summary, its proof, and the PR.
// Emitted once per non-follow-up run whose status is 'done', after that run's
// own stage cards.
export interface ReviewItem {
  kind: 'review';
  at: string;
  key: string;
  run: Run;
  summaries: StageState[];
  evidence: Attachment[];
  sets: EvidenceSet[];
  prUrl: string | null;
  approved: boolean;
  // The follow-up ticket this run's last word recommended (task #140): an
  // Investigate report's own "file this next", which the card offers as a task
  // to create rather than leaving a person to retype it. Null on a run whose
  // stages recommended nothing, which is most of them.
  proposed: ProposedFollowUp | null;
}

// A small grey line: approved, reopened, canceled, and the rest of the audit
// trail a card does not already say for itself. Built from a task_activity row
// or from one of Friday's own run-log comments - never both, so exactly one of
// `activity`/`comment` is set.
export interface SystemItem {
  kind: 'system';
  at: string;
  key: string;
  text: string;
  tone: ThreadTone;
  activity: Activity | null;
  comment: Comment | null;
}

// A team comment: not an instruction, a note left for whoever reads the thread
// next. `toFriday` is true when the body is addressed to the read-only
// discussion agent (ADDRESSED_TO_FRIDAY in ../../../api), which the card can use
// to badge it as a question rather than a plain note.
export interface NoteItem {
  kind: 'note';
  at: string;
  key: string;
  comment: Comment;
  toFriday: boolean;
}

// The read-only discussion agent's answer to a note addressed to it.
export interface ReplyItem {
  kind: 'reply';
  at: string;
  key: string;
  comment: Comment;
}

export type ThreadItem =
  AskItem | RunItem | StageItem | MessageItem | FollowupItem | ReviewItem | SystemItem | NoteItem | ReplyItem;

// One dot in the progress strip.
export interface ProgressStep {
  id: string;
  title: string;
  status: string;
  current: boolean;
  key: string;
}

// One row of the progress strip: a run and the dots for its stages. A single-repo
// task (or a task whose latest runs did not start together) always gets exactly
// one row; see buildProgress in buildThread.ts for when more than one is returned.
export interface ProgressRow {
  run: Run;
  steps: ProgressStep[];
}
