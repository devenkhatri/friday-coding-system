import { Zap } from 'lucide-react';
import { type BoardQuestion, type BoardRun } from '../../api';
import { Badge } from '../../ui';
import { elapsedLabel, minutesSince } from './shared';

// The one badge every run (a lone strip's own, a lead's own, or one repository
// row inside a grouped card) wears at its left edge: what state it is in, and
// for how long. Shared so a lead's header and its repository rows read the
// same way a lone strip always has, instead of drifting into two dialects for
// the same three states.
//
// Task #122: a question the counter agent is deciding on Autopilot is
// Friday's for now, not the person's - it reads as Friday's turn, in the
// accent, rather than as a summons. A park drops `deciding` and the badge
// reads exactly as an ordinary "Needs you" from then on.
export function QuestionBadge({ run, question }: { run: BoardRun; question?: BoardQuestion }) {
  if (question) return <AnswerBadge question={question} />;
  return (
    <Badge color="var(--accent)" soft className="pulse-dot">
      {run.status.charAt(0).toUpperCase() + run.status.slice(1)} · {elapsedLabel(run.started_at)}
    </Badge>
  );
}

// The badge half of QuestionBadge that needs no run at all: a repository row
// inside a grouped card (LeadCard.tsx) always has its own question by the time
// it renders this, and has no reason to fabricate a placeholder run just to
// satisfy QuestionBadge's shape.
export function AnswerBadge({ question }: { question: BoardQuestion }) {
  const qAge = minutesSince(question.created_at);
  if (question.deciding) {
    return (
      <Badge color="var(--accent)" soft className="pulse-dot">
        <Zap size={10} /> Friday is deciding · {elapsedLabel(question.created_at)}
      </Badge>
    );
  }
  return (
    <Badge color={qAge >= 60 ? 'var(--red)' : 'var(--yellow)'} soft>
      Needs you · {elapsedLabel(question.created_at)}
    </Badge>
  );
}
