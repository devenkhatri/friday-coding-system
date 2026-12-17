import { useMemo, useState, type ReactNode } from 'react';
import { FileText, ImageIcon } from 'lucide-react';
import { api, type RunEvent, type SaidAttachment } from '../../../../api';
import { MarkdownView, timeAgo, toastError } from '../../../../ui';
import { buildStageThread, type StageThreadItem } from './buildStageThread';
import type { StageLineTone } from './stageLines';
import { ToolRow } from './ToolRow';
import { PlanOverviewCard } from '../../QuestionCards';
import { splitPlanOverview } from '../../planOverview';

// One stage's chat (docs/task-chat-plan.md, "The stage chat"): the stage's slice
// of the run's event stream, oldest first, with the agent's text filling in as
// it types. The shell (ChatTab) owns the stage strip, the controls and the box;
// this only draws the conversation, and takes whatever card belongs under it -
// the plan gate, the review - as `footer`.
//
// Every item's root carries id={`thread-${key}`}, the same contract the task
// thread's cards keep (thread/ThreadView.tsx), so scrollToKey in hooks.ts lands
// on a card here exactly as it does there.

const TONE_CLASS: Record<StageLineTone, string> = {
  info: 'text-muted',
  ok: 'text-ok',
  warn: 'text-warn',
  danger: 'text-danger',
};

const TONE_DOT: Record<StageLineTone, string> = {
  info: 'bg-bord2',
  ok: 'bg-ok',
  warn: 'bg-warn',
  danger: 'bg-danger',
};

export function StageChat({
  runId,
  stageId,
  events,
  footer,
  onWithdraw,
}: {
  runId: number;
  stageId: string;
  events: RunEvent[];
  footer?: ReactNode;
  onWithdraw?: (interventionId: number) => void;
}) {
  const items = useMemo(() => buildStageThread(events, stageId), [events, stageId]);

  return (
    <div className="max-w-[min(100%,1400px)] mx-auto space-y-3">
      {items.length === 0 && <div className="text-[13px] text-faint text-center py-8">Nothing yet</div>}
      {items.map(item => (
        <div key={item.key} id={`thread-${item.key}`} data-streaming={streamingFlag(item)}>
          <Item item={item} runId={runId} onWithdraw={onWithdraw} />
        </div>
      ))}
      {footer}
    </div>
  );
}

function streamingFlag(item: StageThreadItem): 'true' | undefined {
  return item.kind === 'assistant' && item.streaming ? 'true' : undefined;
}

function Item({
  item,
  runId,
  onWithdraw,
}: {
  item: StageThreadItem;
  runId: number;
  onWithdraw?: (interventionId: number) => void;
}) {
  switch (item.kind) {
    case 'human':
      return (
        <Said
          author={item.author}
          ts={item.ts}
          // A message no agent was listening for is still going to be said - at
          // the next stage boundary - so it reads the way a held one does until
          // the server reports it delivered (runner/messages.ts).
          tentative={item.state === 'queued'}
          attachments={item.attachments}
          footer={
            item.state === 'queued' ? (
              <div className="mt-1 text-[12px] text-faint text-right">Waiting for the next stage boundary</div>
            ) : undefined
          }
        >
          {item.text}
        </Said>
      );
    case 'held':
      return <Held item={item} runId={runId} onWithdraw={onWithdraw} />;
    case 'assistant':
      return <Assistant item={item} />;
    case 'tools':
      return <ToolRow calls={item.calls} role={item.role} />;
    case 'line':
      return <Line item={item} />;
  }
}

// What happened to the stage, as a marker in the flow of the conversation: on
// the left edge the agent's own words start from, a dot in the tone's colour,
// and a hairline that carries the eye on to the right - part of the column
// rather than a caption floating in the middle of it.
function Line({ item }: { item: Extract<StageThreadItem, { kind: 'line' }> }) {
  return (
    <div className="flex items-center gap-2.5 py-0.5 text-[12px]">
      <span aria-hidden className={`w-1.5 h-1.5 rounded-full shrink-0 ${TONE_DOT[item.tone]}`} />
      <span className={`min-w-0 break-words font-medium ${TONE_CLASS[item.tone]}`}>{item.text}</span>
      {item.ts && <span className="shrink-0 text-faint">{timeAgo(item.ts)}</span>}
      <span aria-hidden className="flex-1 min-w-4 h-px bg-bord" />
    </div>
  );
}

// The files that went out with a message, as small links under its words.
function SaidFiles({ files }: { files: SaidAttachment[] }) {
  return (
    <div className="mt-2 flex flex-wrap justify-end gap-1.5">
      {files.map(f => (
        <a
          key={f.id}
          href={`/api/attachments/${f.id}`}
          target="_blank"
          rel="noreferrer"
          title={f.filename}
          className="inline-flex items-center gap-1.5 max-w-[240px] h-6 px-2 rounded-md border border-bord bg-bg text-[11.5px] text-muted hover:text-ink hover:border-bord2 transition-colors"
        >
          {f.media_type.startsWith('image/') ? (
            <ImageIcon size={12} className="shrink-0" />
          ) : (
            <FileText size={12} className="shrink-0" />
          )}
          <span className="truncate">{f.filename}</span>
        </a>
      ))}
    </div>
  );
}

// What a person said to this stage: their own side of the conversation, and the
// only thing in the chat that is right-aligned, so the two voices never have to
// be read to be told apart.
function Said({
  author,
  ts,
  tentative,
  attachments,
  children,
  footer,
}: {
  author?: string;
  ts?: string;
  tentative?: boolean;
  attachments?: SaidAttachment[];
  children: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <div className="flex justify-end">
      <div className="max-w-[78%] min-w-0">
        {(author || ts) && (
          <div className="text-[11.5px] text-faint mb-1 text-right">
            <span className="text-muted font-medium">{author}</span>
            {author && ts ? ' · ' : ''}
            {ts ? timeAgo(ts) : ''}
          </div>
        )}
        <div
          className={`rounded-2xl rounded-tr-md px-3.5 py-2 text-[13.5px] leading-relaxed text-ink whitespace-pre-wrap break-words ${
            tentative ? 'bg-panel border border-dashed border-bord2' : 'bg-panel2 border border-bord'
          }`}
        >
          {children}
        </div>
        {attachments && attachments.length > 0 && <SaidFiles files={attachments} />}
        {footer}
      </div>
    </div>
  );
}

// A message typed into a stage that has not started: it is going to be said, and
// until it is, it can be taken back.
function Held({
  item,
  runId,
  onWithdraw,
}: {
  item: Extract<StageThreadItem, { kind: 'held' }>;
  runId: number;
  onWithdraw?: (interventionId: number) => void;
}) {
  const [busy, setBusy] = useState(false);

  const withdraw = async () => {
    setBusy(true);
    try {
      await api.del(`/api/runs/${runId}/held/${item.interventionId}`);
      onWithdraw?.(item.interventionId);
    } catch (err) {
      toastError(err);
    } finally {
      setBusy(false);
    }
  };

  const marker =
    item.state === 'delivered'
      ? 'Delivered'
      : item.state === 'withdrawn'
        ? 'Withdrawn'
        : // The stage these words were waiting for will never run - the run
          // ended, or somebody passed the stage over - so there is nothing left
          // to withdraw and nothing left to promise (runner/interventions.ts).
          item.state === 'expired'
          ? 'Not delivered: the stage did not run'
          : 'Delivered when this stage starts';

  return (
    <Said
      tentative={item.state !== 'delivered'}
      attachments={item.attachments}
      footer={
        <div className="mt-1 text-[12px] text-faint text-right flex items-center justify-end gap-2">
          <span>{marker}</span>
          {item.state === 'held' && (
            <button
              type="button"
              onClick={() => void withdraw()}
              disabled={busy}
              className="text-muted hover:text-danger transition-colors disabled:opacity-50"
            >
              Withdraw
            </button>
          )}
        </div>
      }
    >
      <span className={item.state === 'withdrawn' || item.state === 'expired' ? 'line-through text-muted' : ''}>
        {item.text}
      </span>
    </Said>
  );
}

// One assistant turn, rendered as markdown the way the thread renders Friday's
// replies (thread/MessageCard.tsx), with a caret after it while the text is
// still arriving.
function Assistant({ item }: { item: Extract<StageThreadItem, { kind: 'assistant' }> }) {
  // The plan's overview fence reads as the reviewer card here too, not as a
  // code block, so the person watching a storyboard being written sees the
  // card the gate will show.
  const split = useMemo(() => splitPlanOverview(item.text), [item.text]);
  return (
    <div className="text-[13.5px] leading-relaxed text-ink">
      {item.role === 'judge' && (
        <div className="text-[10.5px] font-semibold uppercase tracking-wider text-warn mb-1">Judge</div>
      )}
      {/* The caret goes in the text rather than after the block, so it sits at
          the end of the last line the agent wrote instead of on a line of its
          own under it. */}
      {split ? (
        <div className="space-y-3">
          {split.before && <MarkdownView text={split.before} mode="preview" />}
          <PlanOverviewCard overview={split.overview} />
          {split.after && <MarkdownView text={item.streaming ? `${split.after}▋` : split.after} mode="preview" />}
        </div>
      ) : (
        <MarkdownView text={item.streaming ? `${item.text}▋` : item.text} mode="preview" />
      )}
    </div>
  );
}
