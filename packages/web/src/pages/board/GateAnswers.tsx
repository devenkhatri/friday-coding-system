import { FileText } from 'lucide-react';
import { type BoardQuestion } from '../../api';

// The question text plus the row of ways to answer it - View plan, the
// options, "own words...", or (Autopilot) a line saying Friday holds it for
// now. Pulled out of RunStrip so a grouped lead card's own gate and its
// repository rows' gates (LeadCard.tsx) render this exactly the same way a
// lone strip always has, rather than three near-copies drifting apart.
export function GateAnswers({
  question,
  busy,
  onOpenPlan,
  onAnswer,
  onOpen,
}: {
  question: BoardQuestion;
  busy: boolean;
  onOpenPlan: () => void;
  onAnswer: (text: string) => void;
  onOpen: () => void;
}) {
  const deciding = !!question.deciding;
  const stop = (e: React.MouseEvent) => e.stopPropagation();
  return (
    <div className="mt-2" onClick={stop}>
      <div className="text-[12.5px] text-ink leading-snug mb-2 line-clamp-3" title={question.question}>
        {question.question}
      </div>
      {/* One row: reading the plan and answering the gate are the same decision,
          so View plan leads the answers rather than sitting on a line of its own.
          flex-wrap keeps a narrow console from overflowing. */}
      <div className="flex flex-wrap items-center gap-1.5">
        {question.stage_id === 'plan' && (
          <button
            onClick={e => {
              stop(e);
              onOpenPlan();
            }}
            className="inline-flex items-center gap-1.5 text-[11.5px] font-semibold px-2.5 py-1 rounded-md border border-accent/60 bg-panel text-accent hover:bg-accent-soft transition-colors"
          >
            <FileText size={11} /> View plan
          </button>
        )}
        {deciding ? (
          <span className="text-[11px] text-muted" title="Open the task to answer it yourself; your answer wins.">
            Friday is deciding this on Autopilot.
          </span>
        ) : (
          <>
            {question.options.slice(0, 4).map(o => (
              <button
                key={o}
                disabled={busy}
                onClick={e => {
                  stop(e);
                  onAnswer(o);
                }}
                className="text-left text-[11.5px] px-2.5 py-1 rounded-md border border-warn/60 bg-panel text-ink hover:border-warn transition-colors disabled:opacity-50"
              >
                {o}
              </button>
            ))}
            <button
              onClick={e => {
                stop(e);
                onOpen();
              }}
              className="text-[11px] text-faint hover:text-ink transition-colors px-1.5"
            >
              own words...
            </button>
          </>
        )}
      </div>
    </div>
  );
}
