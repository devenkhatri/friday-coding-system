import { many, one, run, parseJson } from '../../db.js';
import { bus, emitState } from '../../sse.js';
import { HttpError, nowIso, redactSecrets } from '../../util.js';
import type { DashboardDraft, RunEvent } from '@friday/shared';
import type { Draft, DraftRow } from './types.js';

// The draft row's read side: what a draft looks like once it exists (running,
// ready or errored), the board's listings over it, and the live-event bus a
// running draft's progress streams on. index.ts's runDraft() is the only
// writer of a draft's own row; everything here only reads task_drafts or
// clears what a finished or dismissed draft left behind.

// The agent's most recent step per running draft, so a browser that reloaded (or one
// that only just opened) sees what it is doing instead of a bare spinner. Memory-only:
// a draft cannot outlive the process that ran it anyway - recoverOrphanDrafts fails
// any row a restart left behind. Exported (not wrapped in a setter) the same way
// runner/live.ts exposes activeRuns directly, so runDraft() shares this one instance.
export const lastEvents = new Map<number, RunEvent>();
const LIVE_EVENT_TYPES = ['init', 'tool', 'tool_error', 'text', 'result'];

// Cancel handles for drafts still being written, so dismissing one stops the agent
// rather than leaving it to finish a ticket nobody will read.
export const activeDrafts = new Map<number, () => void>();

export const getDraft = (id: number): DraftRow | null => one<DraftRow>('SELECT * FROM task_drafts WHERE id = ?', id);

export function getDraftOrThrow(id: number): DraftRow {
  const row = getDraft(id);
  if (!row) throw new HttpError(404, 'draft not found');
  return row;
}

export interface PublicAiDraft {
  id: number;
  project_id: number;
  status: 'running' | 'ready' | 'error';
  from_scratch: boolean;
  input: Draft | null;
  draft: Draft | null;
  error: string | null;
  cost_usd: number;
  attachment_bucket: string | null;
  created_at: string;
  updated_at: string;
  last_event: RunEvent | null;
}

export function publicDraft(row: DraftRow): PublicAiDraft {
  return {
    id: row.id,
    project_id: row.project_id,
    status: row.status as 'running' | 'ready' | 'error',
    from_scratch: !!row.from_scratch,
    input: parseJson<Draft | null>(row.input, null),
    draft: parseJson<Draft | null>(row.draft, null),
    error: row.error,
    cost_usd: row.cost_usd,
    attachment_bucket: row.attachment_bucket,
    created_at: row.created_at,
    updated_at: row.updated_at,
    last_event: lastEvents.get(row.id) ?? null,
  };
}

export function listDrafts(projectId: number): PublicAiDraft[] {
  return many<DraftRow>('SELECT * FROM task_drafts WHERE project_id = ? ORDER BY id', projectId).map(publicDraft);
}

// Same clip the board's Drafting row uses so a heading never runs past one line.
function firstLine(text: string): string {
  const line = text.split('\n').find(l => l.trim()) ?? '';
  return line.trim().length > 60 ? line.trim().slice(0, 57) + '...' : line.trim();
}

// What a draft is called before anyone has reviewed it: the agent's title, else
// the human's own title, else the first line of what they typed, else a plain
// placeholder. Exported so the web can share the rule later instead of
// re-parsing the draft's JSON columns itself.
export function draftHeading(row: Pick<DraftRow, 'input' | 'draft'>): string {
  const draft = parseJson<Draft | null>(row.draft, null);
  const input = parseJson<Draft | null>(row.input, null);
  return draft?.title || input?.title || firstLine(input?.description ?? '') || 'New ticket';
}

type WaitingDraftRow = Pick<
  DraftRow,
  'id' | 'project_id' | 'status' | 'input' | 'draft' | 'error' | 'created_at' | 'updated_at'
> & {
  project_name: string;
  project_prefix: string | null;
};

// The dashboard's Waiting-on-you strip: every ready or failed draft across the
// projects a person can see, newest first. A running draft is not on it yet -
// nobody can act on it until the agent is done.
export function listWaitingDrafts(projectIds: number[]): DashboardDraft[] {
  if (!projectIds.length) return [];
  const placeholders = projectIds.map(() => '?').join(',');
  const rows = many<WaitingDraftRow>(
    `SELECT d.id, d.project_id, d.status, d.input, d.draft, d.error, d.created_at, d.updated_at,
       p.name AS project_name, p.prefix AS project_prefix
     FROM task_drafts d JOIN projects p ON p.id = d.project_id
     WHERE d.project_id IN (${placeholders}) AND d.status IN ('ready', 'error')
     ORDER BY d.updated_at DESC`,
    ...projectIds,
  );
  return rows.map(row => ({
    id: row.id,
    project_id: row.project_id,
    project_name: row.project_name,
    project_prefix: row.project_prefix,
    status: row.status as 'ready' | 'error',
    title: draftHeading(row),
    error: row.error,
    created_at: row.created_at,
    updated_at: row.updated_at,
  }));
}

// A draft is consumed by being reviewed: the form takes it over on Create, and a
// failed one is dismissed by hand. Either way the row stops being the board's problem.
export function deleteDraft(id: number): void {
  const row = getDraft(id);
  run('DELETE FROM task_drafts WHERE id = ?', id);
  activeDrafts.get(id)?.();
  activeDrafts.delete(id);
  lastEvents.delete(id);
  emitState({ project_id: row?.project_id });
}

// Same redaction rule as run and chat transcripts: secrets never reach a browser.
export function emitDraftEvent(draftId: number, projectId: number, event: Record<string, unknown>): void {
  const parsed = JSON.parse(redactSecrets(JSON.stringify({ ts: nowIso(), ...event }))) as RunEvent;
  if (LIVE_EVENT_TYPES.includes(parsed.type)) lastEvents.set(draftId, parsed);
  bus.emit('draft_event', { draft_id: draftId, project_id: projectId, event: parsed });
}
