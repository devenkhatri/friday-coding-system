import { useQuery } from '@tanstack/react-query';
import { api } from '../../api';
import { Spinner } from '../../ui';

// A run's diff against its base branch, as the Runs tab shows it. Split out of
// Transcript.tsx, which kept it only because both read one run (CLAUDE.md's
// 400-line rule); Transcript.tsx re-exports it, so existing imports of
// `DiffView` from there keep working.

export function DiffView({ runId }: { runId: number }) {
  const { data } = useQuery<{ diff: string; stat: string; ahead: number; gone?: boolean }>({
    queryKey: ['diff', runId],
    queryFn: () => api.get(`/api/runs/${runId}/diff`),
  });
  if (!data)
    return (
      <div className="py-6 flex justify-center">
        <Spinner />
      </div>
    );
  if (data.gone)
    return <div className="text-[13px] text-faint">Worktree was cleaned up; see the PR or branch for the change.</div>;
  if (!data.diff.trim()) return <div className="text-[13px] text-faint">No changes against the base branch.</div>;
  const statLine = data.stat.trim().split('\n').at(-1) ?? '';
  return (
    <div>
      <div className="text-[12px] text-muted mb-2">{statLine}</div>
      <div className="bg-bg border border-bord rounded-xl px-3.5 py-3 max-h-[46vh] overflow-auto font-mono text-[12px] leading-[1.55]">
        {data.diff
          .split('\n')
          .slice(0, 3000)
          .map((l, i) => {
            const cls =
              l.startsWith('+++') || l.startsWith('---') || l.startsWith('diff ')
                ? 'text-warn font-semibold'
                : l.startsWith('@@')
                  ? 'text-accent'
                  : l.startsWith('+')
                    ? 'text-ok'
                    : l.startsWith('-')
                      ? 'text-danger'
                      : 'text-ink/80';
            return (
              <div key={i} className={`whitespace-pre ${cls}`}>
                {l || ' '}
              </div>
            );
          })}
      </div>
    </div>
  );
}
