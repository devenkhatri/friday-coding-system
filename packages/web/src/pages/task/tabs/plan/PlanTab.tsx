import { useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { FileText, Pencil } from 'lucide-react';
import { api } from '../../../../api';
import {
  Button,
  EmptyState,
  MarkdownView,
  Textarea,
  toastError,
  useToast,
  ViewModeToggle,
  type ViewMode,
} from '../../../../ui';
import { PlanOverviewCard } from '../../QuestionCards';
import { parsePlanOverview } from '../../planOverview';
import { anchors, type TabProps } from '../types';
import { PlanGateCard } from './PlanGateCard';
import { PlanVersionList } from './PlanVersionList';
import { isOpen, planTextOf, planVersions } from './planVersions';

// The plan tab: the record a run's Plan stage wrote, refined into whatever a
// person needs from it (docs/task-tabs-plan.md, "Plan tab"). The versions live
// in the side list; the chosen one renders on the right as the overview a
// non-technical reviewer can approve from, or the full Markdown; a gate still
// open for a decision gets the same Approve/Change something/Abort card the
// Chat tab shows on its plan card, since it is the same question either way.

export function PlanTab({ data, goTo, anchor }: TabProps) {
  const qc = useQueryClient();
  const toast = useToast();
  const versions = useMemo(() => planVersions(data), [data]);

  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [mode, setMode] = useState<ViewMode>('preview');
  const [view, setView] = useState<'overview' | 'full'>('overview');
  const [draft, setDraft] = useState<string | null>(null); // non-null while editing
  const [saving, setSaving] = useState(false);
  // An anchor lands on a version once, then leaves the reader's own clicks
  // alone - re-running on every render would fight a manual switch.
  const landedOn = useRef<string | null>(null);

  useEffect(() => {
    if (!versions.length) {
      setSelectedId(null);
      return;
    }
    setSelectedId(prev => (prev != null && versions.some(v => v.id === prev) ? prev : versions.at(-1)!.id));
  }, [versions]);

  useEffect(() => {
    if (!anchor || landedOn.current === anchor) return;
    const target = versions.find(v => anchors.plan(v.id) === anchor);
    if (!target) return;
    landedOn.current = anchor;
    setSelectedId(target.id);
    document.querySelector(`[data-anchor="${anchor}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [anchor, versions]);

  const current = versions.find(v => v.id === selectedId) ?? versions.at(-1) ?? null;
  const editable = !!current && isOpen(data, current);
  const planText = current ? planTextOf(current) : '';
  const parsed = useMemo(() => (planText ? parsePlanOverview(planText) : null), [planText]);
  const editing = draft !== null;

  useEffect(() => {
    if (!editable) setDraft(null);
  }, [editable]);
  // Each version opens on its overview when it has one; only switching to a
  // different version resets that choice, so saving an edit while looking at
  // "full" does not flip the reader back to "overview" underneath them.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => setView(parsed ? 'overview' : 'full'), [current?.id]);

  if (!current) {
    return (
      <EmptyState icon={<FileText size={22} />} title="No plan yet">
        The Plan step writes it once the workflow reaches it.
      </EmptyState>
    );
  }

  const savePlan = async () => {
    setSaving(true);
    try {
      await api.patch(`/api/questions/${current.id}`, { full_text: draft });
      setDraft(null);
      toast('Plan saved');
      void qc.invalidateQueries();
    } catch (err) {
      toastError(err);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex flex-col lg:flex-row gap-4 max-w-[900px] mx-auto">
      <PlanVersionList versions={versions} selectedId={current.id} onSelect={id => setSelectedId(id)} />

      <div className="flex-1 min-w-0">
        <div className="flex items-center justify-between mb-2">
          <h3 className="text-[12px] font-semibold text-muted uppercase tracking-wider inline-flex items-center gap-1.5">
            <FileText size={12} />
            {view === 'overview' && parsed ? 'Plan overview' : 'Plan detail'}
          </h3>
          {!editing && (
            <div className="flex items-center gap-2">
              {parsed && (
                <button
                  onClick={() => setView(v => (v === 'overview' ? 'full' : 'overview'))}
                  className="text-faint hover:text-ink transition-colors inline-flex items-center gap-1 text-[12px]"
                >
                  {view === 'overview' ? 'Show full plan' : 'Show me overview'}
                </button>
              )}
              {view === 'full' && <ViewModeToggle mode={mode} onChange={setMode} label="Plan view mode" />}
              {editable && (
                <button
                  onClick={() => {
                    setMode('raw');
                    setView('full');
                    setDraft(planText);
                  }}
                  className="text-faint hover:text-ink transition-colors inline-flex items-center gap-1 text-[12px]"
                >
                  <Pencil size={11} /> Edit
                </button>
              )}
            </div>
          )}
        </div>

        {editing ? (
          <div>
            <Textarea
              rows={18}
              autoFocus
              value={draft}
              onChange={e => setDraft(e.target.value)}
              aria-label="Plan Markdown source"
              className="font-mono text-[12.5px] leading-relaxed"
            />
            <div className="flex items-center gap-2 mt-2">
              <span className="text-[11.5px] text-faint flex-1">Saving replaces this version's plan text.</span>
              <Button size="sm" disabled={saving} onClick={() => setDraft(null)}>
                Cancel
              </Button>
              <Button
                size="sm"
                variant="primary"
                onClick={() => void savePlan()}
                disabled={saving || !draft.trim() || draft === planText}
              >
                {saving ? 'Saving...' : 'Save plan'}
              </Button>
            </div>
          </div>
        ) : view === 'overview' && parsed ? (
          <PlanOverviewCard overview={parsed.overview} />
        ) : (
          <div className="bg-panel2 border border-bord rounded-xl px-4 py-3 max-h-[55vh] overflow-y-auto">
            {!planText ? (
              <span className="text-[13.5px] text-faint">No plan text was recorded for this version.</span>
            ) : (
              <MarkdownView text={parsed ? parsed.rest : planText} mode={mode} />
            )}
          </div>
        )}

        {editable && <PlanGateCard version={current} goTo={goTo} />}
      </div>
    </div>
  );
}
