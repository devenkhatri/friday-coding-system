import { useRef, useState } from 'react';
import { Check, Download, ImageOff, X } from 'lucide-react';
import type { Attachment, EvidenceSet } from '../api';
import { Button } from '../ui';

// The video-aware half of a storyboard: a recording of a cut (a set with a
// video and scenes that carry a start second), shown large at the video's own
// shape with the first scene's still as its poster, and the scenes as a strip
// under it. A click on a scene seeks the player to that scene's start, and the
// scene being played is highlighted.

const seconds = (at: number | null) => (at == null ? '' : `${at.toFixed(1)}s`);
const fileUrl = (id: number) => `/api/attachments/${id}`;

// The scene playing at `t`: the last one whose start is not after it.
function sceneAt(set: EvidenceSet, t: number): number {
  let found = -1;
  set.steps.forEach((s, i) => {
    if (s.at != null && s.at <= t + 0.05 && (found < 0 || s.at >= (set.steps[found].at ?? 0))) found = i;
  });
  return found;
}

// Landscape, portrait and square cuts all fit without a letterbox: the box takes
// the video's ratio, capped by the viewport height so a portrait cut is a
// column rather than a wall.
function boxStyle(ratio: number): React.CSSProperties {
  return { aspectRatio: String(ratio), width: `min(100%, calc(72vh * ${ratio}))` };
}

export function StoryboardPlayer({
  set,
  video,
  attachments,
}: {
  set: EvidenceSet;
  video: Attachment;
  attachments: Attachment[];
}) {
  const byId = new Map(attachments.map(a => [a.id, a]));
  const ref = useRef<HTMLVideoElement>(null);
  const firstShot = set.steps.map(s => (s.attachment_id != null ? byId.get(s.attachment_id) : null)).find(Boolean);
  const [ratio, setRatio] = useState<number | null>(null);
  const [current, setCurrent] = useState(() => Math.max(0, sceneAt(set, 0)));
  const r = ratio ?? 16 / 9;
  const learn = (w: number, h: number) => {
    if (w > 0 && h > 0) setRatio(w / h);
  };

  const seek = (i: number) => {
    setCurrent(i);
    const v = ref.current;
    const at = set.steps[i].at;
    if (v && at != null) v.currentTime = at;
  };

  return (
    <>
      <div className="bg-black">
        <video
          ref={ref}
          controls
          preload="metadata"
          poster={firstShot ? fileUrl(firstShot.id) : undefined}
          aria-label={`Cut: ${set.flow}`}
          className="block mx-auto bg-black"
          style={boxStyle(r)}
          onLoadedMetadata={e => learn(e.currentTarget.videoWidth, e.currentTarget.videoHeight)}
          onTimeUpdate={e => {
            const i = sceneAt(set, e.currentTarget.currentTime);
            if (i >= 0) setCurrent(i);
          }}
        >
          <source src={fileUrl(video.id)} type={video.media_type} />
        </video>
      </div>
      <div className="px-3 pt-2 flex items-center justify-end">
        <Button size="sm" asChild>
          <a href={fileUrl(video.id)} download={video.filename}>
            <Download size={12} /> Download
          </a>
        </Button>
      </div>
      {set.summary && <p className="px-3 pt-2 text-[12.5px] text-muted">{set.summary}</p>}
      <ol className="flex gap-2 overflow-x-auto overflow-y-hidden px-3 py-2.5" aria-label="Scenes">
        {set.steps.map((step, i) => {
          const shot = step.attachment_id != null ? byId.get(step.attachment_id) : null;
          const isCurrent = i === current;
          return (
            <li key={i} className={`shrink-0 ${r < 0.9 ? 'w-24' : 'w-36'}`}>
              <button
                type="button"
                onClick={() => seek(i)}
                aria-current={isCurrent ? 'step' : undefined}
                aria-label={`${step.name}${step.at != null ? `, at ${seconds(step.at)}` : ''}, ${step.status}`}
                className={`w-full text-left rounded-lg border overflow-hidden transition-colors ${isCurrent ? 'border-accent' : 'border-bord hover:border-bord2'} ${step.status === 'failed' ? 'bg-danger-soft' : 'bg-panel'}`}
              >
                <div
                  className="bg-panel3 flex items-center justify-center overflow-hidden"
                  style={{ aspectRatio: String(r) }}
                >
                  {shot ? (
                    <img
                      src={fileUrl(shot.id)}
                      alt=""
                      className="block w-full h-full object-cover"
                      onLoad={e => {
                        if (ratio == null && shot === firstShot)
                          learn(e.currentTarget.naturalWidth, e.currentTarget.naturalHeight);
                      }}
                    />
                  ) : (
                    <ImageOff size={16} className="text-faint" />
                  )}
                </div>
                <div className="px-2 py-1.5">
                  <div className="flex items-baseline gap-1.5">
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
    </>
  );
}
