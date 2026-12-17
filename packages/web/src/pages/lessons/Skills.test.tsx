import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Skills } from './Skills';
import { api, type Skill, type SkillProposal, type SkillVersion } from '../../api';

function skill(over: Partial<Skill> = {}): Skill {
  return {
    id: 4,
    user_id: 1,
    name: 'Rename files',
    description: 'Rename many files at once',
    keywords: ['rename'],
    body: '1. List the folder.\n2. Rename.',
    version: 2,
    status: 'active',
    times_used: 5,
    times_succeeded: 4,
    times_failed: 1,
    created_at: '2026-09-01T00:00:00.000Z',
    updated_at: '2026-09-01T00:00:00.000Z',
    ...over,
  };
}

function proposal(over: Partial<SkillProposal> = {}, name = 'Send the weekly mail'): SkillProposal {
  const s = skill({ id: 8, name, version: 0, body: '' });
  const version: SkillVersion = {
    id: 21,
    skill_id: 8,
    version: 1,
    body: '1. Open Outlook.',
    reason: 'first time',
    source: 'learner',
    status: 'proposed',
    job_id: 3,
    created_at: '2026-09-01T00:00:00.000Z',
    decided_at: null,
  };
  return { version, skill: s, is_new: true, ...over };
}

let data: { skills: Skill[]; proposals: SkillProposal[] };
let auto = false;

function serve() {
  return vi.spyOn(api, 'get').mockImplementation((url: string) => {
    if (url === '/api/assistant/skills') return Promise.resolve(data);
    if (url === '/api/assistant/skills/settings') return Promise.resolve({ auto_accept: auto });
    if (url === '/api/assistant/skills/4/versions')
      return Promise.resolve({
        versions: [
          {
            id: 2,
            skill_id: 4,
            version: 2,
            body: 'x',
            reason: 'step 2 was wrong',
            source: 'learner',
            status: 'accepted',
            job_id: 1,
            created_at: '',
            decided_at: '',
          },
          {
            id: 1,
            skill_id: 4,
            version: 1,
            body: 'y',
            reason: '',
            source: 'human',
            status: 'accepted',
            job_id: null,
            created_at: '',
            decided_at: '',
          },
        ],
      });
    return Promise.reject(new Error(`unexpected ${url}`));
  }) as ReturnType<typeof vi.spyOn>;
}

const renderSkills = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <Skills />
    </QueryClientProvider>,
  );

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  auto = false;
});

test('lists proposals first, then skills with version, counts and description', async () => {
  data = { skills: [skill()], proposals: [proposal()] };
  serve();
  renderSkills();
  expect(await screen.findByText('Send the weekly mail')).toBeInTheDocument();
  expect(screen.getByText('new')).toBeInTheDocument();
  expect(screen.getByText('first time')).toBeInTheDocument();
  expect(screen.getByText('Rename files')).toBeInTheDocument();
  expect(screen.getByText('v2')).toBeInTheDocument();
  expect(screen.getByText('used 5 / ok 4 / failed 1')).toBeInTheDocument();
  expect(screen.getByText('Rename many files at once')).toBeInTheDocument();
});

test('View expands a proposal body', async () => {
  data = { skills: [], proposals: [proposal()] };
  serve();
  const user = userEvent.setup();
  renderSkills();
  expect(screen.queryByText('1. Open Outlook.')).not.toBeInTheDocument();
  await user.click(await screen.findByRole('button', { name: 'View Send the weekly mail' }));
  expect(screen.getByText('1. Open Outlook.')).toBeInTheDocument();
});

test('Accept and Reject post to the version routes', async () => {
  data = { skills: [], proposals: [proposal(), proposal({ version: { ...proposal().version, id: 22 } }, 'Other')] };
  serve();
  const post = vi.spyOn(api, 'post').mockResolvedValue({ ok: true });
  const user = userEvent.setup();
  renderSkills();
  await user.click(await screen.findByRole('button', { name: 'Accept Send the weekly mail' }));
  expect(post).toHaveBeenCalledWith('/api/assistant/skills/8/versions/21/accept');
  await user.click(screen.getByRole('button', { name: 'Reject Other' }));
  expect(post).toHaveBeenLastCalledWith('/api/assistant/skills/8/versions/22/reject');
});

test('Retire patches the status', async () => {
  data = { skills: [skill()], proposals: [] };
  serve();
  const patch = vi.spyOn(api, 'patch').mockResolvedValue({ skill: skill({ status: 'retired' }) });
  const user = userEvent.setup();
  renderSkills();
  await user.click(await screen.findByRole('button', { name: 'Retire Rename files' }));
  expect(patch).toHaveBeenCalledWith('/api/assistant/skills/4', { status: 'retired' });
});

test('the body and History open on Steps', async () => {
  data = { skills: [skill()], proposals: [] };
  serve();
  const user = userEvent.setup();
  renderSkills();
  await user.click(await screen.findByRole('button', { name: 'Show steps of Rename files' }));
  expect(screen.getByText(/1\. List the folder\./)).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'History' }));
  expect(await screen.findByText('v2 - Friday, accepted: step 2 was wrong')).toBeInTheDocument();
  expect(screen.getByText('v1 - you, accepted')).toBeInTheDocument();
});

test('the automatic switch reads and writes the setting', async () => {
  data = { skills: [], proposals: [] };
  serve();
  const put = vi.spyOn(api, 'put').mockResolvedValue({ auto_accept: true });
  const user = userEvent.setup();
  renderSkills();
  const sw = await screen.findByRole('switch', { name: 'Accept proposals automatically' });
  await waitFor(() => expect(sw).toHaveAttribute('aria-checked', 'false'));
  await user.click(sw);
  expect(put).toHaveBeenCalledWith('/api/assistant/skills/settings', { auto_accept: true });
});

test('a failed accept shows a toast', async () => {
  data = { skills: [], proposals: [proposal()] };
  serve();
  vi.spyOn(api, 'post').mockRejectedValue(new Error('nope'));
  const toastSpy = vi.spyOn(toast, 'error').mockImplementation(() => 1);
  const user = userEvent.setup();
  renderSkills();
  await user.click(await screen.findByRole('button', { name: 'Accept Send the weekly mail' }));
  await waitFor(() => expect(toastSpy).toHaveBeenCalledWith('nope', expect.anything()));
});

test('says so when nothing has been learned', async () => {
  data = { skills: [], proposals: [] };
  serve();
  renderSkills();
  expect(await screen.findByText(/has not learned a procedure yet/)).toBeInTheDocument();
});
