import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { TaskComposer } from './TaskComposer';
import type { Attachment, ComposerAction, ComposerState, TaskDetail } from '../../../api';
import { done, inReview, notStarted, waitingOnPlanGate, workingLive } from '../thread/fixtures';
import { makeAttachment } from '../thread/fixtureRows';

// The one box, in each of the five states the server can put it in. Everything
// the box says about itself - the button's word and the line under it - comes
// from GET /composer, so these tests mock that endpoint with what
// services/taskChat.ts actually returns and assert the box repeats it faithfully
// and posts the right mode back.

// The five states, worded exactly as services/taskChat.ts words them, so a
// change to the server's copy that this file does not follow shows up as a
// failing expectation rather than as silently stale test data.
const STATES: Record<ComposerAction, ComposerState> = {
  answer: {
    action: 'answer',
    label: 'Answer',
    helper: 'Friday is waiting on your answer. Pick an option on the card, or say it in your own words.',
    question_id: 7,
    run_id: null,
    can_interrupt: false,
    can_replan: false,
    reverify: false,
    can_ask: true,
    target: 'code',
  },
  message: {
    action: 'message',
    label: 'Send',
    helper: 'Reaches Friday while it works, usually within seconds. Nothing reruns.',
    question_id: null,
    run_id: 100,
    can_interrupt: true,
    can_replan: false,
    reverify: false,
    can_ask: true,
    target: 'code',
  },
  amend: {
    action: 'amend',
    label: 'Add to the task',
    helper: 'Friday is between steps, so this becomes part of the task and the next step reads it.',
    question_id: null,
    run_id: 100,
    can_interrupt: false,
    can_replan: true,
    reverify: false,
    can_ask: true,
    target: 'code',
  },
  change: {
    action: 'change',
    label: 'Ask for the change',
    helper: 'A quick change on the same branch; the pull request just updates.',
    question_id: null,
    run_id: null,
    can_interrupt: false,
    can_replan: false,
    reverify: false,
    can_ask: true,
    target: 'code',
  },
  spec: {
    action: 'spec',
    label: 'Add to the task',
    helper: 'Becomes part of the task, so the work starts from it.',
    question_id: null,
    run_id: null,
    can_interrupt: false,
    can_replan: false,
    reverify: false,
    can_ask: true,
    target: 'code',
  },
};

// The thread fixture that matches each state, so the box is always exercised
// against a task that could really be in it.
const DETAILS: Record<ComposerAction, () => TaskDetail> = {
  answer: waitingOnPlanGate,
  message: workingLive,
  amend: workingLive,
  change: inReview,
  spec: notStarted,
};

const PLACEHOLDERS: Record<ComposerAction, string> = {
  answer: 'Answer in your own words...',
  message: 'Tell Friday something while it works...',
  amend: 'What else should this task cover?',
  change: 'What should be different?',
  spec: 'What else should this task cover?',
};

const ACK = 'Got it. Friday has your words.';

interface FetchMockOpts {
  sayOk?: boolean;
  ack?: string;
  // The input files the task already owns, as the server would list them.
  // makeAttachment's default is a file that has already gone out (sent_at set),
  // which is what the image attached while filing the ticket is.
  files?: Attachment[];
}

// A stand-in for the three attachment requests the box makes, behaving the way
// the server does (routes/attachments.ts, services/attachments.ts,
// services/taskChat.ts):
//   POST   stages a new file against the task - sent_at null, queued to go out
//   GET    lists the task's input files, narrowed to the staged ones on pending=1
//   /say   marks everything staged as sent, whatever the words turned into
function installFetchMock(state: ComposerState, opts: FetchMockOpts = {}) {
  const files = [...(opts.files ?? [])];
  const fetchMock = vi.fn(async (url: string, init: any = {}) => {
    const method = init.method ?? 'GET';
    const json = (data: unknown, status = 200) => ({ ok: status < 400, status, json: async () => data }) as Response;

    if (url === '/api/tasks/1/composer' && method === 'GET') return json(state);
    if (url === '/api/tasks/1/say' && method === 'POST') {
      if (opts.sayOk === false) return json({ error: 'Friday cannot be interrupted right now' }, 400);
      for (const [i, a] of files.entries()) if (a.sent_at == null) files[i] = { ...a, sent_at: '2026-01-01T00:00:00Z' };
      return json({ action: state.action, ack: opts.ack ?? ACK });
    }
    if (url.startsWith('/api/attachments?owner_kind=task&owner_id=1') && method === 'POST') {
      const saved = makeAttachment({
        id: 100 + files.length,
        filename: String(init.headers?.['x-filename'] ?? 'file'),
        media_type: String(init.headers?.['Content-Type'] ?? 'application/octet-stream'),
        sent_at: null,
      });
      files.push(saved);
      return json(saved);
    }
    // A copy: a response is a snapshot, and the box keeps what it is given.
    if (url.startsWith('/api/attachments') && method === 'GET') {
      const pending = url.includes('&pending=1');
      return json({ attachments: files.filter(a => !pending || a.sent_at == null) });
    }
    // Absorb the refetches invalidateQueries() triggers after every send.
    if (url.startsWith('/api/')) return json({});
    throw new Error(`unhandled fetch: ${method} ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

type FetchMock = ReturnType<typeof installFetchMock>;
const says = (fetchMock: FetchMock) =>
  fetchMock.mock.calls
    .filter(c => c[0] === '/api/tasks/1/say' && c[1]?.method === 'POST')
    .map(c => JSON.parse(c[1].body));

function renderBox(
  action: ComposerAction,
  opts: FetchMockOpts & { state?: Partial<ComposerState>; autoFocus?: boolean; detail?: TaskDetail } = {},
) {
  const state = { ...STATES[action], ...opts.state };
  const fetchMock = installFetchMock(state, opts);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <TaskComposer detail={opts.detail ?? DETAILS[action]()} autoFocus={opts.autoFocus} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { fetchMock };
}

// The textarea, once GET /composer has landed: the box is deliberately
// unusable until the server has said what Send would do, so every test that
// types has to wait for that first.
const box = async () => {
  const el = await screen.findByRole('textbox', { name: 'Talk to this task' });
  await waitFor(() => expect(el).not.toBeDisabled());
  return el;
};

const openMenu = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(await screen.findByRole('button', { name: 'More ways to say this' }));
  return screen.getByRole('menu');
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const ACTIONS = Object.keys(STATES) as ComposerAction[];

describe('the box - what it says it will do', () => {
  it.each(ACTIONS)('%s: labels Send, says what happens, and invites the right words', async action => {
    renderBox(action);

    expect(await box()).toHaveAttribute('placeholder', PLACEHOLDERS[action]);
    expect(screen.getByRole('button', { name: STATES[action].label })).toBeInTheDocument();
    expect(screen.getByText(STATES[action].helper)).toBeInTheDocument();
  });

  it('offers no way to pick a mechanism', async () => {
    renderBox('message');
    await box();

    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
    expect(screen.queryByRole('tab')).not.toBeInTheDocument();
  });

  it('still takes words while Friday waits on a question', async () => {
    renderBox('answer');

    const el = await box();
    expect(screen.getByRole('button', { name: 'Answer' })).toBeDisabled();
    await userEvent.setup().type(el, 'ship it');
    expect(screen.getByRole('button', { name: 'Answer' })).not.toBeDisabled();
  });
});

describe('the box - sending', () => {
  it.each(ACTIONS)('%s: Enter posts the words as mode send and shows the acknowledgement', async action => {
    const user = userEvent.setup();
    const { fetchMock } = renderBox(action, { ack: `Noted (${action}).` });

    const el = await box();
    await user.type(el, 'make the header blue{enter}');

    await waitFor(() => expect(says(fetchMock)).toEqual([{ text: 'make the header blue', mode: 'send' }]));
    expect(await screen.findByText(`Noted (${action}).`)).toBeInTheDocument();
    await waitFor(() => expect(el).toHaveValue(''));
  });

  it('sends from the button as well as from the key', async () => {
    const user = userEvent.setup();
    const { fetchMock } = renderBox('change');

    await user.type(await box(), 'rename the column');
    await user.click(screen.getByRole('button', { name: 'Ask for the change' }));

    await waitFor(() => expect(says(fetchMock)).toEqual([{ text: 'rename the column', mode: 'send' }]));
  });

  it('keeps the text when the send fails, and says nothing on Friday behalf', async () => {
    const user = userEvent.setup();
    const { fetchMock } = renderBox('message', { sayOk: false });

    const el = await box();
    await user.type(el, 'stop that{enter}');

    await waitFor(() => expect(says(fetchMock)).toHaveLength(1));
    expect(el).toHaveValue('stop that');
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('replaces the last acknowledgement rather than stacking them', async () => {
    const user = userEvent.setup();
    renderBox('spec', { ack: 'Added to the task.' });

    const el = await box();
    await user.type(el, 'first{enter}');
    await screen.findByText('Added to the task.');
    await user.type(el, 'second{enter}');

    await waitFor(() => expect(screen.getAllByText('Added to the task.')).toHaveLength(1));
  });

  it('sends nothing at all when the box is empty', async () => {
    const user = userEvent.setup();
    const { fetchMock } = renderBox('spec');

    const el = await box();
    await user.type(el, '{enter}');

    expect(says(fetchMock)).toHaveLength(0);
  });
});

describe('the box - the menu', () => {
  it('offers only asking and a note when nothing is running', async () => {
    const user = userEvent.setup();
    renderBox('spec');
    await box();

    const menu = await openMenu(user);

    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map(i => i.textContent),
    ).toEqual(['Ask a question instead', 'Note to the team']);
  });

  it('adds the interrupt while the agent is reachable', async () => {
    const user = userEvent.setup();
    renderBox('message');
    await box();

    const menu = await openMenu(user);

    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map(i => i.textContent),
    ).toEqual(['Ask a question instead', 'Note to the team', 'Stop what it is doing and redirect']);
  });

  it('adds the replan when the plan has been written and the agent is between steps', async () => {
    const user = userEvent.setup();
    renderBox('amend');
    await box();

    const menu = await openMenu(user);

    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map(i => i.textContent),
    ).toEqual(['Ask a question instead', 'Note to the team', 'Rewrite the plan with this']);
  });

  it('lists asking even while Friday is answering, and says why it cannot be picked', async () => {
    const user = userEvent.setup();
    const { fetchMock } = renderBox('change', { state: { can_ask: false } });

    await user.type(await box(), 'why is it blue?');
    const menu = await openMenu(user);
    const ask = within(menu).getByRole('menuitem', { name: 'Ask a question instead' });

    expect(ask).toBeDisabled();
    expect(ask).toHaveAttribute('title', 'Friday is already answering a question here');
    await user.click(ask);
    expect(says(fetchMock)).toHaveLength(0);
  });

  it('disables every item until something is typed', async () => {
    const user = userEvent.setup();
    renderBox('message');
    await box();

    const menu = await openMenu(user);

    for (const item of within(menu).getAllByRole('menuitem')) expect(item).toBeDisabled();
  });

  it('sends a note to the team as mode note', async () => {
    const user = userEvent.setup();
    const { fetchMock } = renderBox('change', { ack: 'Noted for the team.' });

    const el = await box();
    await user.type(el, 'we shipped this on Friday');
    const menu = await openMenu(user);
    await user.click(within(menu).getByRole('menuitem', { name: 'Note to the team' }));

    await waitFor(() => expect(says(fetchMock)).toEqual([{ text: 'we shipped this on Friday', mode: 'note' }]));
    expect(await screen.findByText('Noted for the team.')).toBeInTheDocument();
    await waitFor(() => expect(el).toHaveValue(''));
  });

  it('sends a question as mode ask', async () => {
    const user = userEvent.setup();
    const { fetchMock } = renderBox('spec');

    await user.type(await box(), 'why does this need a migration?');
    const menu = await openMenu(user);
    await user.click(within(menu).getByRole('menuitem', { name: 'Ask a question instead' }));

    await waitFor(() => expect(says(fetchMock)).toEqual([{ text: 'why does this need a migration?', mode: 'ask' }]));
  });

  it('closes on Escape without sending', async () => {
    const user = userEvent.setup();
    const { fetchMock } = renderBox('message');

    await user.type(await box(), 'hold on');
    await openMenu(user);
    await user.keyboard('{Escape}');

    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
    expect(says(fetchMock)).toHaveLength(0);
  });

  it('closes on a press outside it', async () => {
    const user = userEvent.setup();
    renderBox('message');

    await user.type(await box(), 'hold on');
    await openMenu(user);
    await user.click(document.body);

    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
  });
});

describe('the box - the two choices that cost something', () => {
  it('names what an interrupt costs before sending one', async () => {
    const user = userEvent.setup();
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const { fetchMock } = renderBox('message', { ack: 'Interrupted. Friday is reading your message now.' });

    await user.type(await box(), 'stop, use the other API');
    const menu = await openMenu(user);
    await user.click(within(menu).getByRole('menuitem', { name: 'Stop what it is doing and redirect' }));

    expect(confirmSpy).toHaveBeenCalledWith(
      'Interrupting cancels whatever the agent is doing right now, and a command half-way through may have partly applied.',
    );
    await waitFor(() => expect(says(fetchMock)).toEqual([{ text: 'stop, use the other API', mode: 'interrupt' }]));
    expect(await screen.findByText('Interrupted. Friday is reading your message now.')).toBeInTheDocument();
  });

  it('sends no interrupt when the confirmation is dismissed, and keeps the words', async () => {
    const user = userEvent.setup();
    vi.spyOn(window, 'confirm').mockReturnValue(false);
    const { fetchMock } = renderBox('message');

    const el = await box();
    await user.type(el, 'stop, use the other API');
    const menu = await openMenu(user);
    await user.click(within(menu).getByRole('menuitem', { name: 'Stop what it is doing and redirect' }));

    expect(says(fetchMock)).toHaveLength(0);
    expect(el).toHaveValue('stop, use the other API');
  });

  it('names what a replan reruns before sending one', async () => {
    const user = userEvent.setup();
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const { fetchMock } = renderBox('amend');

    await user.type(await box(), 'the export should stream');
    const menu = await openMenu(user);
    await user.click(within(menu).getByRole('menuitem', { name: 'Rewrite the plan with this' }));

    expect(confirmSpy).toHaveBeenCalledWith('Rewrites the plan with what you typed, then reruns the steps after it.');
    await waitFor(() => expect(says(fetchMock)).toEqual([{ text: 'the export should stream', mode: 'replan' }]));
  });

  it('sends no replan when the confirmation is dismissed', async () => {
    const user = userEvent.setup();
    vi.spyOn(window, 'confirm').mockReturnValue(false);
    const { fetchMock } = renderBox('amend');

    await user.type(await box(), 'the export should stream');
    const menu = await openMenu(user);
    await user.click(within(menu).getByRole('menuitem', { name: 'Rewrite the plan with this' }));

    expect(says(fetchMock)).toHaveLength(0);
  });
});

describe('the box - autoFocus', () => {
  it.each(ACTIONS)('%s: takes the focus when the page was opened at the box', async action => {
    renderBox(action, { autoFocus: true });

    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Talk to this task' })).toHaveFocus());
  });

  it('leaves the focus alone otherwise', async () => {
    renderBox('spec');

    expect(await box()).not.toHaveFocus();
  });
});

// A finished task and a merged one both route to the same "quick change" state
// on the server; the box only ever repeats what it is told, which is what makes
// one component enough for both.
describe('the box - a merged task', () => {
  it('asks for a change on a task that is already done', async () => {
    const user = userEvent.setup();
    const state = { ...STATES.change, reverify: true };
    const fetchMock = installFetchMock(state);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <TaskComposer detail={done()} />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await user.type(await box(), 'use a comma, not a semicolon{enter}');

    await waitFor(() => expect(says(fetchMock)).toEqual([{ text: 'use a comma, not a semicolon', mode: 'send' }]));
  });
});

// Under sm the row wraps: the box takes the whole width, and the helper line,
// Send and the menu share the line below it, rather than the textarea being
// squeezed into a third of the width beside them (docs/task-page-plan.md,
// "Small screens").
describe('the box - on a phone', () => {
  it('gives the text the whole width, Send the next line on the right, and the helper a line of its own', async () => {
    renderBox('message');
    const el = await box();

    expect(el.closest('.flex-wrap')).not.toBeNull();
    expect(el.closest('.order-1')).toHaveClass('w-full', 'sm:w-auto', 'sm:flex-1');
    expect(screen.getByText(STATES.message.helper)).toHaveClass('order-3', 'w-full');
    // Pushed right and kept clear of the assistant's floating button, which
    // sits over the bottom-right corner on a phone.
    expect(screen.getByRole('button', { name: 'Send' }).parentElement).toHaveClass(
      'order-2',
      'max-sm:ml-auto',
      'max-sm:pr-20',
    );
  });
});

// Task #114. The attach row is what the next message will carry, the way a
// chat input shows a file only while it is queued to send. A file that already
// went out - with the ask when the task was filed, or with an earlier message -
// is in the thread, on the card it was said with, and must not sit in the row
// looking queued to go out again. The runs still read every file the task
// owns; only the box stops offering them.
describe('the box - the attach row', () => {
  // The GET the box makes for the list it shows. Waiting for one to land past a
  // count taken earlier is what makes an "is not shown" check below about the
  // server's answer rather than about a fetch still in flight - and, after a
  // send, about the list the box refetched rather than the one it already had.
  const listings = (fetchMock: FetchMock) =>
    fetchMock.mock.calls.filter(c => String(c[0]).startsWith('/api/attachments?') && (c[1]?.method ?? 'GET') === 'GET');
  const listedPast = async (fetchMock: FetchMock, count: number) => {
    await waitFor(() => expect(listings(fetchMock).length).toBeGreaterThan(count));
    await act(() => new Promise<void>(r => setTimeout(r, 0)));
  };

  it('leaves the image that came with the ask out of the row: it is on the ask already', async () => {
    const image = makeAttachment({ id: 1, filename: 'bug-report.png' });
    const { fetchMock } = renderBox('message', {
      detail: workingLive({ attachments: [image] }),
      files: [image],
    });

    await box();
    await listedPast(fetchMock, 0);

    expect(screen.queryByAltText('bug-report.png')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Remove bug-report.png' })).not.toBeInTheDocument();
  });

  it('shows a file only until it goes out with a message, and never brings it back', async () => {
    const user = userEvent.setup();
    const { fetchMock } = renderBox('message');

    const el = await box();
    // Pasting a screenshot is how a file gets into the box (PromptBox.onPaste);
    // the clipboard only reaches a test through the event itself.
    fireEvent.paste(el, { clipboardData: { files: [new File(['binary'], 'diff.png', { type: 'image/png' })] } });
    // Staged: queued for the next message, so the row shows it.
    expect(await screen.findByAltText('diff.png')).toBeInTheDocument();

    const before = listings(fetchMock).length;
    await user.type(el, 'this is what I see{enter}');
    await waitFor(() => expect(says(fetchMock)).toEqual([{ text: 'this is what I see', mode: 'send' }]));
    await screen.findByText(ACK);

    // Sent: the file is on that message in the thread now, and the row is for
    // whatever comes next. Nothing clears the row optimistically - it empties
    // because the send invalidated the listing and the server no longer offers
    // the file as pending, which is the fix working end to end.
    await listedPast(fetchMock, before);
    expect(screen.queryByAltText('diff.png')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Remove diff.png' })).not.toBeInTheDocument();
  });
});
