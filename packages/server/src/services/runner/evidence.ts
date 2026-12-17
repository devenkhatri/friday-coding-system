import fs from 'node:fs';
import path from 'node:path';
import * as attachments from '../attachments.js';
import * as evidence from '../evidence.js';
import type { StageDef } from '../../workflow-schema.js';
import { slug, truncate, redactSecrets } from '../../util.js';
import type { RunRow } from './state.js';
import { emitRunEvent } from './events.js';

// What a stage produced to show its work, taken from the `evidence` array on its
// stage result. Three forms: a file it wrote (a screenshot, a report), text it
// captured (a test run, a command's output), or a recorded flow - a directory
// with a manifest, screenshots and a recording - which becomes an evidence set
// (see services/evidence.ts).
//
// Everything here is defensive, because the input is an agent's JSON: a path is
// resolved inside the worktree and rejected if it climbs out, a missing file is
// skipped rather than failing the stage, and the count and size are capped. A
// stage is never failed for bad evidence - the work is what matters, and the
// evidence is how it is read. Every piece is tagged with the run, the stage and
// the check round that produced it, so a rerun's evidence can be told apart.
const MAX_EVIDENCE_PER_STAGE = 8;
const MAX_EVIDENCE_TEXT = 20_000;

export function collectEvidence(run: RunRow, stage: StageDef, raw: unknown, round: number | null = null): number {
  if (!Array.isArray(raw) || !raw.length) return 0;
  let saved = 0;
  let sets = 0;
  const tags = { runId: run.id, stageId: stage.id, round };
  for (const item of raw.slice(0, MAX_EVIDENCE_PER_STAGE)) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const title = truncate((typeof rec.title === 'string' ? rec.title : '').trim() || stage.title, 160);
    const rel = (typeof rec.path === 'string' ? rec.path : '').trim();
    const text = typeof rec.text === 'string' ? rec.text : '';

    if (rec.dir != null || rec.manifest != null) {
      const r = evidence.collectSet(
        {
          taskId: run.task_id,
          runId: run.id,
          stageId: stage.id,
          stageTitle: stage.title,
          round,
          worktree: run.worktree,
        },
        rec,
      );
      saved += r.saved;
      if (r.set) sets++;
      else
        emitRunEvent(run, {
          type: 'note',
          text: `The "${stage.title}" stage pointed at a recorded flow that could not be read; skipped.`,
        });
      continue;
    }

    try {
      if (rel) {
        // The worktree is the only place a stage may point at. resolve() plus a
        // prefix check is what stops "../../.ssh/id_rsa" being offered as proof.
        const abs = path.resolve(run.worktree, rel);
        const root = path.resolve(run.worktree);
        if (abs !== root && !abs.startsWith(root + path.sep)) continue;
        if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
        const data = fs.readFileSync(abs);
        const mediaType = evidence.mediaTypeFor(abs);
        if (!attachments.isAllowed(mediaType)) continue;
        attachments.save({
          data,
          filename: path.basename(abs),
          mediaType,
          ownerKind: 'task',
          ownerId: run.task_id,
          kind: 'evidence',
          title,
          userId: null,
          ...tags,
        });
        saved++;
      } else if (text.trim()) {
        attachments.save({
          data: Buffer.from(redactSecrets(text.slice(0, MAX_EVIDENCE_TEXT)), 'utf8'),
          filename: `${slug(title) || 'output'}.txt`,
          mediaType: 'text/plain',
          ownerKind: 'task',
          ownerId: run.task_id,
          kind: 'evidence',
          title,
          userId: null,
          ...tags,
        });
        saved++;
      }
    } catch {
      // One unusable item must not cost the others, or the stage.
    }
  }
  if (saved || sets) {
    const what = [saved ? `${saved} piece(s) of evidence` : '', sets ? `${sets} recorded flow(s)` : '']
      .filter(Boolean)
      .join(' and ');
    emitRunEvent(run, { type: 'note', text: `${what} attached from "${stage.title}".` });
  }
  return saved;
}
