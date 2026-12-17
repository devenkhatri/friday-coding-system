import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api, type Run, type StageSayRequest, type StageSayResult, type StageState } from '../../../../api';
import { Button, toastError, useToast } from '../../../../ui';
import { useAttachmentUploads, type Target } from '../../../../components/Attachments';
import { PromptBox } from '../../../../components/PromptBox';

// The box for one open stage (docs/task-chat-plan.md, "The box"): one text
// area and one Send button labelled by the stage, plus a helper line that
// says what Send would do right now. It never asks which mechanism to use -
// that is decided entirely by `stage.status`, the same way the pre-run
// composer (composer/TaskComposer.tsx) is driven by the server's own state
// rather than by a menu.
//
// It is the composer's own PromptBox, so a file can be attached, pasted or
// dropped and a document referenced with @ exactly as before the first run.
// The files are uploaded against the task - the same pool the composer stages
// into - and the ones on show go out with the words (StageSayRequest).

// "Verify", "Verify and Sync", "Implement, Verify and Sync" - the ordinary way
// to read a list out loud, not an Oxford comma before the last "and".
function joinTitles(titles: string[]): string {
  if (titles.length <= 1) return titles[0] ?? '';
  if (titles.length === 2) return `${titles[0]} and ${titles[1]}`;
  return `${titles.slice(0, -1).join(', ')} and ${titles[titles.length - 1]}`;
}

function helperFor(stage: StageState, laterStageTitles: string[]): string {
  if (stage.status === 'running') return 'Delivered now';
  if (stage.status === 'pending') return `Held until ${stage.title} starts`;
  return laterStageTitles.length === 0
    ? 'Resumes this stage'
    : `Resumes this stage and restarts ${joinTitles(laterStageTitles)}`;
}

export function StageBox({
  run,
  stage,
  laterStageTitles,
  blocked,
  autoFocus = false,
  onSent,
}: {
  run: Run;
  stage: StageState;
  // Titles of the stages after this one, in order.
  laterStageTitles: string[];
  // Set when this stage cannot take a message right now; shown as the helper
  // line in place of the status-driven one, with the box and button disabled.
  blocked?: string;
  autoFocus?: boolean;
  onSent?: (result: StageSayResult) => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  // Owned by the task, not the run, like the composer's: a screenshot staged
  // here is part of the task's files from then on, and every later brief names it.
  const target: Target = { ownerKind: 'task', ownerId: run.task_id };
  // The same listing PromptBox reads (one cache entry), so what Send carries is
  // exactly the row of files the person is looking at.
  const { items: staged } = useAttachmentUploads(target, { pendingOnly: true });

  const disabled = !!blocked;
  const helper = blocked || helperFor(stage, laterStageTitles);

  const send = async () => {
    const body = text.trim();
    if (!body || busy || disabled) return;
    setBusy(true);
    try {
      const payload: StageSayRequest = staged.length
        ? { text: body, attachment_ids: staged.map(a => a.id) }
        : { text: body };
      const result = await api.post<StageSayResult>(`/api/runs/${run.id}/stages/${stage.id}/say`, payload);
      setText('');
      if (result.delivery === 'boundary') {
        toast('Held until the next stage boundary: the agent is not reachable right now.');
      }
      void qc.invalidateQueries();
      onSent?.(result);
    } catch (err) {
      // The text stays put: a message that failed to send is still worth the
      // typing it took.
      toastError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-wrap items-end gap-x-2 gap-y-1.5">
      <PromptBox
        className="order-1 w-full min-w-0 sm:w-auto sm:flex-1"
        value={text}
        onChange={setText}
        target={target}
        // The row is what the next message carries; a file that has gone out is
        // in the chat, beside the words it went with.
        pendingOnly
        onSubmit={() => void send()}
        minRows={1}
        maxRows={6}
        ariaLabel="Talk to this stage"
        placeholder={`Message ${stage.title}...`}
        disabled={disabled}
        autoFocus={autoFocus}
      />
      <div className="order-3 min-h-[16px] min-w-0 w-full text-[11.5px] text-faint sm:flex-none max-sm:pr-20">
        {helper}
      </div>
      {/* max-sm:pr-20: on a phone the assistant's floating button sits
          bottom-right of the page, over Send otherwise. */}
      <div className="order-2 flex min-w-0 items-center gap-2 max-sm:ml-auto max-sm:pr-20">
        {/* A long stage title ("Verify in browser") makes "Send to Verify in
            browser" wider than a phone, and the button was running off the
            edge. Below sm it says just "Send" - which stage it goes to is
            already the whole point of the open tab, and the helper line under
            the box repeats it - while the accessible name keeps naming the
            stage for a screen reader. */}
        <Button
          variant="primary"
          onClick={() => void send()}
          disabled={disabled || busy || !text.trim()}
          aria-label={`Send to ${stage.title}`}
          className="max-w-full shrink"
        >
          <span className="truncate max-sm:hidden">Send to {stage.title}</span>
          <span className="sm:hidden">Send</span>
        </Button>
      </div>
    </div>
  );
}
