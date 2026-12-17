import { useState, type ReactNode } from 'react';
import { Copy, Download, LogIn, Pencil, RefreshCw } from 'lucide-react';
import type { Check, GitIdentity, SetupStepId, SetupStepInfo } from '../../../api';
import { Badge, Button, useToast } from '../../../ui';
import { GitIdentityForm } from './GitIdentityForm';

// One thing this machine either has or needs, and the one action that would fix
// it. Three states only - Ready, Needs attention, Optional - because a person
// deciding what to do next does not need a fourth word for it.

const STATES = {
  ok: { label: 'Ready', color: 'var(--green)' },
  missing: { label: 'Needs attention', color: 'var(--red)' },
  optional: { label: 'Optional', color: 'var(--yellow)' },
};

export function CheckRow({
  check,
  step,
  updateStep,
  identity,
  busy,
  onStart,
  children,
}: {
  check: Check;
  // The catalogue entry for this row's fix, when it has one: whether the step can
  // run here, and the command to run by hand when it cannot.
  step?: SetupStepInfo;
  // The catalogue entry for this row's `update`, when it has one. Independent of
  // `step`/`fix`: a row can offer both at once (e.g. Sign in and Update).
  updateStep?: SetupStepInfo;
  identity?: GitIdentity;
  // A step is running somewhere on this page; the server takes one at a time.
  busy: boolean;
  onStart: (step: SetupStepId) => void;
  // The panel for a job that belongs to this row.
  children?: ReactNode;
}) {
  const toast = useToast();
  const state = check.ok ? STATES.ok : check.required ? STATES.missing : STATES.optional;
  // The identity row has a form instead of a step; once the machine has one the
  // form waits behind a Change button in the same column as every other action.
  const [editing, setEditing] = useState(false);

  // The fallback for a step Friday cannot drive here - it needs an administrator,
  // or a package manager this machine does not have. Friday hands over the exact
  // command rather than opening a console window of its own: a window it spawns
  // would fail for the same reason this step is unavailable, and it would land
  // behind the browser where nobody sees it.
  const copyCommand = async () => {
    if (!step?.terminal) return;
    try {
      await navigator.clipboard.writeText(step.terminal);
      toast('Command copied. Run it in a terminal, then press Re-check.');
    } catch {
      toast('Could not copy the command', 'error');
    }
  };

  return (
    <div className="py-2.5 first:pt-0 last:pb-0 border-b border-bord last:border-b-0">
      <div className="flex items-start gap-3 text-[13px] max-sm:flex-wrap">
        <Badge color={state.color} soft className="mt-px shrink-0">
          {state.label}
        </Badge>
        <span className="font-medium text-ink-strong w-40 shrink-0 max-sm:w-auto">{check.label}</span>
        <div className="min-w-0 flex-1 max-sm:basis-full">
          <div className="text-muted">{check.detail}</div>
          {!check.ok && check.hint && <div className="text-faint text-[12px] mt-0.5">{check.hint}</div>}
        </div>
        <div className="shrink-0 ml-auto flex items-center gap-2 flex-wrap justify-end">
          <RowAction
            check={check}
            step={step}
            updateStep={updateStep}
            busy={busy}
            onStart={onStart}
            onCopy={() => void copyCommand()}
          />
          {check.id === 'git-identity' && check.ok && !editing && (
            <Button size="sm" onClick={() => setEditing(true)}>
              <Pencil size={12} /> Change
            </Button>
          )}
        </div>
      </div>
      {check.id === 'git-identity' && (
        <GitIdentityForm identity={identity} ok={check.ok} open={editing} onSaved={() => setEditing(false)} />
      )}
      {children}
    </div>
  );
}

function RowAction({
  check,
  step,
  updateStep,
  busy,
  onStart,
  onCopy,
}: {
  check: Check;
  step?: SetupStepInfo;
  updateStep?: SetupStepInfo;
  busy: boolean;
  onStart: (step: SetupStepId) => void;
  onCopy: () => void;
}) {
  const update = check.update;
  const updateButton =
    update && updateStep?.available ? (
      <Button key="update" size="sm" disabled={busy} onClick={() => onStart(update)}>
        <RefreshCw size={12} /> Update
      </Button>
    ) : null;

  const fix = check.fix;
  if (!fix || !step) return updateButton;

  // Not something Friday can do here (no package manager, or it would need an
  // administrator): say so, and show the command to run instead, in full, so it
  // can be read before it is copied.
  if (!step.available) {
    return (
      <>
        <span className="text-[12px] text-faint max-w-64 text-right">{step.reason}</span>
        {step.terminal && (
          <>
            <code
              title={step.terminal}
              className="font-mono text-[11.5px] text-muted bg-panel2 border border-bord rounded px-1.5 py-0.5 max-w-64 truncate"
            >
              {step.terminal}
            </code>
            <Button size="sm" onClick={onCopy}>
              <Copy size={12} /> Copy command
            </Button>
          </>
        )}
        {updateButton}
      </>
    );
  }

  // GitHub is a roster rather than one account, so "add another" points at the
  // card that manages them instead of offering a switch that would read as
  // replacing whoever is signed in.
  if (fix === 'sign-in-github' && check.ok) {
    return (
      <a href="#github-accounts" className="text-[12.5px] text-accent hover:underline">
        Add account
      </a>
    );
  }

  // video_render downloads dependencies too, so it reads as an install like install-git.
  const install = fix.startsWith('install-') || fix === 'video_render';
  const label = install ? 'Install' : check.ok ? 'Switch account' : 'Sign in';
  return (
    <>
      <Button
        size="sm"
        variant={check.ok || !check.required ? 'default' : 'primary'}
        disabled={busy}
        onClick={() => onStart(fix)}
      >
        {install ? <Download size={12} /> : <LogIn size={12} />} {label}
      </Button>
      {updateButton}
    </>
  );
}
