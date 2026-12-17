import type { ProjectDetail, ProposedFollowUp, Task, TaskDraft } from '../../api';
import { formatTaskId } from '../../ui';

// Task #140: what the New Task dialog opens pre-filled with when somebody
// presses "Create the follow-up task" on a finished investigation - the words
// the report wrote for the ticket, plus the one line that says where they came
// from.
//
// The follow-up is a task of its own, not a subtask of the investigation:
// filing it under a finished ticket would pull that ticket back out of Done to
// wait on its child, and the investigation is finished - its answer does not
// depend on the work it recommends. So the link between the two is this
// back-reference, written into the description where whoever picks the ticket
// up will read it, rather than a parent_id.
//
// Everything here is only a starting point: the dialog opens with the editor
// open, and nothing is created until Save for later or Start working.
export function followUpSeed(proposal: ProposedFollowUp, task: Task, project: ProjectDetail): TaskDraft {
  const ref = formatTaskId(project.project.prefix, task.task_number, task.id);
  // No full stop after the title: a ticket's title is not a sentence, and half
  // of them already end in a question mark ("Why is the board slow to open?").
  const backReference = `Follows up on ${ref}: ${task.title}`;
  const description = proposal.description.trim();
  return {
    title: proposal.title,
    description: description ? `${description}\n\n${backReference}` : backReference,
    // The investigation's own priority and repositories are the best guess
    // available: the work it recommends is in the code it just read, and is
    // worth roughly what answering the question was. The workflow is left for
    // the form to fill in with the project's default - an Investigate run
    // recommending more investigation is not what this is for.
    priority: task.priority,
    workflow_id: null,
    repo_ids: task.repo_ids,
    label_ids: [],
  };
}
