import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Cpu, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { api, type ModelEntry } from '../../api';
import { Button, Field, Input, toastError, useToast } from '../../ui';
import { Section, UnsavedBar } from '../../components/settings/SettingsShell';
import { useModels } from '../../hooks';
import { useSettingsTab } from './draft';
import { BuiltinAgentsSection } from './BuiltinAgentsSection';

// What agents can run as. The list itself is its own record and saves the moment
// a row is added or removed; the API key is a settings field, so it goes through
// the tab's draft and the unsaved-changes bar like every other field.
export default function Agents() {
  const qc = useQueryClient();
  const toast = useToast();
  const { models, syncAvailable } = useModels();
  const draft = useSettingsTab();
  const [newValue, setNewValue] = useState('');
  const [newLabel, setNewLabel] = useState('');
  const [busy, setBusy] = useState(false);

  const saveList = async (list: ModelEntry[]) => {
    setBusy(true);
    try {
      await api.put('/api/models', { models: list });
      await qc.invalidateQueries({ queryKey: ['models'] });
    } catch (err) {
      toastError(err);
    } finally {
      setBusy(false);
    }
  };

  const runAction = async (path: string, note: string) => {
    setBusy(true);
    try {
      await api.post(path);
      await qc.invalidateQueries({ queryKey: ['models'] });
      toast(note);
    } catch (err) {
      toastError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Section
        icon={<Cpu size={15} className="text-accent" />}
        title="Claude models"
        sub="What agents can run as. Values go straight to the CLI --model flag: aliases like fable or sonnet always mean the latest of that family; full ids pin an exact model. Add an Anthropic API key to sync this list live from the Models API the moment a new model ships (agents themselves keep using this machine's claude login)."
      >
        <div className="border border-bord rounded-lg overflow-hidden mb-3">
          <table className="w-full text-[13px]">
            <tbody className="divide-y divide-bord/60">
              {models.map(m => (
                <tr key={m.value} className="h-7 bg-panel2">
                  <td className="pl-3 pr-2 font-medium whitespace-nowrap">{m.label}</td>
                  <td className="px-2 font-mono text-[11.5px] text-faint w-full truncate">{m.value}</td>
                  <td className="pr-2.5 text-right">
                    <button
                      onClick={() => void saveList(models.filter(x => x.value !== m.value))}
                      disabled={busy || models.length <= 1}
                      className="text-faint hover:text-danger transition-colors disabled:opacity-40 align-middle"
                      title={models.length <= 1 ? 'The last model cannot be removed' : `Remove ${m.label}`}
                      aria-label={`Remove ${m.label}`}
                    >
                      <Trash2 size={13} />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="flex gap-2 mb-4">
          <Input
            value={newValue}
            onChange={e => setNewValue(e.target.value)}
            placeholder="model id or alias, e.g. claude-fable-5"
            className="flex-1"
          />
          <Input
            value={newLabel}
            onChange={e => setNewLabel(e.target.value)}
            placeholder="Label (optional)"
            className="max-w-44"
          />
          <Button
            disabled={busy || !newValue.trim()}
            onClick={() =>
              void (async () => {
                await saveList([...models, { value: newValue.trim(), label: newLabel.trim() || newValue.trim() }]);
                setNewValue('');
                setNewLabel('');
              })()
            }
          >
            <Plus size={13} /> Add
          </Button>
        </div>
        <Field
          label="Anthropic API key"
          hint="Only used to query the Models API for syncing; never used to run agents."
        >
          <Input
            type="password"
            value={draft.values.anthropic_api_key ?? ''}
            onChange={draft.set('anthropic_api_key')}
            placeholder="sk-ant-..."
          />
        </Field>
        <div className="flex gap-2 mt-3">
          <Button
            disabled={busy || !syncAvailable}
            title={syncAvailable ? '' : 'Save an API key first'}
            onClick={() => void runAction('/api/models/sync', 'Model list synced from Anthropic')}
          >
            <RefreshCw size={13} /> Sync from Anthropic
          </Button>
          <Button
            variant="ghost"
            disabled={busy}
            onClick={() => void runAction('/api/models/reset', 'Model list reset to defaults')}
          >
            Reset to defaults
          </Button>
        </div>
      </Section>

      <BuiltinAgentsSection />

      <UnsavedBar
        dirty={draft.dirty}
        saving={draft.saving}
        onSave={() => void draft.save()}
        onDiscard={draft.discard}
      />
    </>
  );
}
