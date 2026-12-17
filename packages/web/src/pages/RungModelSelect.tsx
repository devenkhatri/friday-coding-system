import { RUNG_LABELS, RUNGS, type ModelEntry, type ModelLadder, type Rung, type RungName } from '../api';
import { Select } from '../ui';

// The stage MODEL select, with the three rungs of the project's model ladder
// offered above the explicit models (docs/workflow-simplification-plan.md,
// Phase 3): a stage can say "this runs on the Build rung" instead of naming a
// model outright, so moving every such stage onto another model is a change
// to the ladder in Settings rather than an edit to the workflow. Kept in its
// own file rather than growing WorkflowEditor.tsx further - see CLAUDE.md's
// file size rule, and StageScopeField.tsx for the same pattern.
//
// The select's value is the rung when the stage names one, else the model.
// Choosing a rung patches `{ rung, model: undefined }` - the schema fills the
// placeholder model back in on save - and choosing a model patches
// `{ rung: undefined, model }`.

const rungValue = (r: RungName) => `rung:${r}`;
const modelValue = (m: string) => `model:${m}`;

function ladderText(rung: Rung, models: ModelEntry[]): string {
  const label = models.find(m => m.value === rung.model)?.label ?? rung.model;
  return rung.effort ? `${label} at ${rung.effort}` : label;
}

export function RungModelSelect({
  rung,
  model,
  ladder,
  models,
  onChange,
  className,
  ariaLabel = 'Model',
}: {
  rung: RungName | undefined;
  model: string;
  // Absent when the project detail has not loaded, or predates the ladder: the
  // rung options still work, just without the "runs as" text.
  ladder: ModelLadder | undefined;
  models: ModelEntry[];
  onChange: (patch: { rung: RungName | undefined; model: string | undefined }) => void;
  className?: string;
  ariaLabel?: string;
}) {
  const value = rung ? rungValue(rung) : modelValue(model);
  return (
    <Select
      className={className}
      value={value}
      aria-label={ariaLabel}
      onChange={e => {
        const v = e.target.value;
        if (v.startsWith('rung:')) onChange({ rung: v.slice(5) as RungName, model: undefined });
        else onChange({ rung: undefined, model: v.slice(6) });
      }}
    >
      <optgroup label="Rungs">
        {RUNGS.map(r => (
          <option key={r} value={rungValue(r)}>
            {RUNG_LABELS[r]} rung{ladder ? ` - ${ladderText(ladder[r], models)}` : ''}
          </option>
        ))}
      </optgroup>
      <optgroup label="Models">
        {!rung && !models.some(m => m.value === model) && <option value={modelValue(model)}>{model}</option>}
        {models.map(m => (
          <option key={m.value} value={modelValue(m.value)}>
            {m.label}
          </option>
        ))}
      </optgroup>
    </Select>
  );
}
