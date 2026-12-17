import { useQueryClient } from '@tanstack/react-query';
import { Trash2 } from 'lucide-react';
import { api } from '../../../api';
import { Badge, MarkdownView, Spinner, timeAgo, toastError } from '../../../ui';
import { FridayBubble, FridayMark, PersonBubble } from './parts';
import type { NoteItem, ReplyItem, SystemItem, ThreadTone } from './types';

// The three quietest cards: the audit trail as one grey line each, a note left
// for the team, and the read-only agent's answer when a note was addressed to it.

const TONE_COLOR: Record<ThreadTone, string> = {
  ok: 'var(--green)',
  warn: 'var(--yellow)',
  danger: 'var(--red)',
  muted: 'var(--border-2)',
};

export function SystemCard({ item }: { item: SystemItem }) {
  return (
    <div className="flex items-start gap-2 text-[12.5px] text-faint pl-9">
      <span
        style={{ backgroundColor: TONE_COLOR[item.tone] }}
        className="inline-block w-1.5 h-1.5 rounded-full shrink-0 mt-1.5"
      />
      <span className="text-muted line-clamp-2 min-w-0" title={item.text}>
        {item.text}
      </span>
      <span className="shrink-0">· {timeAgo(item.at)}</span>
    </div>
  );
}

// A comment: not an instruction, and the badge says which of the two it is. The
// rule is real and enforced in services/runner.ts - only a comment opening with
// "@friday" ever reaches anything.
export function NoteCard({ item, awaiting = false }: { item: NoteItem; awaiting?: boolean }) {
  const qc = useQueryClient();
  const { comment } = item;

  // Gone for good, for everyone, so it takes a confirm.
  const remove = async () => {
    if (!confirm('Delete this comment? It is removed from the discussion for everyone.')) return;
    try {
      await api.del(`/api/tasks/${comment.task_id}/comments/${comment.id}`);
      void qc.invalidateQueries();
    } catch (err) {
      toastError(err);
    }
  };

  return (
    <div className="space-y-3">
      <PersonBubble
        name={comment.user_name ?? 'Someone'}
        color={comment.avatar_color}
        at={comment.created_at}
        badge={
          item.toFriday ? (
            <Badge color="var(--accent)" soft>
              asked Friday
            </Badge>
          ) : (
            <Badge soft>note to the team</Badge>
          )
        }
        trailing={
          comment.can_delete && (
            <button
              onClick={() => void remove()}
              title="Delete comment"
              aria-label="Delete comment"
              className="text-faint hover:text-danger transition-colors shrink-0 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 self-start mt-0.5"
            >
              <Trash2 size={13} />
            </button>
          )
        }
      >
        <div className="text-[13.5px] leading-relaxed whitespace-pre-wrap text-ink">{comment.body}</div>
      </PersonBubble>

      {/* A question is answered by a detached agent, so the reply arrives as
          another comment some seconds later. Show that it is coming. */}
      {awaiting && (
        <div className="flex gap-2.5 items-center text-[12.5px] text-muted">
          <FridayMark />
          <Spinner /> reading the task...
        </div>
      )}
    </div>
  );
}

export function ReplyCard({ item }: { item: ReplyItem }) {
  return (
    <FridayBubble at={item.comment.created_at}>
      <div className="text-[13.5px] leading-relaxed text-ink">
        <MarkdownView text={item.comment.body} mode="preview" />
      </div>
    </FridayBubble>
  );
}
