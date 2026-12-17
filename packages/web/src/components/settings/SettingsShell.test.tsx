import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route, useLocation } from 'react-router-dom';
import { Cog, Users } from 'lucide-react';
import { SettingsShell, UnsavedBar } from './SettingsShell';
import { useSettingsDraft } from './useSettingsDraft';

const TABS = [
  { id: 'health', label: 'Health', icon: <Cog size={14} /> },
  { id: 'people', label: 'People', icon: <Users size={14} /> },
];

function Where() {
  return <div data-testid="where">{useLocation().pathname}</div>;
}

function renderShell(dirty = false) {
  return render(
    <MemoryRouter initialEntries={['/settings/health']}>
      <Routes>
        <Route
          path="/settings/:tab"
          element={
            <SettingsShell title="Settings" tabs={TABS} basePath="/settings" dirty={dirty}>
              <Where />
            </SettingsShell>
          }
        />
      </Routes>
    </MemoryRouter>,
  );
}

describe('SettingsShell', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('renders every tab as a link under the base path and marks the current one', () => {
    renderShell();
    const health = screen.getByRole('link', { name: 'Health' });
    const people = screen.getByRole('link', { name: 'People' });
    expect(health).toHaveAttribute('href', '/settings/health');
    expect(people).toHaveAttribute('href', '/settings/people');
    expect(health.className).toContain('text-accent');
    expect(people.className).not.toContain('text-accent');
  });

  it('switches tabs through the router', async () => {
    renderShell();
    await userEvent.click(screen.getByRole('link', { name: 'People' }));
    expect(screen.getByTestId('where')).toHaveTextContent('/settings/people');
  });

  it('asks before leaving a dirty tab and stays when the person declines', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    renderShell(true);
    await userEvent.click(screen.getByRole('link', { name: 'People' }));
    expect(confirm).toHaveBeenCalledWith('Discard unsaved changes?');
    expect(screen.getByTestId('where')).toHaveTextContent('/settings/health');
  });

  it('leaves a dirty tab once the person confirms', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    renderShell(true);
    await userEvent.click(screen.getByRole('link', { name: 'People' }));
    expect(screen.getByTestId('where')).toHaveTextContent('/settings/people');
  });
});

describe('UnsavedBar', () => {
  afterEach(cleanup);

  it('is absent while there is nothing to save', () => {
    render(<UnsavedBar dirty={false} onSave={() => {}} onDiscard={() => {}} />);
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('offers Save and Discard with the note while dirty', async () => {
    const onSave = vi.fn();
    const onDiscard = vi.fn();
    render(<UnsavedBar dirty note="applies after restart" onSave={onSave} onDiscard={onDiscard} />);
    expect(screen.getByRole('status')).toHaveTextContent('Unsaved changes · applies after restart');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await userEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(onSave).toHaveBeenCalledOnce();
    expect(onDiscard).toHaveBeenCalledOnce();
  });
});

// A tab as the hook sees it: two fields, the bar, and a save that resolves later.
function Harness({
  saved,
  onSave,
}: {
  saved: Record<string, string> | undefined;
  onSave: (n: Record<string, string>) => Promise<void>;
}) {
  const d = useSettingsDraft(saved, onSave);
  return (
    <div>
      <input aria-label="Name" value={d.values.name ?? ''} onChange={d.set('name')} />
      <input aria-label="Url" value={d.values.url ?? ''} onChange={d.set('url')} />
      <UnsavedBar dirty={d.dirty} saving={d.saving} onSave={() => void d.save()} onDiscard={d.discard} />
    </div>
  );
}

describe('useSettingsDraft', () => {
  afterEach(cleanup);

  it('shows the saved values and is clean until something differs', async () => {
    render(<Harness saved={{ name: 'Friday', url: '' }} onSave={async () => {}} />);
    expect(screen.getByLabelText('Name')).toHaveValue('Friday');
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('Url'), 'x');
    expect(screen.getByRole('status')).toBeInTheDocument();
    // Typing the original back makes it clean again: dirty compares values, not keystrokes.
    await userEvent.clear(screen.getByLabelText('Url'));
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('saves the merged record and empties the draft afterwards', async () => {
    const onSave = vi.fn(async () => {});
    render(<Harness saved={{ name: 'Friday', url: '' }} onSave={onSave} />);
    await userEvent.type(screen.getByLabelText('Url'), 'http://a');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSave).toHaveBeenCalledWith({ name: 'Friday', url: 'http://a' });
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('discard drops the typed values', async () => {
    render(<Harness saved={{ name: 'Friday', url: '' }} onSave={async () => {}} />);
    await userEvent.type(screen.getByLabelText('Name'), '!');
    await userEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(screen.getByLabelText('Name')).toHaveValue('Friday');
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('stays clean and cannot save before the server copy arrives', async () => {
    const onSave = vi.fn(async () => {});
    render(<Harness saved={undefined} onSave={onSave} />);
    await userEvent.type(screen.getByLabelText('Name'), 'x');
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(onSave).not.toHaveBeenCalled();
  });
});
