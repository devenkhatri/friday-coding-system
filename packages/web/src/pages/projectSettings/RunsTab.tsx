import { useOutletContext, useParams } from 'react-router-dom';
import { Play } from 'lucide-react';
import { api, type ProjectDetail } from '../../api';
import { Field, Select } from '../../ui';
import { Section } from '../../components/settings/SettingsShell';
import { useProjectAct } from './useProjectAct';
import ModelLadderSection from './ModelLadderSection';

// Choices for a cap; a value set by hand through the API that is not one of them
// is still shown, so the select never claims a cap that is not the real one.
function capOptions(preset: number[], current: number | null | undefined): number[] {
  return current != null && !preset.includes(current) ? [...preset, current].sort((a, b) => a - b) : preset;
}

const TURN_CAPS = [100, 250, 500, 1000, 2500, 5000];
const HOUR_CAPS = [1, 2, 4, 8, 24, 72];

// How this project's runs behave once a task reaches Ready or a plan is
// approved. Split out of General because it is a different question - not
// "what is this project" but "how eagerly does it work".
function RunsTab() {
  const { projectId } = useParams();
  const project = useOutletContext<ProjectDetail>();
  const act = useProjectAct();
  const isAdmin = project.project.role === 'admin';

  return (
    <Section id="runs" icon={<Play size={15} className="text-accent" />} title="Runs">
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <Field
          label="Auto-run from Ready"
          hint="When on, Friday starts the top Ready task whenever a slot is free. Also toggleable from the Tasks page."
        >
          <Select
            className="w-full"
            value={project.project.auto_run ? 'on' : 'off'}
            disabled={!isAdmin}
            onChange={e =>
              void act(() => api.patch(`/api/projects/${projectId}`, { auto_run: e.target.value === 'on' }), 'Saved')
            }
          >
            <option value="off">off - start tasks by hand</option>
            <option value="on">on - Ready is the machine's queue</option>
          </Select>
        </Field>
        <Field label="Max concurrent runs" hint="Slots for simultaneous agents; protects rate limits and spend.">
          <Select
            className="w-full"
            value={String(project.project.max_concurrent)}
            disabled={!isAdmin}
            onChange={e =>
              void act(
                () => api.patch(`/api/projects/${projectId}`, { max_concurrent: Number(e.target.value) }),
                'Saved',
              )
            }
          >
            {[1, 2, 3, 4, 5, 6, 8, 10].map(n => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Per-run budget" hint="A run that reaches this pauses and asks before spending more.">
          <Select
            className="w-full"
            value={String(project.project.max_run_cost)}
            disabled={!isAdmin}
            onChange={e =>
              void act(() => api.patch(`/api/projects/${projectId}`, { max_run_cost: Number(e.target.value) }), 'Saved')
            }
          >
            <option value="0">off - no ceiling</option>
            {[1, 2, 5, 10, 20, 50].map(n => (
              <option key={n} value={n}>
                ${n}
              </option>
            ))}
          </Select>
        </Field>
        <Field
          label="Auto Approve Plans"
          hint="When on, a workflow's plan stage skips manual approval: each open question is settled with its recommended answer and the run proceeds straight to implementation."
        >
          <Select
            className="w-full"
            value={project.project.auto_approve_plans ? 'on' : 'off'}
            disabled={!isAdmin}
            onChange={e =>
              void act(
                () => api.patch(`/api/projects/${projectId}`, { auto_approve_plans: e.target.value === 'on' }),
                'Saved',
              )
            }
          >
            <option value="off">off - a human approves every plan</option>
            <option value="on">on - approved plans, and their open questions, resolve automatically</option>
          </Select>
        </Field>
        <Field
          label="Default workflow"
          hint="New tasks start on it unless the ticket clearly asks for another one. Also what Start run uses on a task that has no workflow."
        >
          <Select
            className="w-full"
            value={String(project.project.default_workflow_id ?? '')}
            disabled={!isAdmin || project.workflows.length === 0}
            onChange={e =>
              void act(
                () =>
                  api.patch(`/api/projects/${projectId}`, {
                    default_workflow_id: e.target.value ? Number(e.target.value) : null,
                  }),
                'Saved',
              )
            }
          >
            <option value="">Friday picks (Feature when the project has it)</option>
            {project.workflows.map(w => (
              <option key={w.id} value={w.id}>
                {w.name}
              </option>
            ))}
          </Select>
        </Field>
        <Field
          label="Merge method"
          hint="How a pull request lands when Friday merges it (Merge All, and auto-merge). Squash keeps one commit per task on the base branch."
        >
          <Select
            className="w-full"
            value={project.project.merge_method ?? 'squash'}
            disabled={!isAdmin}
            onChange={e =>
              void act(() => api.patch(`/api/projects/${projectId}`, { merge_method: e.target.value }), 'Saved')
            }
          >
            <option value="squash">squash - one commit per task</option>
            <option value="merge">merge - a merge commit, keeps every commit</option>
            <option value="rebase">rebase - replay the commits, no merge commit</option>
          </Select>
        </Field>
        <Field
          label="Auto-merge"
          hint="When on, a task that reaches Review with its last check passed and evidence attached is merged by Friday into the repository's base branch, after a second look that leaves it for a person when unsure. The pull request stays as the record. Also toggleable from the Tasks page."
        >
          <Select
            className="w-full"
            value={project.project.auto_merge ? 'on' : 'off'}
            disabled={!isAdmin}
            onChange={e =>
              void act(() => api.patch(`/api/projects/${projectId}`, { auto_merge: e.target.value === 'on' }), 'Saved')
            }
          >
            <option value="off">off - a person merges every pull request</option>
            <option value="on">on - Friday merges a finished task when it is sure</option>
          </Select>
        </Field>
        <Field
          label="Feature turn cap"
          hint="The most agent turns one feature may use across all its tasks. Past it, Autopilot makes no further decisions on that feature and leaves each for a person, with the reason on the timeline."
        >
          <Select
            className="w-full"
            value={String(project.project.autopilot_max_turns ?? '')}
            disabled={!isAdmin}
            onChange={e =>
              void act(
                () =>
                  api.patch(`/api/projects/${projectId}`, {
                    autopilot_max_turns: e.target.value ? Number(e.target.value) : null,
                  }),
                'Saved',
              )
            }
          >
            <option value="">off - no cap</option>
            {capOptions(TURN_CAPS, project.project.autopilot_max_turns).map(n => (
              <option key={n} value={n}>
                {n.toLocaleString('en-US')} {n === 1 ? 'turn' : 'turns'}
              </option>
            ))}
          </Select>
        </Field>
        <Field
          label="Feature time cap"
          hint="The most wall-clock hours one feature may run, counted from its first run. Past it, Autopilot makes no further decisions on that feature."
        >
          <Select
            className="w-full"
            value={String(project.project.autopilot_max_hours ?? '')}
            disabled={!isAdmin}
            onChange={e =>
              void act(
                () =>
                  api.patch(`/api/projects/${projectId}`, {
                    autopilot_max_hours: e.target.value ? Number(e.target.value) : null,
                  }),
                'Saved',
              )
            }
          >
            <option value="">off - no cap</option>
            {capOptions(HOUR_CAPS, project.project.autopilot_max_hours).map(n => (
              <option key={n} value={n}>
                {n} {n === 1 ? 'hour' : 'hours'}
              </option>
            ))}
          </Select>
        </Field>
      </div>
      <div className="text-[12.5px] text-muted mt-3">
        Total agent spend in this project: <b className="text-ink">${project.spend.toFixed(2)}</b>
      </div>
    </Section>
  );
}

// The tab is two sections: how eagerly this project works, and what its stages
// run as.
export default function Runs() {
  return (
    <>
      <RunsTab />
      <ModelLadderSection />
    </>
  );
}
