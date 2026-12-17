import { AlertTriangle, Archive, Ban, CircleHelp, Inbox, Plus, Sparkles } from 'lucide-react';
import type { BoardData, ProjectDetail } from '../../api';
import { ImportTaskButton } from '../../components/Portability';
import { Badge, Button, Select } from '../../ui';
import { AutopilotControl } from './AutopilotControl';
import { AutoMergeToggle } from './AutoMergeToggle';
import { NeedYouBadge } from './NeedYou';
import { ProposedBadge } from './ProposedBadge';
import { autopilotPausedReason, type RunMode } from './runMode';

// The board's toolbar. It wraps rather than scrolls: every control stays on
// screen at every width from a phone to a wide desktop, and Autopilot's paused
// reason is a visible line of its own instead of living only in a tooltip that
// touch devices cannot show.

export interface BoardToolbarProps {
  project: ProjectDetail;
  needYou: BoardData['needYou'];
  pendingProposals?: number;
  runningCount: number;
  draftsFailed: number;
  draftsReady: number;
  draftingCount: number;
  askingCount: number;
  reviewCount: number;
  doneToday: number;
  activeRunCount: number;
  needYouOnly: boolean;
  filterAssignee: string;
  filterLabel: string;
  onNewTask: () => void;
  onToggleNeedYou: () => void;
  onOpenDone: () => void;
  onOpenTask: (id: number) => void;
  onRunMode: (mode: RunMode) => void;
  onAutoMerge: (on: boolean) => void;
  onStopAll: () => void;
  onFilterAssignee: (v: string) => void;
  onFilterLabel: (v: string) => void;
}

export function BoardToolbar(p: BoardToolbarProps) {
  const pausedReason = autopilotPausedReason(p.project.project);
  return (
    <div className="shrink-0 flex flex-wrap items-center gap-x-2 gap-y-2 px-4 py-2 min-h-12 border-b border-bord">
      <Button variant="primary" size="sm" onClick={p.onNewTask}>
        <Plus size={14} /> New task
      </Button>
      <span className="w-px h-5 bg-bord mx-1 hidden sm:block" />
      <Badge color="var(--accent)" soft className={p.runningCount > 0 ? 'pulse-dot' : ''}>
        ● {p.runningCount}/{p.project.project.max_concurrent} running
      </Badge>
      {/* Drafting happens in the background now, so this is the whole of its claim
          on the screen: one badge, whichever fact needs it most - a failure beats
          a ready ticket beats one still being written. */}
      {p.draftsFailed > 0 ? (
        <Badge color="var(--red)" soft>
          <AlertTriangle size={10} /> {p.draftsFailed} draft{p.draftsFailed === 1 ? '' : 's'} failed
        </Badge>
      ) : p.draftsReady > 0 ? (
        <Badge color="var(--accent)" soft>
          <Sparkles size={10} /> {p.draftsReady} ticket{p.draftsReady === 1 ? '' : 's'} waiting for you
        </Badge>
      ) : p.draftingCount > 0 ? (
        <Badge color="var(--accent)" soft className="pulse-dot">
          <Sparkles size={10} /> {p.draftingCount} drafting
        </Badge>
      ) : null}
      {p.askingCount > 0 && (
        <Badge color="var(--yellow)" soft>
          <CircleHelp size={10} /> {p.askingCount} need{p.askingCount === 1 ? 's' : ''} an answer
        </Badge>
      )}
      {p.reviewCount > 0 && (
        <Badge color="var(--green)" soft>
          <Inbox size={10} /> {p.reviewCount} to review
        </Badge>
      )}
      <ProposedBadge count={p.pendingProposals} />
      <NeedYouBadge count={p.needYou?.count} active={p.needYouOnly} onToggle={p.onToggleNeedYou} />
      <button
        onClick={p.onOpenDone}
        title="Show finished tasks"
        className="inline-flex items-center rounded-md transition-colors hover:bg-panel2"
      >
        <Badge className="hover:text-ink transition-colors">
          <Archive size={10} /> History: {p.doneToday}
        </Badge>
      </button>
      <span className="flex-1" />
      <ImportTaskButton project={p.project} onOpenTask={p.onOpenTask} />
      <AutopilotControl project={p.project.project} onChange={p.onRunMode} />
      <AutoMergeToggle project={p.project.project} onChange={p.onAutoMerge} />
      {p.activeRunCount > 0 && (
        <Button variant="danger" size="sm" onClick={p.onStopAll}>
          <Ban size={13} /> Stop all
        </Button>
      )}
      <Select
        value={p.filterAssignee}
        onChange={e => p.onFilterAssignee(e.target.value)}
        className="h-7! text-[12.5px]"
      >
        <option value="">All assignees</option>
        {p.project.members.map(m => (
          <option key={m.id} value={m.id}>
            {m.name}
          </option>
        ))}
      </Select>
      <Select value={p.filterLabel} onChange={e => p.onFilterLabel(e.target.value)} className="h-7! text-[12.5px]">
        <option value="">All labels</option>
        {p.project.labels.map(l => (
          <option key={l.id} value={l.id}>
            {l.name}
          </option>
        ))}
      </Select>
      {pausedReason && (
        <p role="status" className="basis-full flex items-start gap-1.5 text-[12px] text-warn">
          <AlertTriangle size={12} className="mt-0.5 shrink-0" />
          <span>Autopilot paused itself: {pausedReason}</span>
        </p>
      )}
    </div>
  );
}
