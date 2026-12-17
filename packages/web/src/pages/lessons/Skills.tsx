import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ListChecks } from 'lucide-react';
import { api, type Skill, type SkillProposal, type SkillVersion } from '../../api';
import { Button, toastError } from '../../ui';

// What the operator has learned to do (docs/cognitive-architecture-plan.md,
// "Skills and learning"): after a job that took real work, an agent writes the
// procedure down and proposes it here. Accept keeps it, Reject drops it; an
// accepted skill rides in the operator's prompt when a goal matches it. The
// switch lets Friday keep every proposal without asking.

const KEY = ['assistant-skills'];
const SETTINGS_KEY = ['assistant-skills-settings'];
type SkillsData = { skills: Skill[]; proposals: SkillProposal[] };

function ProposalRow({
  proposal: p,
  onDecide,
}: {
  proposal: SkillProposal;
  onDecide: (verb: 'accept' | 'reject') => void;
}) {
  const [open, setOpen] = useState(false);
  const name = p.skill.name;
  return (
    <div className="px-3 py-2 border-b border-bord last:border-b-0">
      <div className="flex items-center gap-3">
        <span className="text-[11px] font-medium rounded px-1.5 py-0.5 shrink-0 bg-accent-soft text-accent">
          {p.is_new ? 'new' : `revision v${p.version.version}`}
        </span>
        <div className="flex-1 min-w-0">
          <div className="text-[13px] text-ink-strong break-words">{name}</div>
          {p.version.reason && <div className="text-[12px] text-muted break-words">{p.version.reason}</div>}
        </div>
        <Button size="sm" variant="ghost" aria-label={`View ${name}`} onClick={() => setOpen(v => !v)}>
          {open ? 'Hide' : 'View'}
        </Button>
        <Button size="sm" variant="primary" aria-label={`Accept ${name}`} onClick={() => onDecide('accept')}>
          Accept
        </Button>
        <Button size="sm" aria-label={`Reject ${name}`} onClick={() => onDecide('reject')}>
          Reject
        </Button>
      </div>
      {open && (
        <pre className="mt-2 whitespace-pre-wrap break-words text-[12px] text-ink bg-panel2 border border-bord rounded-lg p-2.5 font-mono">
          {p.version.body}
        </pre>
      )}
    </div>
  );
}

function History({ skillId }: { skillId: number }) {
  const { data } = useQuery<{ versions: SkillVersion[] }>({
    queryKey: ['assistant-skill-versions', skillId],
    queryFn: () => api.get(`/api/assistant/skills/${skillId}/versions`),
  });
  if (!data) return null;
  return (
    <ul className="mt-2 space-y-1" aria-label="Version history">
      {data.versions.map(v => (
        <li key={v.id} className="text-[12px] text-muted">
          v{v.version} - {v.source === 'human' ? 'you' : 'Friday'}, {v.status}
          {v.reason ? `: ${v.reason}` : ''}
        </li>
      ))}
    </ul>
  );
}

function SkillRow({ skill: s, onRetire }: { skill: Skill; onRetire: () => void }) {
  const [open, setOpen] = useState(false);
  const [history, setHistory] = useState(false);
  const retired = s.status === 'retired';
  return (
    <div className={`px-3 py-2 border-b border-bord last:border-b-0 ${retired ? 'opacity-50' : ''}`}>
      <div className="flex items-center gap-3">
        <div className="flex-1 min-w-0">
          <div className="text-[13px] text-ink-strong break-words">
            {s.name} <span className="text-[11.5px] text-faint">v{s.version}</span>
          </div>
          {s.description && <div className="text-[12px] text-muted break-words">{s.description}</div>}
        </div>
        <span
          className="text-[12px] text-faint shrink-0"
          title="times used, succeeded and failed"
        >{`used ${s.times_used} / ok ${s.times_succeeded} / failed ${s.times_failed}`}</span>
        <Button size="sm" variant="ghost" aria-label={`Show steps of ${s.name}`} onClick={() => setOpen(v => !v)}>
          {open ? 'Hide' : 'Steps'}
        </Button>
        {retired ? (
          <span className="text-[12px] text-faint w-[52px] text-center">retired</span>
        ) : (
          <Button size="sm" variant="ghost" aria-label={`Retire ${s.name}`} onClick={onRetire}>
            Retire
          </Button>
        )}
      </div>
      {open && (
        <>
          <pre className="mt-2 whitespace-pre-wrap break-words text-[12px] text-ink bg-panel2 border border-bord rounded-lg p-2.5 font-mono">
            {s.body}
          </pre>
          <button
            className="mt-1 text-[12px] text-muted hover:text-ink transition-colors"
            onClick={() => setHistory(v => !v)}
          >
            History
          </button>
          {history && <History skillId={s.id} />}
        </>
      )}
    </div>
  );
}

export function Skills() {
  const qc = useQueryClient();
  const [showRetired, setShowRetired] = useState(false);
  const { data } = useQuery<SkillsData>({ queryKey: KEY, queryFn: () => api.get('/api/assistant/skills') });
  const { data: settings } = useQuery<{ auto_accept: boolean }>({
    queryKey: SETTINGS_KEY,
    queryFn: () => api.get('/api/assistant/skills/settings'),
  });

  const all = data?.skills ?? [];
  const proposals = data?.proposals ?? [];
  const retiredCount = all.filter(s => s.status === 'retired').length;
  const shown = showRetired ? all : all.filter(s => s.status === 'active');
  const autoAccept = settings?.auto_accept ?? false;

  const refresh = () => qc.invalidateQueries({ queryKey: KEY });

  const decide = async (p: SkillProposal, verb: 'accept' | 'reject') => {
    try {
      await api.post(`/api/assistant/skills/${p.skill.id}/versions/${p.version.id}/${verb}`);
      await refresh();
    } catch (err) {
      toastError(err);
    }
  };

  const retire = async (s: Skill) => {
    try {
      await api.patch(`/api/assistant/skills/${s.id}`, { status: 'retired' });
      await refresh();
    } catch (err) {
      toastError(err);
    }
  };

  const setAuto = async (on: boolean) => {
    try {
      await api.put('/api/assistant/skills/settings', { auto_accept: on });
      await qc.invalidateQueries({ queryKey: SETTINGS_KEY });
    } catch (err) {
      toastError(err);
    }
  };

  return (
    <section className="mb-6" aria-label="Skills">
      <div className="flex items-center gap-2 mb-2">
        <ListChecks size={14} className="text-accent" />
        <span className="text-[13px] font-semibold text-ink-strong">Skills</span>
        <span className="text-[12px] text-faint">procedures the operator learned, and follows when a goal fits</span>
        <span className="flex-1" />
        {retiredCount > 0 && (
          <button
            onClick={() => setShowRetired(v => !v)}
            className="text-[12px] text-muted hover:text-ink transition-colors"
          >
            {showRetired ? 'Hide retired' : 'Show retired'}
          </button>
        )}
        <button
          type="button"
          role="switch"
          aria-checked={autoAccept}
          onClick={() => void setAuto(!autoAccept)}
          className={`h-6 px-2 rounded-md border text-[12px] font-medium transition-colors select-none ${
            autoAccept ? 'bg-accent-soft text-accent border-accent/30' : 'text-muted border-bord2 hover:text-ink'
          }`}
        >
          Accept proposals automatically
        </button>
      </div>

      {proposals.length > 0 && (
        <div className="bg-panel border border-accent/30 rounded-xl overflow-hidden mb-2" aria-label="Proposals">
          {proposals.map(p => (
            <ProposalRow key={p.version.id} proposal={p} onDecide={verb => void decide(p, verb)} />
          ))}
        </div>
      )}

      {shown.length === 0 ? (
        <div className="text-[12.5px] text-faint px-1">
          Friday has not learned a procedure yet. After a job that took real work, it will offer one here.
        </div>
      ) : (
        <div className="bg-panel border border-bord rounded-xl overflow-hidden">
          {shown.map(s => (
            <SkillRow key={s.id} skill={s} onRetire={() => void retire(s)} />
          ))}
        </div>
      )}
    </section>
  );
}
