import { asRecord, clipAtWord, str, truncate } from '../../util.js';
import type { ProposedFollowUp } from './state.js';

// Task #140: an Investigate report often ends in a specific recommendation -
// "file this as its own ticket, here is what it should say" - that nobody
// could act on without retyping it. A finished stage's FRIDAY_STAGE_RESULT may
// carry that recommendation as a structured `proposed_task`, which stage.ts
// records on the stage's own state and the review card offers as a task to
// create. Free-form prose is deliberately not parsed: a report that means to
// propose work says so in the marker, and one that does not simply proposes
// nothing (the button stays off the card).
//
// Split out of stage.ts, already far past the house file-size limit, the same
// way leadSpawn.ts's subtasksFromMarker was.

// A title has to fit a ticket's one line, and a description is a ticket's own
// body rather than a whole report. Both are the agent's words verbatim up to
// the cap; whoever presses Create edits them in the dialog before anything is
// saved, so these only stop a runaway result from bloating the run row.
export const MAX_PROPOSED_TITLE = 200;
export const MAX_PROPOSED_DESCRIPTION = 8_000;

// Parses a stage result's "proposed_task": {title, description}. A proposal
// with no usable title is no proposal at all - there would be nothing to name
// the ticket - so it reads as null, exactly like a result that never mentioned
// the field.
export function proposedFollowUpFromMarker(raw: unknown): ProposedFollowUp | null {
  const rec = asRecord(raw);
  const title = str(rec.title).trim();
  if (!title) return null;
  return {
    title: clipAtWord(title, MAX_PROPOSED_TITLE),
    description: truncate(str(rec.description).trim(), MAX_PROPOSED_DESCRIPTION),
  };
}
