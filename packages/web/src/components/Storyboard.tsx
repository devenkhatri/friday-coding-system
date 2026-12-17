import { useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Check, Columns2, Film, ImageOff, Pin, PinOff, X } from 'lucide-react';
import { api, type Attachment, type EvidenceComparison, type EvidenceSet, type EvidenceStep } from '../api';
import { Badge, Button, Select, Spinner } from '../ui';
import { audioSummary, hasAudio, pictureLabel, trackLine } from './storyboardCompare';
import { isCut } from './storyboardCut';
import { StoryboardPlayer } from './StoryboardPlayer';

// This recording against an earlier one of the same flow, step by step: the
// stills side by side, with the ones that changed marked so the eye goes
// straight to what the change did - and what it should not have.
function Comparison({
  set,
  earlier,
  attachments,
  label,
}: {
  set: EvidenceSet;
  earlier: EvidenceSet[];
  attachments: Attachment[];
  label?: (s: EvidenceSet) => string;
}) {
  // The baseline, when this recording has one in the list, is the comparison a
  // reviewer means; otherwise the recording just before.
  const [beforeId, setBeforeId] = useState(earlier.find(s => s.id === set.drift?.baseline_id)?.id ?? earlier[0].id);
  const byId = new Map(attachments.map(a => [a.id, a]));
  const { data, isLoading, error } = useQuery<EvidenceComparison>({
    queryKey: ['evidence-compare', set.task_id, beforeId, set.id],
    queryFn: () => api.get(`/api/tasks/${set.task_id}/evidence/compare?before=${beforeId}&after=${set.id}`),
  });
  const name = (s: EvidenceSet) => label?.(s) ?? `set ${s.id}`;
  const thumb = (step: EvidenceStep | null) => {
    const shot = step?.attachment_id != null ? byId.get(step.attachment_id) : null;
    return (
      <div className="aspect-video bg-panel3 rounded-md overflow-hidden flex items-center justify-center">
        {shot ? (
          <a href={`/api/attachments/${shot.id}`} target="_blank" rel="noreferrer">
            <img
              src={`/api/attachments/${shot.id}`}
              alt={step?.name ?? ''}
              className="block w-full h-full object-cover"
            />
          </a>
        ) : (
          <span className="text-[11px] text-faint">{step ? 'no still' : 'not in this recording'}</span>
        )}
      </div>
    );
  };
  const withAudio = !!data && hasAudio(data);
  const mark = (row: EvidenceComparison['steps'][number]) => {
    if (!row.before)
      return (
        <Badge color="var(--accent)" soft>
          only after
        </Badge>
      );
    if (!row.after)
      return (
        <Badge color="var(--faint)" soft>
          only before
        </Badge>
      );
    if (row.changed === true)
      return (
        <Badge color="var(--yellow)" soft>
          {pictureLabel(row, withAudio)}
        </Badge>
      );
    if (row.changed === false)
      return (
        <Badge color="var(--green)" soft>
          {withAudio ? 'picture same' : 'same'}
        </Badge>
      );
    return (
      <Badge color="var(--faint)" soft>
        not compared
      </Badge>
    );
  };

  return (
    <div className="px-3 py-2.5 border-b border-bord bg-panel" aria-label="Comparison">
      <div className="flex items-center gap-2 mb-2 text-[12px] text-muted">
        <span>Before:</span>
        <Select
          value={String(beforeId)}
          aria-label="Compare with"
          className="h-7! text-[12px] w-auto"
          onChange={e => setBeforeId(Number(e.target.value))}
        >
          {earlier.map(s => (
            <option key={s.id} value={String(s.id)}>
              {name(s)} · {s.status}
            </option>
          ))}
        </Select>
        <span>
          After: <b className="text-ink">{name(set)}</b>
        </span>
        {data && (
          <span className="ml-auto" data-testid="compare-summary">
            {withAudio
              ? audioSummary(data)
              : `${data.steps.filter(r => r.changed).length} of ${data.steps.length} steps changed`}
          </span>
        )}
      </div>
      {data && trackLine(data) && (
        <div className="mb-2 text-[12px] text-muted" data-testid="compare-track">
          {trackLine(data)}
        </div>
      )}
      {isLoading && <Spinner />}
      {error && <div className="text-[12px] text-danger">{error.message}</div>}
      {data && (
        <ol className="space-y-2">
          {data.steps.map((row, i) => (
            <li key={i} className="grid grid-cols-[1fr_1fr] gap-2 items-start">
              <div className="col-span-2 flex items-center gap-2 text-[12.5px]">
                <span className="text-faint tabular-nums">{i + 1}</span>
                <span className="text-ink truncate">{row.name}</span>
                {mark(row)}
                {row.audio_changed != null && (
                  <Badge color={row.audio_changed ? 'var(--yellow)' : 'var(--green)'} soft>
                    {row.audio_changed ? 'audio changed' : 'audio same'}
                  </Badge>
                )}
                {row.after?.status === 'failed' && (
                  <span className="text-danger text-[11.5px] truncate">{row.after.error}</span>
                )}
              </div>
              {thumb(row.before)}
              {thumb(row.after)}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

// A recorded flow, read the way a reviewer reads it: the recording on top,
// the steps under it as a strip of stills with their names and marks, and a
// click on a step that jumps the recording to that moment. Without a
// recording the selected step's still stands in for it.

const STATUS: Record<EvidenceSet['status'], { label: string; color: string }> = {
  passed: { label: 'passed', color: 'var(--green)' },
  failed: { label: 'failed', color: 'var(--red)' },
  error: { label: 'not recorded', color: 'var(--faint)' },
};

const seconds = (at: number | null) => (at == null ? '' : `${at.toFixed(1)}s`);

// `earlier`: older sets of the same flow, newest first, so this one can be
// compared with the recording before it.
export function Storyboard({
  set,
  attachments,
  runNumber,
  earlier = [],
  label,
  onBaseline,
}: {
  set: EvidenceSet;
  attachments: Attachment[];
  runNumber?: number;
  earlier?: EvidenceSet[];
  label?: (s: EvidenceSet) => string;
  // Pin (true) or unpin (false) this recording as its flow's baseline.
  onBaseline?: (on: boolean) => void;
}) {
  const byId = new Map(attachments.map(a => [a.id, a]));
  const video = set.video_attachment_id != null ? (byId.get(set.video_attachment_id) ?? null) : null;
  const videoRef = useRef<HTMLVideoElement>(null);
  const firstWithShot = set.steps.findIndex(s => s.attachment_id != null);
  const [selected, setSelected] = useState<number>(firstWithShot >= 0 ? firstWithShot : 0);
  const [comparing, setComparing] = useState(false);
  const status = STATUS[set.status] ?? STATUS.error;
  const cut = video != null && isCut(set);

  const pick = (i: number, step: EvidenceStep) => {
    setSelected(i);
    const v = videoRef.current;
    if (v && step.at != null) {
      v.currentTime = step.at;
      v.pause();
    }
  };

  const current = set.steps[selected];
  const currentShot = current?.attachment_id != null ? byId.get(current.attachment_id) : null;
  // The caller's own name for the set when it gave one (a video's cuts are
  // numbered), else where it was recorded.
  const where =
    label?.(set) ??
    [runNumber != null ? `run ${runNumber}` : null, set.stage_id, set.round != null ? `round ${set.round}` : null]
      .filter(Boolean)
      .join(' · ');

  return (
    <section
      className="border border-bord rounded-xl overflow-hidden bg-panel2"
      aria-label={`Recorded flow: ${set.flow}`}
    >
      <header className="px-3 py-2 border-b border-bord flex items-center gap-2 flex-wrap">
        <Film size={13} className="text-muted shrink-0" />
        <span className="text-[13px] font-medium text-ink truncate">{set.flow}</span>
        <Badge color={status.color} soft>
          {status.label}
        </Badge>
        {where && <span className="text-[11.5px] text-faint">{where}</span>}
        {set.target?.url && (
          <span className="text-[11px] text-faint font-mono truncate max-w-[40%]" title={set.target.url}>
            {set.target.url}
          </span>
        )}
        {set.baseline && (
          <Badge color="var(--accent)" soft>
            <Pin size={9} /> baseline
          </Badge>
        )}
        {set.drift &&
          (set.drift.changed > 0 ? (
            <Badge color="var(--yellow)" soft title="Stills that differ from the pinned baseline">
              drift: {set.drift.changed} of {set.drift.compared} steps
            </Badge>
          ) : (
            <Badge color="var(--green)" soft title="Every compared still matches the pinned baseline">
              matches baseline
            </Badge>
          ))}
        <span className="ml-auto flex items-center gap-1.5">
          {/* A cut is compared with another cut, never pinned: baselines are for
              repository screenshot flows. */}
          {onBaseline && !cut && (
            <Button
              size="sm"
              onClick={() => onBaseline(!set.baseline)}
              title={
                set.baseline
                  ? 'Later recordings stop being measured against this one'
                  : 'Later recordings of this flow are measured against this one'
              }
            >
              {set.baseline ? (
                <>
                  <PinOff size={12} /> Unpin baseline
                </>
              ) : (
                <>
                  <Pin size={12} /> Pin as baseline
                </>
              )}
            </Button>
          )}
          {earlier.length > 0 && (
            <Button size="sm" variant={comparing ? 'primary' : undefined} onClick={() => setComparing(c => !c)}>
              <Columns2 size={12} /> {comparing ? 'Hide comparison' : 'Compare'}
            </Button>
          )}
        </span>
      </header>

      {comparing && earlier.length > 0 && (
        <Comparison set={set} earlier={earlier} attachments={attachments} label={label} />
      )}

      {cut ? (
        <StoryboardPlayer set={set} video={video} attachments={attachments} />
      ) : video ? (
        <video ref={videoRef} controls preload="metadata" className="block w-full max-h-96 bg-black">
          <source src={`/api/attachments/${video.id}`} type={video.media_type} />
        </video>
      ) : currentShot ? (
        <a href={`/api/attachments/${currentShot.id}`} target="_blank" rel="noreferrer" className="block bg-black">
          <img
            src={`/api/attachments/${currentShot.id}`}
            alt={current.name}
            className="block max-h-96 w-auto mx-auto"
          />
        </a>
      ) : null}

      {!cut && set.summary && <p className="px-3 pt-2 text-[12.5px] text-muted">{set.summary}</p>}

      {!cut && set.steps.length > 0 && (
        <ol className="flex gap-2 overflow-x-auto overflow-y-hidden px-3 py-2.5" aria-label="Steps">
          {set.steps.map((step, i) => {
            const shot = step.attachment_id != null ? byId.get(step.attachment_id) : null;
            const isCurrent = i === selected;
            return (
              <li key={i} className="shrink-0 w-36">
                <button
                  type="button"
                  onClick={() => pick(i, step)}
                  aria-current={isCurrent ? 'step' : undefined}
                  aria-label={`Step ${i + 1}: ${step.name}${step.at != null ? `, at ${seconds(step.at)}` : ''}, ${step.status}`}
                  className={`w-full text-left rounded-lg border overflow-hidden transition-colors ${isCurrent ? 'border-accent' : 'border-bord hover:border-bord2'} ${step.status === 'failed' ? 'bg-danger-soft' : 'bg-panel'}`}
                >
                  <div className="aspect-video bg-panel3 flex items-center justify-center overflow-hidden">
                    {shot ? (
                      <img src={`/api/attachments/${shot.id}`} alt="" className="block w-full h-full object-cover" />
                    ) : (
                      <ImageOff size={16} className="text-faint" />
                    )}
                  </div>
                  <div className="px-2 py-1.5">
                    <div className="flex items-baseline gap-1.5">
                      <span className="text-[11px] text-faint tabular-nums">{i + 1}</span>
                      <span className="text-[12px] text-ink truncate flex-1" title={step.name}>
                        {step.name}
                      </span>
                      {step.status === 'failed' ? (
                        <X size={11} className="text-danger shrink-0" aria-hidden />
                      ) : step.status === 'passed' ? (
                        <Check size={11} className="text-ok shrink-0" aria-hidden />
                      ) : null}
                    </div>
                    <div className="flex items-baseline gap-1.5 text-[11px]">
                      <span className="text-faint tabular-nums">{seconds(step.at)}</span>
                      {step.error && (
                        <span className="text-danger truncate" title={step.error}>
                          {step.error}
                        </span>
                      )}
                    </div>
                  </div>
                </button>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
