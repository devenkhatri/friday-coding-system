import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, createEvent, fireEvent, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import WorkflowEditor from './WorkflowEditor';
import { api, type StageDef, type WorkflowDef } from '../api';

// The editor: a rail of stages in run order on the left, the selected stage on
// the right, the server validating as you type, and the YAML in a drawer.

vi.mock('../api', async () => {
  const actual = await vi.importActual<typeof import('../api')>('../api');
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), del: vi.fn() } };
});

const stage = (id: string, title: string, over: Partial<StageDef> = {}): StageDef => ({
  id,
  title,
  model: 'sonnet',
  permissionMode: 'acceptEdits',
  allowedTools: ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash'],
  gate: 'auto',
  retry: 0,
  maxTurns: 60,
  timeoutMin: 25,
  prompt: `do ${id}`,
  ...over,
});

const definition = (): WorkflowDef => ({
  name: 'Feature',
  description: 'the default workflow',
  stages: [
    stage('plan', 'Plan', {
      gate: 'human',
      model: 'opus',
      permissionMode: 'default',
      allowedTools: ['Read', 'Glob', 'Grep', 'Bash'],
    }),
    stage('implement', 'Implement'),
    stage('test', 'Test'),
  ],
  finalize: { commit: true, pr: 'auto' },
  reflection: { model: 'haiku' },
});

const project: any = {
  project: {
    id: 1,
    name: 'Demo',
    role: 'admin',
    model_ladder: {
      think: { model: 'opus', effort: 'high' },
      build: { model: 'sonnet', effort: 'medium' },
      mechanical: { model: 'sonnet', effort: '' },
    },
  },
};

const OPTIONS = {
  models: [
    { value: 'sonnet', label: 'Sonnet' },
    { value: 'opus', label: 'Opus' },
  ],
  tools: ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash'],
  permissionModes: ['default', 'acceptEdits', 'plan'],
  check: {
    exhausted: ['fail', 'human', 'continue'],
    maxRounds: 5,
    defaultRounds: 2,
    judgeDefaults: { prompt: 'judge it', allowedTools: ['Read'], maxTurns: 40, timeoutMin: 20 },
  },
};
const TEMPLATES = [
  { workflow: 'Feature', stage: stage('plan', 'Plan', { gate: 'human', model: 'opus' }) },
  {
    workflow: 'Feature',
    stage: stage('implement', 'Implement', {
      check: {
        judge: { model: 'opus', prompt: 'verify', allowedTools: ['Read'], maxTurns: 40, timeoutMin: 20 },
        rounds: 2,
        onExhausted: 'human',
      },
    }),
  },
  { workflow: 'Bugfix', stage: stage('reproduce', 'Reproduce', { model: 'opus' }) },
  { workflow: 'Bugfix', stage: stage('sync', 'Sync with main') },
];

function renderEditor(entry = '/projects/1/workflows/7') {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={[entry]}>
        <Routes>
          <Route path="/projects/:projectId/workflows" element={<Outlet context={project} />}>
            <Route path="new/edit" element={<WorkflowEditor />} />
            <Route path=":workflowId" element={<WorkflowEditor />} />
          </Route>
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

// jsdom has no drag machinery, so the events are synthesized: dataTransfer is a
// stub and clientY has to be defined on the event by hand. getBoundingClientRect
// returns zeroes there, so clientY 0 lands above the row and 10 lands below it.
function dragRowOnto(from: HTMLElement, to: HTMLElement, clientY: number) {
  const dataTransfer = { setData: vi.fn(), getData: vi.fn(), effectAllowed: '', dropEffect: '' };
  fireEvent.pointerDown(within(from).getByLabelText(/^Reorder stage/));
  fireEvent.dragStart(from, { dataTransfer });
  const over = createEvent.dragOver(to, { dataTransfer });
  Object.defineProperty(over, 'clientY', { value: clientY });
  fireEvent(to, over);
  fireEvent.drop(to, { dataTransfer });
}

const rows = () => screen.getAllByLabelText(/^Reorder stage /).map(h => h.closest('[data-stage-row]') as HTMLElement);
const titles = () =>
  screen
    .getAllByLabelText(/^Reorder stage /)
    .map(h => h.getAttribute('aria-label')!.replace(/^Reorder stage \d+: /, ''));
const stagePanel = () => screen.getByRole('region', { name: /^Stage \d/ });

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.get).mockImplementation((path: string) =>
    path.endsWith('/workflows')
      ? Promise.resolve({ options: OPTIONS } as any)
      : path.endsWith('/stage-templates')
        ? Promise.resolve({ templates: TEMPLATES } as any)
        : Promise.resolve({ definition: definition(), yaml: 'name: Feature\n' } as any),
  );
  // The validator echoes the definition as valid unless a stage has no prompt.
  vi.mocked(api.post).mockImplementation(async (path: string, body: any) => {
    if (path === '/api/workflows/validate') {
      const def = body.definition ?? null;
      const bad = def?.stages.find((s: StageDef) => !s.prompt.trim());
      if (bad) return { ok: false, error: `stage "${bad.id}": prompt is required` };
      return {
        ok: true,
        definition: def,
        yaml: `name: ${def?.name ?? ''}\nstages: ${def?.stages.length ?? 0}\n`,
      };
    }
    return { id: 9 };
  });
  vi.mocked(api.put).mockResolvedValue({ id: 7 });
});

describe('WorkflowEditor rail and stage ordering', () => {
  it('lists the stages in workflow order and opens the first one', async () => {
    renderEditor();
    await waitFor(() => expect(titles()).toEqual(['Plan', 'Implement', 'Test']));
    expect(within(stagePanel()).getByRole('textbox', { name: 'Stage title' })).toHaveValue('Plan');
    expect(screen.getByLabelText('Summary')).toHaveTextContent('3 stages · 1 human gate · 0 checks');
  });

  it('reorders stages by dragging one above another, and from the keyboard', async () => {
    renderEditor();
    await waitFor(() => expect(titles()).toHaveLength(3));
    dragRowOnto(rows()[2], rows()[0], 0);
    expect(titles()).toEqual(['Test', 'Plan', 'Implement']);
    fireEvent.keyDown(within(rows()[0]).getByLabelText(/^Reorder stage/), { key: 'ArrowDown' });
    expect(titles()).toEqual(['Plan', 'Test', 'Implement']);
  });

  it('persists the new order to the workflow definition', async () => {
    const user = userEvent.setup();
    renderEditor();
    await waitFor(() => expect(titles()).toHaveLength(3));
    dragRowOnto(rows()[2], rows()[0], 0);
    await waitFor(() => expect(screen.getByRole('button', { name: /Save workflow/ })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: /Save workflow/ }));
    await waitFor(() => expect(api.put).toHaveBeenCalled());
    const [path, body] = vi.mocked(api.put).mock.calls[0] as [string, { definition: WorkflowDef }];
    expect(path).toBe('/api/projects/1/workflows/7');
    expect(body.definition.stages.map(s => s.id)).toEqual(['test', 'plan', 'implement']);
  });

  it('adds a stage from the builtins, prefilled and deduplicated, and a custom one', async () => {
    const user = userEvent.setup();
    renderEditor();
    await waitFor(() => expect(titles()).toHaveLength(3));
    await user.click(screen.getByRole('button', { name: 'Add stage' }));
    const menu = await screen.findByRole('menu', { name: 'Add stage' });
    // One entry per title, run order first, then Custom.
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map(m => (m.querySelector('span') ?? m.querySelector('div'))!.textContent.trim()),
    ).toEqual(['Plan', 'Reproduce', 'Implement', 'Sync with main', 'Custom stage']);
    await user.click(within(menu).getByRole('menuitem', { name: /^Implement/ }));
    expect(titles()).toEqual(['Plan', 'Implement', 'Test', 'Implement']);
    // The copy keeps the template's check and gets its own id.
    expect(within(stagePanel()).getByRole('button', { name: /Remove check/ })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /^Advanced/ }));
    expect(screen.getByRole('textbox', { name: 'Stage id' })).toHaveValue('implement-2');
    await user.click(screen.getByRole('button', { name: 'Add stage' }));
    await user.click(await screen.findByRole('menuitem', { name: /Custom stage/ }));
    expect(titles()).toHaveLength(5);
  });
});

describe('WorkflowEditor stage panel', () => {
  it('shows the essentials first, keeps the tuning under Advanced, and follows the title into the id', async () => {
    const user = userEvent.setup();
    renderEditor();
    await waitFor(() => expect(titles()).toHaveLength(3));
    expect(screen.queryByRole('textbox', { name: 'Stage id' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /^Advanced/ }));
    expect(screen.getByRole('textbox', { name: 'Stage id' })).toHaveValue('plan');
    await user.clear(screen.getByRole('textbox', { name: 'Stage title' }));
    await user.type(screen.getByRole('textbox', { name: 'Stage title' }), 'Plan the work');
    expect(screen.getByRole('textbox', { name: 'Stage id' })).toHaveValue('plan-the-work');
    expect(titles()[0]).toBe('Plan the work');
  });

  it('turns a capability into the permission mode and tools behind it', async () => {
    const user = userEvent.setup();
    renderEditor();
    await waitFor(() => expect(titles()).toHaveLength(3));
    expect(screen.getByRole('radio', { name: 'Read-only' })).toHaveAttribute('aria-checked', 'true'); // Plan is read-only
    await user.click(rows()[1]);
    expect(screen.getByRole('radio', { name: 'Edit code' })).toHaveAttribute('aria-checked', 'true');
    await user.click(screen.getByRole('radio', { name: 'Plan only' }));
    await user.click(screen.getByRole('button', { name: /^Advanced/ }));
    expect(screen.getByRole('combobox', { name: 'Permissions' })).toHaveTextContent('plan');
  });

  it('shows a stage scope and saves a change to it', async () => {
    const user = userEvent.setup();
    renderEditor();
    await waitFor(() => expect(titles()).toHaveLength(3));
    // Plan carries no scope, which reads as "This repository".
    expect(screen.getByRole('combobox', { name: 'Scope' })).toHaveTextContent('This repository');
    expect(
      screen.getByText(/^Whole project runs once for the task, in a workspace that holds every repository./),
    ).toBeInTheDocument();
    await user.click(screen.getByRole('combobox', { name: 'Scope' }));
    await user.click(await screen.findByRole('option', { name: 'Whole project' }));
    expect(screen.getByRole('combobox', { name: 'Scope' })).toHaveTextContent('Whole project');
    await waitFor(() => expect(screen.getByRole('button', { name: /Save workflow/ })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: /Save workflow/ }));
    await waitFor(() => expect(api.put).toHaveBeenCalled());
    const [, body] = vi.mocked(api.put).mock.calls[0] as [string, { definition: WorkflowDef }];
    expect(body.definition.stages[0].scope).toBe('project');
    expect(body.definition.stages[1].scope).toBeUndefined();
  });

  it('Automatic scope saves as auto', async () => {
    const user = userEvent.setup();
    renderEditor();
    await waitFor(() => expect(titles()).toHaveLength(3));
    await user.click(screen.getByRole('combobox', { name: 'Scope' }));
    await user.click(await screen.findByRole('option', { name: 'Automatic' }));
    expect(screen.getByRole('combobox', { name: 'Scope' })).toHaveTextContent('Automatic');
    await waitFor(() => expect(screen.getByRole('button', { name: /Save workflow/ })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: /Save workflow/ }));
    await waitFor(() => expect(api.put).toHaveBeenCalled());
    const [, body] = vi.mocked(api.put).mock.calls[0] as [string, { definition: WorkflowDef }];
    expect(body.definition.stages[0].scope).toBe('auto');
  });

  it("shows a stage's rung, not the placeholder model, on the rail and in the model select", async () => {
    vi.mocked(api.get).mockImplementation((path: string) =>
      path.endsWith('/workflows')
        ? Promise.resolve({ options: OPTIONS } as any)
        : path.endsWith('/stage-templates')
          ? Promise.resolve({ templates: TEMPLATES } as any)
          : Promise.resolve({
              definition: {
                ...definition(),
                stages: [
                  stage('plan', 'Plan', { rung: 'think', gate: 'human' }),
                  stage('implement', 'Implement'),
                  stage('test', 'Test'),
                ],
              },
              yaml: 'name: Feature\n',
            } as any),
    );
    renderEditor();
    await waitFor(() => expect(titles()).toHaveLength(3));
    expect(within(rows()[0]).getByText('think')).toBeInTheDocument();
    expect(within(rows()[0]).queryByText('sonnet')).not.toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Model' })).toHaveTextContent('Think rung - Opus at high');
    expect(screen.getByRole('combobox', { name: 'Model' })).not.toHaveTextContent('Sonnet');
  });

  it('picking a rung saves rung with no model, and picking a model saves model with no rung', async () => {
    const user = userEvent.setup();
    renderEditor();
    await waitFor(() => expect(titles()).toHaveLength(3));
    // Plan starts on an explicit model (opus): the select offers it under "Models".
    expect(screen.getByRole('combobox', { name: 'Model' })).toHaveTextContent('Opus');

    await user.click(screen.getByRole('combobox', { name: 'Model' }));
    await user.click(await screen.findByRole('option', { name: 'Think rung - Opus at high' }));
    expect(screen.getByRole('combobox', { name: 'Model' })).toHaveTextContent('Think rung');

    await waitFor(() => expect(screen.getByRole('button', { name: /Save workflow/ })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: /Save workflow/ }));
    await waitFor(() => expect(api.put).toHaveBeenCalled());
    {
      const [, body] = vi.mocked(api.put).mock.calls[0] as [string, { definition: WorkflowDef }];
      expect(body.definition.stages[0].rung).toBe('think');
      expect(body.definition.stages[0].model).toBeUndefined();
    }

    vi.mocked(api.put).mockClear();
    await user.click(screen.getByRole('combobox', { name: 'Model' }));
    await user.click(await screen.findByRole('option', { name: 'Sonnet' }));
    expect(screen.getByRole('combobox', { name: 'Model' })).toHaveTextContent('Sonnet');
    await waitFor(() => expect(screen.getByRole('button', { name: /Save workflow/ })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: /Save workflow/ }));
    await waitFor(() => expect(api.put).toHaveBeenCalled());
    const [, body] = vi.mocked(api.put).mock.calls[0] as [string, { definition: WorkflowDef }];
    expect(body.definition.stages[0].model).toBe('sonnet');
    expect(body.definition.stages[0].rung).toBeUndefined();
  });

  it('validates as you type: a stage without instructions marks the rail, explains, and holds Save', async () => {
    const user = userEvent.setup();
    renderEditor();
    await waitFor(() => expect(titles()).toHaveLength(3));
    await user.clear(screen.getByRole('textbox', { name: 'Stage instructions' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('stage "plan": prompt is required');
    expect(within(rows()[0]).getByLabelText('has a problem')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Save workflow/ })).toBeDisabled();
    await user.type(screen.getByRole('textbox', { name: 'Stage instructions' }), 'plan it');
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole('button', { name: /Save workflow/ })).toBeEnabled());
  });

  it('adds a check to a stage, judged on the stage model by default, and saves it', async () => {
    const user = userEvent.setup();
    renderEditor();
    await waitFor(() => expect(titles()).toHaveLength(3));
    await user.click(rows()[1]);
    await user.click(screen.getByRole('button', { name: /Add a check/ }));
    expect(screen.getByDisplayValue('judge it')).toBeInTheDocument();
    await user.type(screen.getByPlaceholderText('npm test'), 'npm test');
    await user.click(screen.getByRole('combobox', { name: 'When the rounds run out' }));
    await user.click(await screen.findByRole('option', { name: /ask me, with the findings/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: /Save workflow/ })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: /Save workflow/ }));
    await waitFor(() => expect(api.put).toHaveBeenCalled());
    const [, body] = vi.mocked(api.put).mock.calls[0] as [string, { definition: WorkflowDef }];
    expect(body.definition.stages[1].check).toEqual({
      command: 'npm test',
      rounds: 2,
      onExhausted: 'human',
      judge: { model: 'sonnet', prompt: 'judge it', allowedTools: ['Read'], maxTurns: 40, timeoutMin: 20 },
    });
    expect(body.definition.stages[0].check).toBeUndefined();
  });

  it('opens the workflow-level settings from the rail', async () => {
    const user = userEvent.setup();
    renderEditor();
    await waitFor(() => expect(titles()).toHaveLength(3));
    await user.click(screen.getByRole('button', { name: /When the run ends/ }));
    expect(screen.getByText('What Friday does once the last stage is through.')).toBeInTheDocument();
  });
});

// Task #142: the stages drawn as a map above the form, where a click selects
// and every edit still happens in the form, and the list one click away.
describe('WorkflowEditor map view', () => {
  const workflowMap = () => within(screen.getByRole('group', { name: 'Workflow map' }));

  it('draws the stages as a map, opens a clicked one in the form, and switches back to the list', async () => {
    const user = userEvent.setup();
    renderEditor();
    await waitFor(() => expect(titles()).toHaveLength(3));

    await user.click(screen.getByRole('button', { name: 'Map' }));

    // The map replaces the rail's list rather than repeating it.
    expect(screen.queryAllByLabelText(/^Reorder stage /)).toHaveLength(0);
    expect(workflowMap().getByText('Feature')).toBeInTheDocument();
    expect(
      workflowMap()
        .getAllByRole('button')
        .map(b => b.textContent),
    ).toEqual(['1Planopus · gate', '2Implementsonnet', '3Testsonnet', 'When the run endscommit · PR']);
    expect(workflowMap().getByRole('button', { name: /^1Plan/ })).toHaveAttribute('aria-pressed', 'true');

    await user.click(workflowMap().getByRole('button', { name: /^3Test/ }));
    expect(within(stagePanel()).getByRole('textbox', { name: 'Stage title' })).toHaveValue('Test');

    // An edit in the form redraws the map.
    await user.type(within(stagePanel()).getByRole('textbox', { name: 'Stage title' }), 's');
    expect(workflowMap().getByRole('button', { name: /^3Tests/ })).toHaveAttribute('aria-pressed', 'true');

    await user.click(workflowMap().getByRole('button', { name: /^When the run ends/ }));
    expect(screen.getByText('What Friday does once the last stage is through.')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'List' }));
    expect(screen.queryByRole('group', { name: 'Workflow map' })).not.toBeInTheDocument();
    expect(titles()).toEqual(['Plan', 'Implement', 'Tests']);
  });

  it("hangs a stage's check off it, and a click on the check opens that stage", async () => {
    const user = userEvent.setup();
    const def = definition();
    def.stages[1].check = {
      judge: { model: 'opus', prompt: 'verify', allowedTools: ['Read'], maxTurns: 40, timeoutMin: 20 },
      rounds: 2,
      onExhausted: 'human',
    };
    def.stages[2].scope = 'project';
    vi.mocked(api.get).mockImplementation((path: string) =>
      path.endsWith('/workflows')
        ? Promise.resolve({ options: OPTIONS } as any)
        : path.endsWith('/stage-templates')
          ? Promise.resolve({ templates: TEMPLATES } as any)
          : Promise.resolve({ definition: def, yaml: 'name: Feature\n' } as any),
    );
    renderEditor();
    await waitFor(() => expect(titles()).toHaveLength(3));
    await user.click(screen.getByRole('button', { name: 'Map' }));

    expect(workflowMap().getByRole('button', { name: /^3Test/ })).toHaveTextContent('sonnet · Whole project');
    await user.click(workflowMap().getByRole('button', { name: 'Checkjudged by opus · up to 2 rounds' }));
    expect(within(stagePanel()).getByRole('textbox', { name: 'Stage title' })).toHaveValue('Implement');
  });
});

describe('WorkflowEditor YAML drawer', () => {
  it('opens beside the form, shows the current YAML, and rewrites the form when the text parses', async () => {
    const user = userEvent.setup();
    renderEditor();
    await waitFor(() => expect(titles()).toHaveLength(3));
    await user.click(screen.getByRole('button', { name: 'YAML' }));
    const box = await screen.findByRole('textbox', { name: 'Workflow YAML' });
    await waitFor(() => expect(box).toHaveValue('name: Feature\nstages: 3\n'));

    vi.mocked(api.post).mockImplementation(async (path: string, body: any) => {
      if (path === '/api/workflows/validate' && body.yaml)
        return {
          ok: true,
          definition: { ...definition(), name: 'Renamed', stages: definition().stages.slice(0, 2) },
          yaml: body.yaml,
        };
      return { ok: true, definition: body.definition, yaml: 'name: Renamed\nstages: 2\n' };
    });
    await user.click(box);
    await user.type(box, 'x');
    await waitFor(() => expect(titles()).toEqual(['Plan', 'Implement']));
    expect(screen.getByDisplayValue('Renamed')).toBeInTheDocument();
  });
});

describe('WorkflowEditor new workflow', () => {
  it('starts from a handed-over definition and saves it as a new workflow', async () => {
    const user = userEvent.setup();
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter
          initialEntries={[
            { pathname: '/projects/1/workflows/new/edit', state: { definition: { ...definition(), name: 'Docs' } } },
          ]}
        >
          <Routes>
            <Route path="/projects/:projectId/workflows" element={<Outlet context={project} />}>
              <Route path="new/edit" element={<WorkflowEditor />} />
              <Route path=":workflowId" element={<div>saved page</div>} />
            </Route>
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await waitFor(() => expect(titles()).toHaveLength(3));
    expect(screen.getByDisplayValue('Docs')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: /Save workflow/ })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: /Save workflow/ }));
    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith(
        '/api/projects/1/workflows',
        expect.objectContaining({ definition: expect.objectContaining({ name: 'Docs' }) }),
      ),
    );
    await waitFor(() => expect(screen.getByText('saved page')).toBeInTheDocument());
  });
});

describe('WorkflowEditor AI help on a stage', () => {
  it('writes the instructions from a note and puts them in the stage', async () => {
    const user = userEvent.setup();
    renderEditor();
    await waitFor(() => expect(titles()).toHaveLength(3));
    await user.click(screen.getByRole('button', { name: /Write with AI/ }));
    await user.type(
      screen.getByRole('textbox', { name: 'What should this stage do?' }),
      'plan the change in three bullets',
    );
    // Matched by URL, not by call order: the debounced /api/workflows/validate
    // request the editor fires 350ms after the last keystroke can land before the
    // Write click, and a one-shot mock would be claimed by whichever POST comes
    // first rather than the write-stage request it's meant for.
    vi.mocked(api.post).mockImplementation(async (path: string, body: any) => {
      if (path.endsWith('/workflows/write-stage'))
        return { prompt: 'Plan the change in three bullets, then stop.', cost_usd: 0.03 };
      const def = body.definition ?? null;
      const bad = def?.stages.find((s: StageDef) => !s.prompt.trim());
      if (bad) return { ok: false, error: `stage "${bad.id}": prompt is required` };
      return {
        ok: true,
        definition: def,
        yaml: `name: ${def?.name ?? ''}\nstages: ${def?.stages.length ?? 0}\n`,
      };
    });
    await user.click(screen.getByRole('button', { name: 'Write' }));
    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: 'Stage instructions' })).toHaveValue(
        'Plan the change in three bullets, then stop.',
      ),
    );
    const call = vi.mocked(api.post).mock.calls.find(c => c[0] === '/api/projects/1/workflows/write-stage')!;
    expect((call[1] as any).note).toBe('plan the change in three bullets');
    expect((call[1] as any).stage.id).toBe('plan');
  });

  it('previews what the stage agent receives, around a task of the project', async () => {
    const user = userEvent.setup();
    renderEditor();
    await waitFor(() => expect(titles()).toHaveLength(3));
    vi.mocked(api.post).mockImplementation(async (path: string, body: any) => {
      if (path.endsWith('/preview-prompt'))
        return {
          prompt: `You are an autonomous Friday AI agent executing stage "Plan" ... task #${body.task_id ?? 12}`,
          task: { id: body.task_id ?? 12, title: 'Profile menu' },
          tasks: [
            { id: 12, title: 'Profile menu' },
            { id: 7, title: 'Login bug' },
          ],
        };
      return { ok: true, definition: body.definition, yaml: 'name: Feature\n' };
    });
    await user.click(screen.getByRole('button', { name: /Preview prompt/ }));
    expect(await screen.findByLabelText('Prompt preview')).toHaveTextContent('executing stage "Plan" ... task #12');
    await user.click(screen.getByRole('combobox', { name: 'Preview task' }));
    await user.click(await screen.findByRole('option', { name: /Login bug/ }));
    await waitFor(() => expect(screen.getByLabelText('Prompt preview')).toHaveTextContent('task #7'));
  });
});

describe('WorkflowEditor memory categories (Phase 4 of docs/memory-categories-plan.md)', () => {
  const withSyncStage = (): WorkflowDef => ({
    ...definition(),
    stages: [...definition().stages, stage('sync', 'Sync with main')],
  });

  it("shows the derived default for a stage with id 'sync', saves an explicit choice, and resets it away", async () => {
    const user = userEvent.setup();
    vi.mocked(api.get).mockImplementation((path: string) =>
      path.endsWith('/workflows')
        ? Promise.resolve({ options: OPTIONS } as any)
        : path.endsWith('/stage-templates')
          ? Promise.resolve({ templates: TEMPLATES } as any)
          : Promise.resolve({ definition: withSyncStage(), yaml: 'name: Feature\n' } as any),
    );
    renderEditor();
    await waitFor(() => expect(titles()).toContain('Sync with main'));
    await user.click(screen.getByText('Sync with main'));
    await user.click(screen.getByRole('button', { name: /^Advanced/ }));
    expect(screen.getByText('Default for this stage: git')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'tooling' }));
    await user.click(screen.getByRole('button', { name: 'git' }));
    await waitFor(() => expect(screen.getByRole('button', { name: /Save workflow/ })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: /Save workflow/ }));
    await waitFor(() => expect(api.put).toHaveBeenCalled());
    const [, body] = vi.mocked(api.put).mock.calls[0] as [string, { definition: WorkflowDef }];
    const sync = body.definition.stages.find(s => s.id === 'sync')!;
    expect(sync.memory).toEqual({ categories: ['tooling', 'git'] });

    await user.click(screen.getByRole('button', { name: 'Reset to default' }));
    expect(screen.queryByRole('button', { name: 'Reset to default' })).not.toBeInTheDocument();
  });

  it('sets reflection.focus from the focus picker beside the reflection model, and saves it', async () => {
    const user = userEvent.setup();
    renderEditor();
    await waitFor(() => expect(titles()).toHaveLength(3));
    await user.click(screen.getByRole('button', { name: /When the run ends/ }));
    await user.click(screen.getByRole('button', { name: 'domain' }));
    await waitFor(() => expect(screen.getByRole('button', { name: /Save workflow/ })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: /Save workflow/ }));
    await waitFor(() => expect(api.put).toHaveBeenCalled());
    const [, body] = vi.mocked(api.put).mock.calls[0] as [string, { definition: WorkflowDef }];
    expect(body.definition.reflection).toEqual({ model: 'haiku', focus: ['domain'] });
  });
});

describe('WorkflowEditor escalation ladder', () => {
  it('lets a check name the model and effort a rejected round comes back with, and saves them', async () => {
    const user = userEvent.setup();
    renderEditor();
    await waitFor(() => expect(titles()).toHaveLength(3));
    await user.click(rows()[1]);
    await user.click(screen.getByRole('button', { name: /Add a check/ }));
    await user.click(screen.getByRole('combobox', { name: 'Escalate model' }));
    await user.click(await screen.findByRole('option', { name: 'Opus' }));
    await user.click(screen.getByRole('combobox', { name: 'Escalate effort' }));
    await user.click(await screen.findByRole('option', { name: 'High' }));
    await waitFor(() => expect(screen.getByRole('button', { name: /Save workflow/ })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: /Save workflow/ }));
    await waitFor(() => expect(api.put).toHaveBeenCalled());
    const [, body] = vi.mocked(api.put).mock.calls[0] as [string, { definition: WorkflowDef }];
    expect(body.definition.stages[1].check?.escalate).toEqual({ model: 'opus', effort: 'high' });
  });
});
