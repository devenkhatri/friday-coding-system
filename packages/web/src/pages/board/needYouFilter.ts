import type { NeedYou, Task } from '../../api';

// The board with only what needs a person: those tasks, and the feature each
// belongs to so its card still frames them.
export function onlyNeedingYou(tasks: Task[], all: Task[], needYou: NeedYou | undefined): Task[] {
  const ids = new Set(Object.keys(needYou?.tasks ?? {}).map(Number));
  const parents = new Set(all.filter(t => ids.has(t.id) && t.parent_id != null).map(t => t.parent_id));
  return tasks.filter(t => ids.has(t.id) || parents.has(t.id));
}
