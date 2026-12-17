import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Bot } from 'lucide-react';
import {
  api,
  EFFORT_LEVELS,
  type AgentChoice,
  type BuiltinAgent,
  type BuiltinAgentKey,
  type ModelEntry,
} from '../../api';
import { Button, Select, Spinner, toastError, useToast } from '../../ui';
import { useModels } from '../../hooks';
import { Section } from '../../components/settings/SettingsShell';

// Which model each of Friday's own agents runs as: the voice assistant, task
// drafting, the memory optimizer and the rest. Workflow stages, chats and
// whiteboards pick theirs where they are set up; this is everything else. A
// choice is saved the moment it is picked, like the model registry above it.

const QUERY_KEY = ['builtin-agents'];

interface Payload {
  agents: BuiltinAgent[];
}

export function BuiltinAgentsSection() {
  const qc = useQueryClient();
  const toast = useToast();
  const { models } = useModels();
  const [busy, setBusy] = useState(false);
  const { data, isError } = useQuery<Payload>({
    queryKey: QUERY_KEY,
    queryFn: () => api.get('/api/builtin-agents'),
    retry: false,
  });

  // Not an admin: the route says so and the section stays out of the way, the
  // same as the usage tiles.
  if (isError) return null;

  // The pick shows at once and the server's answer replaces it; a refused
  // choice goes back to what was there, with the reason as a toast.
  const choose = async (key: BuiltinAgentKey, choice: AgentChoice) => {
    setBusy(true);
    const before = qc.getQueryData<Payload>(QUERY_KEY);
    if (before) qc.setQueryData(QUERY_KEY, { agents: before.agents.map(a => (a.key === key ? { ...a, choice } : a)) });
    try {
      qc.setQueryData(QUERY_KEY, await api.put<Payload>('/api/builtin-agents', { choices: { [key]: choice } }));
    } catch (err) {
      if (before) qc.setQueryData(QUERY_KEY, before);
      toastError(err);
    } finally {
      setBusy(false);
    }
  };

  const reset = async () => {
    setBusy(true);
    try {
      qc.setQueryData(QUERY_KEY, await api.post<Payload>('/api/builtin-agents/reset'));
      toast('Built-in agents reset to their defaults');
    } catch (err) {
      toastError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Section
      icon={<Bot size={15} className="text-accent" />}
      title="Built-in agents"
      sub="What Friday's own agents run as: the voice assistant, task drafting, memory, and the rest. Workflow stages, chats and whiteboards choose theirs where they are set up. Effort is the CLI's --effort flag; the default leaves the CLI to its own."
    >
      {!data ? (
        <Spinner />
      ) : (
        <>
          <div className="divide-y divide-bord border border-bord rounded-lg bg-panel2">
            {data.agents.map(agent => (
              <AgentRow
                key={agent.key}
                agent={agent}
                models={models}
                busy={busy}
                onChoose={choice => void choose(agent.key, choice)}
              />
            ))}
          </div>
          <div className="flex justify-end mt-3">
            <Button variant="ghost" disabled={busy} onClick={() => void reset()}>
              Reset to defaults
            </Button>
          </div>
        </>
      )}
    </Section>
  );
}

function describeChoice(choice: AgentChoice, models: ModelEntry[]): string {
  const model = models.find(m => m.value === choice.model)?.label ?? choice.model;
  const effort = EFFORT_LEVELS.find(l => l.value === choice.effort)?.label ?? 'default effort';
  return `${model}, ${effort.toLowerCase()}`;
}

function AgentRow({
  agent,
  models,
  busy,
  onChoose,
}: {
  agent: BuiltinAgent;
  models: ModelEntry[];
  busy: boolean;
  onChoose: (choice: AgentChoice) => void;
}) {
  const { choice, defaults } = agent;
  // The chosen model stays visible even once it has left the registry.
  const listed = models.some(m => m.value === choice.model)
    ? models
    : [{ value: choice.model, label: choice.model }, ...models];
  const changed = choice.model !== defaults.model || choice.effort !== defaults.effort;

  return (
    <div className="flex items-center gap-3 px-3.5 py-2.5">
      <div className="flex-1 min-w-0">
        <div className="text-[13px] font-medium">{agent.label}</div>
        <div className="text-[11.5px] text-faint">{agent.description}</div>
        {changed && <div className="text-[11px] text-muted mt-0.5">Default: {describeChoice(defaults, models)}</div>}
      </div>
      <Select
        aria-label={`${agent.label} model`}
        value={choice.model}
        disabled={busy}
        onChange={e => onChoose({ ...choice, model: e.target.value })}
        className="w-44 shrink-0"
      >
        {listed.map(m => (
          <option key={m.value} value={m.value}>
            {m.label}
          </option>
        ))}
      </Select>
      <Select
        aria-label={`${agent.label} effort`}
        value={choice.effort}
        disabled={busy}
        onChange={e => onChoose({ ...choice, effort: e.target.value })}
        className="w-32 shrink-0"
      >
        <option value="">Default effort</option>
        {EFFORT_LEVELS.map(l => (
          <option key={l.value} value={l.value}>
            {l.label}
          </option>
        ))}
      </Select>
    </div>
  );
}
