import { useEffect, useState } from 'react';
import { useOutletContext, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Brain, FileText, Pencil, Plus, RefreshCw, Sparkles, Trash2 } from 'lucide-react';
import {
  api,
  isSyncedMemory,
  LESSON_CATEGORIES,
  type MemoryFile,
  type MemoryTiers,
  type OptimizeResult,
  type ProjectDetail,
} from '../api';
import { RefreshRepoMemory } from '../components/RefreshRepoMemory';
import {
  Badge,
  Button,
  EmptyState,
  Input,
  MarkdownView,
  Modal,
  Spinner,
  Tabs,
  Textarea,
  timeAgo,
  toastError,
  useToast,
  ViewModeToggle,
  type ViewMode,
} from '../ui';
import Lessons from './Lessons';
import ComposeEntry from './MemoryCompose';

const TIER_INFO: Record<string, string> = {
  project:
    "Travels with this project when it is cloned to another system. Notes about this codebase and product; an agent gets the ones that match its task, within a budget. A file named after a category (git.md, testing.md) is that category's notes and reaches the stages that want it first.",
  system:
    "This machine only: paths, tooling quirks, environment notes, retrieved within a budget the same way. A file named after a category (git.md, testing.md) is that category's notes and reaches the stages that want it first.",
  global:
    "Cross-project notes for this Friday instance. No project specifics belong here. Retrieved within a budget the same way. A file named after a category (git.md, testing.md) is that category's notes and reaches the stages that want it first.",
  lessons:
    'What agents learn from runs: some from failures and what fixed them, some from reflection after a run finished. Each lesson is a situation, the symptom that identifies it, and the rule that prevents it; only the ones ranked highest for a stage are injected, as hard rules. Confidence rises when a lesson precedes a success and falls when the failure comes back. Every lesson carries a category; a workflow stage says which categories it wants, and those rank first.',
};

// A memory file named after one of the closed categories holds that category's
// notes (docs/memory-categories-plan.md, Phase 3); mirrors the server's
// categoryFile() in services/memory.ts without importing server code into the web.
const CATEGORY_NAMES = new Set<string>(LESSON_CATEGORIES);
function fileCategory(name: string): string | null {
  const stem = name.replace(/\.md$/i, '').trim().toLowerCase();
  return CATEGORY_NAMES.has(stem) ? stem : null;
}

export default function Memory() {
  const { projectId } = useParams();
  // The shell passes the project down; only an admin may read the repositories
  // into memory, and only when there is a repository to read.
  const project = useOutletContext<ProjectDetail | undefined>();
  const canRefreshRepos = project?.project.role === 'admin' && (project.repos.length ?? 0) > 0;
  const toast = useToast();
  const [tier, setTier] = useState('project');
  const [selected, setSelected] = useState('');
  const [text, setText] = useState('');
  const [dirty, setDirty] = useState(false);
  const [mode, setMode] = useState<ViewMode>('preview');
  const [optimizing, setOptimizing] = useState(false);
  const [nameModal, setNameModal] = useState<{ mode: 'new' | 'rename'; value: string } | null>(null);
  const [nameErr, setNameErr] = useState('');

  const { data, isLoading, refetch } = useQuery<MemoryTiers>({
    queryKey: ['memory', projectId],
    queryFn: () => api.get(`/api/projects/${projectId}/memory`),
  });

  const files: MemoryFile[] = data?.[tier] ?? [];
  const current = files.find(f => f.name === selected) ?? files[0] ?? null;
  const fileUrl = (name: string) => `/api/projects/${projectId}/memory/${tier}/files/${encodeURIComponent(name)}`;

  useEffect(() => {
    if (!dirty) setText(current?.content ?? '');
  }, [current?.name, current?.content, dirty]);

  const discardOk = () => !dirty || confirm('Discard unsaved changes to this file?');

  const switchTier = (t: string) => {
    if (!discardOk()) return;
    setDirty(false);
    setTier(t);
    setSelected('');
  };

  const switchFile = (name: string) => {
    if (current?.name === name) return;
    if (!discardOk()) return;
    setDirty(false);
    setSelected(name);
  };

  const save = async () => {
    if (!current) return;
    try {
      await api.put(fileUrl(current.name), { content: text });
      setDirty(false);
      await refetch();
      toast(`${current.name} saved`);
    } catch (err) {
      toastError(err);
    }
  };

  const submitName = async () => {
    if (!nameModal) return;
    setNameErr('');
    try {
      if (nameModal.mode === 'new') {
        const file = await api.post<MemoryFile>(`/api/projects/${projectId}/memory/${tier}/files`, {
          name: nameModal.value,
        });
        setDirty(false);
        setSelected(file.name);
      } else if (current) {
        const file = await api.put<MemoryFile>(fileUrl(current.name), { name: nameModal.value });
        setSelected(file.name);
      }
      setNameModal(null);
      await refetch();
    } catch (err) {
      setNameErr(err instanceof Error ? err.message : 'Something went wrong');
    }
  };

  const remove = async () => {
    if (!current || !confirm(`Delete ${current.name}? Its lessons are gone for good.`)) return;
    try {
      await api.del(fileUrl(current.name));
      setDirty(false);
      setSelected('');
      await refetch();
      toast(`${current.name} deleted`);
    } catch (err) {
      toastError(err);
    }
  };

  const optimize = async () => {
    if (
      !confirm(
        `Optimize ${tier} memory? Friday rereads every file in this tier and rewrites it as a smaller set of topic files.`,
      )
    )
      return;
    if (!discardOk()) return;
    setOptimizing(true);
    try {
      const res = await api.post<OptimizeResult>(`/api/projects/${projectId}/memory/${tier}/optimize`);
      setDirty(false);
      setSelected('');
      await refetch();
      toast(`${tier} memory optimized: ${res.before} file${res.before === 1 ? '' : 's'} -> ${res.after}`);
    } catch (err) {
      toastError(err);
    } finally {
      setOptimizing(false);
    }
  };

  // ComposeEntry posts the note itself; this only follows the newly written file
  // into view when it landed in the tier already on screen.
  const handleEntryAdded = async (entryTier: string, file: MemoryFile) => {
    if (tier === entryTier && discardOk()) {
      setDirty(false);
      setSelected(file.name);
    }
    await refetch();
  };

  if (isLoading || !data)
    return (
      <div className="flex-1 flex items-center justify-center">
        <Spinner />
      </div>
    );

  return (
    <div className="flex-1 overflow-y-auto">
      <div className="max-w-[960px] mx-auto px-6 py-6">
        <div className="flex items-start justify-between gap-4 mb-5">
          <div>
            <div className="flex items-center gap-2.5 mb-1">
              <Brain size={17} className="text-accent" />
              <h2 className="font-display text-[18px] font-bold text-ink-strong">Memory</h2>
            </div>
            <p className="text-[13px] text-muted max-w-[620px]">
              What every prompt carries. These tiers hold the notes your team writes; an agent gets the notes that match
              its task, within a budget, and a file named always.md is pinned into every prompt whole. What agents learn
              from runs lands on the Lessons tab instead, ranked per stage. Memory is deliberately human-curable: edit
              or delete anything that is wrong.
            </p>
          </div>
          {tier !== 'lessons' && (
            <div className="flex items-center gap-2 shrink-0">
              {tier === 'project' && canRefreshRepos && project && (
                <RefreshRepoMemory projectId={project.project.id} repoCount={project.repos.length} />
              )}
              <Button
                className="shrink-0 whitespace-nowrap"
                onClick={() => void optimize()}
                disabled={optimizing || !files.length}
                title={`Merge duplicates and compress the ${tier} tier into fewer files`}
              >
                {optimizing ? <Spinner /> : <Sparkles size={13} className="shrink-0" />} Optimize {tier}
              </Button>
            </div>
          )}
        </div>

        <ComposeEntry projectId={projectId!} onAdded={(t, f) => void handleEntryAdded(t, f)} />

        <Tabs
          tabs={[
            { id: 'project', label: 'Project' },
            { id: 'system', label: 'System' },
            { id: 'global', label: 'Global' },
            { id: 'lessons', label: 'Lessons' },
          ]}
          active={tier}
          onChange={switchTier}
        />
        <p className="text-[12.5px] text-faint mt-3 mb-3">{TIER_INFO[tier]}</p>

        {tier === 'lessons' ? (
          <Lessons projectId={projectId!} />
        ) : (
          <div className="flex gap-4 items-start">
            <div className="w-[200px] shrink-0">
              <div className="bg-panel border border-bord rounded-xl overflow-hidden">
                {files.length === 0 && <div className="px-3 py-3 text-[12.5px] text-faint">No files yet.</div>}
                {files.map(f => {
                  const category = fileCategory(f.name);
                  return (
                    <button
                      key={f.name}
                      onClick={() => switchFile(f.name)}
                      className={`flex items-center gap-2 w-full px-3 h-9 text-left transition-colors ${
                        current?.name === f.name ? 'bg-accent-soft text-accent' : 'text-ink hover:bg-panel2'
                      }`}
                    >
                      {isSyncedMemory(f.name) ? (
                        <RefreshCw size={12} className="shrink-0" />
                      ) : (
                        <FileText size={12} className="shrink-0" />
                      )}
                      <span className="text-[12.5px] truncate">{f.name}</span>
                      {category && (
                        <Badge className="shrink-0" title={`${category} category notes`}>
                          {category}
                        </Badge>
                      )}
                    </button>
                  );
                })}
              </div>
              <Button
                size="sm"
                className="w-full mt-2"
                onClick={() => {
                  setNameErr('');
                  setNameModal({ mode: 'new', value: '' });
                }}
              >
                <Plus size={12} /> New file
              </Button>
            </div>

            <div className="flex-1 min-w-0">
              {current ? (
                <>
                  <div className="flex items-center gap-2 mb-2">
                    <span className="text-[13px] font-medium text-ink-strong truncate">{current.name}</span>
                    {isSyncedMemory(current.name) ? (
                      <span className="text-[11px] text-accent bg-accent-soft border border-accent/30 rounded-md px-1.5 h-5 inline-flex items-center gap-1 shrink-0">
                        <RefreshCw size={10} /> synced from a repository
                      </span>
                    ) : (
                      <span className="text-[11.5px] text-faint shrink-0">edited {timeAgo(current.updated_at)}</span>
                    )}
                    <span className="flex-1" />
                    <ViewModeToggle mode={mode} onChange={setMode} label="Memory file view mode" />
                    {!isSyncedMemory(current.name) && (
                      <>
                        <button
                          onClick={() => {
                            setNameErr('');
                            setNameModal({ mode: 'rename', value: current.name.replace(/\.md$/, '') });
                          }}
                          title="Rename"
                          className="text-faint hover:text-ink transition-colors"
                        >
                          <Pencil size={13} />
                        </button>
                        <button
                          onClick={() => void remove()}
                          title="Delete"
                          className="text-faint hover:text-danger transition-colors"
                        >
                          <Trash2 size={13} />
                        </button>
                      </>
                    )}
                  </div>
                  {isSyncedMemory(current.name) && (
                    <p className="text-[12px] text-faint mb-2">
                      Written by "Refresh repo memory" from the repository's own CLAUDE.md, rules, skills, commands,
                      agents and hooks, and regenerated on every refresh. To change it, change the repository's files
                      and refresh again.
                    </p>
                  )}
                  {mode === 'preview' ? (
                    <div className="bg-panel border border-bord rounded-xl px-4 py-3 min-h-[420px]">
                      <MarkdownView text={text} mode="preview" />
                    </div>
                  ) : (
                    <Textarea
                      rows={20}
                      value={text}
                      readOnly={isSyncedMemory(current.name)}
                      onChange={e => {
                        setText(e.target.value);
                        setDirty(true);
                      }}
                      className="font-mono text-[12.5px]! leading-relaxed"
                      spellCheck={false}
                    />
                  )}
                  {!isSyncedMemory(current.name) && (
                    <div className="flex justify-end mt-3">
                      <Button variant="primary" onClick={() => void save()} disabled={!dirty}>
                        Save {current.name}
                      </Button>
                    </div>
                  )}
                </>
              ) : (
                <EmptyState icon={<FileText size={24} />} title="No memory files in this tier">
                  Add one to start curating what agents read before every stage.
                </EmptyState>
              )}
            </div>
          </div>
        )}
      </div>

      <Modal
        open={!!nameModal}
        onClose={() => setNameModal(null)}
        title={nameModal?.mode === 'rename' ? 'Rename memory file' : 'New memory file'}
        width={420}
      >
        <Input
          autoFocus
          value={nameModal?.value ?? ''}
          onChange={e => setNameModal(m => m && { ...m, value: e.target.value })}
          onKeyDown={e => {
            if (e.key === 'Enter') void submitName();
          }}
          placeholder="code-style"
        />
        <p className="text-[12px] text-faint mt-2">Letters, digits, spaces, - or _. Friday adds the .md extension.</p>
        {nameErr && <div className="text-[13px] text-danger mt-2">{nameErr}</div>}
        <div className="flex justify-end gap-2 mt-3">
          <Button onClick={() => setNameModal(null)}>Cancel</Button>
          <Button variant="primary" onClick={() => void submitName()} disabled={!nameModal?.value.trim()}>
            {nameModal?.mode === 'rename' ? 'Rename' : 'Create'}
          </Button>
        </div>
      </Modal>
    </div>
  );
}
