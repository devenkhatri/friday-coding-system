import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { TriangleAlert } from 'lucide-react';
import { api, type GithubPanel } from '../../api';
import { Select, toastError, useToast } from '../../ui';

// Which of the machine's GitHub CLI accounts this project pushes and opens pull
// requests as. Several accounts can be signed in at once (`gh auth login` per
// account), and pinning one here is what lets two projects on the same machine be
// two different people on GitHub. Friday never runs `gh auth switch`: the account
// is handed to each command, so whichever account you use in your own terminal
// stays untouched.
export function AccountPicker({
  projectId,
  panel,
  disabled,
}: {
  projectId: string;
  panel: GithubPanel;
  disabled: boolean;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const { chosen, missing, available, effective } = panel.account;

  const choose = async (login: string) => {
    setBusy(true);
    try {
      const res = await api.put<{ note: string }>(`/api/projects/${projectId}/github/account`, { login });
      await qc.invalidateQueries();
      toast(res.note);
    } catch (err) {
      toastError(err);
    } finally {
      setBusy(false);
    }
  };

  if (!available.length) {
    return (
      <div className="text-[12.5px] text-muted">
        No GitHub CLI accounts are signed in on this machine. Run{' '}
        <code className="font-mono text-[12px] bg-panel2 border border-bord rounded px-1.5 py-0.5">gh auth login</code>{' '}
        once per account you want to use - Friday picks them up straight away, and each project can then choose its own.
      </div>
    );
  }

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2 flex-wrap">
        <Select
          value={chosen ?? ''}
          disabled={disabled || busy}
          onChange={e => void choose(e.target.value)}
          aria-label="The GitHub account this project pushes as"
          className="max-w-64"
        >
          <option value="">{effective ? `Machine default (${effective})` : 'Machine default'}</option>
          {available.map(a => (
            <option key={a.login} value={a.login}>
              {a.login}
              {a.active ? ' (active in gh)' : ''}
            </option>
          ))}
          {/* Keep a pinned-but-missing account selectable so the dropdown does not
              silently jump to a different one while the problem is still unfixed. */}
          {chosen && missing && <option value={chosen}>{chosen} (signed out of gh)</option>}
        </Select>
        <span className="text-[12.5px] text-muted">
          {chosen ? (
            <>
              Pushes and pull requests go out as <b className="text-ink">{chosen}</b>.
            </>
          ) : (
            <>
              Follows whichever account <code className="font-mono text-[12px]">gh</code> has active, so it changes when
              you switch there.
            </>
          )}
        </span>
      </div>
      {missing && (
        <div className="flex items-start gap-2 text-[12.5px] text-warn bg-warn-soft border border-warn/35 rounded-lg px-3 py-2">
          <TriangleAlert size={14} className="shrink-0 mt-0.5" />
          <span>
            The GitHub CLI no longer holds <b>{chosen}</b>. Runs will not push as somebody else instead - they stop and
            say so. Sign it back in with <code className="font-mono text-[12px]">gh auth login</code>, or choose another
            account.
          </span>
        </div>
      )}
    </div>
  );
}
