import { useQueryClient } from '@tanstack/react-query';
import { toastError, useToast } from '../../ui';

// Every tab's save action follows the same shape: run the request, refetch
// whatever changed, and toast on success or failure. One hook so the seven
// tabs share it instead of redeclaring it.
export function useProjectAct() {
  const qc = useQueryClient();
  const toast = useToast();
  return async (fn: () => Promise<unknown>, okMsg?: string) => {
    try {
      await fn();
      void qc.invalidateQueries();
      if (okMsg) toast(okMsg);
    } catch (err) {
      toastError(err);
    }
  };
}
