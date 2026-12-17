import { Sparkles } from 'lucide-react';
import type { ProjectDetail } from '../../../api';
import { Button, Field } from '../../../ui';
import { ConnectedTools } from '../../../components/ConnectedTools';
import { PromptBox } from '../../../components/PromptBox';
import { AutopilotSwitch } from '../../../components/AutopilotSwitch';
import type { NewTaskForm } from './useNewTaskForm';

// The first thing a new ticket asks: one box, in the person's own words. Everything
// the old form wanted - a title, a spec, a workflow, a repository - is what Friday
// works out from this and shows back for checking.

export function AskStep({
  project,
  form,
  busy,
  onGenerate,
  onWriteItMyself,
  onClose,
}: {
  project: ProjectDetail;
  form: NewTaskForm;
  busy: boolean;
  onGenerate: () => void;
  onWriteItMyself: () => void;
  onClose: () => void;
}) {
  return (
    <>
      <Field
        label="What do you want done?"
        hint="Say it in your own words. Friday reads the project and writes the ticket; you check it before anything starts."
      >
        <PromptBox
          autoFocus
          minRows={7}
          maxRows={16}
          value={form.description}
          onChange={form.setDescription}
          target={{ bucket: form.bucket }}
          ariaLabel="What do you want done?"
          placeholder="e.g. login fails silently when the session cookie expires - it should send people back to the login page with a message"
        />
      </Field>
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
        <div className="flex items-center gap-2 shrink-0">
          <ConnectedTools projectId={project.project.id} />
          {/* Still here for the people who would rather write the ticket themselves;
              it is a way out of this box, not a mode to choose before typing. */}
          <Button variant="ghost" onClick={onWriteItMyself}>
            Write it myself
          </Button>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            onClick={onGenerate}
            disabled={busy || !form.description.trim()}
            title="Friday writes the whole ticket from this. Nothing is created until you have read it and pressed Save for later or Start working."
          >
            <Sparkles size={13} className="shrink-0" />
            Generate with AI
          </Button>
        </div>
      </div>
    </>
  );
}
