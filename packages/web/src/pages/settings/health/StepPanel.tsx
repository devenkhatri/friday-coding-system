import { useEffect, useState } from 'react';
import { useIsFetching } from '@tanstack/react-query';
import { Copy, ExternalLink } from 'lucide-react';
import type { SetupJob } from '../../../api';
import { Button, Input, Spinner, useToast } from '../../../ui';

// The step running under one row: what it is doing, what it needs from the
// person (a one-time code for GitHub, a pasted code for Claude), and how it
// ended. This panel is the whole of what a console window used to show, which is
// why nothing here opens one: the device code, the URL, the box that pastes a
// code back, and the output all live on the page that started the step.
//
// Output is here because an install that stalls has to be readable, but only the
// tail of it: the last lines are the ones that say why.

const TAIL = 6;

export function StepPanel({
  job,
  resolved,
  onInput,
  onCancel,
  onRetry,
}: {
  job: SetupJob;
  // Whether the thing this job was meant to fix now looks fixed, so a finished
  // step can say whether it worked.
  resolved: boolean;
  onInput: (text: string) => void;
  onCancel: () => void;
  onRetry: () => void;
}) {
  const toast = useToast();
  const [showAll, setShowAll] = useState(false);
  const [code, setCode] = useState('');
  // The checks are re-run the moment a job ends, so "still fails" is only true
  // once that re-run has started and landed; until then the honest word is just
  // "Done". The re-run starts in an effect after this renders, so the first
  // frame after the job ends would otherwise read as a failure.
  const rechecking = useIsFetching({ queryKey: ['doctor'] }) > 0;
  const [rechecked, setRechecked] = useState(false);
  useEffect(() => {
    if (rechecking) setRechecked(true);
  }, [rechecking]);

  // A step that worked has nothing left to say: the row above it now reads Ready.
  if (job.status === 'done' && resolved) return null;

  const signIn = job.step.startsWith('sign-in');
  const updating = job.step.startsWith('update-');
  const shown = showAll ? job.lines : job.lines.slice(-TAIL);
  const lastLine = [...job.lines].reverse().find(l => l.trim()) ?? '';

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast('Copied');
    } catch {
      toast('Could not copy the code', 'error');
    }
  };

  return (
    <div className="mt-2 rounded-lg border border-bord bg-panel2 px-3 py-2.5 text-[12.5px]">
      {job.status === 'running' && (
        <div className="flex items-center gap-2 text-muted">
          <Spinner className="w-3.5! h-3.5!" />
          {signIn
            ? 'Waiting for you to sign in...'
            : updating
              ? 'Updating...'
              : job.step === 'video_render'
                ? 'Setting up video rendering...'
                : 'Installing...'}
        </div>
      )}
      {job.status === 'done' &&
        (rechecking || !rechecked ? (
          <div className="text-ok font-medium">Done</div>
        ) : (
          <div className="text-warn font-medium">Done, but the check still fails: {lastLine}</div>
        ))}
      {job.status === 'failed' && <div className="text-danger font-medium">Did not finish</div>}

      {job.status === 'running' && job.step === 'sign-in-github' && job.prompt && (
        <div className="mt-2.5">
          <div className="text-muted">Your one-time code</div>
          <div className="flex items-center gap-2 mt-1 flex-wrap">
            <span className="font-mono text-[20px] font-semibold tracking-[0.18em] text-ink-strong">
              {job.prompt.code || '...'}
            </span>
            {job.prompt.code && (
              <Button size="sm" onClick={() => void copy(job.prompt?.code ?? '')}>
                <Copy size={12} /> Copy
              </Button>
            )}
            {job.prompt.url && (
              <Button size="sm" variant="primary" onClick={() => window.open(job.prompt?.url, '_blank')}>
                <ExternalLink size={12} /> Open GitHub
              </Button>
            )}
          </div>
          <div className="text-faint mt-1.5">Enter the code on the page that opens, then come back here.</div>
        </div>
      )}

      {job.status === 'running' && job.step === 'sign-in-claude' && job.prompt && (
        <div className="mt-2.5">
          {job.prompt.url && (
            <Button size="sm" variant="primary" onClick={() => window.open(job.prompt?.url, '_blank')}>
              <ExternalLink size={12} /> Open Claude
            </Button>
          )}
          {job.prompt.wants_input && (
            <div className="flex items-center gap-2 mt-2 max-w-md">
              <Input
                aria-label="Paste the code Claude shows you"
                placeholder="Paste the code Claude shows you"
                value={code}
                onChange={e => setCode(e.target.value)}
              />
              <Button
                size="sm"
                variant="primary"
                disabled={!code.trim()}
                onClick={() => {
                  onInput(code.trim());
                  setCode('');
                }}
              >
                Continue
              </Button>
            </div>
          )}
        </div>
      )}

      {shown.length > 0 && (
        <pre className="mt-2 font-mono text-[11.5px] text-faint whitespace-pre-wrap break-words max-h-48 overflow-y-auto">
          {shown.join('\n')}
        </pre>
      )}

      <div className="mt-2 flex items-center gap-3">
        {job.lines.length > TAIL && (
          <button type="button" className="text-accent hover:underline" onClick={() => setShowAll(v => !v)}>
            {showAll ? 'Show less' : 'Show all'}
          </button>
        )}
        {job.status === 'running' && (
          <Button size="sm" variant="ghost" className="ml-auto" onClick={onCancel}>
            Cancel
          </Button>
        )}
        {job.status === 'failed' && (
          <Button size="sm" className="ml-auto" onClick={onRetry}>
            Try again
          </Button>
        )}
      </div>
    </div>
  );
}
