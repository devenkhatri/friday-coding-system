import type { DashboardPayload } from '../../api';
import { summarySentence } from './helpers';

// The greeting, and one sentence that says what the rest of the page is about to
// show. Only the non-zero parts appear, so the line is short on a quiet instance
// and never reads "0 running, 0 waiting on you".

export function Header({ name, data }: { name: string; data: DashboardPayload }) {
  return (
    <>
      <h1 className="text-[21px] font-bold text-ink-strong tracking-tight">
        {greeting()}, {name.split(' ')[0]}
      </h1>
      <p className="text-[13.5px] text-muted mt-0.5 mb-7">{summarySentence(data)}</p>
    </>
  );
}

function greeting(): string {
  const h = new Date().getHours();
  if (h < 5) return 'Working late';
  if (h < 12) return 'Good morning';
  if (h < 18) return 'Good afternoon';
  return 'Good evening';
}
