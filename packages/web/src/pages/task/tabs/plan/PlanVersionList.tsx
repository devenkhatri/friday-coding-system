import type { Question } from '../../../../api';
import { Select, timeAgo } from '../../../../ui';
import { anchors } from '../types';
import { answerReads, answerTone } from './planVersions';

// The plan's history, newest first (docs/task-tabs-plan.md, "Plan tab"): every
// version this task's plan stage has written, each carrying its number, when it
// landed, who or what wrote it - always Friday; a person only ever edits a
// version Friday already opened, never starts one of their own - and what
// became of it. Two renderings of the same rows: a side list from `lg` up, a
// plain select below it, so the choice never disappears on a narrow rail.

function statusText(v: Question): string {
  return v.answer ? answerReads(v.answer) : 'Awaiting review';
}

function VersionRow({
  version,
  number,
  selected,
  onSelect,
}: {
  version: Question;
  number: number;
  selected: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      data-anchor={anchors.plan(version.id)}
      aria-pressed={selected}
      onClick={onSelect}
      className={`w-full text-left px-3 py-2 rounded-lg border transition-colors ${
        selected ? 'border-accent bg-accent/10' : 'border-bord hover:border-bord2'
      }`}
    >
      <div className="text-[12.5px] font-medium text-ink">Version {number}</div>
      <div className="text-[11px] text-faint mt-0.5">Friday · {timeAgo(version.created_at)}</div>
      <div className={`text-[10.5px] font-medium mt-1 ${answerTone(version.answer)}`}>{statusText(version)}</div>
    </button>
  );
}

export function PlanVersionList({
  versions,
  selectedId,
  onSelect,
}: {
  // Oldest first - see planVersions.ts. Rendered in reverse so the list reads
  // newest first, while "Version N" still counts from the plan's actual start.
  versions: Question[];
  selectedId: number;
  onSelect: (id: number) => void;
}) {
  const numbered = versions.map((v, i) => ({ version: v, number: i + 1 }));
  const newestFirst = [...numbered].reverse();

  return (
    <div>
      <div className="hidden lg:block w-44 shrink-0 space-y-1.5" aria-label="Plan versions">
        {newestFirst.map(({ version, number }) => (
          <VersionRow
            key={version.id}
            version={version}
            number={number}
            selected={version.id === selectedId}
            onSelect={() => onSelect(version.id)}
          />
        ))}
      </div>
      <div className="lg:hidden mb-3">
        <Select
          aria-label="Plan version"
          value={String(selectedId)}
          onChange={e => onSelect(Number(e.target.value))}
          className="w-full"
        >
          {newestFirst.map(({ version, number }) => (
            <option key={version.id} value={version.id}>
              Version {number} · {timeAgo(version.created_at)} · {statusText(version)}
            </option>
          ))}
        </Select>
      </div>
    </div>
  );
}
