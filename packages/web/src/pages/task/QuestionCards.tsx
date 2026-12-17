import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Check } from 'lucide-react';
import { api, type GatePlanQuestion, type Question } from '../../api';
import { toastError } from '../../ui';
import type { PlanOverview } from './planOverview';

// ---------- plans ----------

// One of the plan stage's open questions, with its options as pickable chips.
// The recommended option is preselected (and already folded into the plan text
// above, see runner.ts) so approving without touching this card still reflects
// it; picking another option re-folds the plan with that choice instead.
function PlanQuestionCard({
  q,
  index,
  editable,
  busy,
  onPick,
}: {
  q: GatePlanQuestion;
  index: number;
  editable: boolean;
  busy: boolean;
  onPick: (index: number, optionIndex: number) => void;
}) {
  const active = q.selected ?? q.recommended;
  return (
    <div>
      <div className="text-[13.5px] font-medium text-ink leading-snug">{q.question}</div>
      {q.why && <div className="text-[12px] text-faint mt-0.5">{q.why}</div>}
      <div className="flex flex-wrap gap-1.5 mt-2">
        {q.options.map((o, oi) => (
          <button
            key={o}
            disabled={!editable || busy}
            onClick={() => onPick(index, oi)}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-[12.5px] transition-colors disabled:cursor-default
              ${oi === active ? 'border-accent bg-accent/10 text-ink' : 'border-bord hover:enabled:border-bord2 text-muted'}`}
          >
            {oi === active && <Check size={11} className="text-accent shrink-0" />}
            {o}
            {oi === q.recommended && <span className="text-[10px] text-faint">recommended</span>}
          </button>
        ))}
      </div>
    </div>
  );
}

// The plan stage's inline open questions, shown alongside the plan they resolve
// into. Answering one PATCHes the gate question, which folds the pick into its
// full_text - the same document the Approve/Request changes/Abort card below acts
// on, so there is no separate "submit answers" step.
export function PlanQuestionsCard({ q, editable }: { q: Question; editable: boolean }) {
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const questions = q.plan_questions ?? [];
  if (!questions.length) return null;

  const pick = async (index: number, optionIndex: number) => {
    setBusy(true);
    try {
      const selections = questions.map((pq, i) => (i === index ? optionIndex : (pq.selected ?? pq.recommended ?? 0)));
      await api.patch(`/api/questions/${q.id}/plan-answers`, { selections });
      void qc.invalidateQueries();
    } catch (err) {
      toastError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="border border-bord bg-panel2 rounded-xl p-4 mb-3 space-y-4">
      <div className="text-[11px] font-bold text-muted uppercase tracking-wider">Open questions</div>
      {questions.map((pq, i) => (
        <PlanQuestionCard
          key={pq.question}
          q={pq}
          index={i}
          editable={editable}
          busy={busy}
          onPick={(index, optionIndex) => void pick(index, optionIndex)}
        />
      ))}
    </div>
  );
}

export function PlanOverviewCard({ overview }: { overview: PlanOverview }) {
  return (
    <div className="bg-panel2 border border-bord rounded-xl px-4.5 py-4 max-h-[46vh] overflow-y-auto space-y-3.5">
      <div className="text-[15px] font-semibold text-ink-strong leading-snug">{overview.headline}</div>
      {overview.fields.map(f => (
        <div key={f.label}>
          <div className="text-[11px] font-semibold text-muted uppercase tracking-wider mb-0.5">{f.label}</div>
          <div className="text-[13.5px] leading-relaxed text-ink whitespace-pre-wrap break-words">{f.value}</div>
        </div>
      ))}
    </div>
  );
}
