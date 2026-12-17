// Barrel: the new-task dialog was split into packages/web/src/pages/board/newTask/*,
// one file per state, to keep each focused. This file only re-exports it so existing
// imports of './NewTaskModal' keep working.
export { NewTaskModal } from './newTask/NewTaskModal';
