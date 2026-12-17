import { Play, Repeat } from 'lucide-react';
import type { StageDef } from '../api';
import { gateLabel, judgeLabel, modelLabel } from './stageLabels';

// A workflow's shape in one line: its stages as chips, left to right, with the
// gate, the model (or rung, see modelLabel in stageLabels.ts), a loop badge for
// a check and a play mark for a stage that runs the product. The same strip on
// the list page, the new-workflow preview and the editor's rail, so a workflow
// reads the same everywhere.

export function PipelineChips({ stages, size = 'sm' }: { stages: StageDef[]; size?: 'sm' | 'md' }) {
  const h = size === 'md' ? 'h-6 text-[12px]' : 'h-5 text-[11.5px]';
  return (
    <div className="flex items-center gap-1.5 flex-wrap">
      {stages.map((s, i) => (
        <span key={`${s.id}-${i}`} className="inline-flex items-center gap-1">
          {i > 0 && (
            <span className="text-faint text-[10px]" aria-hidden>
              -&gt;
            </span>
          )}
          <span
            className={`${h} px-2 inline-flex items-center rounded-md border ${
              s.gate === 'human'
                ? 'border-warn/50 text-warn'
                : s.gate === 'agent'
                  ? 'border-accent/50 text-accent'
                  : 'border-bord text-muted'
            }`}
          >
            {s.title || s.id}
            {gateLabel(s.gate) ? ` · ${gateLabel(s.gate)}` : ''}
            <span className="text-faint ml-1">{modelLabel(s)}</span>
            {s.app && <Play size={10} className="ml-1.5 text-accent" aria-label="needs the product running" />}
            {s.check && (
              <span
                className="text-ok ml-1.5 inline-flex items-center gap-0.5"
                title={`Checked before it counts as done: ${[s.check.command && `"${s.check.command}" must pass`, s.check.judge && `a ${s.check.judge.model} judge must pass the work`].filter(Boolean).join(', then ')}; up to ${s.check.rounds} round${s.check.rounds === 1 ? '' : 's'}.`}
              >
                <Repeat size={10} /> {s.check.rounds}
                {judgeLabel(s) ? ` · ${judgeLabel(s)}` : ''}
                {s.check.command ? ' · cmd' : ''}
              </span>
            )}
          </span>
        </span>
      ))}
    </div>
  );
}
