import { getSetting, setSetting, parseJson } from '../db.js';
import { EFFORT_VALUES } from '../workflow-schema.js';
import { asRecord, HttpError, str } from '../util.js';
import { isValidModelId } from './models.js';
import { RUNGS, RUNG_MEANING, type ModelLadder, type Rung, type RungName } from '@friday/shared';

// The model ladder: three rungs a stage can name instead of a model, each with
// the model it runs as and the effort it runs at (docs/workflow-simplification-plan.md,
// Phase 3). A workflow says "this stage thinks" rather than "this stage is Fable",
// so moving every planning stage onto another model is one change in the project's
// Settings rather than an edit to every workflow file.
//
// Stored per project as one JSON settings row holding only the rungs somebody has
// actually chosen; an untouched rung follows its default, so a default that moves
// with a release moves for every project that never chose otherwise. It is a
// setting rather than a column on `projects` because it is a preference about how
// work is done, not part of what a project is.

export const DEFAULT_LADDER: ModelLadder = {
  think: { model: 'claude-fable-5-1', effort: 'high' },
  build: { model: 'claude-opus-5', effort: 'high' },
  mechanical: { model: 'sonnet', effort: 'medium' },
};

const settingKey = (projectId: number) => `model_ladder:${projectId}`;

function stored(projectId: number): Record<string, unknown> {
  return asRecord(parseJson<unknown>(getSetting(settingKey(projectId)), null));
}

// A stored rung that no longer passes the rules - a hand-edited settings row, an
// effort the CLI does not take - falls back to its default rather than reaching a
// stage: a rung must always have something to run as.
function resolve(name: RungName, raw: unknown): Rung {
  const r = asRecord(raw);
  const model = str(r.model).trim();
  if (!model || !isValidModelId(model)) return { ...DEFAULT_LADDER[name] };
  const effort = str(r.effort).trim();
  return { model, effort: EFFORT_VALUES.includes(effort) ? effort : '' };
}

export function getLadder(projectId: number): ModelLadder {
  const all = stored(projectId);
  return {
    think: resolve('think', all.think),
    build: resolve('build', all.build),
    mechanical: resolve('mechanical', all.mechanical),
  };
}

// Merges the rungs sent into what is stored; a rung not mentioned keeps whatever
// it had. Every rung is checked before anything is written, so a refused save
// stores nothing at all - the same rule saveBuiltinAgents follows.
export function setLadder(projectId: number, input: unknown): ModelLadder {
  const next = { ...stored(projectId) };
  for (const [key, raw] of Object.entries(asRecord(input))) {
    if (!(RUNGS as readonly string[]).includes(key)) throw new HttpError(400, `"${key}" is not a rung of the ladder`);
    const name = key as RungName;
    const label = RUNG_MEANING[name].label;
    const r = asRecord(raw);
    const model = str(r.model).trim();
    if (!model || !isValidModelId(model))
      throw new HttpError(400, `${label}: "${model}" is not a valid model id or alias`);
    const effort = str(r.effort).trim();
    if (effort && !EFFORT_VALUES.includes(effort))
      throw new HttpError(
        400,
        `${label}: effort must be one of ${EFFORT_VALUES.join(', ')}, or empty for the CLI's own default`,
      );
    next[name] = { model, effort };
  }
  setSetting(settingKey(projectId), JSON.stringify(next));
  return getLadder(projectId);
}
