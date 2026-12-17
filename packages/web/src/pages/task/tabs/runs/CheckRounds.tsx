import type { RoundState } from '../../../../api';
import { Badge, StatusDot } from '../../../../ui';

// Every round a stage's check went through: what ran, what it decided, and - on
// a rejection - the findings that were handed back to the agent as the reason.
// This is the whole point of the record: a person asking "why did it do that
// twice" reads the answer here.

const VERDICT_COLOR: Record<string, string> = {
  pass: 'var(--green)',
  fail: 'var(--red)',
  error: 'var(--faint)',
};

export function CheckRounds({ rounds }: { rounds: RoundState[] }) {
  return (
    <div className="space-y-1.5">
      {rounds.map((r, j) => (
        <div key={j} className="ml-[7px] pl-3.5 border-l border-bord">
          <div className="flex items-center gap-2.5">
            <StatusDot status={r.verdict === 'pass' ? 'done' : r.verdict === 'fail' ? 'failed' : 'pending'} />
            <span className="text-[12.5px] text-muted w-[104px] shrink-0">
              round {r.round} · {r.kind}
            </span>
            <Badge color={VERDICT_COLOR[r.verdict] ?? 'var(--faint)'} soft>
              {r.verdict}
            </Badge>
            <span className="text-[12px] text-faint truncate" title={r.summary}>
              {r.summary.split('\n')[0]}
            </span>
          </div>
          {r.findings?.length ? (
            <ul className="mt-1 ml-[26px] space-y-0.5 text-[12px] text-muted list-disc pl-4">
              {r.findings.map((f, k) => (
                <li key={k}>
                  <span className="font-mono text-[11px] text-faint">
                    {f.file}
                    {f.line != null ? `:${f.line}` : ''}
                  </span>
                  {f.file ? ' - ' : ''}
                  {f.issue}
                  {f.expected ? <span className="text-faint"> Expected: {f.expected}</span> : null}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ))}
    </div>
  );
}
