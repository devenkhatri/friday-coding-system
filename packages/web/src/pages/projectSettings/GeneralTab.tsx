import { useState } from 'react';
import { useOutletContext, useParams } from 'react-router-dom';
import { Copy, FolderGit2 } from 'lucide-react';
import { api, type ProjectDetail } from '../../api';
import { Button, Field, Input, toastError, useToast } from '../../ui';
import { Section } from '../../components/settings/SettingsShell';
import { useProjectAct } from './useProjectAct';

export default function GeneralTab() {
  const { projectId } = useParams();
  const project = useOutletContext<ProjectDetail>();
  const act = useProjectAct();
  const toast = useToast();
  const isAdmin = project.project.role === 'admin';

  const [name, setName] = useState(project.project.name);
  const [prefix, setPrefix] = useState(project.project.prefix ?? '');

  return (
    <Section id="general" icon={<FolderGit2 size={15} className="text-accent" />} title="General">
      <div className="flex gap-2 items-end">
        <Field label="Project name">
          <Input value={name} onChange={e => setName(e.target.value)} disabled={!isAdmin} />
        </Field>
        {isAdmin && (
          <Button
            onClick={() => void act(() => api.patch(`/api/projects/${projectId}`, { name }), 'Project renamed')}
            disabled={name === project.project.name}
          >
            Rename
          </Button>
        )}
      </div>
      <div className="flex gap-2 items-end mt-3">
        <Field label="Task prefix" hint="Tasks display as PREFIX-1, PREFIX-2... Leave blank to show bare #1, #2.">
          <Input
            value={prefix}
            onChange={e => setPrefix(e.target.value.toUpperCase())}
            disabled={!isAdmin}
            placeholder="e.g. FRI"
            maxLength={10}
          />
        </Field>
        {isAdmin && (
          <Button
            onClick={() => void act(() => api.patch(`/api/projects/${projectId}`, { prefix }), 'Prefix saved')}
            disabled={prefix === (project.project.prefix ?? '')}
          >
            Save
          </Button>
        )}
      </div>
      <div className="mt-4">
        <Field
          label="Project folder"
          hint="Chosen when the project was created; repos are cloned here and the project's memory lives here."
        >
          {/* A path is long and has no spaces to break on, so it wraps anywhere
              instead of clipping in a one-line input, at every width. */}
          <div className="flex items-start gap-2">
            <div
              data-testid="project-folder"
              title={project.project.path}
              className="min-w-0 flex-1 px-3 py-2 rounded-lg bg-bg border border-bord2 font-mono text-[12px] break-all select-all"
            >
              {project.project.path}
            </div>
            <Button
              variant="ghost"
              aria-label="Copy project folder path"
              onClick={() =>
                void navigator.clipboard
                  .writeText(project.project.path)
                  .then(() => toast('Path copied to clipboard'), toastError)
              }
            >
              <Copy size={14} />
            </Button>
          </div>
        </Field>
      </div>
    </Section>
  );
}
