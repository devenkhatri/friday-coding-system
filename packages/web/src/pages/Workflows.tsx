import { useState } from 'react';
import { Link, useNavigate, useOutletContext, useParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, Upload, Download, Trash2, GitBranch, Store, UserRound, Package, Copy } from 'lucide-react';
import { api, type ProjectDetail, type Workflow } from '../api';
import { PipelineChips } from '../components/PipelineChips';
import { Badge, Button, EmptyState, Modal, Spinner, Textarea, timeAgo, toastError } from '../ui';

const SOURCE_META: Record<string, { icon: React.ReactNode; label: string; color: string }> = {
  builtin: { icon: <Package size={10} />, label: 'builtin', color: 'var(--muted)' },
  custom: { icon: <UserRound size={10} />, label: 'custom', color: 'var(--accent)' },
  marketplace: { icon: <Store size={10} />, label: 'marketplace', color: 'var(--green)' },
};

export default function Workflows() {
  const { projectId } = useParams();
  const project = useOutletContext<ProjectDetail>();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [importOpen, setImportOpen] = useState(false);
  const [yamlText, setYamlText] = useState('');
  const [importErr, setImportErr] = useState('');

  const { data, isLoading } = useQuery<{ workflows: Workflow[] }>({
    queryKey: ['workflows', projectId],
    queryFn: () => api.get(`/api/projects/${projectId}/workflows`),
  });

  const isAdmin = project.project.role === 'admin';

  const remove = async (w: Workflow) => {
    if (!confirm(`Delete the "${w.name}" workflow? Past runs keep their own copy.`)) return;
    try {
      await api.del(`/api/projects/${projectId}/workflows/${w.id}`);
      void qc.invalidateQueries();
    } catch (err) {
      toastError(err);
    }
  };

  // A copy to edit, saved right away so it shows in the list and can be
  // renamed in the editor like any other.
  const duplicate = async (w: Workflow) => {
    try {
      const copy = await api.post<Workflow>(`/api/projects/${projectId}/workflows`, {
        definition: { ...w.definition, name: `${w.name} copy`.slice(0, 60) },
      });
      void qc.invalidateQueries();
      navigate(`/projects/${projectId}/workflows/${copy.id}`);
    } catch (err) {
      toastError(err);
    }
  };

  const importYaml = async () => {
    setImportErr('');
    try {
      const w = await api.post<Workflow>(`/api/projects/${projectId}/workflows`, { yaml: yamlText });
      void qc.invalidateQueries();
      setImportOpen(false);
      setYamlText('');
      navigate(`/projects/${projectId}/workflows/${w.id}`);
    } catch (err) {
      setImportErr(err instanceof Error ? err.message : 'Something went wrong');
    }
  };

  if (isLoading || !data)
    return (
      <div className="flex-1 flex items-center justify-center">
        <Spinner />
      </div>
    );

  return (
    <div className="flex-1 overflow-y-auto">
      <div className="max-w-[860px] mx-auto px-6 py-6">
        <div className="flex items-center justify-between mb-5">
          <div>
            <h2 className="text-[17px] font-semibold text-ink-strong">Workflows</h2>
            <p className="text-[13px] text-muted mt-0.5">Recipes that tell agents how to execute each kind of task.</p>
          </div>
          {isAdmin && (
            <div className="flex gap-2">
              <Button onClick={() => setImportOpen(true)}>
                <Upload size={13} /> Import YAML
              </Button>
              <Button variant="primary" onClick={() => navigate(`/projects/${projectId}/workflows/new`)}>
                <Plus size={13} /> New workflow
              </Button>
            </div>
          )}
        </div>

        {data.workflows.length === 0 ? (
          <EmptyState icon={<GitBranch size={26} />} title="No workflows">
            Create one, or import from the Marketplace.
          </EmptyState>
        ) : (
          <div className="space-y-2.5">
            {data.workflows.map(w => {
              const src = SOURCE_META[w.source] ?? SOURCE_META.custom;
              return (
                <div
                  key={w.id}
                  className="bg-panel border border-bord rounded-xl px-4 py-3.5 hover:border-accent/50 transition-colors group"
                >
                  <div className="flex items-center gap-2.5">
                    <Link
                      to={`/projects/${projectId}/workflows/${w.id}`}
                      className="text-[14.5px] font-semibold text-ink-strong hover:text-accent transition-colors"
                    >
                      {w.name}
                    </Link>
                    <Badge color={src.color} soft>
                      {src.icon} {src.label}
                    </Badge>
                    <span className="text-[11.5px] text-faint">updated {timeAgo(w.updated_at)}</span>
                    {w.tasks != null && w.tasks > 0 && (
                      <span className="text-[11.5px] text-faint">
                        · used by {w.tasks} task{w.tasks === 1 ? '' : 's'}
                      </span>
                    )}
                    <span className="flex-1" />
                    <a
                      href={`/api/projects/${projectId}/workflows/${w.id}/yaml`}
                      download
                      title="Export YAML"
                      className="hover-fade text-faint hover:text-ink"
                    >
                      <Download size={14} />
                    </a>
                    {isAdmin && w.definition && (
                      <button
                        onClick={() => void duplicate(w)}
                        title="Duplicate"
                        aria-label={`Duplicate ${w.name}`}
                        className="text-faint hover:text-ink transition-colors opacity-0 group-hover:opacity-100"
                      >
                        <Copy size={14} />
                      </button>
                    )}
                    {isAdmin && (
                      <button
                        onClick={() => void remove(w)}
                        title="Delete"
                        aria-label={`Delete ${w.name}`}
                        className="text-faint hover:text-danger transition-colors opacity-0 group-hover:opacity-100"
                      >
                        <Trash2 size={14} />
                      </button>
                    )}
                  </div>
                  {w.description && <p className="text-[12.5px] text-muted mt-1 leading-relaxed">{w.description}</p>}
                  {w.definition && (
                    <div className="mt-2.5">
                      <PipelineChips stages={w.definition.stages} />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      <Modal open={importOpen} onClose={() => setImportOpen(false)} title="Import workflow YAML" width={640}>
        <Textarea
          rows={14}
          value={yamlText}
          onChange={e => setYamlText(e.target.value)}
          placeholder={'name: My Workflow\ndescription: ...\nstages:\n  - id: implement\n    prompt: |\n      ...'}
          className="font-mono text-[12px]!"
        />
        {importErr && <div className="text-[13px] text-danger mt-2">{importErr}</div>}
        <div className="flex justify-end gap-2 mt-3">
          <Button onClick={() => setImportOpen(false)}>Cancel</Button>
          <Button variant="primary" onClick={() => void importYaml()} disabled={!yamlText.trim()}>
            Import
          </Button>
        </div>
      </Modal>
    </div>
  );
}
