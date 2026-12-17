import { GitMerge } from 'lucide-react';

// A conflicted PR is the instruction this board's humans retype most often, so it
// is a button. It sends the same words to the same revise session a typed Quick
// change would; nothing about the mechanism is special, only the typing is gone.
export function FixConflictsButton({ disabled, onClick }: { disabled?: boolean; onClick: () => void }) {
  return (
    <button
      disabled={disabled}
      onClick={onClick}
      title="Merge the base branch into this task's branch and resolve the conflicts, as one revise session on the same PR"
      className="inline-flex items-center gap-1 whitespace-nowrap shrink-0 h-6.5 text-[11px] font-semibold px-1.5 rounded-md bg-warn-soft text-warn hover:brightness-110 disabled:opacity-50"
    >
      <GitMerge size={11} /> Fix conflicts
    </button>
  );
}
