import { useMemo, useState } from 'react';
import { ADDRESSED_TO_FRIDAY, type Activity, type Comment, type TaskDetail } from '../../../../api';
import { timeAgo } from '../../../../ui';
import { ErrorBoundary } from '../../../../components/ErrorBoundary';
import { NoteCard, ReplyCard } from '../../thread/NoteCards';
import { DecisionRow } from '../../decisions/DecisionRow';
import type { TabProps } from '../types';
import { activityText } from './activityText';

// The task's record: everything that happened to it and everything said about
// it, in one time-ordered list. The audit rows (task_activity) and the
// discussion (comments) both live here - once a task has run, its Chat tab is
// the per-stage view (docs/task-chat-plan.md), which draws one run's event
// stream and nothing else, so this is the only place a team note, an @friday
// ask, Friday's answer to it and Friday's own run log can be read.
//
// Filter chips: Everyone, People, Friday, Notes.
//   People: a person did it - an activity row with a user_id, or their comment.
//   Friday: the system or an agent did it - a user_id-less row, Friday's run
//     log, or the discussion agent's reply.
//   Notes: the discussion only, whoever wrote it.

type FilterMode = 'all' | 'people' | 'friday' | 'notes';

const CHIPS: { mode: FilterMode; label: string }[] = [
  { mode: 'all', label: 'Everyone' },
  { mode: 'people', label: 'People' },
  { mode: 'friday', label: 'Friday' },
  { mode: 'notes', label: 'Notes' },
];

// One row of the merged list. `at` is what the order is really about; `rank`
// (the row's own id) and the kind only break a tie between two rows written in
// the same second, so the list never reshuffles between renders.
type Entry =
  | { kind: 'activity'; key: string; at: string; rank: number; activity: Activity }
  | { kind: 'comment'; key: string; at: string; rank: number; comment: Comment };

function isPerson(entry: Entry): boolean {
  return entry.kind === 'activity' ? entry.activity.user_id !== null : entry.comment.kind === 'user';
}

function matches(entry: Entry, filter: FilterMode): boolean {
  if (filter === 'all') return true;
  if (filter === 'notes') return entry.kind === 'comment';
  if (filter === 'people') return isPerson(entry);
  return !isPerson(entry);
}

function buildEntries(data: TaskDetail): Entry[] {
  const entries: Entry[] = [
    ...data.activity.map((a): Entry => ({
      kind: 'activity',
      key: `a${a.id}`,
      at: a.created_at,
      rank: a.id,
      activity: a,
    })),
    ...(data.comments ?? []).map((c): Entry => ({
      kind: 'comment',
      key: `c${c.id}`,
      at: c.created_at,
      rank: c.id,
      comment: c,
    })),
  ];
  return entries.sort((x, y) => x.at.localeCompare(y.at) || x.rank - y.rank || x.kind.localeCompare(y.kind));
}

export function ActivityTab({ data, project }: TabProps) {
  const [filter, setFilter] = useState<FilterMode>('all');
  const entries = useMemo(() => buildEntries(data), [data]);
  const shown = entries.filter(e => matches(e, filter));

  // docs/autopilot-plan.md, Chunk G3: every call the counter agent made on this
  // task, newest first, above the record - the ones still being decided are the
  // strip's business, not a decision yet.
  const decisions = (data.decisions ?? []).filter(d => d.verdict !== 'pending').reverse();

  return (
    <div className="space-y-4">
      {decisions.length > 0 && (
        <section aria-label="Autopilot decisions" className="max-w-[720px]">
          <div className="text-[11.5px] font-medium text-muted mb-1.5 uppercase tracking-wide">
            Autopilot decisions · {decisions.length}
          </div>
          <div className="space-y-1.5">
            {decisions.map(d => (
              <DecisionRow key={d.id} d={d} taskId={data.task.id} prefix={project.project.prefix} />
            ))}
          </div>
        </section>
      )}
      <div className="flex gap-2 flex-wrap">
        {CHIPS.map(chip => (
          <button
            key={chip.mode}
            onClick={() => setFilter(chip.mode)}
            className={`px-3 py-1.5 text-[13px] font-medium rounded-full transition-colors ${
              filter === chip.mode ? 'bg-accent text-white' : 'bg-bord2 text-ink hover:bg-bord'
            }`}
            aria-pressed={filter === chip.mode}
          >
            {chip.label}
          </button>
        ))}
      </div>

      {/* The chips stay put when a filter empties the list: a reader who lands
          on "Nothing yet" has to be able to get back out of the filter that put
          them there. */}
      {shown.length === 0 ? (
        <div className="text-[13px] text-faint">Nothing yet</div>
      ) : (
        <div className="space-y-0 max-w-[720px]">
          {/* One boundary per row, not one around the list: this tab draws
              whatever the task's whole history happens to hold, and a row it
              cannot format must cost that row alone - the rest of the record,
              and the chips that got the reader here, still have to be there. */}
          {shown.map(entry => (
            <ErrorBoundary key={entry.key} fallback={<UnreadableRow at={entry.at} />}>
              {entry.kind === 'activity' ? (
                <ActivityRow activity={entry.activity} />
              ) : (
                <CommentRow comment={entry.comment} />
              )}
            </ErrorBoundary>
          ))}
        </div>
      )}
    </div>
  );
}

// What stands in for a row that threw. It keeps its place on the timeline and
// its timestamp, so the record still reads in order and a reader can see that
// something happened here rather than silently losing it.
function UnreadableRow({ at }: { at: string }) {
  return (
    <div className="flex gap-3 pb-4 relative">
      <div className="flex flex-col items-center">
        <span className="w-2 h-2 rounded-full mt-1.5 shrink-0 bg-bord2" />
        <span className="w-px flex-1 bg-bord mt-1" />
      </div>
      <div className="min-w-0 pb-1">
        <div className="text-[13px] text-faint italic leading-snug">This entry could not be shown.</div>
        <div className="text-[11.5px] text-faint mt-0.5">{timeAgo(at)}</div>
      </div>
    </div>
  );
}

function ActivityRow({ activity }: { activity: Activity }) {
  return (
    <div className="flex gap-3 pb-4 relative">
      <div className="flex flex-col items-center">
        <span
          className={`w-2 h-2 rounded-full mt-1.5 shrink-0 ${
            activity.type.includes('fail')
              ? 'bg-danger'
              : activity.type.includes('question_asked')
                ? 'bg-warn'
                : activity.user_id
                  ? 'bg-accent'
                  : 'bg-bord2'
          }`}
        />
        <span className="w-px flex-1 bg-bord mt-1" />
      </div>
      <div className="min-w-0 pb-1">
        <div className="text-[13px] text-ink leading-snug">
          <b className="font-semibold">{activity.user_id ? (activity.user_name ?? 'Someone') : 'Friday'}</b>{' '}
          {activityText(activity.type, activity.data)}
        </div>
        <div className="text-[11.5px] text-faint mt-0.5">{timeAgo(activity.created_at)}</div>
      </div>
    </div>
  );
}

// The three kinds of comment, drawn the way the thread drew them before the
// Chat tab became per-stage: a person's note as their own bubble with its badge
// and its delete control (thread/NoteCards.tsx), the discussion agent's answer
// as Friday's bubble, and Friday's run log as one grey line on the same
// timeline the activity rows use.
function CommentRow({ comment }: { comment: Comment }) {
  if (comment.kind === 'assistant') {
    return (
      <div className="pb-4">
        <ReplyCard item={{ kind: 'reply', at: comment.created_at, key: `comment-${comment.id}`, comment }} />
      </div>
    );
  }
  if (comment.kind === 'friday') {
    return (
      <div className="flex gap-3 pb-4 relative">
        <div className="flex flex-col items-center">
          <span className="w-2 h-2 rounded-full mt-1.5 shrink-0 bg-bord2" />
          <span className="w-px flex-1 bg-bord mt-1" />
        </div>
        <div className="min-w-0 pb-1">
          <div className="text-[13px] text-muted leading-snug whitespace-pre-wrap">{comment.body}</div>
          <div className="text-[11.5px] text-faint mt-0.5">{timeAgo(comment.created_at)}</div>
        </div>
      </div>
    );
  }
  return (
    <div className="pb-4 group">
      <NoteCard
        item={{
          kind: 'note',
          at: comment.created_at,
          key: `comment-${comment.id}`,
          comment,
          toFriday: ADDRESSED_TO_FRIDAY.test(comment.body ?? ''),
        }}
      />
    </div>
  );
}
