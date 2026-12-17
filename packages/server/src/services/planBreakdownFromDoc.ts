import path from 'node:path';
import { many, update } from '../db.js';
import type { TaskRow } from '../db/rows.js';
import * as docs from './docs.js';
import * as planMode from './planMode.js';
import { PLANS_DIR } from '../env.js';
import { HttpError } from '../util.js';
import type { DocBreakdownResult } from '@friday/shared';

// Breaking a plan document straight into tickets, with no conversation first.
// docs/workflow-simplification-plan.md, Phase 4: planMode's own breakdown()
// refuses to run until the session has a Claude session id, so a plan that
// already exists had to be pasted into a whiteboard and confirmed before the
// Break down button worked. This is the same turn without that precondition:
// a plan session made silently, named after the document, the document itself
// as its first plan file, and the plan's text handed to the agent as prompt
// context rather than as a transcript to resume.
//
// The same call serves "break down the changes" (the document was edited after
// it was converted) and "next wave" (every current child is done): both list the
// tickets that already exist under the document's umbrella and ask for only what
// is new, so a second breakdown never duplicates the first.

// A plan document can be long, and the prompt carries the whole of it. Same cap
// as a plan file's content in planMode.ts, for the same reason: past this, the
// turn is paying for text the agent will not act on.
const MAX_PLAN_CHARS = 20_000;
// Enough to show what a wave already covered without turning the prompt into a
// board dump; a plan with more open children than this has bigger problems.
const MAX_EXISTING_TICKETS = 60;

// The plan file every doc-born session starts with, so the session reads like a
// whiteboard that had already written its plan down.
const PLAN_FILE_NAME = 'Plan';

function planText(doc: docs.Doc): string {
  // Only text-typed documents can be read as text at all (docs.isEditable). A
  // PDF or an image is handed over as a staged file instead - see below.
  if (!doc.editable) return '';
  return docs.readText(doc).slice(0, MAX_PLAN_CHARS);
}

// What the agent is told the plan is. Text documents ride in the prompt whole;
// anything else (a PDF, an image of a whiteboard) is staged on disk exactly the
// way an @doc: reference already is, and the agent opens it with the Read tool,
// which handles both.
function planSection(doc: docs.Doc, sessionId: number, text: string): string {
  const heading = `## The plan: ${doc.title}`;
  if (text) return `${heading}\n\n${text}`;
  const lines = docs.stage([doc], path.join(PLANS_DIR, `plan-${sessionId}-files`, 'docs'));
  if (!lines.length) throw new HttpError(400, 'the document has no readable file to break down');
  return [
    heading,
    'The plan is the file below rather than text in this prompt. Open it with the Read tool - it handles markdown, images and PDFs - and read all of it before proposing anything.',
    ...lines,
  ].join('\n');
}

// The tickets this document already made, so a second breakdown proposes only
// what is new. Absent entirely on a first breakdown, which keeps that prompt as
// short as it is today.
function existingTicketsSection(umbrellaTaskId: number | null): string {
  if (umbrellaTaskId == null) return '';
  const children = many<Pick<TaskRow, 'id' | 'title' | 'status'>>(
    'SELECT id, title, status FROM tasks WHERE parent_id = ? ORDER BY position, id',
    umbrellaTaskId,
  ).slice(0, MAX_EXISTING_TICKETS);
  if (!children.length) return '';
  return [
    '## Tickets this plan already has',
    'These already exist on the board under this plan, with their current status:',
    ...children.map(c => `- ${c.title} [${c.status}]`),
    'Propose only work that none of them covers: the part of the plan they have not reached yet, or what the plan gained since they were written. Never restate, re-scope or duplicate one of them, and if every remaining item is already covered, propose nothing.',
  ].join('\n');
}

export async function breakdownFromDoc(docId: number, userId: number): Promise<DocBreakdownResult> {
  const doc = docs.get(docId);
  if (!doc) throw new HttpError(404, 'document not found');
  if (doc.kind !== 'plan') throw new HttpError(400, 'only a plan document can be broken down into tasks');

  // Silent: nothing about this session is a conversation, so it is created and
  // named here rather than by a person picking a title on the whiteboard.
  const created = planMode.createSession(doc.project_id, userId, {});
  planMode.updateSession(created.id, { name: doc.title });
  update('plan_sessions', created.id, { doc_id: doc.id });

  const text = planText(doc);
  // The document as the session's plan file, so the plan is reviewable in the
  // session it produced tickets from, exactly like a whiteboard's own files.
  if (text) planMode.upsertFiles(created.id, [{ name: PLAN_FILE_NAME, content: text }]);

  const session = planMode.getSessionOrThrow(created.id);
  const { cwd } = planMode.projectContext(session);
  const result = await planMode.runBreakdown(session, cwd, {
    context: [planSection(doc, session.id, text), existingTicketsSection(doc.umbrella_task_id)],
  });
  return { ...result, session_id: session.id };
}
