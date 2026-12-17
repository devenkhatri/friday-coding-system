import { useRef, useState } from 'react';
import { useNavigate, useOutletContext, useParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, BookOpen, FileText } from 'lucide-react';
import { api, type BrandPart, type Doc, type DocBreakdownResult, type DocKind, type ProjectDetail } from '../../api';
import { Button, EmptyState, Spinner, toastError, useToast } from '../../ui';
import { BreakdownModal } from '../planMode/BreakdownModal';
import { DocList } from './DocList';
import { DocPane } from './DocPane';
import { maxMbFor, startBrandNotes, uploadDoc } from './helpers';
import { NewNoteModal, type NewNoteDraft } from './UploadForm';

// The project's document library. Anything here can be handed to an agent by
// writing @doc:<slug> where the agent is being addressed - a task, the whiteboard,
// chat, a workflow - and the file arrives as a real path it can open. The page is
// a list on the left and the selected document on the right, like Memory; the
// selection lives in the URL so a chip in a task description can link straight
// to its document.
//
// Split into pages/docs/ (docs/workflow-simplification-plan.md, Phase 4, step 12):
// this file is the shell, holding the data and the state every child needs; the
// list (with its Reference/Plans split) is DocList, the open document is DocPane,
// the new-note form is UploadForm, and the plan breakdown flow re-uses
// pages/planMode/BreakdownModal - the same review dialog the whiteboard opens.
//
// A document is a plan the moment its `kind` says so; the project outlet context
// (ProjectShell already fetches it for every page under /projects/:projectId) is
// what the breakdown dialog needs for its repo and workflow pickers, read lazily
// through useOutletContext so a page rendered outside that route (as in a test
// that never opens a plan) never has to supply it.
export default function Docs() {
  const { projectId = '', slug } = useParams();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const toast = useToast();
  const project = useOutletContext<ProjectDetail | undefined>();
  const [search, setSearch] = useState('');
  const [newNote, setNewNote] = useState<NewNoteDraft | null>(null);
  const [newErr, setNewErr] = useState('');
  const [busy, setBusy] = useState(0);
  const [breakdown, setBreakdown] = useState<{ doc: Doc; result: DocBreakdownResult } | null>(null);
  // Set by the pane so switching documents can ask before dropping an edit.
  const dirtyRef = useRef(false);

  const { data, isLoading } = useQuery<{ docs: Doc[] }>({
    queryKey: ['docs', projectId],
    queryFn: () => api.get(`/api/projects/${projectId}/docs`),
  });
  const docs = data?.docs ?? [];
  const current = slug ? (docs.find(d => d.slug === slug) ?? null) : null;
  const q = search.trim().toLowerCase();
  const shown = q ? docs.filter(d => [d.title, d.slug, d.description].some(s => s.toLowerCase().includes(q))) : docs;

  const refresh = () => qc.invalidateQueries({ queryKey: ['docs', projectId] });
  const discardOk = () => !dirtyRef.current || confirm('Discard unsaved changes to this document?');
  const open = (d: Doc | null) => {
    if (d?.slug === slug) return;
    if (!discardOk()) return;
    dirtyRef.current = false;
    navigate(`/projects/${projectId}/docs${d ? `/${d.slug}` : ''}`);
  };

  const upload = async (files: FileList | File[], kind: DocKind, part: BrandPart) => {
    let last: Doc | null = null;
    for (const file of Array.from(files)) {
      const maxMb = maxMbFor(file, kind);
      if (file.size > maxMb * 1024 * 1024) {
        toast(`${file.name} is over ${maxMb} MB`, 'error');
        continue;
      }
      setBusy(n => n + 1);
      try {
        last = await uploadDoc(projectId, file, { kind, part });
        toast(`${last.title} added`);
      } catch (err) {
        toastError(err);
      } finally {
        setBusy(n => n - 1);
      }
    }
    await refresh();
    if (last) open(last);
  };

  const createNote = async () => {
    if (!newNote) return;
    setNewErr('');
    try {
      const doc = await api.post<Doc>(`/api/projects/${projectId}/docs`, {
        title: newNote.title,
        description: newNote.description,
        kind: newNote.kind,
        ...(newNote.kind === 'brand' ? { part: newNote.part } : {}),
        content: '',
      });
      setNewNote(null);
      await refresh();
      open(doc);
    } catch (err) {
      setNewErr(err instanceof Error ? err.message : 'Something went wrong');
    }
  };

  const startBrandKit = async () => {
    try {
      const doc = await startBrandNotes(projectId);
      await refresh();
      open(doc);
    } catch (err) {
      toastError(err);
    }
  };

  if (isLoading || !data)
    return (
      <div className="flex-1 flex items-center justify-center">
        <Spinner />
      </div>
    );

  const prefix = project?.project.prefix ?? null;

  return (
    <div className="flex-1 overflow-y-auto">
      <div className="max-w-[1100px] mx-auto px-6 py-6">
        <div className="mb-5">
          <div className="flex items-center gap-2.5 mb-1">
            <BookOpen size={17} className="text-accent" />
            <h2 className="font-display text-[18px] font-bold text-ink-strong">Docs</h2>
          </div>
          <p className="text-[13px] text-muted max-w-[680px]">
            Specs, designs, data samples and notes for this project. Mention one anywhere you write to an agent - a
            task, the whiteboard, chat or a workflow - as{' '}
            <code className="text-[12px] bg-panel2 rounded px-1">@doc:name</code>, and the agent gets the file to read.
          </p>
        </div>

        {/* Below lg there is no room for the list and the pane side by side - a
            document open there would squeeze an empty "Pick a document" pane
            into a sliver next to the list. So below lg only one shows at a
            time: the list until a document is open, then the pane alone with
            a back control that returns to the list. */}
        <div className="flex gap-4 items-start">
          <div className={slug ? 'max-lg:hidden' : 'w-full lg:w-auto'}>
            <DocList
              docs={docs}
              shown={shown}
              current={current}
              search={search}
              onSearchChange={setSearch}
              onOpen={open}
              projectId={projectId}
              prefix={prefix}
              onBrokenDown={(doc, result) => setBreakdown({ doc, result })}
              busy={busy}
              onFiles={(files, kind, part) => void upload(files, kind, part)}
              onNewNote={(kind, part) => {
                setNewErr('');
                setNewNote({ title: '', description: '', kind, part });
              }}
              onStartBrandKit={startBrandKit}
            />
          </div>

          <div className={`flex-1 min-w-0 ${slug ? '' : 'max-lg:hidden'}`}>
            {slug && (
              <Button variant="ghost" size="sm" className="lg:hidden mb-2" onClick={() => open(null)}>
                <ArrowLeft size={14} /> Back to docs
              </Button>
            )}
            {current ? (
              <DocPane
                key={current.id}
                doc={current}
                projectId={projectId}
                prefix={prefix}
                onDirty={d => {
                  dirtyRef.current = d;
                }}
                onChanged={async next => {
                  await refresh();
                  if (next && next.slug !== current.slug)
                    navigate(`/projects/${projectId}/docs/${next.slug}`, { replace: true });
                }}
                onDeleted={async () => {
                  dirtyRef.current = false;
                  await refresh();
                  navigate(`/projects/${projectId}/docs`, { replace: true });
                }}
                onBrokenDown={(doc, result) => setBreakdown({ doc, result })}
              />
            ) : slug ? (
              <EmptyState icon={<FileText size={24} />} title={`No document called @doc:${slug}`}>
                It may have been renamed or deleted. Pick one from the list, or create it.
              </EmptyState>
            ) : docs.length ? (
              <EmptyState icon={<BookOpen size={24} />} title="Pick a document">
                Open one from the list to read or edit it, and to copy its reference.
              </EmptyState>
            ) : (
              <EmptyState icon={<BookOpen size={24} />} title="No documents yet">
                Upload a spec, a design or a data sample, or write a note. Then mention it as @doc:name wherever you
                talk to an agent.
              </EmptyState>
            )}
          </div>
        </div>
      </div>

      <NewNoteModal
        note={newNote}
        error={newErr}
        onChange={setNewNote}
        onClose={() => setNewNote(null)}
        onCreate={() => void createNote()}
      />

      {breakdown && project && (
        <BreakdownModal
          tasks={breakdown.result.tasks}
          project={project}
          sessionId={breakdown.result.session_id}
          sessionName={breakdown.doc.title}
          docId={breakdown.doc.id}
          onClose={() => setBreakdown(null)}
        />
      )}
    </div>
  );
}
