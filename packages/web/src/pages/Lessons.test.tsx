import { afterEach, test, expect, vi } from 'vitest';
import { render, screen, cleanup, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import Lessons from './Lessons';
import { api, type Lesson, type LearningData, type LearningStats } from '../api';

// Phase 5 of docs/memory-plan.md: a lesson that a stage result named as followed
// shows "applied Nx" beside "helped Nx", so the Lessons tab distinguishes a rule
// agents use from one they only ever scroll past.
//
// Phase 4 of docs/memory-categories-plan.md: the filter bar (category chips,
// workflow/stage/tier/source selects) and the click-to-edit category badge.

function makeLesson(overrides: Partial<Lesson> = {}): Lesson {
  return {
    id: 1,
    project_id: 1,
    tier: 'project',
    situation: 'implementing a form',
    symptom: '',
    rule: 'validate on blur',
    scope: {},
    fingerprint: null,
    category: 'general',
    confidence: 0.6,
    times_seen: 4,
    times_helped: 2,
    times_failed: 0,
    times_injected: 5,
    times_applied: 0,
    evidence: [],
    provenance: 'reflection',
    status: 'active',
    last_used_at: null,
    created_at: '2026-09-01T00:00:00.000Z',
    updated_at: '2026-09-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeStats(lessons: Lesson[], overrides: Partial<LearningStats> = {}): LearningStats {
  const by_category: Record<string, number> = {};
  for (const l of lessons) if (l.status === 'active') by_category[l.category] = (by_category[l.category] ?? 0) + 1;
  return {
    lessons: lessons.length,
    active: lessons.length,
    incidents: 0,
    open_incidents: 0,
    helped: 0,
    by_category,
    ...overrides,
  };
}

function makeData(lessons: Lesson[], statsOverrides: Partial<LearningStats> = {}): LearningData {
  return {
    project_prefix: null,
    lessons,
    incidents: [],
    stats: makeStats(lessons, statsOverrides),
  };
}

function renderLessons() {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <Lessons projectId="1" />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

test('shows an "applied Nx" badge beside "helped Nx" once a lesson has been applied', async () => {
  vi.spyOn(api, 'get').mockResolvedValue(makeData([makeLesson({ times_helped: 2, times_applied: 3 })]));
  renderLessons();

  expect(await screen.findByText('helped 2x')).toBeInTheDocument();
  expect(screen.getByText('applied 3x')).toBeInTheDocument();
});

test('shows no applied badge for a lesson that has never been applied', async () => {
  vi.spyOn(api, 'get').mockResolvedValue(makeData([makeLesson({ times_helped: 2, times_applied: 0 })]));
  renderLessons();

  expect(await screen.findByText('helped 2x')).toBeInTheDocument();
  expect(screen.queryByText(/applied \d+x/)).not.toBeInTheDocument();
});

test('the category chips filter the list, and counts render from stats.by_category', async () => {
  const gitLesson = makeLesson({ id: 1, situation: 'a git lesson', category: 'git' });
  const uiLesson = makeLesson({ id: 2, situation: 'a ui lesson', category: 'ui' });
  vi.spyOn(api, 'get').mockResolvedValue(makeData([gitLesson, uiLesson]));
  const user = userEvent.setup();
  renderLessons();

  await screen.findByText('a git lesson');
  expect(screen.getByText('a ui lesson')).toBeInTheDocument();

  const filterBar = screen.getByRole('group', { name: 'Filter by category' });
  expect(within(filterBar).getByRole('button', { name: /^git/ })).toHaveTextContent('1');

  await user.click(within(filterBar).getByRole('button', { name: /^git/ }));
  expect(screen.getByText('a git lesson')).toBeInTheDocument();
  expect(screen.queryByText('a ui lesson')).not.toBeInTheDocument();
});

test('the workflow select filters the list', async () => {
  const syncLesson = makeLesson({ id: 1, situation: 'a sync lesson', scope: { workflow: 'Bugfix' } });
  const featureLesson = makeLesson({ id: 2, situation: 'a feature lesson', scope: { workflow: 'Feature' } });
  vi.spyOn(api, 'get').mockResolvedValue(makeData([syncLesson, featureLesson]));
  const user = userEvent.setup();
  renderLessons();

  await screen.findByText('a sync lesson');
  await user.click(screen.getByRole('combobox', { name: 'Filter by workflow' }));
  await user.click(await screen.findByRole('option', { name: 'Bugfix' }));

  expect(screen.getByText('a sync lesson')).toBeInTheDocument();
  expect(screen.queryByText('a feature lesson')).not.toBeInTheDocument();
});

test('"Clear filters" restores the list once a filter has emptied it', async () => {
  const gitLesson = makeLesson({ id: 1, situation: 'a git lesson', category: 'git' });
  const uiLesson = makeLesson({ id: 2, situation: 'a ui lesson', category: 'ui' });
  vi.spyOn(api, 'get').mockResolvedValue(makeData([gitLesson, uiLesson]));
  const user = userEvent.setup();
  renderLessons();

  await screen.findByText('a git lesson');
  const filterBar = screen.getByRole('group', { name: 'Filter by category' });
  // Neither lesson is 'testing', so this empties the list; two categories
  // filter with OR between themselves (any selected category matches).
  await user.click(within(filterBar).getByRole('button', { name: /^testing/ }));
  expect(screen.queryByText('a git lesson')).not.toBeInTheDocument();
  expect(screen.queryByText('a ui lesson')).not.toBeInTheDocument();
  expect(screen.getByText('No lessons match these filters')).toBeInTheDocument();

  await user.click(screen.getByRole('button', { name: 'Clear filters' }));
  expect(screen.getByText('a git lesson')).toBeInTheDocument();
  expect(screen.getByText('a ui lesson')).toBeInTheDocument();
});

test("clicking a lesson's category badge patches the category and refetches", async () => {
  const lesson = makeLesson({ id: 5, category: 'general' });
  vi.spyOn(api, 'get').mockResolvedValue(makeData([lesson]));
  vi.spyOn(api, 'patch').mockResolvedValue({ ...lesson, category: 'git' });
  const user = userEvent.setup();
  renderLessons();

  await screen.findByText('validate on blur', { exact: false });
  await user.click(screen.getByTitle('Change category'));
  await user.click(screen.getByRole('combobox', { name: 'Category for lesson 5' }));
  await user.click(await screen.findByRole('option', { name: 'git' }));
  await waitFor(() => expect(api.patch).toHaveBeenCalled());

  expect(api.patch).toHaveBeenCalledWith('/api/projects/1/lessons/5', { category: 'git' });
  // The page also reads memories and goals; only the lessons payload is refetched.
  const lessonReads = vi.mocked(api.get).mock.calls.filter(([path]) => path === '/api/projects/1/lessons');
  expect(lessonReads).toHaveLength(2);
});
