import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  api,
  type AiDraft,
  type CreatedTask,
  type ProjectDetail,
  type TaskDraft,
  type TicketBreakdownResult,
} from '../../../api';
import { formatTaskId, Modal, toastError, useToast } from '../../../ui';
import { registerDraftDialog } from '../../../assistant/draftDialog';
import { BreakdownModal } from '../../planMode/BreakdownModal';
import { confirmMultiRepoStart } from '../shared';
import { AskStep } from './AskStep';
import { DraftingStep } from './DraftingStep';
import { ReviewStep } from './ReviewStep';
import { useNewTaskForm } from './useNewTaskForm';

// Filing a ticket is one flow with three states, not two modes to choose between:
// Ask what you want, watch Friday write it, read what it wrote. Which one this dialog
// opens on is decided by the draft the board handed it, and it moves between them on
// its own as that draft's row changes underneath it.

type Step = 'ask' | 'drafting' | 'review';

const stepFor = (source: AiDraft | null | undefined): Step => {
  if (!source) return 'ask';
  // 'running' narrates; 'error' is the same state showing why it stopped.
  return source.status === 'ready' ? 'review' : 'drafting';
};

export function NewTaskModal({
  open,
  onClose,
  project,
  onCreated,
  parentId,
  siblings,
  source,
  seed,
  onDrafting,
  onDiscardSource,
}: {
  open: boolean;
  onClose: () => void;
  project: ProjectDetail;
  // started is true when the task was created with Start working (and so already
  // has a run), false when it was Saved for later and is sitting in Backlog.
  onCreated?: (t: CreatedTask, info: { started: boolean }) => void;
  parentId?: number;
  // Product tasks plan, Phase 5a: the parent's existing subtasks, for the
  // "Waits for" picker - only meaningful, and only ever passed, alongside parentId.
  siblings?: { id: number; title: string }[];
  source?: AiDraft | null;
  // Words to open on that no agent wrote and no draft row holds - task #140's
  // "create the follow-up task", where a finished investigation's report
  // already says what the ticket should be. The dialog opens on the review, with
  // the editor open, since these are a proposal to read and edit rather than a
  // document to accept; from there it behaves like any hand-written ticket.
  seed?: TaskDraft | null;
  // A press handed the words to an agent: this is the draft row it answered with, so
  // the board can make it this dialog's source and the dialog lands in Drafting.
  onDrafting?: (draft: AiDraft) => void;
  // The draft this dialog was opened from is gone; hand back a blank one.
  onDiscardSource?: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const form = useNewTaskForm({ project, parentId, source, seed });
  const [step, setStep] = useState<Step>(() => (seed && !source ? 'review' : stepFor(source)));
  const [busy, setBusy] = useState(false);
  // Which of Save for later / Start working is in flight, so only that button's
  // label changes while the other stays put.
  const [pending, setPending] = useState<'start' | 'save' | 'develop' | null>(null);
  // "Develop as a feature": the breakdown of this ticket, awaiting review in the
  // same dialog the Whiteboard uses. While it is up, the ticket dialog steps aside
  // (its form state lives in this component, so Cancel there returns to it as it was).
  const [developed, setDeveloped] = useState<TicketBreakdownResult | null>(null);
  // Whose words are on screen. The agent's read as a document; a person's are still
  // being written, so the editor is already open on them.
  const [fromAgent, setFromAgent] = useState(source?.status === 'ready');
  const [editing, setEditing] = useState(source?.status !== 'ready');

  // The board passes the live row rather than the one it opened, so a draft that
  // finishes while this is on screen walks itself into the review.
  useEffect(() => {
    if (source?.status !== 'ready') return;
    form.seedFrom(source.draft);
    setFromAgent(true);
    setEditing(false);
    setStep('review');
    // Only the row's own status moves this dialog; re-seeding on any other render
    // would throw away edits typed since it arrived.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source?.status]);

  // Consumed: the ticket it proposed is a real one now, or a fresh press supersedes it.
  const dropSource = async () => {
    if (source)
      await api.del(`/api/task-drafts/${source.id}`).catch(() => {
        /* already gone */
      });
  };

  // Hands the words to an agent. The agent runs on the server, so this returns as soon
  // as the work is recorded: the row it answers with becomes this dialog's source and
  // the next thing on screen is the draft being written, live.
  const startDraft = async (input: TaskDraft, fromScratch: boolean, feedback?: string) => {
    setBusy(true);
    try {
      const draft = await api.post<AiDraft>(`/api/projects/${project.project.id}/tasks/improve`, {
        ...input,
        from_scratch: fromScratch,
        attachment_bucket: form.bucket,
        ...(feedback ? { feedback } : {}),
      });
      await dropSource();
      // The words live on the row now, so the blank copy would only come back as a
      // ghost in the next dialog.
      form.handOver();
      void qc.invalidateQueries();
      if (onDrafting) onDrafting(draft);
      else {
        // Nowhere to hand it to (the subtask dialog inside a ticket): it is still
        // being written, and the board is where it shows up.
        toast('Friday is writing it. It waits for you under Drafting on the board.');
        form.reset();
        onClose();
      }
    } catch (err) {
      toastError(err);
    } finally {
      setBusy(false);
    }
  };

  // Stopping keeps everything: the row goes, the words and the files it was given come
  // back to the blank dialog that replaces this one, which reads them at mount.
  const stop = async () => {
    if (!source) return;
    setBusy(true);
    try {
      await api.del(`/api/task-drafts/${source.id}`);
      form.restoreBlank(source.input, source.attachment_bucket);
      void qc.invalidateQueries();
      if (onDiscardSource) onDiscardSource();
      else onClose();
    } catch (err) {
      toastError(err);
    } finally {
      setBusy(false);
    }
  };

  // One request either way: Save for later leaves the task in Backlog, Start
  // working also starts it. The multi-repo warning is the same one the board's own
  // play button gives, asked here before anything is created since starting can no
  // longer be called off once the request is sent.
  const create = async (start: boolean) => {
    if (start && !confirmMultiRepoStart({ repo_ids: form.repoIds }, project.repos)) return;
    setBusy(true);
    setPending(start ? 'start' : 'save');
    try {
      const t = await api.post<CreatedTask>(`/api/projects/${project.project.id}/tasks`, {
        ...form.values(),
        assignee_id: form.assignee ? Number(form.assignee) : null,
        parent_id: parentId ?? null,
        depends_on: form.dependsOn,
        attachment_bucket: form.bucket,
        autopilot: form.autopilot,
        // What is being submitted is what the agent wrote (maybe lightly touched
        // up), not something typed from scratch - the spec's v1 should say so.
        spec_source: fromAgent ? 'improve' : undefined,
        ...(start ? { start: true } : {}),
      });
      await dropSource();
      void qc.invalidateQueries();
      form.reset();
      onClose();
      const started = !!t.run_ids;
      toast(
        started
          ? `${formatTaskId(project.project.prefix, t.task_number, t.id)} started`
          : 'Saved to Backlog. Press play on it whenever you are ready.',
      );
      onCreated?.(t, { started });
    } catch (err) {
      toastError(err);
    } finally {
      setBusy(false);
      setPending(null);
    }
  };

  // Runs the breakdown on the drafted ticket through a plan session Friday opens
  // for it (POST .../plan/from-ticket), which takes as long as a Whiteboard
  // breakdown does, and lands in the review dialog. Nothing is created until
  // Confirm and develop there.
  const develop = async () => {
    setBusy(true);
    setPending('develop');
    try {
      const res = await api.post<TicketBreakdownResult>(`/api/projects/${project.project.id}/plan/from-ticket`, {
        title: form.title.trim(),
        description: form.description,
      });
      setDeveloped(res);
    } catch (err) {
      toastError(err);
    } finally {
      setBusy(false);
      setPending(null);
      void qc.invalidateQueries();
    }
  };

  // The way out of the box for someone who would rather write the ticket themselves.
  // Their words are already in the form - a blank dialog is holding them, and a draft
  // seeded the form with its input at mount - so this only changes what is on screen:
  // the review, with the editor open on what they typed.
  const writeItMyself = () => {
    setFromAgent(false);
    setEditing(true);
    setStep('review');
  };

  // A second, unrelated ticket, without leaving the dialog: the same end state as
  // closing it and pressing the board's New task button again. A draft behind this
  // dialog is only detached, not deleted - it keeps writing (or sits finished) right
  // where Close would have left it; hand-typed words that never became a draft are
  // the only thing actually thrown away.
  const startAnother = () => {
    if (source) {
      form.restoreBlank(null, null);
      onDiscardSource?.();
    } else {
      form.reset();
      setFromAgent(false);
      setEditing(true);
      setStep('ask');
    }
  };

  // While this dialog is on screen, the assistant can close it or press Create on it,
  // so "discard this ticket" and "create it" said out loud do exactly what the two
  // buttons at the foot do - edits typed since it opened included. The handlers go
  // through a ref so the registration survives every render without churning.
  const assistantCreate = () => {
    if (step !== 'review') {
      toast('Nothing to create yet');
      return;
    }
    // Voice always means "create it", never "and start it" - starting is its own
    // assistant action (start_task) once the ticket exists.
    void create(false);
  };
  const latest = useRef({ close: onClose, create: assistantCreate });
  latest.current = { close: onClose, create: assistantCreate };
  useEffect(() => {
    if (!open) return;
    return registerDraftDialog({
      draftId: source?.id ?? null,
      close: () => latest.current.close(),
      create: () => latest.current.create(),
    });
  }, [open, source?.id]);

  // A ticket is a document, so the dialog is sized to write one in. Modal clamps to
  // 95vw and 82vh, so narrow viewports still get the whole thing.
  return (
    <>
      <Modal open={open && !developed} onClose={onClose} title={parentId ? 'New subtask' : 'New task'} width={760}>
        <div className="space-y-3.5">
          {step === 'ask' && (
            <AskStep
              project={project}
              form={form}
              busy={busy}
              onGenerate={() => void startDraft(form.values(), true)}
              onWriteItMyself={writeItMyself}
              onClose={onClose}
            />
          )}
          {step === 'drafting' && source && (
            <DraftingStep
              source={source}
              bucket={form.bucket}
              busy={busy}
              onStop={() => void stop()}
              onClose={() => {
                toast('Friday keeps writing it. It is under Drafting on the board.');
                onClose();
              }}
              onTryAgain={() => void startDraft(source.input ?? form.values(), source.from_scratch)}
              onWriteItMyself={writeItMyself}
              onStartAnother={parentId ? undefined : startAnother}
            />
          )}
          {step === 'review' && (
            <ReviewStep
              project={project}
              form={form}
              busy={busy}
              pending={pending}
              fromAgent={fromAgent}
              editing={editing}
              onEditingChange={setEditing}
              onImprove={() => void startDraft(form.values(), false)}
              onRedraft={feedback => void startDraft(form.values(), false, feedback)}
              onClose={onClose}
              onSave={() => void create(false)}
              onStart={() => void create(true)}
              onDevelop={parentId ? undefined : () => void develop()}
              onStartAnother={parentId ? undefined : startAnother}
              siblings={siblings}
            />
          )}
        </div>
      </Modal>
      {developed && (
        <BreakdownModal
          tasks={developed.tasks}
          intent="develop"
          project={project}
          sessionId={developed.session_id}
          sessionName={form.title.trim()}
          umbrellaDescription={form.description}
          onClose={() => setDeveloped(null)}
          onDone={() => {
            // The ticket became a feature, so the draft it came from has served.
            void dropSource();
            form.reset();
            onClose();
          }}
        />
      )}
    </>
  );
}
