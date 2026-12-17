import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useOutletContext, useParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  Eye,
  Flag,
  GripVertical,
  Play,
  Plus,
  Repeat,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import {
  api,
  CHECK_EXHAUSTED,
  EFFORT_LEVELS,
  FALLBACK_MODELS,
  type CheckDef,
  type CheckExhausted,
  type Escalation,
  type Gate,
  type JudgeDef,
  type ModelEntry,
  type ProjectDetail,
  type PromptPreview,
  type StageDef,
  type StageTemplate,
  type StageWrite,
  type Workflow,
  type WorkflowDef,
} from '../api';
import { Button, Field, Input, Modal, Select, Spinner, Textarea, toastError, useToast } from '../ui';
import { MentionTextarea } from '../components/DocMention';
import { finishSummary, gateLabel, modelLabel } from '../components/stageLabels';
import { StageScopeField } from './StageScopeField';
import { WorkflowTargetField } from './WorkflowTargetField';
import { RungModelSelect } from './RungModelSelect';
import { ReflectionFocusField, StageMemoryField } from './WorkflowMemoryFields';
import { WorkflowMap } from './workflowMap/WorkflowMap';
import { StageViewSwitch, type StageView } from './workflowMap/StageViewSwitch';

// The workflow editor: a rail of stages on the left, read top to bottom the way
// the run will go, and the selected stage on the right. A stage shows what
// matters first - what it does, on which model, whether a human gates it, what
// has to pass - and keeps the tuning (id, tools, budgets) under Advanced. The
// server validates as you type, so Save is only ever offered for a workflow
// the runner would accept, and the YAML sits in a drawer beside the form
// rather than replacing it.

interface CheckOptions {
  exhausted: string[];
  maxRounds: number;
  defaultRounds: number;
  judgeDefaults: Omit<JudgeDef, 'model'>;
}
interface Options {
  models: ModelEntry[];
  tools: string[];
  permissionModes: string[];
  check?: CheckOptions;
}

const FALLBACK_CHECK: CheckOptions = {
  exhausted: [...CHECK_EXHAUSTED],
  maxRounds: 5,
  defaultRounds: 2,
  judgeDefaults: { prompt: '', allowedTools: ['Read', 'Glob', 'Grep', 'Bash'], maxTurns: 40, timeoutMin: 20 },
};

const EXHAUSTED_LABEL: Record<CheckExhausted, string> = {
  fail: 'fail the stage (Retry stage / Abort run)',
  human: 'ask me, with the findings',
  continue: 'continue anyway, with a note',
};

// What a stage may do, as one choice instead of a permission mode plus a tool
// list. Custom is whatever does not match a preset, and opens the tools.
const READONLY_TOOLS = ['Read', 'Glob', 'Grep', 'Bash'];
const EDIT_TOOLS = ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash'];
type Capability = 'readonly' | 'edit' | 'plan' | 'custom';
const CAPABILITIES: { id: Capability; label: string; hint: string }[] = [
  { id: 'readonly', label: 'Read-only', hint: 'Reads and runs commands; cannot change a file.' },
  { id: 'edit', label: 'Edit code', hint: 'Edits and writes files without asking each time.' },
  { id: 'plan', label: 'Plan only', hint: 'Works the problem out and hands back a plan, not code.' },
  { id: 'custom', label: 'Custom', hint: 'Your own permission mode and tool list, under Advanced.' },
];
const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every(t => b.includes(t));
function capabilityOf(s: StageDef): Capability {
  if (s.permissionMode === 'default' && sameSet(s.allowedTools, READONLY_TOOLS)) return 'readonly';
  if (s.permissionMode === 'acceptEdits' && sameSet(s.allowedTools, EDIT_TOOLS)) return 'edit';
  if (s.permissionMode === 'plan' && sameSet(s.allowedTools, READONLY_TOOLS)) return 'plan';
  return 'custom';
}
function applyCapability(c: Capability): Partial<StageDef> {
  if (c === 'readonly') return { permissionMode: 'default', allowedTools: READONLY_TOOLS };
  if (c === 'edit') return { permissionMode: 'acceptEdits', allowedTools: EDIT_TOOLS };
  if (c === 'plan') return { permissionMode: 'plan', allowedTools: READONLY_TOOLS };
  return {};
}

// An escalation with nothing in it is no escalation, so the YAML stays clean.
const escalation = (e: Escalation): Escalation | undefined => {
  const out: Escalation = {};
  if (e.model) out.model = e.model;
  if (e.effort) out.effort = e.effort;
  return Object.keys(out).length ? out : undefined;
};

const slugId = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 31) || 'stage';

const blankStage = (n: number): StageDef => ({
  id: `stage-${n}`,
  title: `Stage ${n}`,
  model: 'sonnet',
  permissionMode: 'acceptEdits',
  allowedTools: EDIT_TOOLS,
  gate: 'auto',
  retry: 0,
  maxTurns: 60,
  timeoutMin: 25,
  prompt: '',
});

const blankWorkflow = (): WorkflowDef => ({
  name: '',
  description: '',
  stages: [blankStage(1)],
  finalize: { commit: true, pr: 'auto' },
  reflection: { model: 'haiku' },
});

// The longest a run of this workflow can take if every budget is spent.
function worstCaseMinutes(def: WorkflowDef): number {
  return def.stages.reduce((sum, s) => {
    const attempts = s.retry + 1;
    const rounds = s.check ? s.check.rounds : 0;
    const judge = s.check?.judge?.timeoutMin ?? 0;
    return sum + s.timeoutMin * attempts + rounds * (s.timeoutMin + judge);
  }, 0);
}
const duration = (min: number) =>
  min >= 60 ? `${Math.floor(min / 60)}h${min % 60 ? ` ${min % 60}m` : ''}` : `${min}m`;

// The stages the builtins are made of, one per title, in the order a
// workflow usually runs them; anything else after, by name.
const TEMPLATE_ORDER = [
  'Plan',
  'Reproduce',
  'Implement',
  'Fix',
  'Test',
  'Verify',
  'Verify in browser',
  'Self-review',
  'Sync with main',
];
function templateMenu(all: StageTemplate[]): StageTemplate[] {
  const seen = new Set<string>();
  const out = all.filter(t => {
    const k = t.stage.title.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  return out.sort((a, b) => {
    const ia = TEMPLATE_ORDER.indexOf(a.stage.title),
      ib = TEMPLATE_ORDER.indexOf(b.stage.title);
    if (ia >= 0 || ib >= 0) return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    return a.stage.title.localeCompare(b.stage.title);
  });
}

// Which stage a validation message is about, so the rail can mark it.
function stageOfError(error: string, stages: StageDef[]): number | null {
  const byId = /stage "([^"]+)"/.exec(error);
  if (byId) {
    const i = stages.findIndex(s => s.id === byId[1]);
    if (i >= 0) return i;
  }
  const byIndex = /^stage (\d+)/.exec(error);
  if (byIndex) return Number(byIndex[1]) - 1;
  return null;
}

type Selection = number | 'finish';

export default function WorkflowEditor() {
  const { projectId, workflowId } = useParams();
  const project = useOutletContext<ProjectDetail>();
  const navigate = useNavigate();
  const location = useLocation();
  const qc = useQueryClient();
  const toast = useToast();
  // /workflows/new/edit has no id: a new workflow, blank or handed over by the
  // new-workflow page (a drafted or copied definition in the route state).
  const isNew = !workflowId || workflowId === 'new';
  const handed = (location.state ?? {}) as { definition?: WorkflowDef; view?: 'visual' | 'yaml' };
  const isAdmin = project.project.role === 'admin';

  const [def, setDef] = useState<WorkflowDef | null>(isNew ? (handed.definition ?? blankWorkflow()) : null);
  const [saved, setSaved] = useState('');
  // A builtin's target is shown, not chosen (WorkflowTargetField).
  const [builtin, setBuiltin] = useState(false);
  const [options, setOptions] = useState<Options>({ models: FALLBACK_MODELS, tools: [], permissionModes: [] });
  const [selected, setSelected] = useState<Selection>(0);
  const [advanced, setAdvanced] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);
  const [validating, setValidating] = useState(false);
  const [yamlOpen, setYamlOpen] = useState(handed.view === 'yaml');
  const [yamlText, setYamlText] = useState('');
  const [yamlErr, setYamlErr] = useState('');
  const yamlEditing = useRef(false);
  const [addMenu, setAddMenu] = useState<number | null>(null); // where the next stage goes, while the menu is open
  const [addMenuUp, setAddMenuUp] = useState(false);
  const toggleAddMenu = (at: number, e: React.MouseEvent) => {
    setAddMenuUp(e.currentTarget.getBoundingClientRect().top > window.innerHeight / 2);
    setAddMenu(m => (m === at ? null : at));
  };
  const [armed, setArmed] = useState<number | null>(null);
  // "Write with AI": a note about the selected stage, and the designer's answer
  // written straight into its instructions.
  const [writeOpen, setWriteOpen] = useState(false);
  const [writeNote, setWriteNote] = useState('');
  const [writing, setWriting] = useState(false);
  // "Preview prompt": what the selected stage's agent would receive.
  const [previewOpen, setPreviewOpen] = useState(false);
  const [preview, setPreview] = useState<PromptPreview | null>(null);
  const [previewTask, setPreviewTask] = useState<number | null>(null);
  const [dragIdx, setDragIdx] = useState<number | null>(null);
  const [dropIdx, setDropIdx] = useState<number | null>(null);
  // The stages as the rail's list, or as a map above the selected stage (task #142).
  const [stageView, setStageView] = useState<StageView>('list');

  const { data: templateData } = useQuery<{ templates: StageTemplate[] }>({
    queryKey: ['stage-templates'],
    queryFn: () => api.get('/api/workflows/stage-templates'),
    staleTime: 5 * 60 * 1000,
  });
  const templates = useMemo(() => templateMenu(templateData?.templates ?? []), [templateData]);

  useEffect(() => {
    api
      .get<{ options: Options }>(`/api/projects/${projectId}/workflows`)
      .then(r => setOptions(r.options))
      .catch(() => {});
    if (!isNew) {
      api
        .get<Pick<Workflow, 'source'> & { definition: WorkflowDef; yaml: string }>(
          `/api/projects/${projectId}/workflows/${workflowId}`,
        )
        .then(r => {
          setDef(r.definition);
          setBuiltin(r.source === 'builtin');
          setSaved(JSON.stringify(r.definition));
          setYamlText(r.yaml);
        })
        .catch(err => {
          toastError(err);
          navigate(`/projects/${projectId}/workflows`);
        });
    }
  }, [projectId, workflowId, isNew, navigate, toast]);

  const dirty = def != null && JSON.stringify(def) !== saved;

  // Validate as you type, a beat behind the last keystroke. The same call
  // keeps the YAML drawer current while the form is what is being edited.
  useEffect(() => {
    if (!def) return;
    setValidating(true);
    const t = setTimeout(() => {
      void (async () => {
        try {
          const r = await api.post<{ ok: boolean; yaml?: string; error?: string }>('/api/workflows/validate', {
            definition: def,
          });
          setErrors(r.ok ? [] : [r.error ?? 'workflow is not valid yet']);
          if (r.ok && r.yaml && !yamlEditing.current) {
            setYamlText(r.yaml);
            setYamlErr('');
          }
        } catch (err) {
          setErrors([err instanceof Error ? err.message : 'Something went wrong']);
        } finally {
          setValidating(false);
        }
      })();
    }, 350);
    return () => clearTimeout(t);
  }, [def]);

  // Leaving with unsaved edits asks first: the tab close through the browser,
  // the back button through us.
  useEffect(() => {
    if (!dirty) return;
    const onUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    window.addEventListener('beforeunload', onUnload);
    return () => window.removeEventListener('beforeunload', onUnload);
  }, [dirty]);
  const leave = () => {
    if (dirty && !confirm('Leave without saving? Your changes to this workflow will be lost.')) return;
    navigate(`/projects/${projectId}/workflows`);
  };

  const applyYaml = useCallback(async (text: string) => {
    const r = await api.post<{ ok: boolean; definition?: WorkflowDef; error?: string }>('/api/workflows/validate', {
      yaml: text,
    });
    if (r.ok && r.definition) {
      setDef(r.definition);
      setYamlErr('');
    } else setYamlErr(r.error ?? 'invalid YAML');
  }, []);
  // The drawer is the other way in: typing there rewrites the form once the
  // text parses, a beat behind the last keystroke.
  useEffect(() => {
    if (!yamlOpen || !yamlEditing.current) return;
    const t = setTimeout(() => {
      if (yamlText.trim()) void applyYaml(yamlText);
    }, 500);
    return () => clearTimeout(t);
  }, [yamlText, yamlOpen, applyYaml]);

  if (!def)
    return (
      <div className="flex-1 flex items-center justify-center">
        <Spinner />
      </div>
    );

  const checkOpts = options.check ?? FALLBACK_CHECK;
  const stages = def.stages;
  const errorStage = errors.length ? stageOfError(errors[0], stages) : null;
  const patch = (p: Partial<WorkflowDef>) => setDef(d => ({ ...d!, ...p }));
  const patchStage = (i: number, p: Partial<StageDef>) =>
    setDef(d => ({ ...d!, stages: d!.stages.map((s, j) => (j === i ? { ...s, ...p } : s)) }));
  const uniqueId = (base: string, except = -1) => {
    const ids = new Set(stages.filter((_, j) => j !== except).map(s => s.id));
    let id = base,
      n = 1;
    while (ids.has(id)) id = `${base.slice(0, 28)}-${++n}`;
    return id;
  };
  // A stage whose id still follows its title keeps following it.
  const retitle = (i: number, title: string) => {
    const s = stages[i];
    const follows = s.id === slugId(s.title) || /^stage-\d+$/.test(s.id);
    patchStage(i, { title, ...(follows ? { id: uniqueId(slugId(title), i) } : {}) });
  };

  const newJudge = (model: string): JudgeDef => ({ model, ...checkOpts.judgeDefaults });
  const addCheck = (i: number) =>
    patchStage(i, {
      check: { judge: newJudge(stages[i].model), rounds: checkOpts.defaultRounds, onExhausted: 'fail' },
    });
  const removeCheck = (i: number) => patchStage(i, { check: undefined });
  const patchCheck = (i: number, p: Partial<CheckDef>) => patchStage(i, { check: { ...stages[i].check!, ...p } });
  const setJudge = (i: number, on: boolean) => patchCheck(i, { judge: on ? newJudge(stages[i].model) : undefined });
  const patchJudge = (i: number, p: Partial<JudgeDef>) =>
    patchCheck(i, { judge: { ...stages[i].check!.judge!, ...p } });

  const selectStage = (i: number) => {
    setSelected(i);
    setAdvanced(false);
  };
  const insertStage = (at: number, stage: StageDef) => {
    const s = { ...stage, id: uniqueId(stage.id) };
    setDef(d => ({ ...d!, stages: [...d!.stages.slice(0, at), s, ...d!.stages.slice(at)] }));
    setAddMenu(null);
    selectStage(at);
  };
  const addFromTemplate = (at: number, t: StageTemplate | null) =>
    insertStage(at, t ? (JSON.parse(JSON.stringify(t.stage)) as StageDef) : blankStage(stages.length + 1));
  const moveStage = (i: number, dir: -1 | 1) => {
    const j = i + dir;
    if (j < 0 || j >= stages.length) return;
    setDef(d => {
      const next = [...d!.stages];
      [next[i], next[j]] = [next[j], next[i]];
      return { ...d!, stages: next };
    });
    if (selected === i) setSelected(j);
    else if (selected === j) setSelected(i);
  };
  const removeStage = (i: number) => {
    if (stages.length === 1) return;
    setDef(d => ({ ...d!, stages: d!.stages.filter((_, j) => j !== i) }));
    if (selected === i) setSelected(Math.max(0, i - 1));
    else if (typeof selected === 'number' && selected > i) setSelected(selected - 1);
  };
  const duplicateStage = (i: number) => {
    const copy = JSON.parse(JSON.stringify(stages[i])) as StageDef;
    copy.id = uniqueId(`${copy.id}-copy`.slice(0, 31));
    copy.title = `${copy.title} copy`;
    setDef(d => ({ ...d!, stages: [...d!.stages.slice(0, i + 1), copy, ...d!.stages.slice(i + 1)] }));
    selectStage(i + 1);
  };

  // Drag-and-drop reordering on the rail. The insertion line is drawn inside
  // the row so the list never shifts under the pointer.
  const dropAt = () => {
    if (dragIdx === null || dropIdx === null) return;
    const to = dropIdx > dragIdx ? dropIdx - 1 : dropIdx;
    if (to !== dragIdx) {
      setDef(d => {
        const next = [...d!.stages];
        next.splice(to, 0, next.splice(dragIdx, 1)[0]);
        return { ...d!, stages: next };
      });
      if (selected === dragIdx) setSelected(to);
    }
    setDragIdx(null);
    setDropIdx(null);
    setArmed(null);
  };
  const showLine = (at: number) => dragIdx !== null && dropIdx === at && at !== dragIdx && at !== dragIdx + 1;

  const save = async () => {
    setBusy(true);
    try {
      const body = { definition: def };
      const w = isNew
        ? await api.post<{ id: number }>(`/api/projects/${projectId}/workflows`, body)
        : await api.put<{ id: number }>(`/api/projects/${projectId}/workflows/${workflowId}`, body);
      setSaved(JSON.stringify(def));
      void qc.invalidateQueries();
      toast('Workflow saved');
      if (isNew) navigate(`/projects/${projectId}/workflows/${w.id}`, { replace: true });
    } catch (err) {
      toastError(err);
    } finally {
      setBusy(false);
    }
  };

  const writeInstructions = async () => {
    if (!cur || !writeNote.trim()) return;
    setWriting(true);
    try {
      const r = await api.post<StageWrite>(`/api/projects/${projectId}/workflows/write-stage`, {
        note: writeNote.trim(),
        stage: cur,
        workflow: def,
      });
      if (!r.prompt) throw new Error('The AI did not return any instructions to write.');
      patchStage(curIdx, { prompt: r.prompt });
      setWriteOpen(false);
      setWriteNote('');
      toast('Instructions written; read them over before you save');
    } catch (err) {
      toastError(err);
    } finally {
      setWriting(false);
    }
  };
  const openPreview = async (taskId: number | null) => {
    if (!cur) return;
    setPreviewOpen(true);
    setPreview(null);
    try {
      const r = await api.post<PromptPreview>(`/api/projects/${projectId}/workflows/preview-prompt`, {
        stage: cur,
        workflow: def,
        task_id: taskId,
      });
      setPreview(r);
      setPreviewTask(r.task?.id ?? null);
    } catch (err) {
      toastError(err);
      setPreviewOpen(false);
    }
  };

  const modelOptions = (current: string) => (
    <>
      {!options.models.some(m => m.value === current) && <option value={current}>{current}</option>}
      {options.models.map(m => (
        <option key={m.value} value={m.value}>
          {m.label}
        </option>
      ))}
    </>
  );
  const toolPicker = (
    selectedTools: string[],
    onChange: (tools: string[]) => void,
    offer: (t: string) => boolean = () => true,
  ) => (
    <div className="flex flex-wrap gap-1.5">
      {(options.tools.length ? options.tools : selectedTools).filter(offer).map(t => {
        const on = selectedTools.includes(t);
        return (
          <button
            key={t}
            type="button"
            onClick={() => onChange(on ? selectedTools.filter(x => x !== t) : [...selectedTools, t])}
            className={`px-2 h-6.5 rounded-md text-[11.5px] font-medium border transition-colors ${on ? 'border-accent text-accent bg-accent-soft' : 'border-bord text-faint hover:text-muted'}`}
          >
            {t}
          </button>
        );
      })}
    </div>
  );

  const gates = stages.filter(s => s.gate === 'human').length;
  const checks = stages.filter(s => s.check).length;
  const worst = worstCaseMinutes(def);
  const curIdx = typeof selected === 'number' ? Math.min(selected, stages.length - 1) : -1;
  const cur = curIdx >= 0 ? stages[curIdx] : null;
  const reflection = def.reflection;
  const saveDisabled = busy || !isAdmin || errors.length > 0 || validating || !def.name.trim();
  const saveReason = !def.name.trim()
    ? 'Give the workflow a name first.'
    : (errors[0] ?? (validating ? 'Checking...' : ''));

  // The menu opens upward from the bottom half of the viewport so it is never
  // cut off; a menu the reader has to scroll to is a menu they miss.
  const addMenuFor = (at: number) =>
    addMenu === at && (
      <div
        className={`absolute z-30 left-0 right-0 bg-panel border border-bord rounded-xl shadow-(--shadow) py-1.5 max-h-80 overflow-y-auto ${addMenuUp ? 'bottom-full mb-1' : 'mt-1'}`}
        role="menu"
        aria-label="Add stage"
      >
        {templates.map(t => (
          <button
            key={`${t.workflow}-${t.stage.id}`}
            type="button"
            role="menuitem"
            onClick={() => addFromTemplate(at, t)}
            className="w-full text-left px-3 py-1.5 hover:bg-panel2 transition-colors"
          >
            <div className="text-[12.5px] text-ink font-medium flex items-center gap-2">
              <span>{t.stage.title}</span>
              <span className="text-[11px] text-faint font-normal">
                {modelLabel(t.stage)}
                {gateLabel(t.stage.gate) ? ` · ${gateLabel(t.stage.gate)}` : ''}
                {t.stage.check ? ' · check' : ''}
                {t.stage.app ? ' · product' : ''}
              </span>
            </div>
            <div className="text-[11.5px] text-faint truncate">from {t.workflow}</div>
          </button>
        ))}
        <button
          type="button"
          role="menuitem"
          onClick={() => addFromTemplate(at, null)}
          className="w-full text-left px-3 py-1.5 hover:bg-panel2 transition-colors border-t border-bord mt-1"
        >
          <div className="text-[12.5px] text-ink font-medium">Custom stage</div>
          <div className="text-[11.5px] text-faint">An empty stage you write yourself.</div>
        </button>
      </div>
    );

  return (
    <div className="flex-1 overflow-y-auto">
      <div className={`mx-auto px-6 py-5 ${yamlOpen ? 'max-w-[1440px]' : 'max-w-[1160px]'}`}>
        {/* Header: where you are, the shape of the workflow, and the one action. */}
        <div className="flex items-center gap-3 mb-4">
          <Button variant="ghost" size="sm" onClick={leave} aria-label="Back to workflows">
            <ArrowLeft size={14} />
          </Button>
          <div className="min-w-0 flex-1">
            <h2 className="text-[17px] font-semibold text-ink-strong truncate">
              {isNew ? 'New workflow' : def.name || 'Workflow'}
              {dirty && <span className="text-faint font-normal"> · unsaved</span>}
            </h2>
            <div className="text-[12px] text-faint" aria-label="Summary">
              {stages.length} stage{stages.length === 1 ? '' : 's'} · {gates} human gate{gates === 1 ? '' : 's'} ·{' '}
              {checks} check{checks === 1 ? '' : 's'} ·{' '}
              <span title="If every budget is spent">up to {duration(worst)}</span>
            </div>
          </div>
          <Button
            variant={yamlOpen ? 'primary' : undefined}
            size="sm"
            onClick={() => setYamlOpen(o => !o)}
            aria-pressed={yamlOpen}
          >
            <Code2 size={13} /> YAML
          </Button>
          {isAdmin && (
            <span title={saveDisabled ? saveReason : ''}>
              <Button variant="primary" onClick={() => void save()} disabled={saveDisabled}>
                {busy ? 'Saving...' : 'Save workflow'}
              </Button>
            </span>
          )}
        </div>
        {errors.length > 0 && (
          <div
            className="mb-4 text-[13px] text-danger bg-danger-soft border border-danger/40 rounded-lg px-3 py-2 flex items-center gap-2"
            role="alert"
          >
            <AlertTriangle size={13} className="shrink-0" /> {errors[0]}
          </div>
        )}

        <div
          className={`grid gap-5 ${yamlOpen ? 'grid-cols-[260px_minmax(0,1fr)_minmax(0,380px)]' : 'grid-cols-[260px_minmax(0,1fr)]'}`}
        >
          {/* Rail: the workflow itself, then its stages in run order. */}
          <aside className="space-y-3">
            <div className="bg-panel border border-bord rounded-xl p-3 space-y-2.5">
              <Field label="Name">
                <Input value={def.name} onChange={e => patch({ name: e.target.value })} placeholder="Feature" />
              </Field>
              <Field label="Description">
                <Textarea
                  rows={3}
                  value={def.description}
                  onChange={e => patch({ description: e.target.value })}
                  placeholder="When should this workflow be used?"
                  className="resize-none"
                />
              </Field>
              <WorkflowTargetField value={def.target} builtin={builtin} onChange={target => patch({ target })} />
            </div>

            <div className="flex items-center gap-2 px-1">
              <h3 className="text-[11.5px] font-medium text-muted uppercase tracking-wide">Stages</h3>
              {stageView === 'list' && <span className="text-[11px] text-faint">run top to bottom</span>}
              <span className="flex-1" />
              <StageViewSwitch value={stageView} onChange={setStageView} />
            </div>
            {stageView === 'list' && (
              <ol
                className="space-y-0.5"
                onDragOver={e => dragIdx !== null && e.preventDefault()}
                onDrop={e => {
                  e.preventDefault();
                  dropAt();
                }}
                aria-label="Stages"
              >
                {stages.map((s, i) => {
                  const isSel = curIdx === i;
                  const hasErr = errorStage === i;
                  return (
                    <li key={i} className="relative">
                      {showLine(i) && <div className="absolute -top-[3px] inset-x-2 h-[2px] rounded-full bg-accent" />}
                      <div
                        data-stage-row={i}
                        draggable={armed === i}
                        onDragStart={e => {
                          setDragIdx(i);
                          e.dataTransfer.effectAllowed = 'move';
                          e.dataTransfer.setData('text/plain', String(i));
                        }}
                        onDragEnd={() => {
                          setDragIdx(null);
                          setDropIdx(null);
                          setArmed(null);
                        }}
                        onDragOver={e => {
                          if (dragIdx === null) return;
                          e.preventDefault();
                          e.dataTransfer.dropEffect = 'move';
                          const r = e.currentTarget.getBoundingClientRect();
                          setDropIdx(i + (e.clientY > r.top + r.height / 2 ? 1 : 0));
                        }}
                        onDrop={e => {
                          e.preventDefault();
                          e.stopPropagation();
                          dropAt();
                        }}
                        onClick={() => selectStage(i)}
                        className={`flex items-center gap-1.5 pl-1 pr-2 h-11 rounded-lg border cursor-pointer transition-colors ${
                          dragIdx === i
                            ? 'opacity-40 border-accent'
                            : isSel
                              ? 'border-accent bg-accent-soft'
                              : hasErr
                                ? 'border-danger/60 bg-panel'
                                : 'border-bord bg-panel hover:border-bord2'
                        }`}
                      >
                        <button
                          type="button"
                          aria-label={`Reorder stage ${i + 1}: ${s.title || s.id}`}
                          onClick={e => e.stopPropagation()}
                          onPointerDown={() => setArmed(i)}
                          onPointerUp={() => setArmed(null)}
                          onKeyDown={e => {
                            if (e.key === 'ArrowUp') {
                              e.preventDefault();
                              moveStage(i, -1);
                            }
                            if (e.key === 'ArrowDown') {
                              e.preventDefault();
                              moveStage(i, 1);
                            }
                          }}
                          className="w-5 h-7 inline-flex items-center justify-center rounded-md text-faint hover:text-ink cursor-grab active:cursor-grabbing focus:outline-none focus-visible:ring-1 focus-visible:ring-accent"
                        >
                          <GripVertical size={13} />
                        </button>
                        <span className="w-5 h-5 shrink-0 inline-flex items-center justify-center rounded-md bg-panel2 border border-bord text-[10.5px] font-semibold text-muted tabular-nums">
                          {i + 1}
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className={`text-[12.5px] font-medium truncate ${isSel ? 'text-accent' : 'text-ink'}`}>
                            {s.title || s.id}
                          </div>
                          <div className="text-[10.5px] text-faint flex items-center gap-1.5 truncate">
                            <span>{modelLabel(s)}</span>
                            {s.gate === 'human' && (
                              <span className="text-warn inline-flex items-center gap-0.5">
                                <Flag size={9} /> {gateLabel(s.gate)}
                              </span>
                            )}
                            {s.gate === 'agent' && (
                              <span className="text-accent inline-flex items-center gap-0.5">
                                <Flag size={9} /> {gateLabel(s.gate)}
                              </span>
                            )}
                            {s.check && (
                              <span className="text-ok inline-flex items-center gap-0.5">
                                <Repeat size={9} /> {s.check.rounds}
                              </span>
                            )}
                            {s.app && (
                              <span className="text-accent inline-flex items-center gap-0.5">
                                <Play size={9} /> product
                              </span>
                            )}
                            {hasErr && <AlertTriangle size={9} className="text-danger" aria-label="has a problem" />}
                          </div>
                        </div>
                      </div>
                      {showLine(i + 1) && (
                        <div className="absolute -bottom-[3px] inset-x-2 h-[2px] rounded-full bg-accent" />
                      )}
                      {/* Insert after this stage; the last one is the Add stage button below. */}
                      <div className="relative h-3 group">
                        {i < stages.length - 1 && (
                          <>
                            <button
                              type="button"
                              aria-label={`Add stage after ${s.title || s.id}`}
                              onClick={e => toggleAddMenu(i + 1, e)}
                              className="absolute left-1/2 -translate-x-1/2 -top-0.5 w-5 h-4 rounded-md bg-panel border border-bord text-faint hover:text-accent hover:border-accent inline-flex items-center justify-center opacity-0 group-hover:opacity-100 focus:opacity-100 transition-opacity"
                            >
                              <Plus size={10} />
                            </button>
                            {addMenuFor(i + 1)}
                          </>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ol>
            )}
            <div className="relative">
              <Button
                onClick={e => toggleAddMenu(stages.length, e)}
                className="w-full border-dashed"
                aria-expanded={addMenu === stages.length}
              >
                <Plus size={13} /> Add stage <ChevronDown size={12} />
              </Button>
              {addMenuFor(stages.length)}
            </div>

            {/* The map draws the run's ending as its own last node. */}
            {stageView === 'list' && (
              <button
                type="button"
                onClick={() => setSelected('finish')}
                className={`w-full text-left flex items-center gap-2 px-3 h-10 rounded-lg border transition-colors ${selected === 'finish' ? 'border-accent bg-accent-soft text-accent' : 'border-bord bg-panel text-ink hover:border-bord2'}`}
              >
                <Flag size={13} className="text-muted" />
                <span className="text-[12.5px] font-medium">When the run ends</span>
                <span className="ml-auto text-[10.5px] text-faint">{finishSummary(def.finalize)}</span>
              </button>
            )}
          </aside>

          {/* The selected stage, under the map when the map is showing. */}
          <main className="min-w-0 space-y-4">
            {stageView === 'map' && (
              <WorkflowMap
                def={def}
                selected={selected}
                errorStage={errorStage}
                onSelect={next => (next === 'finish' ? setSelected('finish') : selectStage(next))}
              />
            )}
            {selected === 'finish' ? (
              <section className="bg-panel border border-bord rounded-xl p-5 space-y-4" aria-label="When the run ends">
                <div>
                  <h3 className="text-[15px] font-semibold text-ink-strong">When the run ends</h3>
                  <p className="text-[12.5px] text-muted">What Friday does once the last stage is through.</p>
                </div>
                <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                  <Field label="Commit changes">
                    <Select
                      className="w-full"
                      value={String(def.finalize.commit)}
                      onChange={e => patch({ finalize: { ...def.finalize, commit: e.target.value === 'true' } })}
                    >
                      <option value="true">yes, Friday commits</option>
                      <option value="false">no</option>
                    </Select>
                  </Field>
                  <Field label="Pull request">
                    <Select
                      className="w-full"
                      value={def.finalize.pr}
                      onChange={e => patch({ finalize: { ...def.finalize, pr: e.target.value as 'auto' | 'skip' } })}
                    >
                      <option value="auto">open PR when a remote exists</option>
                      <option value="skip">never open a PR</option>
                    </Select>
                  </Field>
                  <Field label="Reflection" hint="Extracts memory lessons after each run">
                    <Select
                      className="w-full"
                      value={reflection === false ? 'off' : reflection.model}
                      onChange={e =>
                        patch({
                          reflection:
                            e.target.value === 'off'
                              ? false
                              : { ...(reflection === false ? {} : reflection), model: e.target.value },
                        })
                      }
                    >
                      <option value="off">off</option>
                      {options.models.map(m => (
                        <option key={m.value} value={m.value}>
                          {m.label}
                        </option>
                      ))}
                    </Select>
                  </Field>
                </div>
                {reflection !== false && (
                  <ReflectionFocusField
                    reflection={reflection}
                    onChange={focus => patch({ reflection: { ...reflection, focus } })}
                  />
                )}
              </section>
            ) : (
              cur && (
                <section
                  className="bg-panel border border-bord rounded-xl p-5 space-y-4"
                  aria-label={`Stage ${curIdx + 1}`}
                >
                  {/* Title on its own row so the panel holds up beside the YAML drawer. */}
                  <div className="space-y-3">
                    <div className="flex items-end gap-2">
                      <div className="min-w-0 flex-1">
                        <Field label="Title">
                          <Input
                            value={cur.title}
                            onChange={e => retitle(curIdx, e.target.value)}
                            aria-label="Stage title"
                          />
                        </Field>
                      </div>
                      <div className="flex gap-1 pb-0.5">
                        <Button
                          variant="ghost"
                          size="sm"
                          title="Duplicate stage"
                          onClick={() => duplicateStage(curIdx)}
                        >
                          <Copy size={13} />
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          title="Delete stage"
                          className="hover:text-danger"
                          onClick={() => removeStage(curIdx)}
                          disabled={stages.length === 1}
                        >
                          <Trash2 size={13} />
                        </Button>
                      </div>
                    </div>
                    <div className="grid grid-cols-2 gap-3">
                      <Field label="Model">
                        <RungModelSelect
                          className="w-full"
                          rung={cur.rung}
                          model={cur.model}
                          ladder={project.project.model_ladder}
                          models={options.models}
                          onChange={p => patchStage(curIdx, p)}
                        />
                      </Field>
                      <Field label="Gate">
                        <Select
                          className="w-full"
                          value={cur.gate}
                          onChange={e => patchStage(curIdx, { gate: e.target.value as Gate })}
                          aria-label="Gate"
                        >
                          <option value="auto">runs on</option>
                          <option value="agent">Friday confirms</option>
                          <option value="human">a human approves</option>
                        </Select>
                      </Field>
                    </div>
                    <StageScopeField
                      value={cur.scope}
                      onChange={scope => patchStage(curIdx, { scope: scope === 'repo' ? undefined : scope })}
                    />
                  </div>

                  <div>
                    <div className="flex items-center gap-2 mb-1.5">
                      <span className="text-[11.5px] font-medium text-muted uppercase tracking-wide">Instructions</span>
                      <span className="flex-1" />
                      <button
                        type="button"
                        onClick={() => setWriteOpen(o => !o)}
                        aria-expanded={writeOpen}
                        className="text-[12px] text-accent hover:underline inline-flex items-center gap-1"
                      >
                        <Sparkles size={12} /> Write with AI
                      </button>
                      <button
                        type="button"
                        onClick={() => void openPreview(previewTask)}
                        className="text-[12px] text-muted hover:text-ink inline-flex items-center gap-1"
                      >
                        <Eye size={12} /> Preview prompt
                      </button>
                    </div>
                    <MentionTextarea
                      rows={8}
                      value={cur.prompt}
                      onValueChange={v => patchStage(curIdx, { prompt: v })}
                      className="font-mono text-[12px]!"
                      aria-label="Stage instructions"
                      placeholder="Implement the approved plan. Keep the change minimal and in the existing style; update the docs if the repo has them."
                    />
                    <div className="text-[12px] text-faint mt-1">
                      What should the agent do in this stage, and what does done look like? Friday adds task context,
                      memory, and protocols itself.
                    </div>
                    {writeOpen && (
                      <div
                        className="mt-2 rounded-lg border border-accent/40 bg-accent-soft/40 p-3 space-y-2"
                        role="group"
                        aria-label="Write with AI"
                      >
                        <div className="text-[12.5px] text-ink">
                          Say what this stage should do; the designer writes the instructions
                          {cur.prompt.trim() ? ', revising the ones there now' : ''}.
                        </div>
                        <MentionTextarea
                          rows={3}
                          value={writeNote}
                          onValueChange={setWriteNote}
                          aria-label="What should this stage do?"
                          autoFocus
                          placeholder="Run the full test suite, fix what the change broke, and leave a note on anything flaky."
                        />
                        <div className="flex items-center gap-2">
                          <Button
                            variant="primary"
                            size="sm"
                            onClick={() => void writeInstructions()}
                            disabled={writing || !writeNote.trim()}
                          >
                            {writing ? (
                              <>
                                <Spinner className="w-3 h-3" /> Writing...
                              </>
                            ) : (
                              'Write'
                            )}
                          </Button>
                          <Button size="sm" onClick={() => setWriteOpen(false)} disabled={writing}>
                            Cancel
                          </Button>
                          <span className="text-[11.5px] text-faint">
                            A single Sonnet turn; nothing is saved until you save the workflow.
                          </span>
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Not a Field: its label would become the name of every radio. */}
                  <div>
                    <div className="text-[11.5px] font-medium text-muted mb-1.5 uppercase tracking-wide">Can</div>
                    <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="Capability">
                      {CAPABILITIES.map(c => {
                        const on = capabilityOf(cur) === c.id;
                        return (
                          <button
                            key={c.id}
                            type="button"
                            role="radio"
                            aria-checked={on}
                            onClick={() => {
                              if (c.id === 'custom') setAdvanced(true);
                              else patchStage(curIdx, applyCapability(c.id));
                            }}
                            className={`px-2.5 h-7 rounded-md text-[12px] font-medium border transition-colors ${on ? 'border-accent text-accent bg-accent-soft' : 'border-bord text-muted hover:text-ink'}`}
                          >
                            {c.label}
                          </button>
                        );
                      })}
                    </div>
                    <div className="text-[12px] text-faint mt-1">
                      {CAPABILITIES.find(c => c.id === capabilityOf(cur))?.hint}
                    </div>
                  </div>

                  <label className="flex items-start gap-2 text-[12.5px] text-ink cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={!!cur.app}
                      onChange={e => patchStage(curIdx, { app: e.target.checked ? true : undefined })}
                      className="mt-0.5 accent-(--accent)"
                    />
                    <span>
                      <span className="inline-flex items-center gap-1.5">
                        <Play size={12} className="text-muted" /> Needs the product running
                      </span>
                      <span className="block text-[12px] text-faint">
                        Friday works out how to start it, runs it from the worktree on scratch data, and hands the
                        agent, and the check command, the app's address or device.
                      </span>
                    </span>
                  </label>

                  {/* The check: what must pass before this stage counts as done. */}
                  {(() => {
                    const check = cur.check;
                    const checkIncomplete = !!check && !check.command && !check.judge;
                    return (
                      <div
                        className="rounded-lg border border-bord bg-panel2 p-3 border-l-2"
                        style={{ borderLeftColor: check ? 'var(--green)' : 'var(--border-2)' }}
                      >
                        <div className="flex items-center gap-2">
                          <span className="text-[11.5px] font-medium text-muted uppercase tracking-wide inline-flex items-center gap-1.5">
                            <Repeat size={12} /> Check
                          </span>
                          <span className="text-[12px] text-faint flex-1">
                            {check
                              ? 'The stage is done only once this passes. A rejection goes back to the agent as its next brief.'
                              : 'None: the stage is done when its agent says so.'}
                          </span>
                          {check ? (
                            <Button
                              variant="ghost"
                              size="sm"
                              className="hover:text-danger"
                              title="Remove check"
                              onClick={() => removeCheck(curIdx)}
                            >
                              <Trash2 size={12} /> Remove check
                            </Button>
                          ) : (
                            <Button size="sm" onClick={() => addCheck(curIdx)}>
                              <Plus size={12} /> Add a check
                            </Button>
                          )}
                        </div>
                        {check && (
                          <div className="mt-3 space-y-3">
                            <Field
                              label="Command"
                              hint="One shell line run in the worktree, must exit 0. Runs before the judge and costs nothing."
                            >
                              <Input
                                value={check.command ?? ''}
                                placeholder="npm test"
                                spellCheck={false}
                                className="font-mono text-[12px]!"
                                onChange={e => patchCheck(curIdx, { command: e.target.value || undefined })}
                              />
                            </Field>
                            <div className="grid grid-cols-[auto_1fr] gap-3">
                              <Field
                                label="Rounds"
                                hint={`1 to ${checkOpts.maxRounds}; the same findings twice stop it early`}
                              >
                                <Input
                                  type="number"
                                  min={1}
                                  max={checkOpts.maxRounds}
                                  value={check.rounds}
                                  className="w-20"
                                  onChange={e => patchCheck(curIdx, { rounds: Number(e.target.value) })}
                                />
                              </Field>
                              <Field label="When the rounds run out">
                                <Select
                                  value={check.onExhausted}
                                  aria-label="When the rounds run out"
                                  className="w-full max-w-xs"
                                  onChange={e => patchCheck(curIdx, { onExhausted: e.target.value as CheckExhausted })}
                                >
                                  {(checkOpts.exhausted as CheckExhausted[]).map(v => (
                                    <option key={v} value={v}>
                                      {EXHAUSTED_LABEL[v] ?? v}
                                    </option>
                                  ))}
                                </Select>
                              </Field>
                            </div>
                            {/* The escalation ladder: what the worker comes back as after a rejection. */}
                            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                              <Field label="From round 2, model" hint="A rejected round comes back on this model">
                                <Select
                                  className="w-full"
                                  value={check.escalate?.model ?? ''}
                                  aria-label="Escalate model"
                                  onChange={e =>
                                    patchCheck(curIdx, {
                                      escalate: escalation({ ...check.escalate, model: e.target.value || undefined }),
                                    })
                                  }
                                >
                                  <option value="">the same model ({modelLabel(cur)})</option>
                                  {options.models
                                    .filter(m => m.value !== cur.model)
                                    .map(m => (
                                      <option key={m.value} value={m.value}>
                                        {m.label}
                                      </option>
                                    ))}
                                </Select>
                              </Field>
                              <Field label="From round 2, effort" hint="How hard it thinks per turn">
                                <Select
                                  className="w-full"
                                  value={check.escalate?.effort ?? ''}
                                  aria-label="Escalate effort"
                                  onChange={e =>
                                    patchCheck(curIdx, {
                                      escalate: escalation({ ...check.escalate, effort: e.target.value || undefined }),
                                    })
                                  }
                                >
                                  <option value="">the same effort</option>
                                  {EFFORT_LEVELS.map(l => (
                                    <option key={l.value} value={l.value}>
                                      {l.label}
                                    </option>
                                  ))}
                                </Select>
                              </Field>
                            </div>
                            <div className="flex items-center gap-2">
                              <label className="inline-flex items-center gap-2 text-[12.5px] text-ink cursor-pointer select-none">
                                <input
                                  type="checkbox"
                                  checked={!!check.judge}
                                  onChange={e => setJudge(curIdx, e.target.checked)}
                                  className="accent-(--accent)"
                                />
                                <ShieldCheck size={13} className="text-warn" /> Judge
                              </label>
                              <span className="text-[12px] text-faint">
                                A fresh read-only session that reads the diff, the task, and the plan, and passes or
                                fails the work with precise findings.
                              </span>
                            </div>
                            {check.judge && (
                              <div
                                className="rounded-lg border border-bord bg-panel p-3 border-l-2"
                                style={{ borderLeftColor: 'var(--yellow)' }}
                              >
                                <div className="grid grid-cols-3 gap-3 mb-3">
                                  <Field label="Model">
                                    <Select
                                      className="w-full"
                                      value={check.judge.model}
                                      onChange={e => patchJudge(curIdx, { model: e.target.value })}
                                    >
                                      {modelOptions(check.judge.model)}
                                    </Select>
                                  </Field>
                                  <Field label="Max turns">
                                    <Input
                                      type="number"
                                      min={1}
                                      max={300}
                                      value={check.judge.maxTurns}
                                      onChange={e => patchJudge(curIdx, { maxTurns: Number(e.target.value) })}
                                    />
                                  </Field>
                                  <Field label="Timeout (min)">
                                    <Input
                                      type="number"
                                      min={1}
                                      max={120}
                                      value={check.judge.timeoutMin}
                                      onChange={e => patchJudge(curIdx, { timeoutMin: Number(e.target.value) })}
                                    />
                                  </Field>
                                </div>
                                <Field
                                  label="Allowed tools"
                                  hint="The judge is read-only by design, so the writing tools are not on offer."
                                >
                                  {toolPicker(
                                    check.judge.allowedTools,
                                    tools => patchJudge(curIdx, { allowedTools: tools }),
                                    t => !/^(Edit|Write)\b/.test(t),
                                  )}
                                </Field>
                                <div className="mt-3">
                                  <Field
                                    label="Judge instructions"
                                    hint="What to look for. The judge also gets the stage instructions, the agent's summary, and the diff."
                                  >
                                    <MentionTextarea
                                      rows={4}
                                      value={check.judge.prompt}
                                      onValueChange={v => patchJudge(curIdx, { prompt: v })}
                                      className="font-mono text-[12px]!"
                                      aria-label="Judge instructions"
                                    />
                                  </Field>
                                </div>
                              </div>
                            )}
                            {checkIncomplete && (
                              <p className="text-[12px] text-danger">A check needs a command, a judge, or both.</p>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })()}

                  {/* Advanced: the tuning most stages never need. */}
                  <div className="border-t border-bord pt-3">
                    <button
                      type="button"
                      onClick={() => setAdvanced(a => !a)}
                      aria-expanded={advanced}
                      className="text-[12px] text-muted hover:text-ink inline-flex items-center gap-1"
                    >
                      <ChevronRight size={12} className={`transition-transform ${advanced ? 'rotate-90' : ''}`} />{' '}
                      Advanced
                      <span className="text-faint ml-1">
                        id {cur.id} · {cur.permissionMode} · {cur.retry} retr{cur.retry === 1 ? 'y' : 'ies'} ·{' '}
                        {cur.maxTurns} turns · {cur.timeoutMin} min
                      </span>
                    </button>
                    {advanced && (
                      <div className="mt-3 space-y-3">
                        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                          <Field label="Id" hint="Follows the title until you change it.">
                            <Input
                              value={cur.id}
                              onChange={e => patchStage(curIdx, { id: e.target.value })}
                              className="font-mono text-[12px]"
                              aria-label="Stage id"
                            />
                          </Field>
                          <Field label="Retries" hint="Extra attempts on a self-reported failure">
                            <Input
                              type="number"
                              min={0}
                              max={5}
                              value={cur.retry}
                              onChange={e => patchStage(curIdx, { retry: Number(e.target.value) })}
                            />
                          </Field>
                          <Field label="Max turns">
                            <Input
                              type="number"
                              min={1}
                              max={300}
                              value={cur.maxTurns}
                              onChange={e => patchStage(curIdx, { maxTurns: Number(e.target.value) })}
                            />
                          </Field>
                          <Field label="Timeout (min)">
                            <Input
                              type="number"
                              min={1}
                              max={120}
                              value={cur.timeoutMin}
                              onChange={e => patchStage(curIdx, { timeoutMin: Number(e.target.value) })}
                            />
                          </Field>
                        </div>
                        <div className="grid grid-cols-1 md:grid-cols-[180px_1fr] gap-3">
                          <Field label="Permissions">
                            <Select
                              className="w-full"
                              value={cur.permissionMode}
                              onChange={e => patchStage(curIdx, { permissionMode: e.target.value })}
                              aria-label="Permissions"
                            >
                              {(options.permissionModes.length
                                ? options.permissionModes
                                : ['default', 'acceptEdits', 'plan']
                              ).map(m => (
                                <option key={m}>{m}</option>
                              ))}
                            </Select>
                          </Field>
                          <Field label="Allowed tools">
                            {toolPicker(cur.allowedTools, tools => patchStage(curIdx, { allowedTools: tools }))}
                          </Field>
                        </div>
                        <StageMemoryField stage={cur} onChange={p => patchStage(curIdx, p)} />
                      </div>
                    )}
                  </div>
                </section>
              )
            )}
          </main>

          {/* What the selected stage's agent would receive, around a real task. */}
          <Modal
            open={previewOpen}
            onClose={() => setPreviewOpen(false)}
            title={`What the agent receives: ${cur?.title ?? 'stage'}`}
            width={820}
          >
            <div className="flex items-center gap-2 mb-3">
              <span className="text-[12.5px] text-muted">Around task</span>
              {preview && preview.tasks.length > 0 ? (
                <Select
                  value={String(previewTask ?? '')}
                  onChange={e => void openPreview(Number(e.target.value))}
                  aria-label="Preview task"
                  className="max-w-sm"
                >
                  {preview.tasks.map(t => (
                    <option key={t.id} value={t.id}>
                      #{t.id} {t.title}
                    </option>
                  ))}
                </Select>
              ) : (
                <span className="text-[12.5px] text-faint">a placeholder; this project has no tasks yet</span>
              )}
              <span className="flex-1" />
              <span className="text-[11.5px] text-faint">
                The task, memory, and protocols are what a run would add today.
              </span>
            </div>
            {preview ? (
              <pre
                className="text-[11.5px] font-mono leading-relaxed whitespace-pre-wrap bg-panel2 border border-bord rounded-lg p-3 max-h-[60vh] overflow-auto"
                aria-label="Prompt preview"
              >
                {preview.prompt}
              </pre>
            ) : (
              <div className="flex items-center justify-center py-10">
                <Spinner />
              </div>
            )}
          </Modal>

          {/* The YAML drawer: the same workflow as text, editable both ways. */}
          {yamlOpen && (
            <aside className="bg-panel border border-bord rounded-xl p-3 flex flex-col min-h-[60vh]" aria-label="YAML">
              <div className="flex items-center gap-2 mb-2">
                <Code2 size={13} className="text-muted" />
                <span className="text-[12px] font-medium text-muted uppercase tracking-wide">YAML</span>
                <span className="text-[11.5px] text-faint flex-1">
                  Edits here update the form, and the form updates this.
                </span>
                <Button variant="ghost" size="sm" onClick={() => setYamlOpen(false)} aria-label="Close YAML">
                  <X size={13} />
                </Button>
              </div>
              <Textarea
                value={yamlText}
                onChange={e => setYamlText(e.target.value)}
                onFocus={() => {
                  yamlEditing.current = true;
                }}
                onBlur={() => {
                  yamlEditing.current = false;
                }}
                className="font-mono text-[11.5px]! leading-relaxed flex-1 min-h-[52vh]"
                spellCheck={false}
                aria-label="Workflow YAML"
              />
              {yamlErr && <div className="mt-2 text-[12px] text-danger">{yamlErr}</div>}
            </aside>
          )}
        </div>
      </div>
    </div>
  );
}
