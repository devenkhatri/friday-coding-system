import { useEffect, useMemo, useRef, useState } from 'react';
import { EmptyState } from '../../../../ui';
import type { TabProps } from '../types';
import { buildEvidenceGroups, findGroupKeyForAnchor } from './group';
import { EvidenceBar } from './EvidenceBar';
import { RunGroup } from './RunGroup';
import { CutsView } from './CutsView';

// The record of what a run did and what proves it (docs/task-tabs-plan.md,
// "Evidence tab"): grouped by run, newest first and open, earlier runs
// collapsed behind a disclosure that says how much they hold. This is the
// EvidenceTab from before PR #138 (git 198f8f0^), restored and grouped.
export function EvidenceTab({ data, anchor }: TabProps) {
  const groups = useMemo(() => buildEvidenceGroups(data), [data]);
  const [openKeys, setOpenKeys] = useState<Set<string>>(() => new Set(groups[0] ? [groups[0].key] : []));
  const anchorGroupKey = findGroupKeyForAnchor(groups, anchor);

  // A link into an older, collapsed run opens that run's group.
  useEffect(() => {
    if (!anchorGroupKey) return;
    setOpenKeys(prev => (prev.has(anchorGroupKey) ? prev : new Set(prev).add(anchorGroupKey)));
  }, [anchorGroupKey]);

  // Scroll to the anchored element once, after its group has had a chance to
  // open and render.
  const scrolledTo = useRef<string | null>(null);
  useEffect(() => {
    if (!anchor || scrolledTo.current === anchor) return;
    if (anchorGroupKey && !openKeys.has(anchorGroupKey)) return;
    const el = document.querySelector(`[data-anchor="${CSS.escape(anchor)}"]`);
    if (el) {
      el.scrollIntoView({ block: 'center' });
      scrolledTo.current = anchor;
    }
  }, [anchor, anchorGroupKey, openKeys]);

  const liveRunId = data.reverify?.running ? (data.runs.at(-1)?.id ?? null) : null;

  // One bar for the task, above the groups: the branch is recorded as a whole,
  // whichever run first produced the flows. It shows even when there is nothing
  // to group yet, because a task that ran and recorded no evidence is precisely
  // the one somebody presses "Generate evidence" on.
  const bar =
    data.runs.length > 0 ? (
      <EvidenceBar target={data.target} task={data.task} reverify={data.reverify ?? null} liveRunId={liveRunId} />
    ) : null;

  if (data.target === 'video') return <CutsView data={data} />;

  if (groups.length === 0) {
    return (
      <div className="max-w-[760px] space-y-3">
        {bar}
        <EmptyState title="No evidence yet">Steps attach it as they finish.</EmptyState>
      </div>
    );
  }

  return (
    <div className="max-w-[760px] space-y-3">
      {bar}
      {groups.map(group => (
        <RunGroup
          key={group.key}
          group={group}
          data={data}
          // The "not from a run" group is not a disclosure - always open.
          open={group.run ? openKeys.has(group.key) : true}
          onToggle={
            group.run
              ? () =>
                  setOpenKeys(prev => {
                    const next = new Set(prev);
                    if (next.has(group.key)) next.delete(group.key);
                    else next.add(group.key);
                    return next;
                  })
              : undefined
          }
        />
      ))}
    </div>
  );
}
