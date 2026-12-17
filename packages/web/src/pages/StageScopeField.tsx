import { type StageScope } from '../api';
import { Field, Select } from '../ui';
import { SCOPE_LABEL } from '../components/stageLabels';

// Where a stage runs, docs/product-tasks-plan.md Phase 2a. Kept in its own
// file rather than growing WorkflowEditor.tsx further - see CLAUDE.md's file
// size rule - since the editor is already well past the point a new field
// belongs inline.
//
// 'auto' (docs/workflow-simplification-plan.md, Phase 2) lets the project
// decide: the run resolves it to 'project' when the project has more than one
// non-reference repository, and to this repository otherwise. Feature's plan
// stage uses it, so a single-repository project never pays for a workspace it
// does not need.
export type StageScopeChoice = StageScope | 'auto';

const SCOPE_CHOICES: StageScopeChoice[] = ['repo', 'project', 'auto'];

export function StageScopeField({
  value,
  onChange,
}: {
  // Absent reads as 'repo', the same default the schema gives an unset stage.
  value: StageScopeChoice | undefined;
  onChange: (scope: StageScopeChoice) => void;
}) {
  return (
    <Field
      label="Scope"
      hint="Whole project runs once for the task, in a workspace that holds every repository. Automatic picks that only when the project has more than one repository."
    >
      <Select
        className="w-full"
        value={value ?? 'repo'}
        onChange={e => onChange(e.target.value as StageScopeChoice)}
        aria-label="Scope"
      >
        {SCOPE_CHOICES.map(s => (
          <option key={s} value={s}>
            {SCOPE_LABEL[s]}
          </option>
        ))}
      </Select>
    </Field>
  );
}
