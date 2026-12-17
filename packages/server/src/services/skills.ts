import path from 'node:path';
import type { Skill, SkillProposal, SkillVersion } from '@friday/shared';
import { getSetting, insert, many, one, parseJson, run, setSetting, update } from '../db.js';
import type { AssistantJobRow, SkillRow, SkillVersionRow } from '../db/rows.js';
import { DATA_DIR } from '../env.js';
import { log } from '../log.js';
import { emitState } from '../sse.js';
import { HttpError, errorMessage, nowIso, parseMarker, truncate } from '../util.js';
import { runAs } from './builtinAgents.js';
import { runClaude } from './claude.js';
import { listExecutions } from './computer/audit.js';
import { emitJobEvent } from './computer/events.js';
import { addPromptSection } from './computer/operatorPrompt.js';
import { jaccard, tokenize } from './learning/types.js';

// What the operator learned to do for a person (docs/cognitive-architecture-plan.md,
// "Skills and learning"): a numbered procedure in markdown, with a version and use
// counters. After a job that took real work, an agent proposes a procedure (or a
// revision of one that was used); a person accepts or rejects it by voice or on the
// Memory page. An accepted skill rides in the operator's prompt when a job's goal
// matches it. A brand-new proposal is a skills row at version 0 with an empty body
// plus a proposed skill_versions row; accepting it makes version 1 real.

export const MARKER = 'FRIDAY_SKILL';

const MATCH_AT = 0.12;
// A candidate this close to a skill the person already has, or has been offered, is not new.
const DUPLICATE_AT = 0.5;
const MIN_ALLOWED_CALLS = 4;
const MAX_TRACE_LINES = 80;
const MAX_NAME = 120;
const MAX_DESCRIPTION = 300;
const MAX_BODY = 8000;
const MAX_KEYWORDS = 12;
const MAX_REASON = 500;

function toSkill(r: SkillRow): Skill {
  return { ...r, keywords: parseJson<string[]>(r.keywords, []), status: r.status === 'retired' ? 'retired' : 'active' };
}

function toVersion(r: SkillVersionRow): SkillVersion {
  return {
    ...r,
    source: r.source === 'human' ? 'human' : 'learner',
    status: r.status === 'accepted' || r.status === 'rejected' ? r.status : 'proposed',
  };
}

function byId(id: number): Skill | null {
  const r = one<SkillRow>('SELECT * FROM skills WHERE id = ?', id);
  return r ? toSkill(r) : null;
}

export function get(userId: number, id: number): Skill | null {
  const s = byId(id);
  return s && s.user_id === userId ? s : null;
}

export function list(userId: number, opts: { includeRetired?: boolean; includeProposed?: boolean } = {}): Skill[] {
  return many<SkillRow>(
    `SELECT * FROM skills WHERE user_id = ? ${opts.includeRetired ? '' : "AND status = 'active'"} ${opts.includeProposed ? '' : 'AND version >= 1'}
     ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, times_used DESC, updated_at DESC, id DESC`,
    userId,
  ).map(toSkill);
}

const skillText = (s: Skill): Set<string> => tokenize(`${s.name} ${s.description} ${s.keywords.join(' ')}`);

// Active skills whose name, description and keywords share enough words with the goal.
export function match(userId: number, goal: string, k = 3): Skill[] {
  const said = tokenize(goal);
  return list(userId)
    .map(s => ({ s, score: jaccard(said, skillText(s)) }))
    .filter(x => x.score >= MATCH_AT)
    .sort((a, b) => b.score - a.score)
    .slice(0, k)
    .map(x => x.s);
}

export function promptSection(user: { id: number }, goal: string): string {
  const found = match(user.id, goal);
  if (!found.length) return '';
  return (
    '## Procedures you know\nFollow these when they fit; say in your summary which you used.\n' +
    found.map(s => `### ${s.name} (skill #${s.id}, v${s.version})\n${s.description}\n\n${s.body}`).join('\n\n')
  );
}

export function used(
  userId: number,
  skillIds: number[],
  outcome: 'done' | 'failed' | 'needs_person' | 'stopped',
): void {
  for (const id of skillIds) {
    const s = get(userId, id);
    if (!s) continue;
    update('skills', id, {
      times_used: s.times_used + 1,
      times_succeeded: s.times_succeeded + (outcome === 'done' ? 1 : 0),
      times_failed: s.times_failed + (outcome === 'failed' ? 1 : 0),
    });
  }
}

// ---------- versions and decisions ----------

export function versions(userId: number, skillId: number): SkillVersion[] {
  if (!get(userId, skillId)) throw new HttpError(404, 'skill not found');
  return many<SkillVersionRow>(
    'SELECT * FROM skill_versions WHERE skill_id = ? ORDER BY version DESC, id DESC',
    skillId,
  ).map(toVersion);
}

export function proposals(userId: number): SkillProposal[] {
  const rows = many<SkillVersionRow>(
    `SELECT v.* FROM skill_versions v JOIN skills s ON s.id = v.skill_id
     WHERE s.user_id = ? AND v.status = 'proposed' ORDER BY v.id DESC`,
    userId,
  );
  const out: SkillProposal[] = [];
  for (const r of rows) {
    const skill = byId(r.skill_id);
    if (skill) out.push({ version: toVersion(r), skill, is_new: skill.version === 0 });
  }
  return out;
}

function proposedVersion(userId: number, versionId: number, skillId?: number): { v: SkillVersion; skill: Skill } {
  const r = one<SkillVersionRow>('SELECT * FROM skill_versions WHERE id = ?', versionId);
  const skill = r ? get(userId, r.skill_id) : null;
  if (!r || !skill || (skillId !== undefined && r.skill_id !== skillId))
    throw new HttpError(404, 'skill version not found');
  if (r.status !== 'proposed') throw new HttpError(409, 'that version was already decided');
  return { v: toVersion(r), skill };
}

export function accept(userId: number, versionId: number, skillId?: number): Skill {
  const { v, skill } = proposedVersion(userId, versionId, skillId);
  if (v.version <= skill.version) throw new HttpError(409, 'a newer version of this skill is already in place');
  const now = nowIso();
  update('skill_versions', v.id, { status: 'accepted', decided_at: now });
  update('skills', skill.id, { body: v.body, version: v.version, updated_at: now });
  return byId(skill.id)!;
}

export function reject(userId: number, versionId: number, skillId?: number): void {
  const { v, skill } = proposedVersion(userId, versionId, skillId);
  if (skill.version === 0 && v.version === 1) {
    run('DELETE FROM skill_versions WHERE skill_id = ?', skill.id);
    run('DELETE FROM skills WHERE id = ?', skill.id);
    return;
  }
  update('skill_versions', v.id, { status: 'rejected', decided_at: nowIso() });
}

const nextVersion = (skillId: number): number =>
  (one<{ v: number | null }>('SELECT MAX(version) AS v FROM skill_versions WHERE skill_id = ?', skillId)?.v ?? 0) + 1;

export interface SkillPatch {
  name?: string;
  description?: string;
  keywords?: string[];
  body?: string;
  status?: 'active' | 'retired';
}

const cleanKeywords = (v: string[]): string[] =>
  v
    .map(k => truncate(String(k).trim(), 40))
    .filter(Boolean)
    .slice(0, MAX_KEYWORDS);

// A person's edit. A changed body is recorded as an accepted human version.
export function edit(userId: number, skillId: number, patch: SkillPatch): Skill {
  const s = get(userId, skillId);
  if (!s || s.version < 1) throw new HttpError(404, 'skill not found');
  const now = nowIso();
  const set: Partial<SkillRow> = { updated_at: now };
  if (patch.name !== undefined) {
    const name = truncate(patch.name.trim(), MAX_NAME);
    if (!name) throw new HttpError(400, 'a skill needs a name');
    set.name = name;
  }
  if (patch.description !== undefined) set.description = truncate(patch.description.trim(), MAX_DESCRIPTION);
  if (patch.keywords !== undefined) set.keywords = JSON.stringify(cleanKeywords(patch.keywords));
  if (patch.status !== undefined) set.status = patch.status;
  if (patch.body !== undefined) {
    const body = truncate(patch.body.trim(), MAX_BODY);
    if (!body) throw new HttpError(400, 'a skill needs a body');
    if (body !== s.body) {
      const version = nextVersion(s.id);
      insert('skill_versions', {
        skill_id: s.id,
        version,
        body,
        reason: 'Edited by a person',
        source: 'human',
        status: 'accepted',
        created_at: now,
        decided_at: now,
      });
      set.body = body;
      set.version = version;
    }
  }
  update('skills', s.id, set);
  return byId(s.id)!;
}

export const autoAccept = (userId: number): boolean => getSetting(`skills_auto_accept:${userId}`) === '1';

export function setAutoAccept(userId: number, on: boolean): void {
  setSetting(`skills_auto_accept:${userId}`, on ? '1' : '0');
}

// ---------- the learner ----------

export interface ParsedSkill {
  name: string;
  description: string;
  keywords: string[];
  body: string;
  reason: string;
  skill_id?: number;
}

export function parseSkill(text: string | undefined): ParsedSkill | null {
  const raw = parseMarker(text, MARKER);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const name = typeof r.name === 'string' ? truncate(r.name.trim(), MAX_NAME) : '';
  const body = typeof r.body === 'string' ? truncate(r.body.trim(), MAX_BODY) : '';
  if (!name || !body) return null;
  const out: ParsedSkill = {
    name,
    body,
    description: typeof r.description === 'string' ? truncate(r.description.trim(), MAX_DESCRIPTION) : '',
    keywords: Array.isArray(r.keywords)
      ? cleanKeywords(r.keywords.filter((k): k is string => typeof k === 'string'))
      : [],
    reason: typeof r.reason === 'string' ? truncate(r.reason.trim(), MAX_REASON) : '',
  };
  if (typeof r.skill_id === 'number' && Number.isInteger(r.skill_id) && r.skill_id > 0) out.skill_id = r.skill_id;
  return out;
}

const RULES =
  "A skill is a procedure the operator can follow next time without rediscovering it: numbered steps naming the tools and what to look for, the checks that proved each step, the dead ends to avoid. Write it for this person's machine and apps as the trace shows them. Keep it under 60 lines. For a skill that was used, rewrite only what the trace shows was wrong or missing, and say why in reason. If the job was too small or too specific to be worth a skill, answer with an empty line and no marker.";

function learnerPrompt(job: AssistantJobRow, user: { name: string }, revising: Skill | null): string {
  const trace = listExecutions(job.id)
    .slice(0, MAX_TRACE_LINES)
    .map(
      e =>
        `${e.tool} ${e.decision} ${e.ok ? 'ok' : 'failed'}: ${truncate(JSON.stringify(e.input), 160)} -> ${truncate(e.output, 160)}`,
    );
  return [
    `You are Friday's skill writer. The operator just carried out a job on ${user.name}'s computer. Decide whether it should be written down as a reusable procedure.`,
    `## The goal\n${job.goal}`,
    `## The outcome\n${job.status}: ${job.summary}`,
    `## The trace\n${trace.join('\n')}`,
    revising ? `## The skill that was used (skill #${revising.id}, v${revising.version})\n${revising.body}` : '',
    `## Rules\n${RULES}`,
    `## Format\nEnd your reply with a single line, raw JSON, no code fence:\n${MARKER} {"name":"...","description":"one line","keywords":["..."],"body":"markdown","reason":"why this version"${revising ? `,"skill_id":${revising.id}` : ''}}`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

// How alike two procedures read: the best of their names, their descriptions and both together.
function overlap(a: { name: string; description: string }, b: { name: string; description: string }): number {
  return Math.max(
    jaccard(tokenize(a.name), tokenize(b.name)),
    jaccard(tokenize(a.description), tokenize(b.description)),
    jaccard(tokenize(`${a.name} ${a.description}`), tokenize(`${b.name} ${b.description}`)),
  );
}

// Whether the candidate repeats something already pending, or an active skill the job did not use
// (one it did use is what a revision is for).
function isDuplicate(userId: number, parsed: ParsedSkill, revisingId: number | null): boolean {
  if (proposals(userId).some(p => overlap(parsed, p.skill) >= DUPLICATE_AT)) return true;
  return list(userId).some(s => s.id !== revisingId && overlap(parsed, s) >= DUPLICATE_AT);
}

function allowedCalls(jobId: number): number {
  return (
    one<{ n: number }>("SELECT COUNT(*) AS n FROM tool_executions WHERE job_id = ? AND decision = 'allow'", jobId)?.n ??
    0
  );
}

// Never throws into its caller: a failed learner is logged and proposes nothing.
export async function propose(job: AssistantJobRow, user: { id: number; name: string }): Promise<SkillProposal | null> {
  try {
    if (job.status !== 'done' && job.status !== 'failed') return null;
    if (allowedCalls(job.id) < MIN_ALLOWED_CALLS) return null;
    const usedIds = parseJson<number[]>(job.skills_used, []);
    if (!usedIds.length && job.status !== 'done') return null;
    const revising = usedIds.map(id => get(user.id, id)).find((s): s is Skill => s !== null && s.version >= 1) ?? null;
    if (usedIds.length && !revising) return null;
    const agent = runAs('skill_learner');
    const res = await runClaude({
      cwd: DATA_DIR,
      prompt: learnerPrompt(job, user, revising),
      outFile: path.join(DATA_DIR, 'assistant', `skills-${user.id}-${Date.now()}.jsonl`),
      model: agent.model,
      effort: agent.effort,
      permissionMode: 'default',
      allowedTools: [],
      maxTurns: 1,
      timeoutMs: 120_000,
    }).promise;
    const parsed = parseSkill(res.resultText);
    if (!parsed) return null;
    if (revising && parsed.skill_id !== revising.id) return null;
    if (isDuplicate(user.id, parsed, revising?.id ?? null)) return null;
    const now = nowIso();
    let skillId: number;
    let version: number;
    if (revising) {
      skillId = revising.id;
      version = nextVersion(skillId);
    } else {
      skillId = insert('skills', {
        user_id: user.id,
        name: parsed.name,
        description: parsed.description,
        keywords: JSON.stringify(parsed.keywords),
        body: '',
        version: 0,
        created_at: now,
        updated_at: now,
      });
      version = 1;
    }
    const versionId = insert('skill_versions', {
      skill_id: skillId,
      version,
      body: parsed.body,
      reason: parsed.reason,
      source: 'learner',
      status: 'proposed',
      job_id: job.id,
      created_at: now,
    });
    const isNew = !revising;
    emitJobEvent(job, {
      type: 'skill_proposed',
      version_id: versionId,
      skill_id: skillId,
      name: parsed.name,
      is_new: isNew,
    });
    if (autoAccept(user.id)) {
      accept(user.id, versionId);
      emitJobEvent(job, { type: 'skill_accepted', version_id: versionId, skill_id: skillId, name: parsed.name });
    }
    emitState();
    return {
      version: toVersion(one<SkillVersionRow>('SELECT * FROM skill_versions WHERE id = ?', versionId)!),
      skill: byId(skillId)!,
      is_new: isNew,
    };
  } catch (err) {
    log.warn(`[assistant] skill learning failed: ${truncate(errorMessage(err), 200)}`);
    return null;
  }
}

// The operator reads the procedures that fit its goal before it starts.
addPromptSection((job, user) => promptSection(user, job.goal));
