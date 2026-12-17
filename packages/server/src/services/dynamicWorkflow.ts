import { DEFAULT_TOOLS, type WorkflowDef } from '../workflow-schema.js';

// The workflow a task with no workflow_id runs on - "Dynamic (no workflow)" in
// the workflow pickers (packages/web's new-task dialog and the task's
// Properties rail). null on tasks.workflow_id used to mean "fall back to the
// project's default workflow"; it now means this instead, so a task can run
// without following any predefined stage sequence. One open-ended stage,
// synthesized in memory exactly like runner/followups.ts's followUpWorkflow(),
// so reruns, questions, interventions and recovery all keep working unchanged -
// every one of them reads runs.workflow_def, already a snapshot on a row whose
// workflow_id was always nullable.
export function dynamicWorkflow(): WorkflowDef {
  return {
    name: 'Dynamic',
    description: 'No predefined stage sequence: the agent works the task directly, end to end.',
    stages: [
      {
        id: 'work',
        title: 'Work',
        model: 'sonnet',
        permissionMode: 'acceptEdits',
        allowedTools: DEFAULT_TOOLS,
        gate: 'auto',
        retry: 1,
        maxTurns: 100,
        timeoutMin: 30,
        prompt: [
          'This task has no predefined workflow: there is no separate plan stage, no separate test stage,',
          'and no human gate ahead of you. Work the task directly, end to end - implement it, and verify',
          'your own work before finishing.',
          'If the repo has a fast typecheck, lint, or test command, run it and fix what it finds.',
          'Keep the change focused on what the task asks for and match the existing code style.',
          'If the task is too large or ambiguous to do safely in one pass, stop and say so in a',
          'FRIDAY_QUESTION recommending a specific workflow instead of guessing.',
        ].join('\n'),
      },
    ],
    finalize: { commit: true, pr: 'auto' },
    reflection: { model: 'haiku' },
  };
}
