import { CategoryPicker } from '../components/CategoryPicker';
import { Field } from '../ui';
import type { LessonCategory, StageDef, WorkflowDef } from '../api';
import { derivedStageCategories } from './stageMemoryDefaults';

// The stage Advanced panel's "Memory" row: which categories of lesson this
// stage's prompt should carry. Absent (the common case) means the derived
// default shown as the placeholder; picking any category makes the choice
// explicit, and clearing it back to none removes the `memory` key entirely so
// a workflow that never touched this stays clean YAML.
export function StageMemoryField({
  stage,
  onChange,
}: {
  stage: StageDef;
  onChange: (patch: Partial<StageDef>) => void;
}) {
  const value = stage.memory?.categories ?? [];
  const defaults = derivedStageCategories(stage);
  const setCategories = (categories: string[]) =>
    onChange({ memory: categories.length ? { categories: categories as LessonCategory[] } : undefined });

  return (
    <Field
      label="Memory"
      hint={
        defaults.length
          ? `Default for this stage: ${defaults.join(', ')}`
          : 'No default: this stage receives everything'
      }
    >
      <div className="flex flex-col gap-1.5">
        <CategoryPicker
          value={value}
          onChange={setCategories}
          placeholder={defaults}
          aria-label="Memory categories for this stage"
        />
        {value.length > 0 && (
          <button
            type="button"
            onClick={() => setCategories([])}
            className="self-start text-[12px] text-accent hover:underline"
          >
            Reset to default
          </button>
        )}
      </div>
    </Field>
  );
}

// Beside the reflection model select, only when reflection is on: which
// categories the reflection agent should prefer. Clearing it removes `focus`
// entirely, same as the stage field above.
export function ReflectionFocusField({
  reflection,
  onChange,
}: {
  reflection: Exclude<WorkflowDef['reflection'], false>;
  onChange: (focus: LessonCategory[] | undefined) => void;
}) {
  const value = reflection.focus ?? [];
  return (
    <Field
      label="Reflection focus"
      hint="Steers what the reflection agent looks for; anything else must be striking to be worth a line"
    >
      <CategoryPicker
        value={value}
        onChange={focus => onChange(focus.length ? (focus as LessonCategory[]) : undefined)}
        aria-label="Reflection focus categories"
      />
    </Field>
  );
}
