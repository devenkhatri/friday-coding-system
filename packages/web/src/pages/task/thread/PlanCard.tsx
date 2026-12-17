import { useEffect, useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Ban, Check, Pencil, Zap } from 'lucide-react';
import { api, stripMarkers, type Question, type Run } from '../../../api';
import {
  Button,
  MarkdownView,
  Textarea,
  ViewModeToggle,
  timeAgo,
  toastError,
  useToast,
  type ViewMode,
} from '../../../ui';
import { PlanOverviewCard, PlanQuestionsCard } from '../QuestionCards';
import { parsePlanOverview } from '../planOverview';
import { focusBox } from './box';
import { awaitsAnswer } from './buildThread';
import { CardLabel, CardShell, FridaySaid, StepHeader, ThreadDetails, YouSaid } from './parts';
import { StageRecord } from './StageDetails';
import type { StageItem } from './types';

// The one decision Friday asks for on almost every task, as one click
// (docs/task-page-plan.md: 57 of 59 plans were approved exactly as written).
//
// The face is the overview a non-technical reviewer can approve from - headline,
// goal, what changes, decisions, risks, checks - the plan's own open questions
// with the recommended pick already made, and two buttons. The full document,
// editing it, the earlier versions and stopping the run are under Details, where
// the person who wants them will look and nobody else has to.

// A gate with no plan text of its own falls back to the question, which the
// runner opens with its own framing ("Review the "Plan" stage output.") before
// the summary a reader actually wants. Dropped, so the face reads as the
// summary it is.
const GATE_PREFIX = /^Review the "[^"]*" stage output\.\s*/;

// What a version's recorded answer means, in the words the thread speaks. The
// same three rules the plan card's version history reads by.
function answerReads(answer: string): string {
  if (/^approve/i.test(answer)) return 'Approved';
  if (/^abort/i.test(answer)) return 'stopped it';
  return 'asked for changes';
}

// A version nobody answered, on a run that is no longer parked on it - stopped
// at the gate, or superseded by a later run on the same task. The plan is a
// record now, and this line stands where the two buttons would be so the card
// never reads as a decision still waiting to be made (task #120).
function closedReads(run: Run): string {
  if (run.status === 'canceled') return 'Nobody answered this - the run was stopped first.';
  if (run.status === 'failed') return 'Nobody answered this - the run failed first.';
  return 'Nobody answered this; the run has moved on.';
}

export function PlanCard({
  item,
  gates,
  onActed,
  deciding = false,
}: {
  item: StageItem;
  gates: Question[];
  // Called after Looks good / Stop here lands, so the shell can take the
  // reader back to the tail. Not called for Change something, which sends
  // them to the box instead - the send itself will do it.
  onActed?: () => void;
  // Task #122: the counter agent is reading the open version right now, on
  // Autopilot. The buttons stay - a person's answer wins - but the card says
  // whose turn it is.
  deciding?: boolean;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [mode, setMode] = useState<ViewMode>('preview');
  const [draft, setDraft] = useState<string | null>(null); // non-null while editing
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setSelectedId(prev => (prev != null && gates.some(g => g.id === prev) ? prev : (gates.at(-1)?.id ?? null)));
  }, [gates]);

  const current = gates.find(g => g.id === selectedId) ?? gates[gates.length - 1];
  const planText = stripMarkers(
    (current.full_text?.trim() ?? '') || current.question.trim().replace(GATE_PREFIX, ''),
  ).trim();
  const parsed = useMemo(() => parsePlanOverview(planText), [planText]);
  // The one question the whole card turns on: is this version still a decision
  // someone can make? Only while it is unanswered and its own run is still
  // parked on it - answering it, or the run ending or being superseded, closes
  // it. Editing the plan follows the same rule, for the same reason.
  const open = awaitsAnswer(item.run, current);
  const editable = open;
  const editing = draft !== null;

  useEffect(() => {
    if (!editable) setDraft(null);
  }, [editable]);

  const answer = async (text: string) => {
    setBusy(true);
    try {
      await api.post(`/api/questions/${current.id}/answer`, { answer: text });
      toast('Answer sent; the agent is resuming');
      void qc.invalidateQueries();
      onActed?.();
    } catch (err) {
      toastError(err);
    } finally {
      setBusy(false);
    }
  };

  const savePlan = async () => {
    setBusy(true);
    try {
      await api.patch(`/api/questions/${current.id}`, { full_text: draft });
      setDraft(null);
      toast('Plan saved');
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
    <CardShell>
      <StepHeader title={item.stage.title} status={item.stage.status} />

      {parsed ? (
        <PlanOverviewCard overview={parsed.overview} />
      ) : (
        <div className="bg-panel border border-bord rounded-xl px-4 py-3 max-h-[46vh] overflow-y-auto">
          {planText ? (
            <MarkdownView text={planText} mode="preview" />
          ) : (
            <span className="text-[13.5px] text-faint">No plan text was recorded for this version.</span>
          )}
        </div>
      )}

      {!!current.plan_questions?.length && (
        <div className="mt-3">
          <PlanQuestionsCard q={current} editable={editable} />
        </div>
      )}

      {current.answer ? (
        current.answered_by === null ? (
          <FridaySaid text={answerReads(current.answer)} />
        ) : (
          <YouSaid text={answerReads(current.answer)} />
        )
      ) : open ? (
        <>
          {deciding && (
            <div className="mt-3 text-[12px] font-semibold text-accent uppercase tracking-wider inline-flex items-center gap-1.5">
              <Zap size={11} /> Friday is deciding this on Autopilot
            </div>
          )}
          <div className="flex items-center gap-2 mt-3 flex-wrap">
            <Button variant="primary" disabled={busy} onClick={() => void answer('Approve and continue')}>
              <Check size={13} /> Looks good, go ahead
            </Button>
            <Button disabled={busy} onClick={focusBox}>
              Change something
            </Button>
          </div>
        </>
      ) : (
        <div className="text-[13px] text-faint mt-3">{closedReads(item.run)}</div>
      )}

      <ThreadDetails>
        <div>
          <CardLabel
            right={
              !editing && (
                <div className="flex items-center gap-2">
                  <ViewModeToggle mode={mode} onChange={setMode} label="Plan view mode" />
                  {editable && (
                    <button
                      onClick={() => {
                        setMode('raw');
                        setDraft(planText);
                      }}
                      className="text-faint hover:text-ink transition-colors inline-flex items-center gap-1 text-[12px]"
                    >
                      <Pencil size={11} /> Edit plan
                    </button>
                  )}
                </div>
              )
            }
          >
            Show full plan
          </CardLabel>
          {editing ? (
            <div>
              <Textarea
                rows={18}
                autoFocus
                value={draft}
                onChange={e => setDraft(e.target.value)}
                aria-label="Plan Markdown source"
                className="font-mono text-[12.5px] leading-relaxed"
              />
              <div className="flex items-center gap-2 mt-2">
                <span className="text-[11.5px] text-faint flex-1">Saving replaces this version's plan text.</span>
                <Button size="sm" disabled={busy} onClick={() => setDraft(null)}>
                  Cancel
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  onClick={() => void savePlan()}
                  disabled={busy || !draft.trim() || draft === planText}
                >
                  Save plan
                </Button>
              </div>
            </div>
          ) : (
            <div className="bg-panel border border-bord rounded-xl px-4 py-3 max-h-[46vh] overflow-y-auto">
              <MarkdownView text={parsed ? parsed.rest : planText} mode={mode} />
            </div>
          )}
        </div>

        {gates.length > 1 && (
          <div>
            <CardLabel>Earlier versions</CardLabel>
            <div className="flex flex-wrap gap-1.5">
              {gates.map((g, i) => (
                <button
                  key={g.id}
                  onClick={() => {
                    setDraft(null);
                    setSelectedId(g.id);
                  }}
                  className={`px-2.5 py-1 rounded-lg border text-[12px] transition-colors ${
                    g.id === current.id
                      ? 'border-accent bg-accent/10 text-ink'
                      : 'border-bord hover:border-bord2 text-muted'
                  }`}
                >
                  Version {i + 1}
                  <span className="text-faint">
                    {' '}
                    · {g.answer ? answerReads(g.answer) : awaitsAnswer(item.run, g) ? 'awaiting review' : 'unanswered'}
                  </span>
                  <span className="text-faint"> · {timeAgo(g.created_at)}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        {open && (
          <div>
            <Button size="sm" variant="danger" disabled={busy} onClick={stopHere}>
              <Ban size={12} /> Stop here
            </Button>
          </div>
        )}

        <StageRecord item={item} />
      </ThreadDetails>
    </CardShell>
  );
}
