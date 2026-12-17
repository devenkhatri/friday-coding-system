import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ChevronRight, Zap } from 'lucide-react';
import { api, type Question } from '../../../api';
import { Button, MarkdownView, timeAgo, toastError, useToast } from '../../../ui';
import { focusBox } from './box';
import { FridaySaid, YouSaid } from './parts';

// A question Friday parked on a step, and the buttons that unparked it. Every
// decision the live instance has ever been asked for was a one-click yes (see
// docs/task-page-plan.md, "What the live instance says"), so the options are the
// card and anything longer goes in the box at the bottom - this card grows no
// second textarea of its own.
//
// The plan gate is not one of these: it is the Plan card, which asks in the
// plan's own terms rather than the runner's.

export function OpenQuestion({
  q,
  onActed,
  deciding = false,
}: {
  q: Question;
  // Called after an option lands, so the shell can take the reader back to the
  // tail. Not called for "answer in your own words below", which sends them to
  // the box instead - the send itself will do it.
  onActed?: () => void;
  // Task #122: the counter agent is reading this right now, on Autopilot. The
  // options stay - a person answering first wins - but the card says whose
  // turn it is, so nobody feels summoned by a question Friday is about to take.
  deciding?: boolean;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const [busy, setBusy] = useState(false);

  const answer = async (option: string) => {
    setBusy(true);
    try {
      await api.post(`/api/questions/${q.id}/answer`, { answer: option });
      toast('Answer sent; the agent is resuming');
      void qc.invalidateQueries();
      onActed?.();
    } catch (err) {
      toastError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className={`mt-3 border rounded-xl p-3.5 ${deciding ? 'border-accent/45 bg-accent-soft' : 'border-warn/45 bg-warn-soft'}`}
    >
      <div
        className={`text-[11px] font-bold uppercase tracking-wider mb-1.5 inline-flex items-center gap-1.5 ${deciding ? 'text-accent' : 'text-warn'}`}
      >
        {deciding ? (
          <>
            <Zap size={11} /> Friday is deciding this on Autopilot · asked {timeAgo(q.created_at)}
          </>
        ) : (
          <>Friday needs you · asked {timeAgo(q.created_at)}</>
        )}
      </div>
      <div className="text-[14px] font-medium text-ink leading-snug whitespace-pre-wrap">{q.question}</div>
      {/* A check that fails on several findings is truncated to fit the question,
          and the buttons below decide the fate of the ones that were cut. Where
          the server kept the whole verdict, offer it - closed, because the
          summary is usually enough, but one click away rather than lost. */}
      {q.full_text && q.full_text.trim().length > q.question.trim().length && (
        <details className="mt-2 group">
          <summary className="text-[12px] text-muted hover:text-ink cursor-pointer select-none inline-flex items-center gap-1">
            <ChevronRight size={12} className="transition-transform group-open:rotate-90" /> Read the whole account
          </summary>
          <div className="mt-2 text-ink bg-panel border border-bord rounded-lg px-3.5 py-3 max-h-72 overflow-y-auto text-[13.5px] leading-relaxed">
            <MarkdownView text={q.full_text} mode="preview" />
          </div>
        </details>
      )}
      {q.context && <div className="text-[12.5px] text-muted mt-1">{q.context}</div>}
      <div className="flex flex-col gap-1.5 mt-3">
        {q.options.map(o => (
          <Button
            key={o}
            disabled={busy}
            onClick={() => void answer(o)}
            className="justify-start bg-panel! hover:border-warn! text-left h-auto min-h-8.5 py-1.5"
          >
            {o}
          </Button>
        ))}
      </div>
      <button type="button" onClick={focusBox} className="text-[12px] text-accent hover:underline mt-2.5 inline-block">
        or answer in your own words below
      </button>
    </div>
  );
}

// Everything already decided on this step, one line each - by a person, or by
// Friday itself when nobody's id is on the answer (an auto-approved plan, the
// counter agent on Autopilot).
export function AnsweredQuestions({ questions }: { questions: Question[] }) {
  const answered = questions.filter(q => q.answer);
  if (!answered.length) return null;
  return (
    <>
      {answered.map(q =>
        q.answered_by === null ? (
          <FridaySaid key={q.id} text={q.answer ?? ''} />
        ) : (
          <YouSaid key={q.id} text={q.answer ?? ''} />
        ),
      )}
    </>
  );
}
