import { Fragment, useEffect, useRef, type ReactNode } from 'react';
import type { Run, StageState } from '../../../../api';
import { StepMark } from '../../ProgressStrip';

// One tab per stage of the selected run, plus - only when the task has more
// than one run - a picker for which run is selected (docs/task-chat-plan.md,
// "The stage strip"). Both pickers are controlled: this component owns no
// selection state of its own, so the Chat tab decides what "selected" means
// (which stage's thread is on screen) and this strip only ever reflects it.
//
// The tabs read as the steps of the run they are: joined by a short rule that
// turns green once the step before it is done, the open one lifted onto the
// accent. `trailing` is the open stage's own controls, on the same row so the
// strip and the actions on what it selects sit together rather than in two bands.

function runLabel(run: Run): string {
  return `#${run.run_number} · ${run.workflow_name}`;
}

export function StageStrip({
  runs,
  selectedRunId,
  onSelectRun,
  stages,
  selectedStageId,
  onSelectStage,
  trailing,
}: {
  runs: Run[];
  selectedRunId: number;
  onSelectRun: (id: number) => void;
  stages: StageState[];
  selectedStageId: string;
  onSelectStage: (id: string) => void;
  trailing?: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);

  // At a narrow width the strip scrolls sideways, so the open stage can sit off
  // screen: bring it into view on mount and whenever the selection changes. The
  // strip's own scroll position is set, never the page's (scrollIntoView would
  // scroll every ancestor too).
  useEffect(() => {
    const list = ref.current;
    const tab = list?.querySelector<HTMLElement>(`#chat-stage-tab-${selectedStageId}`);
    if (!list || !tab) return;
    const bounds = list.getBoundingClientRect();
    const at = tab.getBoundingClientRect();
    if (at.left < bounds.left) list.scrollLeft -= bounds.left - at.left;
    else if (at.right > bounds.right) list.scrollLeft += at.right - bounds.right;
  }, [selectedStageId, stages.length]);

  // Left and right move the selection and the focus together, the same
  // roving-tabindex pattern TabBar.tsx uses for the tab bar above the panel.
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    const i = stages.findIndex(s => s.id === selectedStageId);
    if (i < 0) return;
    const nextIndex = e.key === 'ArrowRight' ? (i + 1) % stages.length : (i - 1 + stages.length) % stages.length;
    const next = stages[nextIndex];
    e.preventDefault();
    onSelectStage(next.id);
    ref.current?.querySelector<HTMLButtonElement>(`#chat-stage-tab-${next.id}`)?.focus();
  };

  return (
    <div className="shrink-0 flex items-center gap-3 px-5 py-2 border-b border-bord bg-panel">
      {runs.length > 1 && (
        <select
          aria-label="Run"
          value={selectedRunId}
          onChange={e => onSelectRun(Number(e.target.value))}
          className="shrink-0 h-8 text-[12.5px] font-medium text-ink bg-panel2 border border-bord rounded-lg px-2 hover:border-bord2 transition-colors"
        >
          {runs.map(run => (
            <option key={run.id} value={run.id}>
              {runLabel(run)}
            </option>
          ))}
        </select>
      )}
      <div
        ref={ref}
        role="tablist"
        aria-label="Stages"
        onKeyDown={onKeyDown}
        className="flex min-w-0 items-center overflow-x-auto py-0.5 pr-5"
      >
        {stages.map((stage, i) => {
          const on = stage.id === selectedStageId;
          const skipped = stage.status === 'skipped';
          return (
            <Fragment key={stage.id}>
              {i > 0 && (
                <span
                  aria-hidden
                  className={`shrink-0 w-4 h-px ${stages[i - 1].status === 'done' ? 'bg-ok/60' : 'bg-bord2'}`}
                />
              )}
              <button
                id={`chat-stage-tab-${stage.id}`}
                role="tab"
                type="button"
                aria-selected={on}
                tabIndex={on ? 0 : -1}
                onClick={() => onSelectStage(stage.id)}
                className={`shrink-0 inline-flex items-center gap-2 h-8 pl-2.5 pr-3 text-[13px] font-medium rounded-lg border transition-colors whitespace-nowrap ${
                  on
                    ? 'border-accent/50 bg-accent-soft text-ink-strong'
                    : 'border-bord bg-panel2/40 text-muted hover:text-ink hover:border-bord2 hover:bg-panel2'
                }`}
              >
                <span className="w-3 h-3 inline-flex items-center justify-center shrink-0">
                  <StepMark status={stage.status} />
                </span>
                <span className={skipped ? 'line-through text-faint' : ''}>{stage.title}</span>
              </button>
            </Fragment>
          );
        })}
      </div>
      {trailing && <div className="ml-auto shrink-0 pl-2">{trailing}</div>}
    </div>
  );
}
