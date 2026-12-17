import type { JobStatus } from '@friday/shared';
import { one, parseJson, update } from '../../db.js';
import type { AssistantJobRow } from '../../db/rows.js';
import * as assistantMemory from '../assistantMemory.js';
import * as skills from '../skills.js';
import { getJob } from './jobsView.js';

// What a job remembers and learns: the memories and skills its prompt carries,
// and the credit a skill earns from how the job ended.

export function userOf(row: AssistantJobRow): { id: number; name: string } {
  const name = one<{ name: string }>('SELECT name FROM users WHERE id = ?', row.user_id)?.name;
  return { id: row.user_id, name: name ?? 'the person' };
}

// The memories this job's prompt carries: recorded on the row, and counted as used.
// A union with what an earlier segment already carried; only new ids count as used again.
export function noteMemories(row: AssistantJobRow, user: { id: number; name: string } = userOf(row)): void {
  try {
    const { ids } = assistantMemory.recallBlock(user, row.goal, 1500);
    const known = new Set(parseJson<number[]>(row.memories_used, []));
    const fresh = ids.filter(id => !known.has(id));
    for (const id of ids) known.add(id);
    update('assistant_jobs', row.id, { memories_used: JSON.stringify([...known]) });
    if (fresh.length) assistantMemory.touch(fresh);
  } catch {
    // remembering is never worth failing a job over
  }
}

// The skills this job's prompt carries: recorded on the row, so the finish can credit them.
export function noteSkills(row: AssistantJobRow, user: { id: number; name: string } = userOf(row)): void {
  try {
    // A union with what an earlier segment already carried, so a resume never drops a skill.
    const ids = new Set(parseJson<number[]>(row.skills_used, []));
    for (const s of skills.match(user.id, row.goal)) ids.add(s.id);
    update('assistant_jobs', row.id, { skills_used: JSON.stringify([...ids]) });
  } catch {
    // learning is never worth failing a job over
  }
}

// What a skill earns from how the job ended, and the learner's look at the trace.
export function creditSkills(row: AssistantJobRow, status: JobStatus): void {
  try {
    const ids = parseJson<number[]>(row.skills_used, []);
    if (ids.length && (status === 'done' || status === 'failed' || status === 'needs_person' || status === 'stopped'))
      skills.used(row.user_id, ids, status);
    const fresh = getJob(row.id);
    if ((status === 'done' || status === 'failed') && fresh) void skills.propose(fresh, userOf(fresh));
  } catch {
    // learning is never worth failing a job over
  }
}
