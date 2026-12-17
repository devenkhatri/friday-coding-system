import { describe, it, expect, beforeEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { insert, one, many, run as exec } from '../db.js';
import { PROJECTS_DIR } from '../env.js';
import { nowIso } from '../util.js';
import type { ClaudeResult } from './claude.js';

const runClaude = vi.fn();
vi.mock('./claude.js', () => ({ runClaude: (...args: unknown[]) => runClaude(...args) }));

const docs = await import('./docs.js');
const planMode = await import('./planMode.js');
const { breakdownFromDoc } = await import('./planBreakdownFromDoc.js');

// docs/workflow-simplification-plan.md, Phase 4: a plan that already exists gets
// its own front door. What is worth pinning is that no conversation happens
// first (the turn runs with no claude session to resume), that the document
// itself reaches the prompt, and that a second breakdown of the same plan is
// told what the first one already created.

let seq = 0;

function seedProject(): number {
  const now = nowIso();
  const dir = `doc-plan-proj-${++seq}`;
  fs.mkdirSync(path.join(PROJECTS_DIR, dir, 'repo'), { recursive: true });
  const projectId = insert('projects', { name: dir, dir, created_by: null, created_at: now });
  insert('repos', {
    project_id: projectId,
    name: 'repo',
    path: path.join(PROJECTS_DIR, dir, 'repo'),
    default_branch: 'main',
    has_remote: 0,
    created_at: now,
  });
  return projectId;
}

function mockTurn(result: Partial<ClaudeResult>) {
  runClaude.mockReturnValueOnce({ promise: Promise.resolve({ ok: true, ...result }), cancel: vi.fn() });
}

const TASKS_MARKER =
  'FRIDAY_PLAN_TASKS {"tasks":[{"title":"Add the queue table","description":"spec","priority":"P1","repo_id":null,"workflow_id":null,"touches":[],"depends_on":[]}]}';

function planDoc(projectId: number, content = '# Phase 1\n- Add the queue table\n- Drain it'): number {
  return docs.createNote(projectId, { title: 'Queue plan', content, userId: null, kind: 'plan' }).id;
}

const promptOf = () => String(runClaude.mock.calls.at(-1)![0].prompt);

beforeEach(() => {
  runClaude.mockReset();
});

describe('breakdownFromDoc', () => {
  it('refuses a document that is not a plan', async () => {
    const projectId = seedProject();
    const reference = docs.createNote(projectId, { title: 'House style', content: 'x', userId: null }).id;
    await expect(breakdownFromDoc(reference, 1)).rejects.toThrow(/only a plan document/);
    expect(runClaude).not.toHaveBeenCalled();
  });

  it('makes a session named after the document, stores the plan as its first file, and breaks it down with no prior turn', async () => {
    const projectId = seedProject();
    const docId = planDoc(projectId);
    mockTurn({ ok: true, resultText: TASKS_MARKER, sessionId: 'claude-doc-1', costUsd: 0.02 });

    const result = await breakdownFromDoc(docId, 1);

    expect(result.tasks.map(t => t.title)).toEqual(['Add the queue table']);
    expect(result.cost_usd).toBe(0.02);

    const session = planMode.getSessionOrThrow(result.session_id);
    expect(session.name).toBe('Queue plan');
    expect(session.project_id).toBe(projectId);
    expect(session.doc_id).toBe(docId);
    expect(session.status).toBe('idle');

    // The document is the session's plan file, reviewable in the session that
    // produced the tickets.
    const files = planMode.listFiles(result.session_id);
    expect(files.map(f => f.name)).toEqual(['Plan']);
    expect(files[0].content).toContain('Add the queue table');

    // No conversation preceded it: the turn resumed nothing, and the plan text
    // itself is what the agent was given.
    const call = runClaude.mock.calls.at(-1)![0];
    expect(call.resume).toBe(null);
    expect(String(call.prompt)).toContain('## The plan: Queue plan');
    expect(String(call.prompt)).toContain('- Drain it');
    // A first breakdown says nothing about existing tickets, because there are none.
    expect(String(call.prompt)).not.toContain('Tickets this plan already has');
  });

  it('hands a PDF over as a staged file for the agent to read, rather than as prompt text', async () => {
    const projectId = seedProject();
    const doc = docs.create(projectId, {
      title: 'Printed plan',
      data: Buffer.from('%PDF-1.7 plan'),
      filename: 'plan.pdf',
      mediaType: 'application/pdf',
      userId: null,
      kind: 'plan',
    });
    mockTurn({ ok: true, resultText: TASKS_MARKER, sessionId: 'claude-doc-2', costUsd: 0 });

    const result = await breakdownFromDoc(doc.id, 1);

    // Nothing to store as text, so the session has no plan file; the prompt
    // points at the file on disk instead and the bytes are really there.
    expect(planMode.listFiles(result.session_id)).toEqual([]);
    const prompt = promptOf();
    expect(prompt).toContain('## The plan: Printed plan');
    expect(prompt).toContain('Read tool');
    const staged = /(\S*printed-plan\.pdf)/.exec(prompt)?.[1];
    expect(staged).toBeTruthy();
    expect(fs.readFileSync(staged!, 'utf8')).toBe('%PDF-1.7 plan');
  });

  it('lists the tickets the plan already has when it is broken down again, and asks for only what is new', async () => {
    const projectId = seedProject();
    const docId = planDoc(projectId);
    const now = nowIso();
    const umbrellaId = insert('tasks', {
      project_id: projectId,
      title: 'Queue plan',
      description: '',
      status: 'ready',
      priority: 'P2',
      position: 1,
      created_at: now,
      updated_at: null,
    });
    insert('tasks', {
      project_id: projectId,
      parent_id: umbrellaId,
      title: 'Add the queue table',
      description: '',
      status: 'done',
      priority: 'P2',
      position: 2,
      created_at: now,
      updated_at: null,
    });
    docs.setUmbrella(docId, umbrellaId);

    mockTurn({ ok: true, resultText: TASKS_MARKER, sessionId: 'claude-doc-3', costUsd: 0 });
    await breakdownFromDoc(docId, 1);

    const prompt = promptOf();
    expect(prompt).toContain('Tickets this plan already has');
    expect(prompt).toContain('- Add the queue table [done]');
    expect(prompt).toContain('Propose only work that none of them covers');
  });

  it('leaves the session idle and reports the failure when the turn fails', async () => {
    const projectId = seedProject();
    const docId = planDoc(projectId);
    mockTurn({ ok: false, error: 'the CLI died' });
    await expect(breakdownFromDoc(docId, 1)).rejects.toThrow(/the breakdown failed/);
    const sessions = many<{ id: number; status: string }>(
      'SELECT id, status FROM plan_sessions WHERE doc_id = ?',
      docId,
    );
    expect(sessions).toHaveLength(1);
    expect(sessions[0].status).toBe('idle');
    // A failed breakdown leaves the document exactly where it was.
    expect(
      one<{ umbrella_task_id: number | null }>('SELECT umbrella_task_id FROM docs WHERE id = ?', docId),
    ).toMatchObject({ umbrella_task_id: null });
    exec('DELETE FROM plan_sessions WHERE doc_id = ?', docId);
  });
});
