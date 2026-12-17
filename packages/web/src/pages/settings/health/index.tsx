import { useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { GitPullRequest, MonitorSmartphone, Play, Plug, RefreshCw } from 'lucide-react';
import { Link } from 'react-router-dom';
import { api, type Check, type CheckGroup, type DoctorReport, type SetupStepId } from '../../../api';
import { Button, Spinner, timeAgo, toastError, useToast } from '../../../ui';
import { Section } from '../../../components/settings/SettingsShell';
import GithubAccounts from '../GithubAccounts';
import Desktop from '../Desktop';
import { CheckRow } from './CheckRow';
import { StepPanel } from './StepPanel';
import { useSetupJob, useSetupOverview } from './useSetup';
import { STEP_ROW, summarize } from './steps';

// What this machine still needs, grouped by what each group unlocks rather than
// by tool name, with the fix on the row itself. Nothing here saves through the
// settings record: every action takes effect on the machine at once.

interface GroupDef {
  id: CheckGroup;
  title: string;
  sub?: string;
  icon: ReactNode;
}

const GROUPS: GroupDef[] = [
  {
    id: 'agents',
    title: 'Run tasks',
    sub: 'What every task needs on this machine.',
    icon: <Play size={15} className="text-accent" />,
  },
  {
    id: 'github',
    title: 'Push and open pull requests',
    sub: 'Optional, but most projects want it.',
    icon: <GitPullRequest size={15} className="text-accent" />,
  },
  {
    id: 'verification',
    title: 'Check apps on the web, a phone or the desktop',
    sub: 'Only for workflows with a verification stage, and only when it drives one of these.',
    icon: <MonitorSmartphone size={15} className="text-accent" />,
  },
  { id: 'tools', title: 'Connected tools', icon: <Plug size={15} className="text-accent" /> },
];

export default function Health() {
  const qc = useQueryClient();
  const toast = useToast();
  const { data: doctor } = useQuery<DoctorReport>({ queryKey: ['doctor'], queryFn: () => api.get('/api/doctor') });
  const { data: overview } = useSetupOverview();
  const setup = useSetupJob();
  const [checking, setChecking] = useState(false);
  const [refreshingModels, setRefreshingModels] = useState(false);

  // The no-key counterpart to Settings > Agents' "Sync from Anthropic": folds in
  // whatever models this Friday build's own registry gained, without needing an
  // API key. See services/models.ts, refreshDefaultModels.
  const refreshModels = async () => {
    setRefreshingModels(true);
    try {
      await api.post('/api/models/refresh');
      await qc.invalidateQueries({ queryKey: ['models'] });
      toast('Model list refreshed');
    } catch (err) {
      toastError(err);
    } finally {
      setRefreshingModels(false);
    }
  };

  // The server caches this report and refreshes it on its own timer - and again
  // whenever a step ends - so a plain visit never shells out; this button is the
  // one place that asks it to look again right now.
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

  const running = setup.job?.status === 'running';
  const jobRow = setup.job ? STEP_ROW[setup.job.step] : null;
  const needsSetup = !!doctor?.checks.some(c => c.required && !c.ok);

  // A GitHub sign-in started from the accounts card has to report back there,
  // not under the check row several sections above it: gh's one-time code is
  // only useful if it appears where the person just pressed.
  const [signInFromRoster, setSignInFromRoster] = useState(false);
  const startFromRow = (step: SetupStepId) => {
    setSignInFromRoster(false);
    setup.start(step);
  };
  const addAccount = () => {
    setSignInFromRoster(true);
    setup.start('sign-in-github');
  };
  const rosterJob = signInFromRoster && setup.job?.step === 'sign-in-github' ? setup.job : null;

  // Whether the job the panel is showing has "resolved" the row. Usually that is
  // just the check's own ok state - but an update job's success is unrelated to
  // whether the account is signed in (that is what `fix` tracks), so it reads its
  // own exit status instead of borrowing a fact it does not change.
  const resolvedFor = (c: Check) => (setup.job?.step === 'update-claude' ? setup.job.status === 'done' : c.ok);

  return (
    <>
      <div className="flex items-center gap-3 flex-wrap mb-4 px-1">
        <span className="text-[13px] text-ink">{doctor ? summarize(doctor.checks) : 'Checking this machine...'}</span>
        {needsSetup && (
          <Link to="/setup" className="text-[12.5px] text-accent hover:underline">
            Open the guided setup
          </Link>
        )}
        {doctor?.checked_at && <span className="text-[11.5px] text-faint">checked {timeAgo(doctor.checked_at)}</span>}
        <Button size="sm" className="ml-auto" disabled={checking} onClick={() => void recheck()}>
          <RefreshCw size={12} className={checking ? 'animate-spin' : ''} /> {checking ? 'Checking...' : 'Re-check'}
        </Button>
      </div>

      {!doctor ? (
        <Spinner />
      ) : (
        GROUPS.map(g => {
          const rows = doctor.checks.filter(c => c.group === g.id);
          if (!rows.length) return null;
          return (
            <Section
              key={g.id}
              icon={g.icon}
              title={g.title}
              sub={g.sub}
              actions={
                g.id === 'agents' ? (
                  <Button size="sm" disabled={refreshingModels} onClick={() => void refreshModels()}>
                    <RefreshCw size={12} className={refreshingModels ? 'animate-spin' : ''} />{' '}
                    {refreshingModels ? 'Refreshing...' : 'Refresh model list'}
                  </Button>
                ) : undefined
              }
            >
              <div>
                {rows.map(c => (
                  <CheckRow
                    key={c.id}
                    check={c}
                    step={c.fix ? overview?.steps.find(s => s.id === c.fix) : undefined}
                    updateStep={c.update ? overview?.steps.find(s => s.id === c.update) : undefined}
                    identity={overview?.git_identity}
                    busy={running}
                    onStart={startFromRow}
                  >
                    {jobRow === c.id && setup.job && !rosterJob && (
                      <StepPanel
                        job={setup.job}
                        resolved={resolvedFor(c)}
                        onInput={setup.sendInput}
                        onCancel={setup.cancel}
                        onRetry={() => {
                          if (setup.job) startFromRow(setup.job.step);
                        }}
                      />
                    )}
                  </CheckRow>
                ))}
              </div>
            </Section>
          );
        })
      )}

      <GithubAccounts
        busy={running}
        job={rosterJob}
        onAdd={addAccount}
        onInput={setup.sendInput}
        onCancel={setup.cancel}
      />

      {window.friday && <Desktop />}
    </>
  );
}
