import { useState } from 'react';

// A settings tab's draft: what the server holds, overlaid with what the person
// has typed but not saved. `dirty` is the only thing the unsaved-changes bar
// needs, and `save` hands the merged record to whatever endpoint the tab writes
// to. The draft empties once the save resolves, so the caller should await its
// refetch inside `onSave` or the fields would flash back to the old values.
export function useSettingsDraft<T extends Record<string, string>>(
  saved: T | undefined,
  onSave: (next: T) => Promise<void>,
): {
  values: T;
  dirty: boolean;
  saving: boolean;
  set: (key: keyof T) => (e: { target: { value: string } }) => void;
  patch: (partial: Partial<T>) => void;
  save: () => Promise<void>;
  discard: () => void;
} {
  const [draft, setDraft] = useState<Partial<T>>({});
  const [saving, setSaving] = useState(false);
  const values: T = { ...(saved ?? ({} as T)), ...draft };
  const dirty = saved !== undefined && (Object.keys(draft) as (keyof T)[]).some(k => draft[k] !== saved[k]);
  const set = (key: keyof T) => (e: { target: { value: string } }) => setDraft(d => ({ ...d, [key]: e.target.value }));
  const patch = (partial: Partial<T>) => setDraft(d => ({ ...d, ...partial }));
  const discard = () => setDraft({});
  const save = async () => {
    if (!saved || !dirty) return;
    setSaving(true);
    try {
      await onSave({ ...saved, ...draft });
      setDraft({});
    } finally {
      setSaving(false);
    }
  };
  return { values, dirty, saving, set, patch, save, discard };
}
