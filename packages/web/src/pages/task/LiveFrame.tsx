import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, type LiveFrameNote } from '../../api';

// The live view: while a stage drives the product, the flow helper writes a
// frame a second and this shows the latest one, with the flow and the step.
// Polled, not streamed: a frame a second is what there is, and a missed poll
// costs nothing. Gone the moment the flow ends.
export function LiveFrame({ runId }: { runId: number }) {
  const [large, setLarge] = useState(false);
  const { data } = useQuery<{ frame: LiveFrameNote | null }>({
    queryKey: ['live', runId],
    queryFn: () => api.get(`/api/runs/${runId}/live`),
    refetchInterval: 1000,
  });
  const frame = data?.frame ?? null;
  if (!frame) return null;
  return (
    <figure className="mb-3 rounded-lg border border-bord bg-panel overflow-hidden" aria-label="Live view">
      <figcaption className="flex items-center gap-2 px-3 h-8 text-[12px]">
        <span className="w-2 h-2 rounded-full bg-danger pulse-dot" />
        <span className="font-medium text-ink">Live</span>
        <span className="text-muted truncate">
          {frame.flow}
          {frame.step ? ` · ${frame.step}` : ''}
        </span>
        <span className="flex-1" />
        <button type="button" onClick={() => setLarge(l => !l)} className="text-faint hover:text-ink">
          {large ? 'Smaller' : 'Larger'}
        </button>
      </figcaption>
      <img
        src={`/api/runs/${runId}/live/frame?t=${encodeURIComponent(frame.at)}`}
        alt={`${frame.flow}: ${frame.step}`}
        className={`block w-full object-contain bg-black ${large ? 'max-h-[70vh]' : 'max-h-56'}`}
      />
    </figure>
  );
}
