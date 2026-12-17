import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import Personal from './Personal';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Personal: Computer control', () => {
  it('loads the setting and saves a change with a PUT', async () => {
    const puts: unknown[] = [];
    const json = (data: unknown) => ({ ok: true, status: 200, json: async () => data }) as Response;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: { method?: string; body?: string } = {}) => {
        if (url === '/api/computer/settings' && (init.method ?? 'GET') === 'GET')
          return json({ policy: { medium: 'auto' } });
        if (url === '/api/computer/settings' && init.method === 'PUT') {
          puts.push(JSON.parse(init.body ?? '{}'));
          return json({ policy: { medium: 'ask' } });
        }
        throw new Error(`unhandled fetch: ${init.method ?? 'GET'} ${url}`);
      }),
    );
    const user = userEvent.setup();
    render(<Personal />);

    expect(await screen.findByText('Computer control')).toBeInTheDocument();
    expect(
      screen.getByText(/High-risk steps, such as deleting, sending or paying, always ask first/),
    ).toBeInTheDocument();
    const select = screen.getByRole('combobox', { name: /Medium-risk steps/ });
    await waitFor(() => expect(select).toBeEnabled());
    expect(select).toHaveTextContent('Run without asking');

    await user.click(select);
    await user.click(await screen.findByRole('option', { name: 'Ask me first' }));

    await waitFor(() => expect(puts).toEqual([{ policy: { medium: 'ask' } }]));
    await waitFor(() => expect(select).toHaveTextContent('Ask me first'));
  });
});

describe('Personal: Computer control load failure', () => {
  it('says so and retries instead of leaving a dead select', async () => {
    let fail = true;
    const json = (data: unknown) => ({ ok: true, status: 200, json: async () => data }) as Response;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        if (fail) throw new Error('offline');
        return json({ policy: { medium: 'ask' } });
      }),
    );
    const user = userEvent.setup();
    render(<Personal />);

    expect(await screen.findByText(/Could not load/)).toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: /Medium-risk steps/ })).not.toBeInTheDocument();
    fail = false;
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    const select = await screen.findByRole('combobox', { name: /Medium-risk steps/ });
    await waitFor(() => expect(select).toHaveTextContent('Ask me first'));
  });
});
