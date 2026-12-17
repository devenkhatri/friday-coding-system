import type { TaskDetail } from '../../../api';
import { headerState, isReviewLabel } from '../header/state';
import type { TabId } from './types';

// What each tab has to say about itself in one glance (docs/task-tabs-plan.md,
// "Tab bar"): a count where a number means something, a dot where the only
// thing worth saying is "look here". Everything is derived from the task
// payload, so a badge can never disagree with the tab it sits on. A plain
// module rather than part of TabBar, so the component file exports only a
// component.

export interface TabBadge {
  // A count, or null for a dot - the two things a tab has to say.
  count: number | null;
  // What the badge means, read out with the tab's name.
  title: string;
}

// Which tab a waiting review belongs to. A code task's gate is always the plan.
// A video task has two: the storyboard (Storyboard tab) and, after Produce, the
// cut (Cuts tab), so the dot goes where the thing to read actually is.
function reviewTab(data: TaskDetail): 'plan' | 'evidence' {
  if (data.target !== 'video') return 'plan';
  const active = data.activeRun;
  const question = active ? data.questions.find(q => q.run_id === active.id && q.answer == null) : null;
  return question?.stage_id === 'produce' ? 'evidence' : 'plan';
}

export function tabBadge(data: TaskDetail, tab: TabId): TabBadge | null {
  const state = headerState(data);
  // A question the counter agent is deciding on Autopilot (task #122) is not
  // yet anyone's to answer, so neither dot summons the person for it.
  if (tab === 'chat')
    return (state.id === 'needsYou' && !state.deciding) || state.id === 'failed'
      ? { count: null, title: 'Friday needs you' }
      : null;
  // The same gate the header calls "Review the plan": a plan waiting for a
  // person, not merely a plan that exists.
  const reviewing = isReviewLabel(state.answerLabel) && !state.deciding;
  if (tab === 'plan')
    return reviewing && reviewTab(data) === 'plan'
      ? {
          count: null,
          title: data.target === 'video' ? 'a storyboard is waiting for you' : 'a plan is waiting for you',
        }
      : null;
  if (tab === 'runs')
    return data.runs.length > 0 ? { count: data.runs.length, title: `${data.runs.length} runs` } : null;
  if (tab === 'evidence') {
    if (reviewing && reviewTab(data) === 'evidence') return { count: null, title: 'a cut is waiting for you' };
    const sets = data.evidence_sets ?? [];
    // A video task's Cuts tab counts cuts only: a storyboard's own stills and
    // files are not cuts, and there is none to count before Produce finishes.
    if (data.target === 'video') {
      const cuts = sets.filter(s => s.video_attachment_id != null).length;
      return cuts > 0 ? { count: cuts, title: `${cuts} cut${cuts === 1 ? '' : 's'}` } : null;
    }
    const inSets = new Set(sets.map(s => s.id));
    // Loose evidence is everything captured outside a recorded flow: a test
    // run's output, a single screenshot.
    const loose = (data.attachments ?? []).filter(
      a => a.kind === 'evidence' && (a.set_id == null || !inSets.has(a.set_id)),
    );
    const n = sets.length + loose.length;
    return n > 0 ? { count: n, title: `${n} pieces of evidence` } : null;
  }
  return null;
}
