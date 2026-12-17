// Barrel: Board.tsx was split into packages/web/src/pages/board/* to keep
// each file focused. This file only re-exports the default page and the
// names the rest of the app and the tests import from './Board'.
import Board from './board/Board';

export default Board;
export { FixConflictsButton } from './board/FixConflictsButton';
export { NewTaskModal } from './board/NewTaskModal';
export { RunStrip } from './board/RunStrip';
