// Shared helpers for all fixture scenarios.

import type { GatePlanQuestion, TaskDetail } from '../../../../api';
import { makeActivity, makeTask } from '../fixtureRows';

export function emptyDetail(overrides: Partial<TaskDetail> = {}): TaskDetail {
  return {
    task: makeTask(),
    parent: null,
    subtasks: [],
    comments: [],
    questions: [],
    activity: [makeActivity({ type: 'created', user_id: 2, user_name: 'Ana' })],
    runs: [],
    followups: [],
    updates: [],
    activeRun: null,
    attachments: [],
    evidence_sets: [],
    messages: [],
    blockers: [],
    blocking: [],
    target: 'code',
    ...overrides,
  };
}

export const PLAN_OVERVIEW_TEXT = [
  '```overview',
  'headline: Add CSV export to the reports page',
  'goal: Let a project admin download the current report as a CSV file',
  'changes: A new "Export CSV" button on the report toolbar; a formatter that turns report rows into CSV; a route that streams the file',
  'decisions: Comma-separated values with a header row; stream rows instead of building the whole file in memory',
  'risks: A very large report could be slow to generate; mitigated by streaming rows as they are read instead of buffering them',
  'checks: A unit test on the CSV formatter, and a browser check that the downloaded file opens and matches the report on screen',
  '```',
  '',
  '## Files',
  '- src/pages/Report.tsx: add the Export CSV button',
  '- src/services/csv.ts: new, formats rows as CSV',
].join('\n');

export const PLAN_GATE_QUESTIONS: GatePlanQuestion[] = [
  {
    question: 'Should the export include archived reports?',
    options: ['Yes, include them', 'No, current reports only'],
    recommended: 1,
    why: 'Archived reports rarely need re-export.',
    selected: null,
  },
];
