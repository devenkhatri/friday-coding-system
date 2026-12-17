import { HttpError } from '../util.js';
import * as planMode from './planMode.js';
import type { TicketBreakdownResult } from '@friday/shared';

// "Develop as a feature" in the New Task dialog (docs/autopilot-plan.md, Chunk
// G1): the ticket a person just drafted, broken down into a feature with no
// conversation first. It is planBreakdownFromDoc.ts's twin - the very same
// breakdown turn on a plan session Friday opens silently - with the ticket as the
// plan instead of a document. The session is a real whiteboard, named after the
// ticket and holding it as its first plan file, so the feature has one to return
// to. Nothing is created on the board: the review dialog does that, on
// "Confirm and develop".

const PLAN_FILE_NAME = 'Ticket';
const MAX_TICKET_CHARS = 20_000;

export interface TicketInput {
  title: string;
  description: string;
}

export async function breakdownFromTicket(
  projectId: number,
  userId: number,
  ticket: TicketInput,
): Promise<TicketBreakdownResult> {
  const title = ticket.title.trim();
  const description = ticket.description.trim().slice(0, MAX_TICKET_CHARS);
  if (!title) throw new HttpError(400, 'a ticket needs a title to be developed as a feature');

  const created = planMode.createSession(projectId, userId, {});
  planMode.updateSession(created.id, { name: title.slice(0, 60) });
  const text = `# ${title}\n\n${description}`.trim();
  planMode.upsertFiles(created.id, [{ name: PLAN_FILE_NAME, content: text }]);

  const session = planMode.getSessionOrThrow(created.id);
  const { cwd } = planMode.projectContext(session);
  const result = await planMode.runBreakdown(session, cwd, {
    context: [
      [
        '## The ticket to develop as a feature',
        'A teammate drafted the ticket below and wants it developed as a feature: broken into the tasks that, together, deliver it.',
        'Cover everything the ticket asks for, and nothing it does not.',
        '',
        text,
      ].join('\n'),
    ],
  });
  return { ...result, session_id: session.id };
}
