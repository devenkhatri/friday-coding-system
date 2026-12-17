import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  api,
  type ComposerAction,
  type ComposerState,
  type SayMode,
  type SayRequest,
  type SayResult,
  type TaskDetail,
} from '../../../api';
import { Button, toastError } from '../../../ui';
import { PromptBox } from '../../../components/PromptBox';
import { ComposerMenu, type ComposerMenuItem } from './ComposerMenu';

// The one box at the bottom of the task page (docs/task-page-plan.md, "The
// box"). It never asks a person to pick a mechanism: services/taskChat.ts reads
// the task and says what Send would do right now, the Send button is labelled
// with that, and one quiet line under the box says what will happen. The rare
// choices - asking instead of telling, a note to the team, interrupting,
// rewriting the plan - are in the menu, and only when they apply.

// What the empty box invites, per state. The server owns the label and the
// helper; the placeholder is the one piece of wording that belongs to the box
// itself, because it is about typing rather than about what happens next.
const PLACEHOLDERS: Record<ComposerAction, string> = {
  answer: 'Answer in your own words...',
  message: 'Tell Friday something while it works...',
  amend: 'What else should this task cover?',
  change: 'What should be different?',
  spec: 'What else should this task cover?',
};

// How long Friday's acknowledgement sits above the box. Long enough to read
// after looking away, short enough that it is gone before the next thought.
const ACK_MS = 8000;

export function TaskComposer({
  detail,
  autoFocus = false,
  onSent,
}: {
  detail: TaskDetail;
  autoFocus?: boolean;
  // Called once a message is away, so the page can take the reader to it: what
  // they said is the last card in the thread now, with Friday's reply under it.
  onSent?: () => void;
}) {
  const taskId = detail.task.id;
  const qc = useQueryClient();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [ack, setAck] = useState<string | null>(null);
  const ackTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Not project-keyed on purpose: every scoped `state` event refetches this, so
  // a run starting, a question being asked or an answer landing relabels the
  // button by itself, with nothing on the page having to know it happened.
  const { data: state } = useQuery<ComposerState>({
    queryKey: ['task-composer', taskId],
    queryFn: () => api.get(`/api/tasks/${taskId}/composer`),
  });

  useEffect(() => {
    return () => {
      if (ackTimer.current) clearTimeout(ackTimer.current);
    };
  }, []);

  const say = async (mode: SayMode) => {
    const body = text.trim();
    if (!body || busy || !state) return;
    setBusy(true);
    // The previous acknowledgement belongs to the previous message; it goes the
    // moment a new one is on its way.
    if (ackTimer.current) clearTimeout(ackTimer.current);
    setAck(null);
    try {
      const payload: SayRequest = { text: body, mode };
      const res = await api.post<SayResult>(`/api/tasks/${taskId}/say`, payload);
      setText('');
      setAck(res.ack);
      ackTimer.current = setTimeout(() => setAck(null), ACK_MS);
      // The words are now a card in the thread, and may have changed what Send
      // does next, so everything refetches rather than only the thread.
      void qc.invalidateQueries();
      onSent?.();
    } catch (err) {
      // The text stays put: a message that failed to send is still worth the
      // typing it took.
      toastError(err);
    } finally {
      setBusy(false);
    }
  };

  const items: ComposerMenuItem[] = [];
  if (state) {
    items.push({
      mode: 'ask',
      label: 'Ask a question instead',
      disabled: !state.can_ask,
      title: state.can_ask ? undefined : 'Friday is already answering a question here',
    });
    items.push({ mode: 'note', label: 'Note to the team' });
    if (state.can_interrupt)
      items.push({
        mode: 'interrupt',
        label: 'Stop what it is doing and redirect',
        confirmMessage:
          'Interrupting cancels whatever the agent is doing right now, and a command half-way through may have partly applied.',
        danger: true,
      });
    if (state.can_replan)
      items.push({
        mode: 'replan',
        label: 'Rewrite the plan with this',
        confirmMessage: 'Rewrites the plan with what you typed, then reruns the steps after it.',
      });
  }

  const pick = (item: ComposerMenuItem) => {
    if (item.disabled || !text.trim()) return;
    if (item.confirmMessage && !confirm(item.confirmMessage)) return;
    void say(item.mode);
  };

  return (
    <div>
      {ack && (
        <div className="flex items-center gap-2 mb-2 fade-in" role="status" aria-live="polite">
          <span className="w-5 h-5 rounded-full bg-accent text-accent-fg text-[10px] font-extrabold inline-flex items-center justify-center shrink-0">
            F
          </span>
          <span className="text-[12.5px] text-muted min-w-0">{ack}</span>
        </div>
      )}
      {/* One wrapping row rather than two blocks, so the helper line stays a
          single element wherever it sits: under sm the box takes the whole
          width, Send and the menu take the next line on the right, and the
          helper has the last line to itself; from sm up the box, Send and the
          menu sit on one line and the helper wraps below them. Squeezing the
          helper beside Send on a phone wrapped it into four lines. */}
      <div className="flex flex-wrap items-end gap-2">
        <PromptBox
          className="order-1 w-full min-w-0 sm:w-auto sm:flex-1"
          value={text}
          onChange={setText}
          // Owned by the task, not by the run: a screenshot pasted here stays
          // attached however many runs the task goes through.
          target={{ ownerKind: 'task', ownerId: taskId }}
          // ...but the row itself is only what the next message will carry. A
          // file that has already gone out is in the thread, where it was said;
          // leaving it here would read as queued to send again.
          pendingOnly
          onSubmit={() => void say('send')}
          minRows={1}
          maxRows={8}
          ariaLabel="Talk to this task"
          placeholder={state ? PLACEHOLDERS[state.action] : ''}
          // Only until the state lands: once it has, the box stays typable
          // while a send is in flight, so the focus never jumps away.
          disabled={!state}
          // Flips false to true the moment the state arrives, which is what
          // re-runs PromptBox's focus effect - so ?at=composer lands on the
          // textarea in every state, not only in the ones that render at once.
          autoFocus={autoFocus && !!state}
        />
        {/* Keeps its height while the state is still in flight, so nothing
            jumps the moment it lands. */}
        <div className="order-3 min-h-[18px] min-w-0 w-full text-[12px] text-muted sm:flex-none max-sm:pr-20">
          {state?.helper ?? ''}
        </div>
        {/* max-sm:pr-20 only: on a phone the assistant's own floating button
            sits bottom-right of the page, over Send and this row's ⋯ menu
            button otherwise. */}
        <div className="order-2 flex items-center gap-2 max-sm:ml-auto max-sm:pr-20">
          <Button variant="primary" onClick={() => void say('send')} disabled={!state || busy || !text.trim()}>
            {state?.label ?? 'Send'}
          </Button>
          {items.length > 0 && <ComposerMenu items={items} hasText={!!text.trim()} disabled={busy} onPick={pick} />}
        </div>
      </div>
    </div>
  );
}
