import { useEffect, useState } from 'react';
import { AlertTriangle, Plus, Sparkles } from 'lucide-react';
import type { AiDraft, RunEvent } from '../../../api';
import { Button, Spinner } from '../../../ui';
import { useLiveEvent } from '../../../live';
import { AttachmentThumbs, useAttachmentUploads } from '../../../components/Attachments';
import { draftLine, elapsedLabel, firstLine } from '../shared';

// The wait. The agent runs on the server, so this is a window onto a draft row that
// would carry on without it: the same live steps the board's Drafting row narrates,
// and two ways out that both leave the person somewhere sensible - Stop hands the
// words back, Close leaves the agent to it.

export function DraftingStep({
  source,
  bucket,
  busy,
  onStop,
  onClose,
  onTryAgain,
  onWriteItMyself,
  onStartAnother,
}: {
  source: AiDraft;
  bucket: string;
  busy: boolean;
  onStop: () => void;
  onClose: () => void;
  onTryAgain: () => void;
  onWriteItMyself: () => void;
  // Starts a second, unrelated ticket without leaving the dialog. This draft keeps
  // writing (or stays put, if it already failed) right where Close would have left
  // it - undefined for the subtask dialog, which does not offer this yet.
  onStartAnother?: () => void;
}) {
  const failed = source.status === 'error';
  const words = source.input?.description ?? '';
  const subject = source.input?.title || firstLine(words) || 'New ticket';
  // The row carries the agent's last step, so a dialog opened mid-draft is never
  // blank; the stream takes over from there.
  const [event, setEvent] = useState<RunEvent | null>(source.last_event);
  useLiveEvent(
    'draft_event',
    m => setEvent(m.event),
    m => m.draft_id === source.id,
  );
  const step = draftLine(event ?? { type: '' }) || 'Waking the agent up';

  // The elapsed time is read off created_at, so it only moves when something
  // re-renders; the board ticks on the same 30 second beat.
  const [, setTick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setTick(x => x + 1), 30_000);
    return () => clearInterval(t);
  }, []);

  // The files that were attached before the agent started: it was given them, and a
  // retry or a Create after this reaches the same ones.
  const { items, remove } = useAttachmentUploads({ bucket });

  return (
    <>
      {failed ? (
        <div className="px-3 py-2 rounded-lg bg-danger-soft border border-danger/30 text-[12px] text-danger leading-snug flex items-start gap-2">
          <AlertTriangle size={13} className="shrink-0 mt-px" />
          <span>Friday could not write this one - {source.error}. Nothing you wrote was lost.</span>
        </div>
      ) : (
        <div className="flex items-center gap-3">
          <Spinner className="shrink-0" />
          <div className="min-w-0 flex-1">
            <div className="text-[13.5px] font-semibold text-ink-strong leading-snug">
              Friday is writing your ticket
            </div>
            <div className="text-[12px] text-muted truncate" title={subject}>
              {subject}
            </div>
          </div>
          <span className="text-[11px] text-faint shrink-0">{elapsedLabel(source.created_at)}</span>
        </div>
      )}
      {!failed && (
        <>
          <div
            className="px-3 py-2 rounded-lg bg-accent-soft border border-accent/25 text-[11.5px] font-mono text-muted truncate"
            title={step}
          >
            {step}
          </div>
          {/* Both ways out, said before they are needed: neither loses anything. */}
          <div className="text-[12px] text-faint">
            This keeps writing if you close it, and waits under Drafting on the board. Stop hands your words back.
          </div>
        </>
      )}
      {/* A draft that stopped puts the words back in front of the person, in full:
          nothing they wrote was thrown away, whether this ends in a retry or the form.
          While it is still being written the subject above is enough. */}
      {failed && (
        <div>
          <div className="text-[11.5px] font-medium text-muted mb-1.5 uppercase tracking-wide">What you asked for</div>
          <div className="px-3.5 py-2.5 rounded-lg border border-bord2 bg-bg text-[13px] text-ink whitespace-pre-wrap max-h-40 overflow-y-auto">
            {words || 'Nothing was typed.'}
          </div>
        </div>
      )}
      {items.length > 0 && <AttachmentThumbs items={items} onRemove={id => void remove(id)} />}
      <div className="flex items-center justify-end gap-2 pt-1">
        {onStartAnother && (
          <>
            <Button
              variant="ghost"
              onClick={onStartAnother}
              disabled={busy}
              title={
                failed
                  ? 'Start a fresh, blank ticket. This one stays on the board where you left it.'
                  : 'Start a fresh, blank ticket. This one keeps writing where the board can find it.'
              }
            >
              <Plus size={13} className="shrink-0" />
              Start another
            </Button>
            <span className="flex-1" />
          </>
        )}
        {failed ? (
          <>
            <Button variant="ghost" onClick={onWriteItMyself}>
              Write it myself
            </Button>
            <Button variant="primary" onClick={onTryAgain} disabled={busy}>
              <Sparkles size={13} className="shrink-0" />
              Try again
            </Button>
          </>
        ) : (
          <>
            <Button
              variant="ghost"
              className="text-danger hover:text-danger"
              onClick={onStop}
              disabled={busy}
              title="Stop the agent and hand your words back."
            >
              Stop
            </Button>
            <Button variant="ghost" onClick={onClose} title="Leave it writing; the board shows it under Drafting.">
              Close
            </Button>
          </>
        )}
      </div>
    </>
  );
}
