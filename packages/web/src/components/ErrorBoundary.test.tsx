import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { ErrorBoundary, ErrorScreen } from './ErrorBoundary';

function Boom({ message = 'kaboom' }: { message?: string }): JSX.Element {
  throw new Error(message);
}

// React prints the caught error and its component stack itself; silence that so
// a passing run does not read like a failing one.
beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('ErrorBoundary', () => {
  it('draws the children when nothing throws', () => {
    render(
      <ErrorBoundary>
        <div>all fine</div>
      </ErrorBoundary>,
    );
    expect(screen.getByText('all fine')).toBeInTheDocument();
  });

  it('replaces a throwing subtree with its fallback instead of unmounting the page', () => {
    render(
      <div>
        <span>the rest of the page</span>
        <ErrorBoundary>
          <Boom />
        </ErrorBoundary>
      </div>,
    );
    expect(screen.getByText('This could not be shown.')).toBeInTheDocument();
    expect(screen.getByText('the rest of the page')).toBeInTheDocument();
  });

  it('hands the error to a fallback function', () => {
    render(
      <ErrorBoundary fallback={error => <div>could not draw: {error.message}</div>}>
        <Boom message="bad data" />
      </ErrorBoundary>,
    );
    expect(screen.getByText('could not draw: bad data')).toBeInTheDocument();
  });

  // The reason each list row gets its own boundary: one bad row must not take
  // its neighbours with it.
  it('confines the failure to the one sibling that threw', () => {
    render(
      <div>
        <ErrorBoundary fallback={<div>row 1 failed</div>}>
          <div>row 1</div>
        </ErrorBoundary>
        <ErrorBoundary fallback={<div>row 2 failed</div>}>
          <Boom />
        </ErrorBoundary>
        <ErrorBoundary fallback={<div>row 3 failed</div>}>
          <div>row 3</div>
        </ErrorBoundary>
      </div>,
    );
    expect(screen.getByText('row 1')).toBeInTheDocument();
    expect(screen.getByText('row 2 failed')).toBeInTheDocument();
    expect(screen.getByText('row 3')).toBeInTheDocument();
  });

  it('offers a way out of the app-level failure', () => {
    render(<ErrorScreen error={new Error('bad data')} />);
    expect(screen.getByText('Something went wrong')).toBeInTheDocument();
    expect(screen.getByText('bad data')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reload' })).toBeInTheDocument();
  });
});
