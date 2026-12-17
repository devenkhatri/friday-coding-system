import type { AssistantJob, AssistantJobDetail, RunEvent, ToolDecision } from '@friday/shared';

// What the panel shows of an operator job (docs/cognitive-architecture-plan.md,
// "Jobs and their events"): the job row, the steps it has taken so far, the one
// confirmation it is parked on, and whether it is on its second attempt. The
// state is built from a detail fetch and then kept current by applying the
// job_event messages the server streams; both paths end in the same shape.

export interface JobStep {
  // The audit row the server wrote for this call, so a replayed event is not a second step.
  executionId?: number;
  tool: string;
  detail: string;
  decision: ToolDecision;
  ok: boolean | null;
  text: string;
}

export interface JobState {
  job: AssistantJob;
  steps: JobStep[];
  confirmation: { id: number; summary: string } | null;
  retry: number;
  // The person has answered and the operator has not picked it up yet; the job still reads waiting.
  resuming?: boolean;
  // A procedure the learner wrote down after this job, waiting for a yes or a no.
  proposal?: { versionId: number; skillId: number; name: string; isNew: boolean } | null;
}

const DETAIL_MAX = 160;

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function decisionOf(v: unknown): ToolDecision {
  return v === 'confirm' || v === 'refused' ? v : 'allow';
}

// "clipboard.set" reads as "set" under a family it already sits in; the card shows the verb.
export function toolLabel(tool: string): string {
  const i = tool.indexOf('.');
  return i >= 0 && i < tool.length - 1 ? tool.slice(i + 1) : tool;
}

function inputDetail(input: Record<string, unknown>): string {
  const text = Object.entries(input)
    .map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`)
    .join(', ');
  return text.length > DETAIL_MAX ? `${text.slice(0, DETAIL_MAX - 1)}…` : text;
}

export function fromDetail(d: AssistantJobDetail): JobState {
  const pending = d.confirmations.filter(c => c.verdict === 'pending').at(-1);
  return {
    job: d.job,
    steps: d.executions.map(e => ({
      executionId: e.id,
      tool: e.tool,
      detail: e.reason || inputDetail(e.input),
      decision: e.decision,
      ok: e.ok,
      text: e.output,
    })),
    confirmation: pending ? { id: pending.id, summary: pending.summary } : null,
    retry: d.job.attempt > 1 ? d.job.attempt : 0,
  };
}

export function applyJobEvent(state: JobState, event: RunEvent): JobState {
  switch (event.type) {
    case 'status': {
      const status = str(event.status) as AssistantJob['status'];
      if (!status) return state;
      return {
        ...state,
        job: { ...state.job, status, updated_at: str(event.ts) || new Date().toISOString() },
        confirmation: status === 'running' ? null : state.confirmation,
        resuming: status === 'waiting' ? state.resuming : false,
      };
    }
    case 'tool_call': {
      const executionId = num(event.execution_id) ?? undefined;
      if (executionId !== undefined && state.steps.some(s => s.executionId === executionId)) return state;
      return {
        ...state,
        steps: [
          ...state.steps,
          {
            executionId,
            tool: str(event.tool),
            detail: str(event.detail),
            decision: decisionOf(event.decision),
            ok: null,
            text: '',
          },
        ],
      };
    }
    case 'tool_result': {
      const tool = str(event.tool);
      let at = -1;
      state.steps.forEach((s, i) => {
        if (s.tool === tool && s.ok === null) at = i;
      });
      if (at < 0) return state;
      const steps = state.steps.slice();
      steps[at] = { ...steps[at], ok: event.ok === true, text: str(event.text) };
      return { ...state, steps };
    }
    case 'confirmation': {
      const id = num(event.confirmation_id);
      return id === null ? state : { ...state, confirmation: { id, summary: str(event.summary) }, resuming: false };
    }
    case 'summary':
      return { ...state, job: { ...state.job, summary: str(event.summary) } };
    case 'skill_proposed': {
      const versionId = num(event.version_id);
      const skillId = num(event.skill_id);
      if (versionId === null || skillId === null) return state;
      // The card's fresh window restarts so the chip can be seen after the job ended.
      return {
        ...state,
        job: { ...state.job, updated_at: str(event.ts) || new Date().toISOString() },
        proposal: { versionId, skillId, name: str(event.name), isNew: event.is_new === true },
      };
    }
    case 'skill_accepted':
      return { ...state, proposal: null };
    case 'retry':
      return { ...state, retry: num(event.attempt) ?? state.retry, steps: [] };
    default:
      return state;
  }
}

export function isActive(state: JobState): boolean {
  return state.job.status === 'running' || state.job.status === 'waiting';
}

// How long a finished job's card stays on screen so its summary can be read.
export const FINISHED_CARD_MS = 60_000;

// The job the panel should show: the active one, else the most recently finished
// one while it is still fresh (by updated_at). Null when there is nothing to show.
export function shownJob(jobs: Record<number, JobState>, now: number): JobState | null {
  const all = Object.values(jobs);
  const active = all.find(isActive);
  if (active) return active;
  let best: JobState | null = null;
  let bestAt = 0;
  for (const s of all) {
    const at = Date.parse(s.job.updated_at);
    if (!Number.isFinite(at) || now - at >= FINISHED_CARD_MS) continue;
    if (at >= bestAt) {
      best = s;
      bestAt = at;
    }
  }
  return best;
}

// When the shown job (if finished) stops being fresh, in ms from now; null when it never expires.
export function shownJobExpiresIn(state: JobState | null, now: number): number | null {
  if (!state || isActive(state)) return null;
  const at = Date.parse(state.job.updated_at);
  return Number.isFinite(at) ? Math.max(0, at + FINISHED_CARD_MS - now) : null;
}

// ---------- readable steps ----------

// The server's detail is "tool {json}", `tool on "target"`, or (replayed from the audit
// rows) "key: value, key: value". Recover what the call was about from whichever it is.
interface Parsed {
  input: Record<string, unknown>;
  target: string;
}

function parseDetail(tool: string, detail: string): Parsed {
  let rest = detail.startsWith(`${tool} `) ? detail.slice(tool.length + 1) : detail;
  const target = /^on "(.*)"$/.exec(rest)?.[1] ?? '';
  if (target) return { input: {}, target };
  if (rest.startsWith('{')) {
    try {
      const v: unknown = JSON.parse(rest);
      if (v && typeof v === 'object' && !Array.isArray(v)) return { input: v as Record<string, unknown>, target: '' };
    } catch {
      // Truncated JSON: fall through to the key-value reading.
      rest = rest.slice(1);
    }
  }
  const input: Record<string, unknown> = {};
  const re = /(?:^|, )(\w+): /g;
  const marks = [...rest.matchAll(re)];
  marks.forEach((m, i) => {
    const from = (m.index ?? 0) + m[0].length;
    const to = i + 1 < marks.length ? (marks[i + 1].index ?? rest.length) : rest.length;
    input[m[1]] = rest.slice(from, to);
  });
  return { input, target: '' };
}

// The last path segment, for either slash.
const base = (p: unknown): string => {
  if (typeof p !== 'string') return '';
  const parts = p.replaceAll('\\', '/').split('/').filter(Boolean);
  return parts.at(-1) ?? p;
};

function clip(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

// A short phrase for a step, in what a person would say. Anything unknown shows the raw detail.
export function stepPhrase(step: Pick<JobStep, 'tool' | 'detail'>): string {
  const { tool, detail } = step;
  const { input, target } = parseDetail(tool, detail);
  const s = (k: string): string => {
    const v = input[k];
    return typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '';
  };
  const name = s('name') || target;
  switch (tool) {
    case 'screen.shot':
      return 'Looked at the screen';
    case 'ui.tree':
      return 'Read the window';
    case 'ui.find':
      return s('text') || s('name') ? `Looked for "${s('text') || s('name')}"` : 'Read the window';
    case 'mouse.click': {
      if (target) return `Clicked ${target}`;
      return s('x') && s('y') ? `Clicked at ${s('x')}, ${s('y')}` : 'Clicked';
    }
    case 'keyboard.type': {
      const n = s('text').length;
      return n ? `Typed ${n} character${n === 1 ? '' : 's'}` : detail;
    }
    case 'keyboard.press':
      return s('keys') ? `Pressed ${s('keys')}` : detail;
    case 'window.focus':
      return 'Switched window';
    case 'app.open':
      return name ? `Opened ${name}` : detail;
    case 'clipboard.get':
      return 'Read the clipboard';
    case 'clipboard.set':
      return 'Set the clipboard';
    case 'fs.read':
      return s('path') ? `Read ${base(s('path'))}` : detail;
    case 'fs.write':
      return s('path') ? `Wrote ${base(s('path'))}` : detail;
    case 'fs.list':
      return s('path') ? `Listed ${base(s('path'))}` : detail;
    case 'fs.move':
      return s('from') ? `Moved ${base(s('from'))}` : detail;
    case 'fs.delete':
      return s('path') ? `Deleted ${base(s('path'))}` : detail;
    case 'system.exec':
      return s('command') ? `Ran: ${clip(s('command'), 60)}` : detail;
    case 'browser.open':
      return s('url') ? `Opened ${s('url')}` : detail;
    case 'browser.read':
    case 'browser.text':
      return 'Read the page';
    case 'browser.find':
      return s('text') ? `Looked for "${s('text')}" on the page` : 'Read the page';
    case 'browser.click':
      return name ? `Clicked "${name}"` : detail;
    case 'browser.type':
      return name ? `Typed into "${name}"` : 'Typed into the page';
    case 'browser.press':
      return s('keys') ? `Pressed ${s('keys')}` : detail;
    case 'browser.scroll':
      return 'Scrolled the page';
    case 'browser.back':
      return 'Went back';
    case 'browser.tabs':
    case 'browser.tab':
      return 'Switched tab';
    case 'browser.shot':
      return 'Looked at the page';
    case 'browser.download':
      return name ? `Downloaded "${name}"` : 'Downloaded a file';
    case 'goals.update':
      return 'Updated a goal';
    case 'skills.load':
      return 'Read a procedure';
    default:
      return detail;
  }
}

// A second call after the job parked: the model's artefact, not something that went wrong.
export function isParkedSkip(step: Pick<JobStep, 'decision' | 'detail'>): boolean {
  return step.decision === 'refused' && /^job is waiting\b/.test(step.detail);
}
