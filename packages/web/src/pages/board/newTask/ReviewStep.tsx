import { useState } from 'react';
import { ChevronDown, ChevronRight, GitBranch, Pencil, Play, Plus, Sparkles, Zap } from 'lucide-react';
import { PRIORITIES, type ProjectDetail } from '../../../api';
import { Badge, Button, Field, Input, MarkdownView, Select, Textarea } from '../../../ui';
import { ConnectedTools } from '../../../components/ConnectedTools';
import { PromptBox } from '../../../components/PromptBox';
import { EffortChips } from '../../../components/EffortChips';
import { AutopilotSwitch } from '../../../components/AutopilotSwitch';
import type { NewTaskForm } from './useNewTaskForm';
import { RepositoriesField } from './RepositoriesField';

// The ticket, before it exists. A document rather than a form: the title as one line,
// the description as the document it will be, and only the two fields worth a second
// look on the way past. Everything else is one press away, and stays editable on the
// ticket afterwards. Repositories are Friday's concern, not a third field here: they
// live under More options, and only as an explicit override.

export function ReviewStep({
  project,
  form,
  busy,
  pending,
  fromAgent,
  editing,
  onEditingChange,
  onImprove,
  onRedraft,
  onClose,
  onSave,
  onStart,
  onDevelop,
  onStartAnother,
  siblings,
}: {
  project: ProjectDetail;
  form: NewTaskForm;
  busy: boolean;
  // Which of the two create buttons is in flight, so only that one reads back its
  // own verb rather than both going generic at once.
  pending: 'start' | 'save' | 'develop' | null;
  // The words on screen are the agent's, so the banner says so and the description
  // opens as the document it wrote rather than as an editor.
  fromAgent: boolean;
  editing: boolean;
  onEditingChange: (editing: boolean) => void;
  onImprove: () => void;
  // Redraft: like Improve with AI, but pointed at what the human found wrong
  // with the draft on screen rather than just rerunning it as it stands.
  onRedraft: (feedback: string) => void;
  onClose: () => void;
  onSave: () => void;
  onStart: () => void;
  // docs/autopilot-plan.md, Chunk G1: break the drafted ticket down into a feature
  // and review the proposed tasks. Undefined for a subtask dialog - a subtask is
  // never an umbrella.
  onDevelop?: () => void;
  // Starts a second, unrelated ticket without leaving the dialog: clears this one
  // (an AI draft behind it is only detached, not deleted) and returns to a blank
  // Ask step. Undefined for the subtask dialog, which does not offer this yet.
  onStartAnother?: () => void;
  // Product tasks plan, Phase 5a: the parent's existing subtasks, to pick this
  // one's "Waits for" from. Only ever passed for a subtask dialog (parentId
  // set); absent, or empty, hides the field - nothing to depend on yet.
  siblings?: { id: number; title: string }[];
}) {
  const [more, setMore] = useState(false);
  const [feedback, setFeedback] = useState('');

  // Not cleared here: a failed request leaves the note in place to retry, and a
  // successful one moves this dialog to Drafting - unmounting this step - so
  // the field is blank again the next time a draft comes back for review.
  const redraft = () => {
    const text = feedback.trim();
    if (text) onRedraft(text);
  };

  // Starting needs somewhere to run: a project with no repository can never
  // satisfy the press, so the button says so up front rather than after a
  // request fails. A project with no workflows is fine - Dynamic always works.
  const startDisabledReason = project.repos.length === 0 ? 'Add a repository to the project first' : null;

  return (
    <>
      <div className="rounded-lg bg-accent-soft border border-accent/25 px-3 py-2 space-y-2">
        <div className="flex items-center gap-3">
          <span className="text-[12px] text-muted leading-snug flex-1">
            {fromAgent
              ? 'Friday drafted this from your words. Nothing is created yet.'
              : 'Write the gist; Improve with AI can turn it into a full ticket.'}
          </span>
          <ConnectedTools projectId={project.project.id} />
          <Button
            size="sm"
            className="shrink-0 whitespace-nowrap"
            onClick={onImprove}
            disabled={busy || (!form.title.trim() && !form.description.trim())}
            title="Hand this back to Friday for a rewrite. Nothing is created until you press Save for later or Start working."
          >
            <Sparkles size={13} className="shrink-0" />
            Improve with AI
          </Button>
        </div>
        {fromAgent && (
          <div className="space-y-1.5">
            <Textarea
              rows={2}
              value={feedback}
              onChange={e => setFeedback(e.target.value)}
              placeholder="What should be different?"
              aria-label="What should be different"
              className="text-[12.5px]"
            />
            <div className="flex justify-end">
              <Button size="sm" onClick={redraft} disabled={busy || !feedback.trim()}>
                <Sparkles size={13} className="shrink-0" />
                Redraft
              </Button>
            </div>
          </div>
        )}
      </div>

      <Input
        autoFocus={!fromAgent}
        aria-label="Title"
        value={form.title}
        onChange={e => form.setTitle(e.target.value)}
        placeholder="What should be done?"
        className="w-full text-[14px]"
      />

      {/* The description is a document by default - that is how it reads to whoever
          checks it - and only becomes the raw editor when there is something to fix.
          The PromptBox stays mounted around both, so attached files never disappear. */}
      <div>
        <div className="flex items-center gap-2 mb-1.5">
          <label
            htmlFor="new-task-description"
            className="text-[11.5px] font-medium text-muted uppercase tracking-wide"
          >
            Description
          </label>
          <span className="flex-1" />
          {editing ? (
            <Button size="sm" variant="ghost" onClick={() => onEditingChange(false)}>
              Done
            </Button>
          ) : (
            <Button size="sm" variant="ghost" onClick={() => onEditingChange(true)}>
              <Pencil size={12} className="shrink-0" />
              Edit
            </Button>
          )}
        </div>
        <PromptBox
          id="new-task-description"
          ariaLabel="Description"
          minRows={10}
          maxRows={14}
          value={form.description}
          onChange={form.setDescription}
          target={{ bucket: form.bucket }}
          textareaClassName="font-mono text-[12.5px] leading-relaxed"
          attachLabel="Attach a screenshot, PDF or file"
          placeholder={'## Context\n\n## Acceptance criteria\n- ...'}
          preview={
            editing ? undefined : (
              /* Sized so the buttons at the foot stay on screen: the Modal caps itself
                 at 82vh, and everything around this box adds up to about 440px, so the
                 document scrolls inside its own frame rather than pushing Save and
                 Start working below the fold. */
              <div className="min-h-32 max-h-[calc(82vh-440px)] overflow-y-auto text-ink px-3.5 py-2.5 mb-1.5 border-b border-bord">
                {form.description.trim() ? (
                  <MarkdownView text={form.description.trim()} mode="preview" />
                ) : (
                  <span className="text-[13px] text-faint">Nothing written yet. Press Edit and describe the work.</span>
                )}
              </div>
            )
          }
        />
        {editing && (
          <div className="text-[12px] text-faint mt-1">
            Markdown. This is what an agent is handed: context, acceptance criteria, constraints.
          </div>
        )}
      </div>

      {fromAgent && (
        <div className="text-[12px] text-muted">What Friday chose. Change any of them if it read you wrong.</div>
      )}
      <div className="grid grid-cols-2 gap-3">
        <Field label="Workflow" hint={form.workflows.length === 0 ? 'No workflows yet.' : undefined}>
          <Select
            className="w-full"
            aria-label="Workflow"
            value={form.workflowId}
            onChange={e => form.setWorkflowId(e.target.value)}
          >
            <option value="">Dynamic (no workflow)</option>
            {form.workflows.map(w => (
              <option key={w.id} value={w.id}>
                {w.name}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Priority">
          <Select
            className="w-full"
            aria-label="Priority"
            value={form.priority}
            onChange={e => form.setPriority(e.target.value)}
          >
            {PRIORITIES.map(p => (
              <option key={p}>{p}</option>
            ))}
          </Select>
        </Field>
        {/* Beside priority, and the full width under it: the level is three
            chips, and the drafter's one-line reason sits under them. Editable
            here, and still editable on the ticket's rail afterwards. */}
        {/* Not a <Field>: that renders a <label>, which would take the chips'
            own names away from them. Same styling, a plain heading. */}
        <div className="col-span-2">
          <div className="text-[11.5px] font-medium text-muted mb-1.5 uppercase tracking-wide">Effort</div>
          <EffortChips value={form.effortLevel} onChange={form.setEffortLevel} reason={form.effortReason} />
        </div>
      </div>

      {/* Nobody fills these in on the way to a first run, and they all stay editable on
          the ticket, so they are folded away rather than asked for. */}
      <div>
        <button
          type="button"
          aria-expanded={more}
          onClick={() => setMore(m => !m)}
          className="inline-flex items-center gap-1 text-[12px] text-muted hover:text-ink transition-colors"
        >
          {more ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          More options
        </button>
        {more && (
          <div className="mt-2.5 space-y-3">
            <Field label="Assignee">
              <Select
                className="w-full"
                aria-label="Assignee"
                value={form.assignee}
                onChange={e => form.setAssignee(e.target.value)}
              >
                <option value="">Unassigned</option>
                {project.members.map(m => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
              </Select>
            </Field>
            {project.labels.length > 0 && (
              <Field label="Labels">
                <div className="flex flex-wrap gap-1.5">
                  {project.labels.map(l => (
                    <button
                      key={l.id}
                      type="button"
                      onClick={() =>
                        form.setLabelIds(ids => (ids.includes(l.id) ? ids.filter(x => x !== l.id) : [...ids, l.id]))
                      }
                      className="transition-opacity"
                      style={{ opacity: form.labelIds.includes(l.id) ? 1 : 0.42 }}
                    >
                      <Badge color={l.color} soft>
                        {l.name}
                      </Badge>
                    </button>
                  ))}
                </div>
              </Field>
            )}
            <RepositoriesField project={project} form={form} />
            {siblings && siblings.length > 0 && (
              <Field label="Waits for" hint="This subtask starts only once the ones you pick here are done.">
                <div className="flex flex-wrap gap-1.5 pt-0.5">
                  {siblings.map(s => {
                    const active = form.dependsOn.includes(s.id);
                    return (
                      <button
                        key={s.id}
                        type="button"
                        onClick={() =>
                          form.setDependsOn(ids => (active ? ids.filter(x => x !== s.id) : [...ids, s.id]))
                        }
                        className={`inline-flex items-center gap-1 px-2 h-7 rounded-md text-[12px] font-medium border transition-colors ${
                          active
                            ? 'bg-accent text-accent-fg border-accent'
                            : 'bg-panel2 text-muted border-bord hover:text-ink'
                        }`}
                      >
                        {s.title}
                      </button>
                    );
                  })}
                </div>
              </Field>
            )}
          </div>
        )}
      </div>

      {/* Autopilot (task #122) sits beside the buttons it changes the meaning
          of: with it on, the primary press starts the task hands-off, and a
          ticket saved for later keeps the switch for whoever presses play. */}
      <div className="flex items-start gap-3 pt-1 flex-wrap">
        <div className="flex-1 min-w-[240px]">
          <AutopilotSwitch
            value={form.autopilot}
            onChange={form.setAutopilot}
            disabled={busy}
            driving={form.autopilot === null ? form.driven : undefined}
            drivingBy="project"
            pausedReason={form.autopilot === null ? project.project.autopilot_paused_reason : null}
          />
        </div>
        <div data-testid="review-actions" className="flex flex-wrap justify-end gap-2 max-w-full">
          {onStartAnother && (
            <Button
              variant="ghost"
              onClick={onStartAnother}
              disabled={busy}
              title="Discard this ticket and start a fresh, blank one without leaving the dialog."
            >
              <Plus size={13} className="shrink-0" />
              Start another
            </Button>
          )}
          <Button onClick={onClose} title="Discard this ticket without creating anything.">
            Cancel
          </Button>
          <Button
            onClick={onSave}
            disabled={!form.title.trim() || busy}
            title="Create the ticket in Backlog. Nothing runs until you press play on it."
          >
            {pending === 'save' ? 'Saving...' : 'Save for later'}
          </Button>
          {onDevelop && (
            <Button
              onClick={onDevelop}
              disabled={!form.title.trim() || busy}
              title="Break this ticket down into a feature: Friday proposes the tasks, you review them, and Confirm and develop runs them on Autopilot."
            >
              <GitBranch size={13} className="shrink-0" />
              {pending === 'develop' ? 'Breaking it down...' : 'Develop as a feature'}
            </Button>
          )}
          <Button
            variant="primary"
            onClick={onStart}
            disabled={!form.title.trim() || busy || !!startDisabledReason}
            title={
              startDisabledReason ??
              (form.driven
                ? 'Create the ticket and start an agent on it right away. Friday confirms every hand-off itself and asks you only when it cannot decide safely.'
                : 'Create the ticket and start an agent on it right away.')
            }
          >
            {form.driven ? (
              <Zap size={13} className="shrink-0" fill="currentColor" />
            ) : (
              <Play size={13} className="shrink-0" fill="currentColor" />
            )}
            {pending === 'start' ? 'Starting...' : form.driven ? 'Start on Autopilot' : 'Start working'}
          </Button>
        </div>
      </div>
    </>
  );
}
