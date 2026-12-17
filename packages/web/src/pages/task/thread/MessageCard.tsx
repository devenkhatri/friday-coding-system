import { useQueryClient } from '@tanstack/react-query';
import { Check, X } from 'lucide-react';
import { api, type RunMessageStatus } from '../../../api';
import { Badge, MarkdownView, toastError, useToast } from '../../../ui';
import { AttachmentStrip } from '../../../components/Attachments';
import { FridayBubble, PersonBubble } from './parts';
import type { MessageItem } from './types';

// Something a person said while Friday was working, and what became of it. The
// receipt is the point: a message to a live agent is the one thing on this page
// that can silently not arrive, so the card says which of the four it was rather
// than leaving the reader to guess from the transcript.
//
// A message that expired did not vanish - the runner folds it into the task for
// the next step to read (services/runner/messages.ts) - so the receipt says so.

const RECEIPT: Record<RunMessageStatus, { text: string; color: string; tick?: boolean }> = {
  pending: { text: 'sending', color: 'var(--yellow)' },
  sent: { text: 'sent', color: 'var(--accent)' },
  delivered: { text: 'delivered', color: 'var(--green)', tick: true },
  expired: { text: 'did not reach the agent; it was added to the task instead', color: 'var(--faint)' },
};

export function MessageCard({ item }: { item: MessageItem }) {
  const qc = useQueryClient();
  const toast = useToast();
  const { message, run } = item;
  const receipt = RECEIPT[message.status];

  const cancel = async () => {
    try {
      await api.post(`/api/runs/${run.id}/messages/${message.id}/cancel`);
      toast('Message canceled');
      void qc.invalidateQueries();
    } catch (err) {
      toastError(err);
    }
  };

  return (
    <div className="space-y-3">
      <PersonBubble
        name={message.author_name ?? 'You'}
        at={message.created_at}
        badge={
          <Badge color={receipt.color} soft>
            {receipt.tick && <Check size={10} />}
            {receipt.text}
          </Badge>
        }
        trailing={
          message.status === 'pending' && (
            <button
              onClick={() => void cancel()}
              title="Cancel message"
              aria-label="Cancel message"
              className="text-faint hover:text-danger transition-colors shrink-0 self-start mt-0.5"
            >
              <X size={13} />
            </button>
          )
        }
      >
        <div className="bg-panel2 border border-bord rounded-xl px-4 py-3 text-[13.5px] leading-relaxed text-ink">
          <div className="whitespace-pre-wrap">{message.body}</div>
          {item.files.length > 0 && (
            <div className="mt-3">
              <AttachmentStrip items={item.files} />
            </div>
          )}
        </div>
      </PersonBubble>

      {item.reply && (
        <FridayBubble at={message.delivered_at}>
          <div className="text-[13.5px] leading-relaxed text-ink">
            <MarkdownView text={item.reply} mode="preview" />
          </div>
        </FridayBubble>
      )}
    </div>
  );
}
