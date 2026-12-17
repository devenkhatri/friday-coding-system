import { useState } from 'react';
import { Navigate, useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { RefreshCw } from 'lucide-react';
import { api, type DoctorReport } from '../../api';
import { Button, Spinner, toastError, useToast } from '../../ui';
import { Logo } from '../../components/Logo';
import { useIsInstanceAdmin } from '../settings/draft';
import { useSetupJob, useSetupOverview } from '../settings/health/useSetup';
import { summarize } from '../settings/health/steps';
import { RowGroup } from './RowGroup';
import { ReadyList } from './ReadyList';

// The full-page checklist an instance admin lands on right after creating the
// owner account, and can come back to any time from the Health tab's "Open the
// guided setup" link. It shows the same rows as the Health tab, but ordered by
// importance rather than by tool name: what blocks a task first, then what most
// projects want, then what only a verification stage needs, then everything
// that is already fine, collapsed out of the way.
//
// Only an instance admin can act on the setup routes, so a member is sent
// straight to the dashboard rather than shown a page with nothing they can do.
export default function MachineSetup() {
  const isAdmin = useIsInstanceAdmin();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const toast = useToast();
  const { data: doctor } = useQuery<DoctorReport>({ queryKey: ['doctor'], queryFn: () => api.get('/api/doctor') });
  const { data: overview } = useSetupOverview();
  const setup = useSetupJob();
  const [checking, setChecking] = useState(false);

  if (!isAdmin) return <Navigate to="/" replace />;

  const recheck = async () => {
    setChecking(true);
    try {
      const report = await api.post<DoctorReport>('/api/doctor/refresh');
      qc.setQueryData(['doctor'], report);
      toast('Checks re-run');
    } catch (err) {
      toastError(err);
    } finally {
      setChecking(false);
    }
  };

  // Node either works or it does not; there is nothing to do about it besides
  // upgrading Node itself, so it only earns a place on this page when it fails.
  const checks = doctor?.checks.filter(c => c.id !== 'node' || !c.ok) ?? [];
  const needed = checks.filter(c => c.required && !c.ok);
  const recommended = checks.filter(c => !c.required && !c.ok && c.group === 'github');
  const optional = checks.filter(c => !c.required && !c.ok && c.group !== 'github');
  const ready = checks.filter(c => c.ok);
  const canGo = !!doctor && needed.length === 0;

  return (
    <div className="h-full overflow-y-auto flex justify-center px-4 py-10">
      <div className="w-full max-w-2xl fade-in">
        <div className="flex items-center gap-2.5 mb-7 justify-center">
          <Logo size={34} wordSize={24} descriptor />
        </div>
        <div className="bg-panel border border-bord rounded-2xl p-6 shadow-[var(--shadow-sm)]">
          <div className="flex items-start gap-3 flex-wrap mb-5">
            <div className="flex-1 min-w-0">
              <h1 className="text-[17px] font-semibold text-ink-strong">Set up this machine</h1>
              <p className="text-[13px] text-muted mt-0.5">
                Friday runs agents on this computer. A few things need to be in place first.
              </p>
            </div>
            <Button size="sm" disabled={checking} onClick={() => void recheck()}>
              <RefreshCw size={12} className={checking ? 'animate-spin' : ''} /> {checking ? 'Checking...' : 'Re-check'}
            </Button>
          </div>

          {!doctor ? (
            <Spinner />
          ) : (
            <>
              <RowGroup title="Needed to run tasks" checks={needed} overview={overview} setup={setup} />
              <RowGroup
                title="Recommended"
                sub="Most projects want this, to push changes and open pull requests."
                checks={recommended}
                overview={overview}
                setup={setup}
              />
              <RowGroup
                title="Optional"
                sub="Only for workflows that check apps on the web, a phone or the desktop, or connect other tools."
                checks={optional}
                overview={overview}
                setup={setup}
              />
              <ReadyList checks={ready} />
            </>
          )}

          <div className="flex items-center gap-3 pt-4 mt-2 border-t border-bord">
            <span className="text-[12.5px] text-muted flex-1">{doctor ? summarize(doctor.checks) : ''}</span>
            <button type="button" onClick={() => navigate('/')} className="text-[12.5px] text-muted hover:underline">
              Skip for now
            </button>
            <Button
              variant="primary"
              disabled={!canGo}
              title={canGo ? undefined : 'Finish the items above first'}
              onClick={() => navigate('/')}
            >
              Go to Friday
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
