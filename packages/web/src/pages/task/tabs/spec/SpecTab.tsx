import { useEffect, useRef, useState } from 'react';
import { FileText, History, Paperclip, Pencil } from 'lucide-react';
import { Badge, Button, MarkdownView, Textarea, ViewModeToggle, type ViewMode } from '../../../../ui';
import { AttachmentStrip } from '../../../../components/Attachments';
import { SpecHistoryModal } from '../../SpecHistory';
import type { TabProps } from '../types';
import { SectionTitle } from './parts';
import { FeatureSection } from '../../decisions/FeatureSection';
import { ProposedTasks } from './ProposedTasks';
import { Subtasks } from './Subtasks';
import { Updates } from './Updates';

// The ask as the person wrote it, with everything added since underneath, then
// the tickets that describe what this task is (docs/task-tabs-plan.md, "Spec
// tab"). This is the record of the ask, not the place to drive the task - the
// composer stays on Chat - so nothing here changes on the server beyond the
// spec's own text and the subtask/dependency actions it already had on the
// Details sheet.
export function SpecTab({ data, project, patch, onOpenTask, onNewSubtask, depsByTask, anchor }: TabProps) {
  const { task } = data;
  const [editing, setEditing] = useState(false);
  const [desc, setDesc] = useState(task.description);
  const [mode, setMode] = useState<ViewMode>('preview');
  const [historyOpen, setHistoryOpen] = useState(false);
  useEffect(() => setDesc(task.description), [task.description]);

  // One version is where the task started, not a change yet, so there is
  // nothing to look back through until the second (same rule as AskCard.tsx).
  const hasHistory = (task.spec_version ?? 0) > 1;
  // What was asked for, never what a run produced - that lives on Evidence.
  const inputFiles = (data.attachments ?? []).filter(a => a.kind !== 'evidence');

  const rootRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!anchor) return;
    rootRef.current?.querySelector(`[data-anchor="${anchor}"]`)?.scrollIntoView({ block: 'start' });
    // Once after render for this anchor, same as every other tab in the
    // contract (tabs/types.ts).
  }, [anchor]);

  const save = async () => {
    await patch({ description: desc });
    setEditing(false);
  };

  return (
    <div ref={rootRef} className="max-w-[760px]">
      {/* docs/autopilot-plan.md, Chunk G2: a feature's page opens on the feature -
          its plan, its tasks in order, what Autopilot decided, what it has spent. */}
      {!task.parent_id && data.subtasks.length > 0 && (
        <FeatureSection
          taskId={task.id}
          projectId={project.project.id}
          prefix={project.project.prefix}
          onOpenTask={onOpenTask}
        />
      )}

      {inputFiles.length > 0 && (
        <section className="mb-6">
          <SectionTitle icon={<Paperclip size={12} />}>Attached</SectionTitle>
          <AttachmentStrip items={inputFiles} />
        </section>
      )}

      <section className="mb-6">
        <SectionTitle
          icon={<FileText size={12} />}
          right={
            <div className="flex items-center gap-2">
              {hasHistory && (
                <>
                  <Badge>v{task.spec_version}</Badge>
                  <button
                    onClick={() => setHistoryOpen(true)}
                    className="text-faint hover:text-ink transition-colors inline-flex items-center gap-1 text-[12px]"
                  >
                    <History size={11} /> History
                  </button>
                </>
              )}
              {!editing && (
                <>
                  <ViewModeToggle mode={mode} onChange={setMode} label="Spec view mode" />
                  <button
                    onClick={() => setEditing(true)}
                    className="text-faint hover:text-ink transition-colors inline-flex items-center gap-1 text-[12px]"
                  >
                    <Pencil size={11} /> Edit
                  </button>
                </>
              )}
            </div>
          }
        >
          Spec
        </SectionTitle>
        {editing ? (
          <div>
            <Textarea
              rows={9}
              value={desc}
              onChange={e => setDesc(e.target.value)}
              autoFocus
              aria-label="What you asked for"
              className="text-[14px] leading-relaxed"
            />
            <div className="flex justify-end gap-2 mt-2">
              <Button
                size="sm"
                onClick={() => {
                  setEditing(false);
                  setDesc(task.description);
                }}
              >
                Cancel
              </Button>
              <Button size="sm" variant="primary" onClick={() => void save()}>
                Save spec
              </Button>
            </div>
          </div>
        ) : (
          <div className="text-ink bg-panel2 border border-bord rounded-xl px-4.5 py-3.5">
            {task.description.trim() ? (
              <MarkdownView text={task.description.trim()} mode={mode} />
            ) : (
              <span className="text-[14px] leading-relaxed text-faint">
                Empty. Agents build exactly what is written here - give them context, acceptance criteria, and
                constraints.
              </span>
            )}
          </div>
        )}
      </section>

      <Updates taskId={task.id} updates={data.updates} />

      {historyOpen && <SpecHistoryModal taskId={task.id} onClose={() => setHistoryOpen(false)} />}

      {!task.parent_id && data.subtasks.length > 0 && (
        <ProposedTasks taskId={task.id} prefix={project.project.prefix} />
      )}

      <Subtasks
        data={data}
        project={project}
        onOpenTask={onOpenTask}
        onNewSubtask={onNewSubtask}
        depsByTask={depsByTask}
      />
    </div>
  );
}
