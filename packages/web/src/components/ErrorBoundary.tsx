import { Component, type ErrorInfo, type ReactNode } from 'react';

// The one thing that stops a render exception, and React only offers it as a
// class component. Without one anywhere in the app (task #128), a single throw
// deep in the tree - one activity row whose data is not the shape its formatter
// expects - unmounts everything above it: the row, the tab, the dialog, the
// board, the whole page, leaving the person looking at nothing they can act on.
//
// It is used in two places, at the two scales that matter:
//   - the app root (main.tsx), so the worst case is a message and a way out
//     rather than a blank window.
//   - around one item of a list (the Activity tab's rows), so a row that cannot
//     be drawn costs that row alone and the list around it still reads.
//
// A boundary only catches what happens underneath it during render, so wrapping
// each row separately is what keeps the other rows - and the filter chips above
// them - alive; a single boundary around the whole list would take them all.

type Props = {
  children: ReactNode;
  /** Drawn in place of the children when they throw. Defaults to one quiet line. */
  fallback?: ReactNode | ((error: Error) => ReactNode);
};

type State = { error: Error | null };

export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    // The person gets the fallback; the console keeps the stack, which is the
    // only remaining trace once the throw stops propagating.
    console.error('A component failed to render', error, info.componentStack);
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    const { fallback } = this.props;
    if (typeof fallback === 'function') return fallback(error);
    if (fallback !== undefined) return fallback;
    return <div className="text-[13px] text-faint italic">This could not be shown.</div>;
  }
}

// The app root's fallback. Deliberately plain markup rather than the component
// kit: whatever broke may sit underneath the theme or the toaster, and a
// fallback that throws in turn would blank the page all over again.
export function ErrorScreen({ error }: { error: Error }) {
  return (
    <div className="min-h-screen flex items-center justify-center p-8 bg-bg">
      <div className="max-w-[440px] text-center">
        <div className="text-[15px] font-semibold text-ink-strong">Something went wrong</div>
        <div className="text-[13px] text-muted mt-2">
          Friday could not draw this screen. Reloading usually brings it back.
        </div>
        <div className="text-[11.5px] text-faint mt-2 font-mono break-words">{error.message}</div>
        <button
          onClick={() => window.location.reload()}
          className="mt-5 px-3 py-1.5 text-[13px] font-medium rounded-md bg-accent text-accent-fg hover:bg-accent-hover transition-colors"
        >
          Reload
        </button>
      </div>
    </div>
  );
}
