import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { Check, Zap } from 'lucide-react';
import { api, PRIORITIES, type ProjectDetail, type ProposedTask } from '../../api';
import { Button, Field, Input, Modal, Select, Spinner, Textarea, toastError, useToast } from '../../ui';
import { EffortChips } from '../../components/EffortChips';

// Split out of PlanMode.tsx (packages/web/src/pages/docs/, "Split so pages/docs
// can reuse it for a plan document's breakdown, not only the whiteboard's own").
// The agent only proposes. Nothing reaches the board until the human presses
// Create, and every ticket is editable and droppable first - the same contract
// as "Improve with AI" on the new-task form.

interface DraftRow extends ProposedTask {
  keep: boolean;
}

export function BreakdownModal({
  tasks,
  project,
  sessionId,
  sessionName,
  onClose,
  docId,
  intent = 'breakdown',
  umbrellaDescription = '',
  onDone,
}: {
  tasks: ProposedTask[];
  project: ProjectDetail;
  sessionId: number;
  // Product tasks plan, Phase 5a: seeds the umbrella title below - the whiteboard's
  // own name, since that is usually already a fair description of the change the
  // tickets below belong to.
  sessionName: string;
  onClose: () => void;
  // Workflow simplification plan, Phase 4: set when the breakdown came from a
  // plan document rather than the whiteboard. Forwarded on create so the batch
  // route can write the umbrella back onto the document, and it is what turns on
  // the second "Create and start" button.
  docId?: number;
  // docs/autopilot-plan.md, Chunk G1: how the person got here. 'develop' is the
  // Whiteboard's "Develop this feature" and the New Task dialog's "Develop as a
  // feature": the review says so and Confirm and develop is the primary press.
  // 'breakdown' is the plain "Break down into tasks", where Create stays
  // primary. Either way every action is here - the intent only sets the emphasis.
  intent?: 'breakdown' | 'develop';
  // The umbrella's description: a drafted ticket's own words when the feature came
  // from the New Task dialog, so the feature page says what was asked for.
  umbrellaDescription?: string;
  // Called after the batch landed, in addition to onClose, so a dialog this one
  // was opened from can close itself too instead of reappearing behind it.
  onDone?: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const navigate = useNavigate();
  const [rows, setRows] = useState<DraftRow[]>(() => tasks.map(t => ({ ...t, keep: true })));
  const [umbrellaTitle, setUmbrellaTitle] = useState(sessionName);
  const [busy, setBusy] = useState<'create' | 'start' | 'develop' | null>(null);

  const patchRow = (i: number, patch: Partial<DraftRow>) =>
    setRows(prev => prev.map((r, j) => (j === i ? { ...r, ...patch } : r)));

  const keptCount = rows.filter(r => r.keep).length;
  const develop = intent === 'develop';
  const canCreate = !!keptCount && !!umbrellaTitle.trim();

  // Task #79: one request for the whole kept batch (the server wraps it in a
  // transaction - see routes/tasks.ts), not one POST per row: the old loop could
  // half-create a batch when a row partway through failed. depends_on is indices
  // into `rows` as the breakdown returned it; dropping a row shifts everything
  // after it, so an edge to a kept row is remapped to its new position and an
  // edge to a dropped row is omitted outright, never rewired to something else.
  const create = async (how: 'create' | 'start' | 'develop') => {
    setBusy(how);
    const keptIndexOf = new Map<number, number>();
    rows.forEach((r, i) => {
      if (r.keep) keptIndexOf.set(i, keptIndexOf.size);
    });
    const kept = rows.filter(r => r.keep);
    const remap = (indices: number[]) => indices.map(j => keptIndexOf.get(j)).filter((j): j is number => j != null);
    try {
      await api.post(`/api/projects/${project.project.id}/tasks/batch`, {
        plan_session_id: sessionId,
        umbrella: {
          title: umbrellaTitle.trim(),
          ...(umbrellaDescription ? { description: umbrellaDescription } : {}),
        },
        ...(docId != null ? { doc_id: docId } : {}),
        ...(how === 'start' ? { start: true } : {}),
        ...(how === 'develop' ? { develop: true } : {}),
        tasks: kept.map(row => ({
          title: row.title,
          description: row.description,
          priority: row.priority,
          repo_id: row.repo_id,
          workflow_id: row.workflow_id,
          touches: row.touches,
          depends_on: remap(row.depends_on),
          overlap_depends_on: remap(row.overlap_depends_on),
          effort_level: row.effort_level,
        })),
      });
      const count = `${kept.length} task${kept.length === 1 ? '' : 's'}`;
      toast(
        how === 'develop'
          ? `Developing "${umbrellaTitle.trim()}": ${count} started with Autopilot on`
          : `Created the "${umbrellaTitle.trim()}" umbrella with ${count}`,
      );
      onClose();
      onDone?.();
      navigate(`/projects/${project.project.id}/board`);
    } catch (err) {
      toastError(err);
    } finally {
      setBusy(null);
      void qc.invalidateQueries();
    }
  };

  return (
    <Modal open onClose={onClose} title={develop ? 'Develop this feature' : 'Break down into tasks'} width={720}>
      <div className="space-y-3">
        <p className="text-[12.5px] text-muted leading-relaxed">
          {develop
            ? 'These are the tasks Friday proposes for the feature. Edit or drop any of them - nothing is created until you press Confirm and develop, which then runs them with Autopilot on.'
            : 'These tasks came out of the plan and its decisions. Edit or drop any of them - nothing is created until you press Create.'}
        </p>
        {/* Product tasks plan, Phase 5a: a breakdown always produces an umbrella,
            never a flat batch - one ticket to hold the plan and follow, its
            subtasks the rows below. */}
        <Field label="Umbrella title" hint="The tickets below become its subtasks.">
          <Input
            value={umbrellaTitle}
            onChange={e => setUmbrellaTitle(e.target.value)}
            aria-label="Umbrella title"
            className="w-full"
          />
        </Field>
        {rows.map((row, i) => (
          <div
            key={i}
            className={`rounded-lg border border-bord p-3 space-y-2.5 transition-opacity ${row.keep ? '' : 'opacity-45'}`}
          >
            <div className="flex items-center gap-2.5">
              <button
                onClick={() => patchRow(i, { keep: !row.keep })}
                role="checkbox"
                aria-checked={row.keep}
                aria-label={`Create task ${i + 1}`}
                className={`size-4 shrink-0 rounded border inline-flex items-center justify-center transition-colors ${
                  row.keep ? 'bg-accent border-accent text-accent-fg' : 'border-bord2 hover:border-accent/60'
                }`}
              >
                {row.keep && <Check size={11} strokeWidth={3} />}
              </button>
              <Input
                value={row.title}
                onChange={e => patchRow(i, { title: e.target.value })}
                aria-label={`Title of task ${i + 1}`}
                className="h-8! text-[13px] flex-1"
              />
              <Select
                value={row.priority}
                onChange={e => patchRow(i, { priority: e.target.value })}
                aria-label={`Priority of task ${i + 1}`}
                className="h-8! text-[12px] w-20"
              >
                {PRIORITIES.map(p => (
                  <option key={p}>{p}</option>
                ))}
              </Select>
            </div>
            {/* A plan spanning several repos becomes several tickets, each pointed
                at the one it changes. The agent picked these from the project's
                real repos; this is where they get checked. */}
            <div className="flex items-center gap-2.5">
              <Select
                value={String(row.repo_id ?? '')}
                onChange={e => patchRow(i, { repo_id: e.target.value ? Number(e.target.value) : null })}
                aria-label={`Repository for task ${i + 1}`}
                className="h-8! text-[12px] flex-1"
              >
                <option value="">No repository</option>
                {project.repos.map(r => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                  </option>
                ))}
              </Select>
              <Select
                value={String(row.workflow_id ?? '')}
                onChange={e => patchRow(i, { workflow_id: e.target.value ? Number(e.target.value) : null })}
                aria-label={`Workflow for task ${i + 1}`}
                className="h-8! text-[12px] flex-1"
              >
                <option value="">Dynamic (no workflow)</option>
                {project.workflows.map(w => (
                  <option key={w.id} value={w.id}>
                    {w.name}
                  </option>
                ))}
              </Select>
            </div>
            <Textarea
              rows={5}
              value={row.description}
              onChange={e => patchRow(i, { description: e.target.value })}
              aria-label={`Description of task ${i + 1}`}
              className="w-full text-[12.5px] leading-5 font-mono resize-y"
            />
            {/* Workflow simplification plan, Phase 4: the third source of a task's
                effort level, after the draft agent and the plan stage - the
                breakdown's own judgement, editable here like the rest of the row. */}
            <EffortChips
              value={row.effort_level}
              onChange={level => patchRow(i, { effort_level: level })}
              reason={row.effort_reason}
            />
            {/* Read-only: why the tickets were split the way they were. touches
                is the breakdown's own claim about what it will change; depends_on
                (model-stated sequencing plus overlap edges added after parsing -
                see planMode.breakdown()) is why a ticket will wait its turn once
                created, not something to edit here. */}
            {row.touches.length > 0 && (
              <div className="flex flex-wrap gap-1">
                {row.touches.map(t => (
                  <span
                    key={t}
                    className="px-1.5 py-0.5 rounded bg-panel2 border border-bord text-[10.5px] font-mono text-muted"
                  >
                    {t}
                  </span>
                ))}
              </div>
            )}
            {row.depends_on.length > 0 && (
              <div className="text-[11.5px] text-faint">
                Waits for: {row.depends_on.map(j => rows[j]?.title || `task ${j + 1}`).join(', ')}
              </div>
            )}
          </div>
        ))}
        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          <span className="text-[12px] text-faint mr-auto">
            {keptCount} of {rows.length} selected
          </span>
          <Button onClick={onClose} disabled={!!busy}>
            Cancel
          </Button>
          <Button
            variant={develop ? 'default' : 'primary'}
            onClick={() => void create('create')}
            disabled={!!busy || !canCreate}
          >
            {busy === 'create' ? <Spinner /> : null} Create {keptCount} task{keptCount === 1 ? '' : 's'}
          </Button>
          {/* Workflow simplification plan, Phase 4: only a doc-born breakdown offers
              this - the whiteboard's own Create keeps its one-button shape. */}
          {docId != null && (
            <Button
              variant={develop ? 'default' : 'primary'}
              onClick={() => void create('start')}
              disabled={!!busy || !canCreate}
            >
              {busy === 'start' ? <Spinner /> : null} Create and start
            </Button>
          )}
          {/* docs/autopilot-plan.md, Chunk G1: creates the feature, arms Autopilot on
              it, and starts the tasks - the owner's "develop this feature", with the
              tickets reviewed first. */}
          <Button
            variant={develop ? 'primary' : 'default'}
            onClick={() => void create('develop')}
            disabled={!!busy || !canCreate}
            title="Create the feature, switch Autopilot on for it, and start its tasks. Friday confirms the hand-offs itself and asks you only when it cannot decide safely."
          >
            {busy === 'develop' ? <Spinner /> : <Zap size={13} className="shrink-0" fill="currentColor" />} Confirm and
            develop
          </Button>
        </div>
        {!project.project.auto_run && (
          <p className="text-[11.5px] text-faint text-right">
            Auto-run is off for this project. Confirm and develop turns it on so the tasks start.
          </p>
        )}
      </div>
    </Modal>
  );
}
