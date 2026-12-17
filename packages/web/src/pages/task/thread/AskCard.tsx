import { useEffect, useState } from 'react';
import { History, Pencil } from 'lucide-react';
import type { ProjectDetail, TaskUpdate } from '../../../api';
import { Badge, Button, MarkdownView, Textarea, timeAgo } from '../../../ui';
import { AttachmentStrip } from '../../../components/Attachments';
import { SpecHistoryModal } from '../SpecHistory';
import { PersonBubble, ThreadDetails } from './parts';
import type { AskItem } from './types';

// The first thing that happened: a person asked for something. The spec is that
// message, so it reads as one - their avatar, their words, the files they
// attached - and editing it happens in place rather than on a Spec section
// somewhere else (docs/task-page-plan.md, "The thread": "The ask").
//
// Everything added to the task since sits under it as small addenda. They carry
// no Mark as folded here: folding is bookkeeping between the updates and the
// spec, not something the thread's reader is being asked to do.

// Copied from UpdatesSection.tsx rather than imported: that file is deleted in
// step 5 and the thread must not be left importing from it.
const UPDATE_SOURCE_LABEL: Record<TaskUpdate['source'], string> = {
  manual: 'added',
  run_message: 'during a run',
  intervention: 'during a run',
  followup: 'quick change',
};

// About how many lines of the spec a started task shows before the fade. The
// spec of a real task runs two or three screens; once there is work under it,
// scrolling past all of it to reach what Friday is doing is the wrong price for
// a document the reader wrote themselves.
const CLAMP_LINES = 14;
// Roughly how many characters fit on one line of the rendered spec at the
// 820 px the thread is laid out to. Only used to decide whether clamping is
// worth offering at all - a three-line ask should not carry a Show link.
const CHARS_PER_LINE = 90;

function tooLongToShowWhole(text: string): boolean {
  const lines = text.trim().split('\n');
  return lines.reduce((n, l) => n + Math.max(1, Math.ceil(l.length / CHARS_PER_LINE)), 0) > CLAMP_LINES;
}

export function AskCard({
  item,
  project,
  patch,
  started = false,
}: {
  item: AskItem;
  project: ProjectDetail;
  patch: (body: Record<string, unknown>) => Promise<void>;
  // Whether anything has happened on this task yet. A task nobody has started
  // is nothing but its ask, so the ask is the page and shows whole.
  started?: boolean;
}) {
  const { task } = item;
  const [editing, setEditing] = useState(false);
  const [desc, setDesc] = useState(task.description);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  useEffect(() => setDesc(task.description), [task.description]);

  // Editing always shows the whole thing: nobody can edit what they cannot see.
  const clampable = started && !editing && tooLongToShowWhole(task.description);
  const clamped = clampable && !expanded;

  // One version is where the task started, not a change yet, so there is nothing
  // to look back through until the second.
  const hasHistory = (task.spec_version ?? 0) > 1;
  const author = task.created_by != null ? project.members.find(m => m.id === task.created_by) : null;

  const save = async () => {
    await patch({ description: desc });
    setEditing(false);
  };

  return (
    <PersonBubble
      name={author?.name ?? 'Someone'}
      color={author?.avatar_color}
      at={task.created_at}
      badge={
        !editing && (
          <button
            onClick={() => setEditing(true)}
            className="text-faint hover:text-ink transition-colors inline-flex items-center gap-1 text-[12px]"
          >
            <Pencil size={11} /> Edit
          </button>
        )
      }
    >
      {editing ? (
        <div>
          <Textarea
            rows={9}
            value={desc}
            onChange={e => setDesc(e.target.value)}
            autoFocus
            aria-label="What you asked for"
            className="text-[13.5px] leading-relaxed"
          />
          <div className="flex justify-end gap-2 mt-2">
            <Button
              size="sm"
              onClick={() => {
                setEditing(false);
                setDesc(task.description);
              }}
            >
              Cancel
            </Button>
            <Button size="sm" variant="primary" onClick={() => void save()}>
              Save spec
            </Button>
          </div>
        </div>
      ) : (
        <div className="bg-panel2 border border-bord rounded-xl px-4.5 py-3.5 text-ink">
          <div className={clamped ? 'relative max-h-[19rem] overflow-hidden' : undefined}>
            {task.description.trim() ? (
              <MarkdownView text={task.description.trim()} mode="preview" />
            ) : (
              <span className="text-[13.5px] leading-relaxed text-faint">
                Empty. Agents build exactly what is written here - give them context, acceptance criteria, and
                constraints.
              </span>
            )}
            {clamped && (
              <div className="pointer-events-none absolute inset-x-0 bottom-0 h-14 bg-gradient-to-t from-panel2 to-transparent" />
            )}
          </div>
          {clampable && (
            <button onClick={() => setExpanded(x => !x)} className="text-[12.5px] text-accent hover:underline mt-1.5">
              {clamped ? 'Show the whole ask' : 'Show less'}
            </button>
          )}
          {item.inputFiles.length > 0 && (
            <div className="mt-3">
              <AttachmentStrip items={item.inputFiles} />
            </div>
          )}
        </div>
      )}

      {item.addenda.length > 0 && (
        <div className="mt-2.5 space-y-1.5">
          {item.addenda.map(u => (
            <div key={u.id} className="text-[13px] text-ink leading-relaxed">
              <span className="whitespace-pre-wrap">{u.body}</span>{' '}
              <span className="text-[11.5px] text-faint whitespace-nowrap">
                {u.user_name ?? 'Someone'} · {timeAgo(u.created_at)}
              </span>{' '}
              <Badge soft className="align-middle">
                {UPDATE_SOURCE_LABEL[u.source]}
              </Badge>
            </div>
          ))}
        </div>
      )}

      {hasHistory && (
        <ThreadDetails>
          <div className="flex items-center gap-2">
            <Badge>v{task.spec_version}</Badge>
            <button
              onClick={() => setHistoryOpen(true)}
              className="text-faint hover:text-ink transition-colors inline-flex items-center gap-1 text-[12px]"
            >
              <History size={11} /> History
            </button>
          </div>
        </ThreadDetails>
      )}
      {historyOpen && <SpecHistoryModal taskId={task.id} onClose={() => setHistoryOpen(false)} />}
    </PersonBubble>
  );
}
