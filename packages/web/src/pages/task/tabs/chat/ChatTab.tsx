import type { TaskAt } from '../../hooks';
import type { TabProps } from '../types';
import { StageView } from './StageView';
import { ThreadChat } from './ThreadChat';

// The Chat tab: how a person drives a task, and the only tab with a message
// box (docs/task-tabs-plan.md). Before the first run it is the ask, the spec
// box and Start as one thread; once a run exists it is one chat per stage of
// that run's workflow (docs/task-chat-plan.md), and the spec is the record the
// Spec tab keeps.

export function ChatTab(props: TabProps & { initialAt?: TaskAt }) {
  if (props.data.runs.length === 0) return <ThreadChat {...props} />;
  return <StageView {...props} />;
}
