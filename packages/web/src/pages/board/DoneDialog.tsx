import { useCallback, useMemo, useState } from 'react';
import { Search, Check, Layers, RotateCcw, Pencil, Undo2, ExternalLink } from 'lucide-react';
import { PRIORITIES, type DocBreakdownResult, type ProjectDetail, type Task } from '../../api';
import { Button, formatTaskId, Input, Modal, PriorityBadge, Select, timeAgo } from '../../ui';
import { DONE_RANGES, DONE_SORTS, finishedAt, isToday, type DoneSort } from './shared';
import { NextWaveButton } from './UmbrellaCard';

// ---------- done ----------

// The archive. It is read far more often than the board's live zones - "what did
// that ticket say", "run that one again", "the PR conflicts now" - so it is wide,
// filterable, and every action a finished task still supports is on its row.
export function DoneDialog({
  open,
  onClose,
  tasks,
  project,
  prsByTask,
  subtaskCounts,
  busyId,
  onOpen,
  onRerun,
  onFollowUp,
  onReopen,
  projectId,
  planDocByTask,
  onNextWave,
}: {
  open: boolean;
  onClose: () => void;
  tasks: Task[];
  project: ProjectDetail;
  prsByTask: Record<string, string[]>;
  // Product tasks plan, Phase 5b: an umbrella still finishes like any other task -
  // done once its last child is - so its row just adds the count, nothing else
  // special: no run of its own to rerun, no PR of its own to link.
  subtaskCounts: Record<string, { total: number; done: number }>;
  busyId: number | null;
  onOpen: (id: number) => void;
  onRerun: (t: Task) => void;
  onFollowUp: (t: Task, instruction: string) => void;
  onReopen: (t: Task) => void;
  // Workflow simplification plan, Phase 4: a finished umbrella is the one
  // place a plan document's "Next wave" is actually reachable - the umbrella's
  // own status reaches 'done' the same moment its last child does, so it never
  // sits in a live zone with the ready-to-act state. See UmbrellaCard's own
  // comment on planDocId for why.
  projectId: string;
  planDocByTask: Record<string, number>;
  onNextWave: (docId: number, title: string, result: DocBreakdownResult) => void;
}) {
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState<DoneSort>('recent');
  const [range, setRange] = useState('all');
  const [type, setType] = useState('all');

  // The workflow a task ran under is the classification this board already has -
  // Feature, Bugfix, Quickfix - so the type filter offers exactly the ones present.
  const workflowName = useCallback(
    (t: Task): string =>
      project.workflows.find(w => w.id === t.workflow_id)?.name ??
      (t.workflow_id ? 'Removed workflow' : 'Dynamic (no workflow)'),
    [project.workflows],
  );

  const types = useMemo(() => {
    const byId = new Map<string, string>();
    for (const t of tasks) byId.set(String(t.workflow_id ?? ''), workflowName(t));
    return [...byId].sort((a, b) => a[1].localeCompare(b[1]));
  }, [tasks, workflowName]);

  const shown = useMemo(() => {
    const needle = search.trim().toLowerCase();
    const days = DONE_RANGES.find(r => r.id === range)?.days ?? null;
    const cutoff = days == null ? null : Date.now() - days * 86_400_000;
    const list = tasks.filter(t => {
      if (needle && !`${t.title} ${t.description}`.toLowerCase().includes(needle)) return false;
      if (type !== 'all' && String(t.workflow_id ?? '') !== type) return false;
      if (range === 'today' && !isToday(finishedAt(t))) return false;
      if (cutoff != null && new Date(finishedAt(t)).getTime() < cutoff) return false;
      return true;
    });
    const newestFirst = (a: Task, b: Task) => finishedAt(b).localeCompare(finishedAt(a));
    return list.sort((a, b) => {
      if (sort === 'oldest') return finishedAt(a).localeCompare(finishedAt(b));
      if (sort === 'title') return a.title.localeCompare(b.title);
      if (sort === 'priority')
        return PRIORITIES.indexOf(a.priority) - PRIORITIES.indexOf(b.priority) || newestFirst(a, b);
      return newestFirst(a, b);
    });
  }, [tasks, search, sort, range, type]);

  const filtered = !!search.trim() || sort !== 'recent' || range !== 'all' || type !== 'all';
  const clear = () => {
    setSearch('');
    setSort('recent');
    setRange('all');
    setType('all');
  };

  return (
    <Modal open={open} onClose={onClose} title={`Done (${tasks.length})`} width={960}>
      <div className="flex flex-wrap items-center gap-2 mb-3">
        <div className="relative flex-1 min-w-56">
          <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-faint pointer-events-none" />
          <Input
            value={search}
            onChange={e => setSearch(e.target.value)}
            aria-label="Search completed tasks"
            placeholder="Search title and description"
            className="pl-8!"
          />
        </div>
        <Select
          aria-label="Sort completed tasks"
          value={sort}
          onChange={e => setSort(e.target.value as DoneSort)}
          className="text-[12.5px]"
        >
          {DONE_SORTS.map(s => (
            <option key={s.id} value={s.id}>
              {s.label}
            </option>
          ))}
        </Select>
        <Select
          aria-label="Filter by date finished"
          value={range}
          onChange={e => setRange(e.target.value)}
          className="text-[12.5px]"
        >
          {DONE_RANGES.map(r => (
            <option key={r.id} value={r.id}>
              {r.label}
            </option>
          ))}
        </Select>
        <Select
          aria-label="Filter by type"
          value={type}
          onChange={e => setType(e.target.value)}
          className="text-[12.5px]"
        >
          <option value="all">All types</option>
          {types.map(([id, name]) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </Select>
        <Button onClick={clear} disabled={!filtered}>
          Clear filters
        </Button>
      </div>

      {tasks.length === 0 ? (
        <div className="text-[13px] text-faint">Nothing finished yet.</div>
      ) : (
        <>
          <div className="text-[11.5px] text-faint mb-2">
            Showing {shown.length} of {tasks.length}
          </div>
          {shown.length === 0 ? (
            <div className="text-[13px] text-faint py-6 text-center">No finished task matches these filters.</div>
          ) : (
            <div className="space-y-1.5 max-h-[58vh] overflow-y-auto pr-0.5">
              {shown.map(t => (
                <DoneRow
                  key={t.id}
                  t={t}
                  prefix={project.project.prefix}
                  workflow={workflowName(t)}
                  prUrls={prsByTask[t.id]}
                  subtaskCount={subtaskCounts[t.id]?.total}
                  busy={busyId === t.id}
                  onOpen={() => onOpen(t.id)}
                  onRerun={() => onRerun(t)}
                  onFollowUp={instruction => onFollowUp(t, instruction)}
                  onReopen={() => onReopen(t)}
                  nextWave={
                    // Only an umbrella that came from a plan document, and only once
                    // every ticket it made is done - which, for a row in this dialog,
                    // is always true (the row would not be Done otherwise).
                    subtaskCounts[t.id]?.total && planDocByTask[t.id] != null
                      ? {
                          projectId,
                          docId: planDocByTask[t.id],
                          onOpened: r => onNextWave(planDocByTask[t.id], t.title, r),
                        }
                      : undefined
                  }
                />
              ))}
            </div>
          )}
        </>
      )}
    </Modal>
  );
}

// Done is not the end of the line: the branch survives approval, so the same two
// moves the ticket offered before it was approved - run it again, or send it one
// small fix - are on the row rather than behind a reopen.
function DoneRow({
  t,
  prefix,
  workflow,
  prUrls,
  subtaskCount,
  busy,
  onOpen,
  onRerun,
  onFollowUp,
  onReopen,
  nextWave,
}: {
  t: Task;
  prefix: string | null;
  workflow: string;
  prUrls?: string[];
  subtaskCount?: number;
  busy: boolean;
  onOpen: () => void;
  onRerun: () => void;
  onFollowUp: (instruction: string) => void;
  onReopen: () => void;
  // Set only for a done umbrella made from a plan document - see DoneDialog above.
  nextWave?: { projectId: string; docId: number; onOpened: (result: DocBreakdownResult) => void };
}) {
  const [fixOpen, setFixOpen] = useState(false);
  const [text, setText] = useState('');
  const stop = (e: React.MouseEvent) => e.stopPropagation();

  const send = () => {
    if (!text.trim()) return;
    onFollowUp(text.trim());
    setText('');
    setFixOpen(false);
  };

  return (
    <div
      onClick={onOpen}
      className="px-3 py-2 bg-panel2 border border-bord rounded-lg hover:border-accent/60 transition-colors cursor-pointer"
    >
      <div className="flex items-center gap-2.5">
        <Check size={13} className="text-ok shrink-0" />
        <span className="text-[12px] text-faint shrink-0">{formatTaskId(prefix, t.task_number, t.id)}</span>
        <PriorityBadge p={t.priority} />
        <span className="text-[13px] text-ink truncate flex-1">{t.title}</span>
        <span className="text-[11px] text-muted shrink-0" title="The workflow this task ran">
          {workflow}
        </span>
        {!!subtaskCount && (
          <span
            className="text-[11px] text-faint shrink-0 inline-flex items-center gap-1"
            title="An umbrella task, closed once every subtask was"
          >
            <Layers size={10} /> {subtaskCount} subtask{subtaskCount === 1 ? '' : 's'}
          </span>
        )}
        {nextWave && (
          <span onClick={stop}>
            <NextWaveButton projectId={nextWave.projectId} docId={nextWave.docId} onOpened={nextWave.onOpened} />
          </span>
        )}
        <span className="text-[11px] text-faint shrink-0">{timeAgo(finishedAt(t))}</span>
        {prUrls?.map((pr, i) => (
          <a
            key={pr}
            href={pr}
            target="_blank"
            rel="noreferrer"
            onClick={stop}
            className="inline-flex items-center gap-0.5 text-[11.5px] text-accent hover:underline shrink-0"
          >
            {prUrls.length > 1 ? `PR ${i + 1}` : 'PR'} <ExternalLink size={9} />
          </a>
        ))}
        <span className="flex items-center gap-1.5 shrink-0" onClick={stop}>
          <button
            disabled={busy}
            onClick={onRerun}
            title="Run the workflow on this task again"
            className="inline-flex items-center gap-1 whitespace-nowrap shrink-0 h-6.5 text-[11px] font-semibold px-1.5 rounded-md bg-panel3 text-muted hover:text-ink disabled:opacity-50"
          >
            <RotateCcw size={11} /> Rerun
          </button>
          <button
            disabled={busy}
            onClick={() => setFixOpen(o => !o)}
            aria-expanded={fixOpen}
            title="Send one small change; it applies on the same branch and PR"
            className="inline-flex items-center gap-1 whitespace-nowrap shrink-0 h-6.5 text-[11px] font-semibold px-1.5 rounded-md bg-panel3 text-muted hover:text-ink disabled:opacity-50"
          >
            <Pencil size={11} /> Quick fix
          </button>
          <button
            disabled={busy}
            onClick={onReopen}
            title="Move this task back to In Review"
            className="inline-flex items-center gap-1 whitespace-nowrap shrink-0 h-6.5 text-[11px] font-semibold px-1.5 rounded-md bg-panel3 text-muted hover:text-ink disabled:opacity-50"
          >
            <Undo2 size={11} /> Undo
          </button>
        </span>
      </div>
      {fixOpen && (
        <div className="flex gap-2 mt-2" onClick={stop}>
          <Input
            autoFocus
            value={text}
            onChange={e => setText(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter') send();
            }}
            aria-label={`Quick fix for ${t.title}`}
            placeholder={'e.g. "Rename the CSV column to total_cost"'}
          />
          <Button variant="primary" onClick={send} disabled={busy || !text.trim()}>
            Send
          </Button>
          <Button
            onClick={() => {
              setFixOpen(false);
              setText('');
            }}
          >
            Cancel
          </Button>
        </div>
      )}
    </div>
  );
}
