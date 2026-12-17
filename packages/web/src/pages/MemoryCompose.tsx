import { useState } from 'react';
import { Sparkles, Wand2 } from 'lucide-react';
import { api, LESSON_CATEGORIES, type MemoryFile } from '../api';
import { Button, Select, Spinner, Textarea, toastError, useToast } from '../ui';

const TIER_LABELS: Record<string, string> = { project: 'Project', system: 'System', global: 'Global' };

// The "Write to memory" compose box on the Memory page: a human writes a rough
// note, picks a tier and (optionally) a category, and Friday refines it and
// appends it to that category's file, or lessons.md without one. Split out of
// Memory.tsx, which was approaching the ~400 line limit, and kept beside it
// (like Lessons.tsx) because the repository .gitignore excludes any folder
// named memory/.
export default function ComposeEntry({
  projectId,
  onAdded,
}: {
  projectId: string;
  onAdded: (tier: string, file: MemoryFile) => void;
}) {
  const toast = useToast();
  const [entryTier, setEntryTier] = useState('project');
  const [entryCategory, setEntryCategory] = useState('');
  const [entryText, setEntryText] = useState('');
  const [addingEntry, setAddingEntry] = useState(false);

  const addEntry = async () => {
    if (!entryText.trim()) return;
    setAddingEntry(true);
    try {
      const file = await api.post<MemoryFile>(`/api/projects/${projectId}/memory/${entryTier}/entries`, {
        text: entryText,
        ...(entryCategory ? { category: entryCategory } : {}),
      });
      setEntryText('');
      onAdded(entryTier, file);
      toast(`Added to ${TIER_LABELS[entryTier]} memory`);
    } catch (err) {
      toastError(err);
    } finally {
      setAddingEntry(false);
    }
  };

  return (
    <div className="bg-panel border border-bord rounded-xl p-3 mb-5">
      <div className="flex items-center gap-2 mb-2">
        <Wand2 size={13} className="text-accent shrink-0" />
        <span className="text-[12.5px] font-medium text-ink-strong">Write to memory</span>
        <span className="flex-1" />
        <Select
          value={entryCategory}
          onChange={e => setEntryCategory(e.target.value)}
          aria-label="Category for this entry"
          className="h-7.5 text-[12.5px]"
        >
          <option value="">No category</option>
          {/* general is the classifier fallback, not a topic a person files a note under. */}
          {LESSON_CATEGORIES.filter(c => c !== 'general').map(c => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </Select>
        <Select
          value={entryTier}
          onChange={e => setEntryTier(e.target.value)}
          aria-label="Tier to add this entry to"
          className="h-7.5 text-[12.5px]"
        >
          <option value="project">Project</option>
          <option value="system">System</option>
          <option value="global">Global</option>
        </Select>
      </div>
      <Textarea
        rows={2}
        value={entryText}
        onChange={e => setEntryText(e.target.value)}
        placeholder="Tell Friday something to remember, e.g. always run the linter before committing..."
        className="text-[13px]!"
      />
      <div className="flex justify-end mt-2">
        <Button variant="primary" size="sm" onClick={() => void addEntry()} disabled={addingEntry || !entryText.trim()}>
          {addingEntry ? <Spinner /> : <Sparkles size={12} />} Add to memory
        </Button>
      </div>
    </div>
  );
}
