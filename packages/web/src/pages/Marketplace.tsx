import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { Store, Download, Eye, Search } from 'lucide-react';
import { api, type MarketplaceEntry, type WorkflowDef } from '../api';
import { Badge, Button, EmptyState, Input, Modal, Select, Spinner, toastError, useToast } from '../ui';
import { PipelineChips } from '../components/PipelineChips';
import { useDashboardData } from '../layout/AppShell';
import { useUser } from '../App';

export default function Marketplace() {
  const user = useUser();
  const toast = useToast();
  const { data: dash } = useDashboardData();
  const [search, setSearch] = useState('');
  const [tag, setTag] = useState('');
  const [preview, setPreview] = useState<{ entry: MarketplaceEntry; def: WorkflowDef; yaml: string } | null>(null);
  const [importFor, setImportFor] = useState<MarketplaceEntry | null>(null);
  const [projectId, setProjectId] = useState('');
  const [busy, setBusy] = useState(false);

  const { data, isLoading, error } = useQuery<{ url: string | null; entries: MarketplaceEntry[] }>({
    queryKey: ['marketplace'],
    queryFn: () => api.get('/api/marketplace'),
    retry: false,
  });

  const tags = useMemo(() => [...new Set((data?.entries ?? []).flatMap(e => e.tags))].sort(), [data]);
  const filtered = useMemo(() => {
    let list = data?.entries ?? [];
    if (tag) list = list.filter(e => e.tags.includes(tag));
    if (search.trim()) {
      const q = search.toLowerCase();
      list = list.filter(
        e =>
          e.name.toLowerCase().includes(q) ||
          e.description.toLowerCase().includes(q) ||
          e.author.toLowerCase().includes(q),
      );
    }
    return list;
  }, [data, tag, search]);

  const openPreview = async (entry: MarketplaceEntry) => {
    try {
      const r = await api.post<{ definition: WorkflowDef; yaml: string }>('/api/marketplace/preview', {
        file: entry.file,
      });
      setPreview({ entry, def: r.definition, yaml: r.yaml });
    } catch (err) {
      toastError(err);
    }
  };

  const doImport = async () => {
    if (!importFor || !projectId) return;
    setBusy(true);
    try {
      await api.post('/api/marketplace/import', {
        file: importFor.file,
        id: importFor.id,
        project_id: Number(projectId),
      });
      toast(`"${importFor.name}" imported`);
      setImportFor(null);
    } catch (err) {
      toastError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex-1 overflow-y-auto">
      <div className="max-w-[960px] mx-auto px-6 py-7">
        <div className="flex items-center gap-2.5 mb-1">
          <Store size={18} className="text-accent" />
          <h1 className="text-[19px] font-bold text-ink-strong tracking-tight">Workflow Marketplace</h1>
        </div>
        <p className="text-[13px] text-muted mb-6">
          Community-published workflows. Import one into a project, then adapt it to your needs.
        </p>

        {isLoading && (
          <div className="py-16 flex justify-center">
            <Spinner />
          </div>
        )}

        {!isLoading && (!data?.url || error) && (
          <div className="bg-panel border border-bord rounded-xl">
            <EmptyState
              icon={<Store size={26} />}
              title={error ? 'Marketplace unreachable' : 'Marketplace not configured'}
            >
              {error ? (
                String(error.message)
              ) : (
                <>
                  The marketplace is a community-run GitHub registry.{' '}
                  {user.role === 'owner' || user.role === 'admin' ? (
                    <>
                      Point Friday at a registry in{' '}
                      <Link className="text-accent hover:underline" to="/settings">
                        Settings
                      </Link>
                      . A ready-to-publish registry scaffold ships in this repo under marketplace-registry/.
                    </>
                  ) : (
                    'Ask an admin to configure the registry URL in Settings.'
                  )}
                </>
              )}
            </EmptyState>
          </div>
        )}

        {!isLoading && data?.url && !error && (
          <>
            <div className="flex gap-2 mb-4">
              <div className="relative flex-1">
                <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-faint" />
                <Input
                  value={search}
                  onChange={e => setSearch(e.target.value)}
                  placeholder="Search workflows..."
                  className="pl-8.5!"
                />
              </div>
              <Select value={tag} onChange={e => setTag(e.target.value)}>
                <option value="">All tags</option>
                {tags.map(t => (
                  <option key={t}>{t}</option>
                ))}
              </Select>
            </div>
            {filtered.length === 0 ? (
              <EmptyState title="Nothing matches">Try a different search or tag.</EmptyState>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {filtered.map(e => (
                  <div
                    key={e.id}
                    className="bg-panel border border-bord rounded-xl p-4 hover:border-accent/50 transition-colors flex flex-col"
                  >
                    <div className="flex items-center gap-2 mb-1">
                      <span className="text-[14.5px] font-semibold text-ink-strong">{e.name}</span>
                      <span className="text-[11px] text-faint">v{e.version}</span>
                    </div>
                    <p className="text-[12.5px] text-muted leading-relaxed flex-1">{e.description}</p>
                    <div className="flex items-center gap-1.5 mt-3 flex-wrap">
                      {e.tags.map(t => (
                        <Badge key={t}>{t}</Badge>
                      ))}
                      <span className="text-[11.5px] text-faint ml-auto">by {e.author}</span>
                    </div>
                    <div className="flex gap-2 mt-3.5">
                      <Button size="sm" onClick={() => void openPreview(e)}>
                        <Eye size={12} /> Preview
                      </Button>
                      <Button
                        size="sm"
                        variant="primary"
                        onClick={() => {
                          setImportFor(e);
                          setProjectId(String(dash?.projects[0]?.id ?? ''));
                        }}
                      >
                        <Download size={12} /> Import
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </div>

      <Modal
        open={!!preview}
        onClose={() => setPreview(null)}
        title={preview ? `${preview.entry.name} v${preview.entry.version}` : ''}
        width={680}
      >
        {preview && (
          <div>
            <div className="mb-3">
              <PipelineChips stages={preview.def.stages} />
            </div>
            <pre className="bg-bg border border-bord rounded-xl p-3.5 text-[12px] font-mono overflow-auto max-h-[380px] whitespace-pre-wrap">
              {preview.yaml}
            </pre>
          </div>
        )}
      </Modal>

      <Modal open={!!importFor} onClose={() => setImportFor(null)} title={`Import "${importFor?.name}"`} width={420}>
        <div className="space-y-3.5">
          <Select className="w-full" value={projectId} onChange={e => setProjectId(e.target.value)}>
            <option value="">Choose a project...</option>
            {dash?.projects.map(p => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </Select>
          <div className="flex justify-end gap-2">
            <Button onClick={() => setImportFor(null)}>Cancel</Button>
            <Button variant="primary" onClick={() => void doImport()} disabled={!projectId || busy}>
              {busy ? 'Importing...' : 'Import workflow'}
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
