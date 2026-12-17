import { LESSON_CATEGORIES, LESSON_CATEGORY_MEANING, type LessonCategory } from '../api';

// A reusable multi-select of the closed lesson-category vocabulary, as toggle
// chips: the Lessons tab's filter bar, and the workflow editor's per-stage
// memory and reflection-focus pickers all render the same ten categories the
// same way (docs/memory-categories-plan.md, Phase 4).
export function CategoryPicker({
  value,
  onChange,
  categories = LESSON_CATEGORIES,
  counts,
  hideEmpty = false,
  placeholder,
  'aria-label': ariaLabel,
}: {
  value: string[];
  onChange: (next: string[]) => void;
  // A subset of the vocabulary to offer; defaults to all ten.
  categories?: readonly LessonCategory[];
  // Shown on each chip when given; a category with no entries is hidden only
  // when hideEmpty is also true.
  counts?: Record<string, number>;
  hideEmpty?: boolean;
  // Categories to show as selected-looking-but-dimmed while value is empty -
  // the workflow editor's derived default for a stage that has not chosen one.
  placeholder?: string[];
  'aria-label': string;
}) {
  const toggle = (category: LessonCategory) => {
    onChange(value.includes(category) ? value.filter(c => c !== category) : [...value, category]);
  };
  const showing = categories.filter(c => {
    if (!hideEmpty || !counts) return true;
    return (counts[c] ?? 0) > 0;
  });
  const showingPlaceholder = value.length === 0 && !!placeholder?.length;

  return (
    <div className="flex flex-wrap gap-1.5" role="group" aria-label={ariaLabel}>
      {showing.map(c => {
        const on = value.includes(c);
        const dimmed = !on && showingPlaceholder && (placeholder?.includes(c) ?? false);
        const count = counts?.[c];
        return (
          <button
            key={c}
            type="button"
            aria-pressed={on}
            title={LESSON_CATEGORY_MEANING[c]}
            onClick={() => toggle(c)}
            className={`px-2 h-6.5 rounded-md text-[11.5px] font-medium border transition-colors ${
              on
                ? 'border-accent text-accent bg-accent-soft'
                : dimmed
                  ? 'border-accent/40 text-accent/70 bg-accent-soft/40'
                  : 'border-bord text-faint hover:text-muted'
            }`}
          >
            {c}
            {count !== undefined && <span className="ml-1 opacity-70">{count}</span>}
          </button>
        );
      })}
    </div>
  );
}
