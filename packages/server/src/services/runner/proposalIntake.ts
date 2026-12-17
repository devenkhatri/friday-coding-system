import { many } from '../../db.js';
import type { TaskProposalRow } from '../../db/rows.js';
import { log } from '../../log.js';
import type { StageDef } from '../../workflow-schema.js';
import { errorMessage } from '../../util.js';
import { isDriving } from '../autopilot.js';
import * as proposals from '../proposals.js';
import { dispatchProposals } from '../proposalCounter.js';
import { emitRunEvent } from './events.js';
import type { RunRow } from './state.js';

// docs/autopilot-plan.md, Chunk E1: any stage may propose work instead of doing
// it, through a `proposals` list in its FRIDAY_STAGE_RESULT. This is the one
// call stage.ts makes when a stage finishes: read the list, record it, and hand
// it to whoever decides - the counter agent when Autopilot drives the task, else
// a person, who is told. It never fails the stage: a proposal is a side channel,
// not the stage's result.
export function intakeStageProposals(run: RunRow, stage: StageDef, raw: unknown): void {
  try {
    const drafts = proposals.proposalsFromMarker(raw);
    if (!drafts) return;
    // A rerun of the same stage re-reads the same list; what an earlier attempt
    // already recorded is not recorded twice.
    const known = new Set(
      many<Pick<TaskProposalRow, 'title'>>(
        `SELECT title FROM task_proposals WHERE source_run_id = ? AND source_stage_id = ? AND source = 'stage'`,
        run.id,
        stage.id,
      ).map(p => p.title.toLowerCase()),
    );
    const fresh = drafts.filter(d => !known.has(d.title.toLowerCase()));
    if (!fresh.length) return;
    const rows = proposals.record(run, stage.id, fresh);
    emitRunEvent(run, {
      type: 'note',
      text: `"${stage.title}" proposed ${rows.length} task${rows.length === 1 ? '' : 's'}: ${rows.map(r => `"${r.title}"`).join(', ')}.`,
    });
    if (isDriving(run.task_id)) {
      dispatchProposals(rows[0].umbrella_id!);
    } else if (!rows.some(r => r.blocks_me)) {
      // A blocking proposal parks the run on a question, and that already
      // tells the person; anything else needs its own word.
      proposals.notifyPending(run.project_id, run.task_id, rows);
    }
  } catch (err) {
    log.warn(`Could not record the proposals of stage "${stage.id}" of run ${run.id}: ${errorMessage(err)}`);
  }
}
