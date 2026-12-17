import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Ban, Check } from 'lucide-react';
import { api, type Question } from '../../../../api';
import { Button, toastError, useToast } from '../../../../ui';
import { PlanQuestionsCard } from '../../QuestionCards';
import type { TabId } from '../types';

// The one decision Friday asks for on almost every task, as one click - the same
// card thread/PlanCard.tsx shows on the Chat tab, calling the same endpoints
// (docs/task-tabs-plan.md, "Plan tab"). The one difference: "Change something"
// has no message box here, so it sends the reader to the tab that does rather
// than trying to focus one that is not on screen.
export function PlanGateCard({ version, goTo }: { version: Question; goTo: (tab: TabId, anchor?: string) => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [busy, setBusy] = useState(false);

  const answer = async (text: string) => {
    setBusy(true);
    try {
      await api.post(`/api/questions/${version.id}/answer`, { answer: text });
      toast('Answer sent; the agent is resuming');
      void qc.invalidateQueries();
    } catch (err) {
      toastError(err);
    } finally {
      setBusy(false);
    }
  };

  const stopHere = () => {
    if (!confirm('Stop here?\n\nThe run ends now. The branch and everything committed so far are kept.')) return;
    void answer('Abort run');
  };

  return (
    <div className="border border-bord bg-panel2 rounded-xl p-4 mt-3 space-y-3">
      {!!version.plan_questions?.length && <PlanQuestionsCard q={version} editable />}
      <div className="flex items-center gap-2 flex-wrap">
        <Button variant="primary" disabled={busy} onClick={() => void answer('Approve and continue')}>
          <Check size={13} /> Looks good, go ahead
        </Button>
        <Button disabled={busy} onClick={() => goTo('chat')}>
          Change something
        </Button>
        <Button variant="danger" disabled={busy} onClick={stopHere}>
          <Ban size={12} /> Stop here
        </Button>
      </div>
    </div>
  );
}
