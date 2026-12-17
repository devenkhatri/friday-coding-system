import { useOutletContext, useNavigate, useParams } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { Database, Trash2 } from 'lucide-react';
import { api, type ProjectDetail } from '../../api';
import { ExportProjectButton, ImportProjectButton } from '../../components/Portability';
import { Button, toastError } from '../../ui';
import { Section } from '../../components/settings/SettingsShell';

export default function DataTab() {
  const { projectId } = useParams();
  const project = useOutletContext<ProjectDetail>();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const isAdmin = project.project.role === 'admin';

  if (!isAdmin) return null;

  return (
    <>
      <Section
        id="data"
        icon={<Database size={15} className="text-accent" />}
        title="Export and import"
        sub="Take this project to another Friday, or bring one in. An export is a single JSON file: settings, workflows, labels, memory, and - if you want them - every task with its plans and evidence."
      >
        <div className="space-y-3">
          <ExportProjectButton projectId={project.project.id} name={project.project.name} />
          <div className="pt-1 border-t border-bord flex items-center gap-2.5 flex-wrap">
            <ImportProjectButton />
            <span className="text-[12px] text-faint">Creates a new project here; it never merges into this one.</span>
          </div>
        </div>
      </Section>

      <Section icon={<Trash2 size={15} className="text-danger" />} title="Danger zone">
        <Button
          variant="danger"
          onClick={() => {
            if (!confirm(`Delete project "${project.project.name}" from Friday? Files on disk are kept.`)) return;
            void (async () => {
              try {
                await api.del(`/api/projects/${projectId}`);
                void qc.invalidateQueries();
                navigate('/');
              } catch (err) {
                toastError(err);
              }
            })();
          }}
        >
          Delete project
        </Button>
      </Section>
    </>
  );
}
