// The plan stage's small fenced overview block, and the parser for it. Kept in
// its own plain module (rather than inside QuestionCards.tsx) so this file
// exports only types and functions, never a component.
//
// Two shapes share the fence: the code workflows' (Goal, What changes, ...) and
// the Video workflow's Storyboard (Length, Format, Voice, ...). Both read into
// one headline plus an ordered list of labelled fields, so the card renders
// either without knowing which it has.

export interface OverviewField {
  label: string;
  value: string;
}

export interface PlanOverview {
  headline: string;
  // Everything after the headline, in the order the block gave it.
  fields: OverviewField[];
}

// A line's key as the plan writes it, and the label the card shows for it.
interface Key {
  key: string;
  label: string;
}

interface Shape {
  required: readonly Key[];
  // Parsed like the rest, so a line ends the field above it instead of being
  // swallowed by it, but never required for the block to count as one. Effort
  // is newer than the rest: a plan written without it must still parse.
  optional: readonly Key[];
}

const HEADLINE: Key = { key: 'headline', label: 'Headline' };
const EFFORT: Key = { key: 'effort', label: 'Effort' };

const SHAPES: readonly Shape[] = [
  {
    required: [
      HEADLINE,
      { key: 'goal', label: 'Goal' },
      { key: 'changes', label: 'What changes' },
      { key: 'decisions', label: 'Key decisions' },
      { key: 'risks', label: 'Risks' },
      { key: 'checks', label: 'How it will be checked' },
    ],
    optional: [EFFORT],
  },
  // The Video workflow's Storyboard (seed-workflows/video.yaml).
  {
    required: [
      HEADLINE,
      { key: 'length', label: 'Length' },
      { key: 'format', label: 'Format' },
      { key: 'voice', label: 'Voice' },
      { key: 'scenes', label: 'Scenes' },
      { key: 'generated', label: 'Generated' },
    ],
    optional: [EFFORT],
  },
];

function readShape(body: string, shape: Shape): PlanOverview | null {
  const keys = [...shape.required, ...shape.optional];
  const alt = keys.map(k => k.key).join('|');
  // A value runs until the next key's line or the end of the block, so a
  // multi-line one (a scene list) stays whole; the last alternative is the end
  // of input, since $ under the m flag would stop at the first line break.
  const re = new RegExp(`^(${alt}):[ \\t]*([\\s\\S]*?)(?=\\n(?:${alt}):|(?![\\s\\S]))`, 'gim');
  const found = new Map<string, string>();
  let m: RegExpExecArray | null;
  while ((m = re.exec(body))) found.set(m[1].toLowerCase(), m[2].trim());
  if (!shape.required.every(k => found.get(k.key))) return null;
  const fields = keys
    .filter(k => k !== HEADLINE && found.get(k.key))
    .map(k => ({ label: k.label, value: found.get(k.key) as string }));
  return { headline: found.get('headline') as string, fields };
}

// The plan stage is asked to lead its answer with a small fenced block a
// non-technical reviewer can approve from alone - see the "plan" stage prompt in
// the seed workflows. Parsed client-side rather than stored separately, so an
// older plan (written before this existed, or by a workflow that skips it) just
// falls back to the full document with no overview toggle at all.
export function parsePlanOverview(text: string): { overview: PlanOverview; rest: string } | null {
  const fence = text.match(/```overview\s*\n([\s\S]*?)\n```\s*\n?/i);
  if (!fence) return null;
  for (const shape of SHAPES) {
    const overview = readShape(fence[1], shape);
    if (!overview) continue;
    const rest = (text.slice(0, fence.index) + text.slice(fence.index! + fence[0].length)).trim();
    return { overview, rest };
  }
  return null;
}

// Like parsePlanOverview, but keeps the text on either side of the fence where
// it was, for a chat message that shows the plan being written: the block
// becomes the card in place, and the prose around it stays around it.
export function splitPlanOverview(text: string): { before: string; overview: PlanOverview; after: string } | null {
  const fence = text.match(/```overview\s*\n([\s\S]*?)\n```\s*\n?/i);
  if (!fence) return null;
  for (const shape of SHAPES) {
    const overview = readShape(fence[1], shape);
    if (!overview) continue;
    return {
      before: text.slice(0, fence.index).trim(),
      overview,
      after: text.slice(fence.index! + fence[0].length).trim(),
    };
  }
  return null;
}
