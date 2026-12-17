import type { Check, SetupOverview } from '../../api';
import type { SetupJobHandle } from '../settings/health/useSetup';
import { CheckRow } from '../settings/health/CheckRow';
import { StepPanel } from '../settings/health/StepPanel';
import { STEP_ROW } from '../settings/health/steps';

// One heading's worth of rows on the setup page: the same CheckRow/StepPanel
// pair the Health tab uses, so installing a tool or signing in here behaves
// exactly as it does there - only the grouping above it differs.
export function RowGroup({
  title,
  sub,
  checks,
  overview,
  setup,
}: {
  title: string;
  sub?: string;
  checks: Check[];
  overview?: SetupOverview;
  setup: SetupJobHandle;
}) {
  if (!checks.length) return null;
  const running = setup.job?.status === 'running';
  const jobRow = setup.job ? STEP_ROW[setup.job.step] : null;

  return (
    <section className="mb-6">
      <h2 className="text-[13.5px] font-semibold text-ink-strong">{title}</h2>
      {sub && <p className="text-[12px] text-muted mt-0.5 mb-2">{sub}</p>}
      <div className={sub ? '' : 'mt-2'}>
        {checks.map(c => (
          <CheckRow
            key={c.id}
            check={c}
            step={c.fix ? overview?.steps.find(s => s.id === c.fix) : undefined}
            identity={overview?.git_identity}
            busy={running}
            onStart={setup.start}
          >
            {jobRow === c.id && setup.job && (
              <StepPanel
                job={setup.job}
                resolved={c.ok}
                onInput={setup.sendInput}
                onCancel={setup.cancel}
                onRetry={() => {
                  if (setup.job) setup.start(setup.job.step);
                }}
              />
            )}
          </CheckRow>
        ))}
      </div>
    </section>
  );
}
