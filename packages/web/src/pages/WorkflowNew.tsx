import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useOutletContext, useParams, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  ArrowLeft,
  Code2,
  Copy,
  FileText,
  Package,
  Pencil,
  RefreshCw,
  Sparkles,
  Square,
  Store,
} from 'lucide-react';
import {
  api,
  WORKFLOW_HINTS,
  type ProjectDetail,
  type StageDef,
  type Workflow,
  type WorkflowDef,
  type WorkflowDraft,
  type WorkflowHint,
  type RunEvent,
} from '../api';
import { useLiveEvent } from '../live';
import { PipelineChips } from '../components/PipelineChips';
import { Badge, Button, Spinner, toastError, useToast } from '../ui';
import { MentionTextarea } from '../components/DocMention';

// Three ways into a new workflow, the easiest first: describe it and let an
// agent draft it, start from one the project already has, or build from
// nothing. A draft is a row on the server, so a reload mid-draft comes back to
// it (its id rides in the URL), and nothing is saved as a workflow until Save.

const HINT_BLURB: Record<WorkflowHint, string> = {
  'plan approval': 'a human approves a plan before any code changes',
  'read-only': 'nothing is changed, no commit, no PR',
  'verify in browser': 'the product is driven in a browser and the flow recorded',
  'no pull request': 'commits stay on the branch',
};

const EXAMPLES = [
  'A docs workflow that drafts the change, waits for my review, then syncs with main.',
  'Fix a flaky test: reproduce it ten times, fix the cause, prove it stays green, open a PR.',
  'A release-notes workflow that reads merged PRs since the last tag and writes the changelog, read-only.',
];

// What the agent is doing right now, in a few words a person reads.
function draftLine(e: RunEvent | null | undefined): string {
  const detail = String(e?.detail ?? '').trim();
  const tail = (s: string) => (s.length > 52 ? '...' + s.slice(-49) : s);
  switch (e?.type) {
    case 'init':
      return 'Reading the project';
    case 'tool':
      if (e.name === 'Read') return `Reading ${tail(detail)}`;
      if (e.name === 'Glob') return `Looking for ${tail(detail)}`;
      if (e.name === 'Grep') return `Searching for ${tail(detail)}`;
      return `${e.name} ${tail(detail)}`.trim();
    case 'text':
      return String(e.text ?? '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 140);
    case 'tool_error':
      return 'That lookup failed; trying another way';
    case 'result':
      return 'Writing the workflow';
    default:
      return '';
  }
}

const firstLine = (s: string) =>
  s
    .split('\n')
    .map(l => l.trim())
    .find(Boolean) ?? '';

export default function WorkflowNew() {
  const { projectId } = useParams();
  const project = useOutletContext<ProjectDetail>();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const toast = useToast();
  const [params, setParams] = useSearchParams();
  const isAdmin = project.project.role === 'admin';

  const [description, setDescription] = useState('');
  const [hints, setHints] = useState<WorkflowHint[]>([]);
  const [notes, setNotes] = useState('');
  const [revising, setRevising] = useState(false);
  const [busy, setBusy] = useState(false);
  const [liveLine, setLiveLine] = useState('');
  const draftId = Number(params.get('draft')) || null;

  const { data: existing } = useQuery<{ workflows: Workflow[] }>({
    queryKey: ['workflows', projectId],
    queryFn: () => api.get(`/api/projects/${projectId}/workflows`),
  });

  // The draft is the server's; this page only watches it, so a reload lands
  // back on the same draft and a second tab sees the same thing.
  const { data: draft } = useQuery<WorkflowDraft>({
    queryKey: ['workflow-draft', draftId],
    queryFn: () => api.get(`/api/workflow-drafts/${draftId}`),
    enabled: draftId != null,
    refetchInterval: q => (q.state.data?.status === 'running' ? 2000 : false),
  });
  useLiveEvent(
    'draft_event',
    m => setLiveLine(draftLine(m.event)),
    m => m.kind === 'workflow' && m.draft_id === draftId,
  );
  useEffect(() => {
    if (draft?.status !== 'running') setLiveLine('');
  }, [draft?.status]);

  const running = draft?.status === 'running';
  const ready = draft?.status === 'ready' && draft.definition;
  const generate = async (body: Record<string, unknown>) => {
    setBusy(true);
    try {
      const d = await api.post<WorkflowDraft>(`/api/projects/${projectId}/workflows/generate`, body);
      setRevising(false);
      setNotes('');
      setParams({ draft: String(d.id) }, { replace: true });
    } catch (err) {
      toastError(err);
    } finally {
      setBusy(false);
    }
  };
  const discard = async () => {
    if (draftId) await api.del(`/api/workflow-drafts/${draftId}`).catch(() => {});
    setParams({}, { replace: true });
  };
  const save = async () => {
    if (!ready) return;
    setBusy(true);
    try {
      const w = await api.post<Workflow>(`/api/projects/${projectId}/workflows`, { definition: draft.definition });
      await api.del(`/api/workflow-drafts/${draftId}`).catch(() => {});
      void qc.invalidateQueries();
      toast(`"${w.name}" saved`);
      navigate(`/projects/${projectId}/workflows`);
    } catch (err) {
      toastError(err);
    } finally {
      setBusy(false);
    }
  };
  const openInEditor = async (definition: WorkflowDef) => {
    if (draftId) await api.del(`/api/workflow-drafts/${draftId}`).catch(() => {});
    navigate(`/projects/${projectId}/workflows/new/edit`, { state: { definition } });
  };
  const copyOf = (w: Workflow): WorkflowDef | null =>
    w.definition ? { ...w.definition, name: `${w.definition.name} copy`.slice(0, 60) } : null;

  const describeInput = draft?.input?.description ?? description;
  const hintsIn = draft?.input?.hints ?? hints;
  const stageSummary = useMemo(() => (ready ? draft.definition!.stages : []), [ready, draft]);

  return (
    <div className="flex-1 overflow-y-auto">
      <div className="max-w-[860px] mx-auto px-6 py-6">
        <div className="flex items-center gap-3 mb-1">
          <Button variant="ghost" size="sm" onClick={() => navigate(`/projects/${projectId}/workflows`)}>
            <ArrowLeft size={14} />
          </Button>
          <h2 className="text-[17px] font-semibold text-ink-strong">New workflow</h2>
        </div>
        <p className="text-[13px] text-muted ml-11 mb-5">
          A workflow is the recipe agents follow for a kind of task: which stages run, on which model, and what has to
          pass. Start with whichever of these is easiest.
        </p>

        {/* Describe it */}
        <section className="bg-panel border border-accent/40 rounded-xl p-5 mb-3">
          <div className="flex items-center gap-2 mb-1">
            <Sparkles size={15} className="text-accent" />
            <h3 className="text-[14px] font-semibold text-ink-strong">Describe it</h3>
            <span className="text-[12px] text-faint">and Friday drafts the workflow for you to review</span>
          </div>

          {!draftId && (
            <>
              <MentionTextarea
                rows={3}
                value={description}
                onValueChange={setDescription}
                disabled={!isAdmin || busy}
                placeholder="What should happen when a task runs on this workflow? For example: plan first and wait for my approval, implement, run the tests, verify it in the browser, then open a PR."
                wrapperClassName="relative mt-2"
                aria-label="Describe the workflow"
              />
              <div className="flex flex-wrap items-center gap-1.5 mt-2.5">
                <span className="text-[12px] text-faint mr-1">Must have:</span>
                {WORKFLOW_HINTS.map(h => {
                  const on = hints.includes(h);
                  return (
                    <button
                      key={h}
                      type="button"
                      disabled={!isAdmin}
                      onClick={() => setHints(on ? hints.filter(x => x !== h) : [...hints, h])}
                      title={HINT_BLURB[h]}
                      aria-pressed={on}
                      className={`px-2 h-6.5 rounded-md text-[11.5px] font-medium border transition-colors ${on ? 'border-accent text-accent bg-accent-soft' : 'border-bord text-faint hover:text-muted'}`}
                    >
                      {h}
                    </button>
                  );
                })}
              </div>
              <div className="flex items-center gap-3 mt-3">
                {isAdmin && (
                  <Button
                    variant="primary"
                    disabled={busy || !description.trim()}
                    onClick={() => void generate({ description, hints })}
                  >
                    <Sparkles size={13} /> Draft the workflow
                  </Button>
                )}
                <span className="text-[12px] text-faint">Try: </span>
                {EXAMPLES.map(ex => (
                  <button
                    key={ex}
                    type="button"
                    onClick={() => setDescription(ex)}
                    className="text-[12px] text-muted hover:text-accent text-left underline decoration-dotted underline-offset-2 truncate max-w-[220px]"
                    title={ex}
                  >
                    {ex.split(' ').slice(0, 5).join(' ')}...
                  </button>
                ))}
              </div>
            </>
          )}

          {draftId && running && (
            <div className="mt-3 rounded-lg border border-accent/40 bg-accent-soft/40 px-3 py-2.5 flex items-center gap-2.5">
              <Spinner />
              <div className="min-w-0 flex-1">
                <div className="text-[13px] text-ink truncate">
                  {liveLine || draftLine(draft?.last_event) || 'Waking the designer up'}
                </div>
                <div className="text-[11.5px] text-faint truncate">Drafting from: {firstLine(describeInput)}</div>
              </div>
              <Button size="sm" onClick={() => void discard()}>
                <Square size={11} /> Stop
              </Button>
            </div>
          )}

          {draftId && draft?.status === 'error' && (
            <div className="mt-3 rounded-lg border border-danger/40 bg-danger-soft px-3 py-2.5">
              <div className="flex items-center gap-2 text-[13px] text-danger">
                <AlertTriangle size={13} /> The draft did not come together: {draft.error}
              </div>
              <div className="flex gap-2 mt-2">
                <Button size="sm" onClick={() => void generate({ description: describeInput, hints: hintsIn })}>
                  <RefreshCw size={11} /> Try again
                </Button>
                <Button size="sm" variant="ghost" onClick={() => void discard()}>
                  Start over
                </Button>
              </div>
            </div>
          )}

          {draftId && ready && (
            <div className="mt-3">
              <div className="rounded-xl border border-bord bg-panel2 p-4">
                <div className="flex items-start gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="text-[15px] font-semibold text-ink-strong">{draft.definition!.name}</div>
                    {draft.definition!.description && (
                      <p className="text-[12.5px] text-muted mt-0.5">{draft.definition!.description}</p>
                    )}
                  </div>
                  <Badge color="var(--green)" soft>
                    draft ready
                  </Badge>
                </div>
                <div className="mt-3">
                  <PipelineChips stages={stageSummary} size="md" />
                </div>
                <ol className="mt-3 space-y-1.5">
                  {stageSummary.map((s: StageDef, i: number) => (
                    <li key={s.id} className="grid grid-cols-[20px_140px_1fr] gap-2 items-baseline text-[12.5px]">
                      <span className="text-faint tabular-nums">{i + 1}</span>
                      <span className="text-ink font-medium truncate">{s.title}</span>
                      <span className="text-muted truncate" title={s.prompt}>
                        {firstLine(s.prompt)}
                      </span>
                    </li>
                  ))}
                </ol>
                <div className="flex items-center gap-2 mt-4 flex-wrap">
                  {isAdmin && (
                    <Button variant="primary" disabled={busy} onClick={() => void save()}>
                      Save workflow
                    </Button>
                  )}
                  <Button disabled={busy} onClick={() => void openInEditor(draft.definition!)}>
                    <Pencil size={12} /> Open in editor
                  </Button>
                  <Button
                    disabled={busy}
                    variant={revising ? 'primary' : undefined}
                    onClick={() => setRevising(r => !r)}
                  >
                    <RefreshCw size={12} /> Regenerate with notes
                  </Button>
                  <span className="flex-1" />
                  <Button variant="ghost" size="sm" disabled={busy} onClick={() => void discard()}>
                    Discard
                  </Button>
                </div>
                {revising && (
                  <div className="flex gap-2 items-end mt-3">
                    <MentionTextarea
                      rows={2}
                      value={notes}
                      onValueChange={setNotes}
                      autoFocus
                      aria-label="What should change"
                      placeholder="What should change? For example: drop the human gate, judge the implement stage on opus, add a verify-in-browser stage."
                      wrapperClassName="relative flex-1"
                      className="resize-none"
                    />
                    <Button
                      variant="primary"
                      disabled={busy || !notes.trim()}
                      onClick={() =>
                        void generate({ description: describeInput, hints: hintsIn, previous_yaml: draft.yaml, notes })
                      }
                    >
                      Regenerate
                    </Button>
                  </div>
                )}
              </div>
            </div>
          )}
        </section>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {/* Start from a template */}
          <section className="bg-panel border border-bord rounded-xl p-5">
            <div className="flex items-center gap-2 mb-1">
              <Package size={15} className="text-accent" />
              <h3 className="text-[14px] font-semibold text-ink-strong">Start from a template</h3>
            </div>
            <p className="text-[12px] text-faint mb-3">
              Open a copy of a workflow this project already has and change what you need.
            </p>
            <div className="space-y-1.5">
              {(existing?.workflows ?? [])
                .filter(w => w.definition)
                .map(w => (
                  <button
                    key={w.id}
                    type="button"
                    disabled={!isAdmin}
                    onClick={() => {
                      const c = copyOf(w);
                      if (c) navigate(`/projects/${projectId}/workflows/new/edit`, { state: { definition: c } });
                    }}
                    className="w-full text-left rounded-lg border border-bord bg-panel2 hover:border-accent/60 px-3 py-2 transition-colors disabled:opacity-60"
                  >
                    <div className="flex items-center gap-2">
                      <span className="text-[13px] font-medium text-ink truncate">{w.name}</span>
                      <span className="text-[11px] text-faint">{w.source}</span>
                      <Copy size={11} className="ml-auto text-faint shrink-0" />
                    </div>
                    <div className="mt-1.5">
                      <PipelineChips stages={w.definition!.stages} />
                    </div>
                  </button>
                ))}
              {existing && existing.workflows.length === 0 && (
                <div className="text-[12.5px] text-faint">This project has no workflows yet.</div>
              )}
            </div>
            <Button size="sm" variant="ghost" className="mt-3" onClick={() => navigate('/marketplace')}>
              <Store size={12} /> Browse the marketplace
            </Button>
          </section>

          {/* Blank or import */}
          <section className="bg-panel border border-bord rounded-xl p-5">
            <div className="flex items-center gap-2 mb-1">
              <Code2 size={15} className="text-accent" />
              <h3 className="text-[14px] font-semibold text-ink-strong">Build it yourself</h3>
            </div>
            <p className="text-[12px] text-faint mb-3">
              Start from a single empty stage in the editor, or paste a workflow's YAML.
            </p>
            <div className="flex flex-col gap-2">
              <Button disabled={!isAdmin} onClick={() => navigate(`/projects/${projectId}/workflows/new/edit`)}>
                <FileText size={12} /> Blank workflow
              </Button>
              <Button
                disabled={!isAdmin}
                onClick={() => navigate(`/projects/${projectId}/workflows/new/edit`, { state: { view: 'yaml' } })}
              >
                <Code2 size={12} /> Import YAML
              </Button>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
