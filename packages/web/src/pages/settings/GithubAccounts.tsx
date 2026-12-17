import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Github, LogIn, RefreshCw, TriangleAlert } from 'lucide-react';
import { api, type GhAccountRoster, type SetupJob } from '../../api';
import { Badge, Button, Spinner, toastError, useToast } from '../../ui';
import { Section } from '../../components/settings/SettingsShell';
import { StepPanel } from './health/StepPanel';

// The machine's GitHub accounts. Several can be signed in at once, and each
// project chooses which of them it pushes as, so this is a roster rather than a
// single "current account": adding one never displaces another, and signing one
// out is only safe once you can see who was using it.
//
// Signing one in runs `gh auth login` as a setup job the Health page owns, and
// its panel renders here, under the button that started it - gh's one-time code
// has to be on screen where it was asked for.
export default function GithubAccounts({
  busy: stepRunning,
  job,
  onAdd,
  onInput,
  onCancel,
}: {
  // A setup step is running somewhere on this page; the server takes one at a time.
  busy: boolean;
  // The sign-in job this card started, if it is the one running.
  job: SetupJob | null;
  onAdd: () => void;
  onInput: (text: string) => void;
  onCancel: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const [busy, setBusy] = useState('');

  const { data } = useQuery<GhAccountRoster>({
    queryKey: ['gh-accounts'],
    queryFn: () => api.get('/api/github/accounts'),
  });
  const [refreshing, setRefreshing] = useState(false);

  // The server caches this roster, so a plain visit never shells out to `gh`;
  // this button is the one place that asks it to look again.
  const refresh = async () => {
    setRefreshing(true);
    try {
      const roster = await api.post<GhAccountRoster>('/api/github/accounts/refresh');
      qc.setQueryData(['gh-accounts'], roster);
    } catch (err) {
      toastError(err);
    } finally {
      setRefreshing(false);
    }
  };

  // The first press refuses when projects are pinned to the account and names
  // them; confirming sends force. Signing out is local - the token stays valid on
  // GitHub until it is revoked there.
  const signOut = async (login: string, force = false) => {
    setBusy(login);
    try {
      const r = await api.del<{ note: string }>(
        `/api/github/accounts/${encodeURIComponent(login)}${force ? '?force=1' : ''}`,
      );
      await qc.invalidateQueries();
      toast(r.note);
    } catch (err) {
      const message = err instanceof Error ? err.message : '';
      if (!force && /pushes as/.test(message) && confirm(`${message}.\n\nSign ${login} out anyway?`)) {
        await signOut(login, true);
        return;
      }
      toastError(err);
    } finally {
      setBusy('');
    }
  };

  return (
    <Section
      id="github-accounts"
      icon={<Github size={15} className="text-accent" />}
      title="GitHub accounts"
      sub="Every GitHub account signed in on this machine. Projects pick which one they push and open pull requests as, in their own settings, so more than one here is the point."
      actions={
        <Button size="sm" disabled={refreshing} onClick={() => void refresh()}>
          <RefreshCw size={12} className={refreshing ? 'animate-spin' : ''} /> Refresh
        </Button>
      }
    >
      {!data ? (
        <Spinner />
      ) : !data.available ? (
        <div className="text-[13px] text-muted">
          GitHub&apos;s helper program is not installed on this machine, so there are no accounts yet. Install it from
          the row above and they appear here.
        </div>
      ) : (
        <div className="space-y-2">
          {data.accounts.map(a => (
            <div
              key={a.login}
              className="flex items-center gap-3 bg-panel2 border border-bord rounded-lg px-3.5 py-2 flex-wrap"
            >
              <span className="text-[13px] font-medium text-ink-strong">{a.login}</span>
              {a.active && (
                <Badge color="var(--green)" soft title="Projects left on Machine default push as this one">
                  active
                </Badge>
              )}
              {!a.scopes.includes('workflow') && (
                <Badge color="var(--yellow)" soft title="Pushes that touch .github/workflows will be refused by GitHub">
                  no workflow scope
                </Badge>
              )}
              <span className="text-[12px] text-faint flex-1 min-w-32 truncate">
                {a.projects.length
                  ? `pushes for ${a.projects.map(p => p.name).join(', ')}`
                  : 'not pinned to any project'}
              </span>
              <Button
                size="sm"
                variant="ghost"
                disabled={!!busy}
                onClick={() => void signOut(a.login)}
                title={`Sign ${a.login} out on this machine`}
              >
                {busy === a.login ? 'Signing out...' : 'Sign out'}
              </Button>
            </div>
          ))}
          {data.accounts.length === 0 && (
            <div className="text-[13px] text-faint">
              No accounts signed in yet. Add one to enable the pull request step.
            </div>
          )}

          {data.orphaned.map(o => (
            <div
              key={o.id}
              className="flex items-start gap-2 text-[12.5px] text-warn bg-warn-soft border border-warn/35 rounded-lg px-3 py-2"
            >
              <TriangleAlert size={14} className="shrink-0 mt-0.5" />
              <span>
                <b>{o.name}</b> is pinned to <b>{o.login}</b>, which is not signed in here. Its runs stop at the push
                rather than going out as another account - sign that account back in, or pick a different one in the
                project's settings.
              </span>
            </div>
          ))}

          <div className="flex items-center gap-2 pt-1 flex-wrap">
            <Button
              size="sm"
              variant="primary"
              className="shrink-0 whitespace-nowrap"
              disabled={!!busy || stepRunning}
              onClick={onAdd}
            >
              <LogIn size={13} /> Add another account
            </Button>
            <span className="text-[12px] text-faint">
              GitHub gives you a one-time code here. Accounts already signed in are kept.
            </span>
          </div>

          {job && (
            // The roster refetches the moment the job ends, so "resolved" is
            // simply whether an account is listed by then.
            <StepPanel
              job={job}
              resolved={data.accounts.length > 0}
              onInput={onInput}
              onCancel={onCancel}
              onRetry={onAdd}
            />
          )}
        </div>
      )}
    </Section>
  );
}
