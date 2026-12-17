import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ToolCall } from './buildStageThread';
import { ToolRow } from './ToolRow';

// The tool calls of one stretch of a stage's work: enough on the face to follow
// what the agent is doing, and the whole call one click away
// (docs/task-chat-plan.md, "The stage chat").

const call = (over: Partial<ToolCall> & { id: string }): ToolCall => ({
  name: 'Read',
  detail: 'src/a.ts',
  status: 'ok',
  ...over,
});

describe('ToolRow', () => {
  it('counts the calls and names them on the header', () => {
    render(
      <ToolRow
        calls={[
          call({ id: '1', name: 'Read', detail: 'a.ts' }),
          call({ id: '2', name: 'Read', detail: 'b.ts' }),
          call({ id: '3', name: 'Edit', detail: 'a.ts' }),
          call({ id: '4', name: 'Bash', detail: 'npm test' }),
        ]}
      />,
    );

    expect(screen.getByRole('button', { name: /4 tool calls · Read ×2, Edit, Bash/ })).toBeInTheDocument();
  });

  it('shows every call on the face, and its result only once opened', async () => {
    const user = userEvent.setup();
    render(
      <ToolRow
        calls={[
          call({ id: '1', name: 'Bash', detail: 'npm test', result: '12 passed' }),
          call({ id: '2', name: 'Edit', detail: 'src/a.ts', result: 'wrote 3 lines' }),
        ]}
      />,
    );

    expect(screen.getByText('npm test')).toBeInTheDocument();
    expect(screen.queryByText('12 passed')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /2 tool calls/ }));

    expect(screen.getByText('12 passed')).toBeInTheDocument();
    expect(screen.getByText('wrote 3 lines')).toBeInTheDocument();
  });

  // Task #141: the header used to close only when every call was open, so a
  // group with one call opened by hand could never be folded back from it.
  it('closes the group from the header when only some calls are open', async () => {
    const user = userEvent.setup();
    render(
      <ToolRow
        calls={[
          call({ id: '1', name: 'Bash', detail: 'npm test', result: '12 passed' }),
          call({ id: '2', name: 'Edit', detail: 'src/a.ts', result: 'wrote 3 lines' }),
        ]}
      />,
    );
    const header = screen.getByRole('button', { name: /2 tool calls/ });

    await user.click(screen.getByRole('button', { name: /^Bash/ }));
    expect(screen.getByText('12 passed')).toBeInTheDocument();
    expect(header).toHaveAttribute('aria-expanded', 'true');

    await user.click(header);

    expect(screen.queryByText('12 passed')).not.toBeInTheDocument();
    expect(screen.queryByText('wrote 3 lines')).not.toBeInTheDocument();
    expect(header).toHaveAttribute('aria-expanded', 'false');
  });

  it('closes an opened call from its own row', async () => {
    const user = userEvent.setup();
    render(<ToolRow calls={[call({ id: '1', name: 'Bash', detail: 'npm test', result: '12 passed' })]} />);
    const row = screen.getByRole('button', { name: /Bash/ });

    await user.click(row);
    expect(row).toHaveAttribute('aria-expanded', 'true');
    await user.click(row);

    expect(row).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('12 passed')).not.toBeInTheDocument();
  });

  it('opens a single call from its own row, with no count header above it', async () => {
    const user = userEvent.setup();
    render(<ToolRow calls={[call({ id: '1', name: 'Bash', detail: 'npm test', result: '12 passed' })]} />);

    expect(screen.queryByText(/tool call/)).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Bash/ }));

    expect(screen.getByText('12 passed')).toBeInTheDocument();
  });

  it('has nothing to show for a call that is still running', async () => {
    const user = userEvent.setup();
    render(<ToolRow calls={[call({ id: '1', name: 'Bash', detail: 'npm test', status: 'running' })]} />);

    await user.click(screen.getByRole('button', { name: /Bash/ }));

    expect(screen.getByText('npm test')).toBeInTheDocument();
    expect(document.querySelector('pre')).toBeNull();
  });

  it('says when the judge made the calls', () => {
    render(<ToolRow calls={[call({ id: '1' })]} role="judge" />);

    expect(screen.getByText('Judge')).toBeInTheDocument();
  });

  it('marks a failed call apart from a finished one', () => {
    render(<ToolRow calls={[call({ id: '1', name: 'Edit', status: 'error', result: 'no match' })]} />);

    expect(screen.getByRole('button', { name: /Edit/ })).toHaveAttribute('data-status', 'error');
  });
});
