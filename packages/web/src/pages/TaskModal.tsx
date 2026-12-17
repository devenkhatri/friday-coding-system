// Barrel: TaskModal.tsx was split into packages/web/src/pages/task/* to keep
// each file focused. This file only re-exports the default modal; the tabs this
// barrel used to also export live under pages/task/tabs/ now, each behind the
// one TabProps contract (docs/task-tabs-plan.md, "Contract").
import TaskModal from './task/TaskModal';

export default TaskModal;
