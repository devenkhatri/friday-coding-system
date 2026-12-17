import { useOutletContext, useParams } from 'react-router-dom';
import { Layers } from 'lucide-react';
import {
  api,
  EFFORT_LEVELS,
  RUNGS,
  RUNG_MEANING,
  type ModelEntry,
  type ProjectDetail,
  type Rung,
  type RungName,
} from '../../api';
import { Select } from '../../ui';
import { Section } from '../../components/settings/SettingsShell';
import { useModels } from '../../hooks';
import { useProjectAct } from './useProjectAct';

// The project's model ladder: three rungs a workflow stage names instead of a
// model, each with what it runs as and how hard it thinks
// (docs/workflow-simplification-plan.md, Phase 3). Same shape as the built-in
// agents section in system Settings - one row per rung, a model picker and an
// effort picker, saved the moment a choice is made.

// One row per rung, in ladder order, worded by @friday/shared's RUNG_MEANING -
// the same words the server names a rung with, so this copy cannot drift from
// what a rung actually covers.
const RUNG_ROWS: { name: RungName; label: string; description: string }[] = RUNGS.map(name => ({
  name,
  ...RUNG_MEANING[name],
}));

export default function ModelLadderSection() {
  const { projectId } = useParams();
  const project = useOutletContext<ProjectDetail>();
  const act = useProjectAct();
  const { models } = useModels();
  const ladder = project.project.model_ladder;
  const isAdmin = project.project.role === 'admin';

  // A server that predates the ladder (or a fixture that does) simply has no
  // section rather than a row of empty pickers.
  if (!ladder) return null;

  const choose = (name: RungName, rung: Rung) =>
    void act(() => api.patch(`/api/projects/${projectId}`, { model_ladder: { [name]: rung } }), 'Saved');

  return (
    <Section
      id="model-ladder"
      icon={<Layers size={15} className="text-accent" />}
      title="Model ladder"
      sub="What a stage runs as when it names a rung rather than a model. Change a rung here and every stage on it follows from its next run - no workflow edit. Effort is the CLI's --effort flag; the default leaves the CLI to its own."
    >
      <div className="divide-y divide-bord border border-bord rounded-lg bg-panel2">
        {RUNG_ROWS.map(row => (
          <RungRow
            key={row.name}
            label={row.label}
            description={row.description}
            rung={ladder[row.name]}
            models={models}
            disabled={!isAdmin}
            onChoose={rung => choose(row.name, rung)}
          />
        ))}
      </div>
      <div className="text-[12.5px] text-muted mt-3">
        A stage that names a model outright keeps it, and a failed check round still escalates that one stage on its
        own.
      </div>
    </Section>
  );
}

function RungRow({
  label,
  description,
  rung,
  models,
  disabled,
  onChoose,
}: {
  label: string;
  description: string;
  rung: Rung;
  models: ModelEntry[];
  disabled: boolean;
  onChoose: (rung: Rung) => void;
}) {
  // The chosen model stays visible even once it has left the registry.
  const listed = models.some(m => m.value === rung.model)
    ? models
    : [{ value: rung.model, label: rung.model }, ...models];

  return (
    <div className="flex items-center gap-3 px-3.5 py-2.5">
      <div className="flex-1 min-w-0">
        <div className="text-[13px] font-medium">{label}</div>
        <div className="text-[11.5px] text-faint">{description}</div>
      </div>
      <Select
        aria-label={`${label} model`}
        value={rung.model}
        disabled={disabled}
        onChange={e => onChoose({ ...rung, model: e.target.value })}
        className="w-44 shrink-0"
      >
        {listed.map(m => (
          <option key={m.value} value={m.value}>
            {m.label}
          </option>
        ))}
      </Select>
      <Select
        aria-label={`${label} effort`}
        value={rung.effort}
        disabled={disabled}
        onChange={e => onChoose({ ...rung, effort: e.target.value })}
        className="w-32 shrink-0"
      >
        <option value="">Default effort</option>
        {EFFORT_LEVELS.map(l => (
          <option key={l.value} value={l.value}>
            {l.label}
          </option>
        ))}
      </Select>
    </div>
  );
}
