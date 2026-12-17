import { createContext, useContext, useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../api';
import { useSettingsDraft } from '../../components/settings/useSettingsDraft';
import { useUser } from '../../App';

// Each tab owns its own draft of the settings record, so Save on one tab never
// writes another tab's half-typed field. The shell still needs to know whether
// the tab showing right now has something to lose, because it is the thing that
// guards navigation - so a tab reports its `dirty` up through this context, and
// clears it again when it unmounts.
const ReportDirty = createContext<(dirty: boolean) => void>(() => {});
export const DirtyProvider = ReportDirty.Provider;

export function useReportDirty(dirty: boolean): void {
  const report = useContext(ReportDirty);
  useEffect(() => {
    report(dirty);
    return () => report(false);
  }, [report, dirty]);
}

export const useIsInstanceAdmin = (): boolean => {
  const me = useUser();
  return me.role === 'owner' || me.role === 'admin';
};

// The settings record as one tab sees it: what the server holds, what the person
// has typed, and a save that PUTs the merged record back. Secrets come back
// masked and the server skips a masked value, so round-tripping the whole record
// never overwrites a secret with its own asterisks.
export function useSettingsTab() {
  const qc = useQueryClient();
  const enabled = useIsInstanceAdmin();
  const { data: saved } = useQuery<Record<string, string>>({
    queryKey: ['settings'],
    queryFn: () => api.get('/api/settings'),
    enabled,
  });
  const draft = useSettingsDraft(saved, async next => {
    await api.put('/api/settings', next);
    await qc.invalidateQueries({ queryKey: ['settings'] });
  });
  useReportDirty(draft.dirty);
  return draft;
}
