import fs from 'node:fs';
import path from 'node:path';
import { one, many, insert, run, getSetting, setSetting } from '../db.js';
import { workflowFromYaml, type WorkflowDef } from '../workflow-schema.js';
import { SEED_WORKFLOWS_DIR } from '../env.js';
import { nowIso } from '../util.js';
import { log } from '../log.js';
import type { WorkflowRow } from '../db/rows.js';

// Seeding and migrating the builtin workflows every project starts with. Kept
// apart from routes/workflows.ts, which is the editor around a project's own
// (seeded or custom) copies - this is only about the seed files on disk and
// what a project's builtin rows are made to match.

// A one-time rewrite of every builtin-sourced workflow onto the current seeds.
//
// Workflows are copied into a project when it is created, so changing a seed file
// only ever reaches projects made afterwards. This drags the existing ones forward
// too, and it is deliberately destructive: a stage someone hand-edited is replaced
// along with the rest, because a half-migrated workflow is harder to reason about
// than either end state. Only `source = 'builtin'` rows are touched; anything
// genuinely custom is left exactly as it is.
//
// The previous definition of every workflow it rewrites goes to the console first,
// so a tuning worth keeping can be put back by hand. It is keyed by a settings flag
// so a restart cannot run it twice.
export function migrateBuiltinWorkflows(): void {
  // v4: checks replaced parallel stages; Feature (Parallel) is gone and the
  // builtins that keep their names gain a judge on their build stage.
  // v5: Feature gains the "Verify in browser" stage.
  // v6: "Cross-repo change" seeds into every project that lacks it (a project
  // made after it shipped already got it from seedBuiltinWorkflows below), and
  // a project with more than one non-reference repository whose default is
  // still null or its own Feature builtin adopts it as the default -
  // docs/product-tasks-plan.md, Phase 3b.
  // v7: docs/workflow-speed-plan.md, Phases 1-2. Feature drops the separate Test
  // and Self-review stages (Implement now runs its own command check - typecheck
  // and the suite - before the judge, and folds the Test stage's duties into its
  // own prompt) and Verify's check command becomes "friday-e2e run --changed"
  // with rounds cut to 1. Bugfix drops Verify and Self-review the same way,
  // folding both into Fix's command check and prompt. Cross-repo change and
  // Refactor gain the same command check on their judged implementation stage,
  // with rounds cut to 1 everywhere a judge used to get 2. Every change here is
  // just a new shape for `migrateBuiltinWorkflows`'s existing per-row rewrite
  // below - the v6 back-fill logic after it is untouched, and still has to be
  // correct on a database that jumps straight from pre-v6 to v7.
  // v8: docs/workflow-speed-plan.md, "each objective check runs once per stage".
  // Feature and Bugfix's implement/fix stage prompts no longer tell the worker
  // to run the suite itself before the stage's own command check does, and
  // their judge prompts now say the command check already ran typecheck and
  // the suite and forbid the judge from re-running them - the same judge-prompt
  // change is made on Cross-repo change's implement stage and on Refactor's
  // refactor stage (worded for its typecheck-only check). Feature's Verify in
  // browser stage drops its check block entirely: the worker's own
  // "friday-e2e run --changed" is the verification, so the identical check
  // command that used to run again afterwards - and could collide with the
  // worker's still-open browser - is gone. This is again just a new shape for
  // the same per-row rewrite below; the v6 back-fill logic after it must still
  // be correct on a database that jumps straight from pre-v6 to v8.
  // v9: every judged check gets five rounds and continues when they run out,
  // instead of one round that parked every judge finding on a person (v7's cut
  // to one round left the loop no fix pass at all, and made its escalate block
  // dead code, since escalation only ever fires on a retry). A choice only a
  // person can make is asked about immediately through the judge's
  // "decision" field (checks.ts), not through the round budget. Once more a
  // new shape for the same per-row rewrite; the v6 back-fill after it must
  // still be correct on a database that jumps straight from pre-v6 to v9.
  // v10: docs/workflow-simplification-plan.md, Phase 2. Four builtins are
  // seeded now - Feature, Fix, Quick and Investigate - and each seed says only
  // what is its own: the git sync, the browser-verify tutorial and the judge
  // framing all live in the runner, and a stage names a rung of the project's
  // model ladder instead of a model. So the per-row rewrite here also strips a
  // builtin's trailing "sync" stage, since the seed no longer has one and
  // `finalize.sync` covers it in code. Two builtins are renamed rather than
  // replaced (Bugfix to Fix, Quickfix to Quick) and two are retired into
  // Feature (Cross-repo change, Refactor); RETIRED_BUILTINS below carries all
  // four, and a rename is applied as an UPDATE of the row when the successor
  // is not already there, so every task keeps its workflow_id. Dependency
  // upgrade and Release prep are marketplace templates from here on: their
  // seeds are gone, but they are not retired either, so the loop leaves those
  // rows exactly as they are. v6's back-fill of "Cross-repo change" is gone
  // with the workflow itself - a database that jumps straight from pre-v6 to
  // v10 must not seed a builtin that is retired two versions later - and the
  // multi-repository default it used to set is carried onto Feature by the
  // retirement below, which moves a project's default off the row it deletes.
  // v11: a builtin whose seed is gone and that has no successor (Dependency
  // upgrade, Release prep - marketplace templates since v10) is dropped from a
  // project once nothing there uses it: no task runs on it and it is not the
  // project's default. A row something still points at stays, with a log line,
  // so a task is never left without a workflow; a person who wants the shape
  // back adds it from the marketplace.
  // v12: Feature's verify stage is called "Verify" rather than "Verify in
  // browser", and its prompt no longer assumes the only proof is a recorded
  // browser flow - a project's product can be a desktop app, or nothing Friday
  // can start at all, and the stage decides how to exercise the change
  // (services/verification.ts, runner/prompts.ts). Once more a new shape for
  // the same per-row rewrite below; a stage someone renamed by hand is
  // replaced along with the rest, as every version here has done.
  // v13: task #140. Investigate's Report stage may end its result with a
  // structured "proposed_task" - the follow-up ticket its recommendation comes
  // down to - which the review card offers as a task to create, pre-filled.
  // Only that one seed's prompt changes; as with every version above, it is a
  // new shape for the same per-row rewrite, and the v6 back-fill after it must
  // still be correct on a database that jumps straight from pre-v6 to v13.
  const KEY = 'builtin_workflows_migrated_v13';
  if (getSetting(KEY)) return;
  if (!fs.existsSync(SEED_WORKFLOWS_DIR)) return;

  const seeds = new Map<string, WorkflowDef>();
  for (const f of fs.readdirSync(SEED_WORKFLOWS_DIR).filter(f => /\.ya?ml$/i.test(f))) {
    try {
      const def = workflowFromYaml(fs.readFileSync(path.join(SEED_WORKFLOWS_DIR, f), 'utf8'));
      seeds.set(def.name, def);
    } catch (err) {
      log.error(`seed workflow ${f} failed to parse; migration skipped it`, err);
    }
  }
  if (!seeds.size) return;

  let changed = 0;
  let retired = 0;
  let renamed = 0;
  let dropped = 0;
  for (const row of many<WorkflowRow>(`SELECT * FROM workflows WHERE source = 'builtin'`)) {
    // A builtin whose seed no longer exists was retired upstream. Its tasks move
    // to the successor so they keep a workflow to run on, and the row goes: a
    // retired builtin left behind under its old name would keep offering a
    // shape the runner no longer has.
    //
    // Unless the successor is not there at all, which is what a rename looks
    // like from here: "Bugfix" is retired into "Fix", and no project has a
    // "Fix" row until this migration makes one. Deleting the row and seeding a
    // fresh one would cut every task loose from its workflow, so the row is
    // updated in place instead - new name, new definition, same id - and the
    // tasks, the project's default and anything else pointing at it follow
    // along untouched.
    const successor = RETIRED_BUILTINS[row.name];
    if (successor !== undefined) {
      const next = one<Pick<WorkflowRow, 'id'>>(
        'SELECT id FROM workflows WHERE project_id = ? AND name = ?',
        row.project_id,
        successor,
      );
      const successorSeed = seeds.get(successor);
      if (!next && successorSeed) {
        log.info(
          `workflow migration: renaming "${row.name}" to "${successor}" in project ${row.project_id}. Previous definition:\n${row.definition}`,
        );
        run(
          'UPDATE workflows SET name = ?, description = ?, definition = ?, updated_at = ? WHERE id = ?',
          successor,
          successorSeed.description,
          JSON.stringify(successorSeed),
          nowIso(),
          row.id,
        );
        renamed++;
        continue;
      }
      run('UPDATE tasks SET workflow_id = ? WHERE workflow_id = ?', next?.id ?? null, row.id);
      // A project whose default was the retired workflow moves onto the
      // successor rather than being left pointing at a row that is about to
      // go: this is how a multi-repository project that defaulted to
      // "Cross-repo change" ends up defaulting to "Feature".
      run('UPDATE projects SET default_workflow_id = ? WHERE default_workflow_id = ?', next?.id ?? null, row.id);
      log.info(
        `workflow migration: retiring "${row.name}" in project ${row.project_id}${next ? ` (its tasks now use "${successor}")` : ''}. Previous definition:\n${row.definition}`,
      );
      run('DELETE FROM workflows WHERE id = ?', row.id);
      retired++;
      continue;
    }
    // A builtin with no seed and no successor is a marketplace template now
    // (Dependency upgrade, Release prep). It goes when nothing uses it; a row a
    // task still runs on, or a project still defaults to, stays as it stands.
    const seed = seeds.get(row.name);
    if (!seed) {
      const inUse =
        one('SELECT id FROM tasks WHERE workflow_id = ? LIMIT 1', row.id) ??
        one('SELECT id FROM projects WHERE default_workflow_id = ?', row.id);
      if (inUse) {
        log.info(
          `workflow migration: keeping "${row.name}" in project ${row.project_id}: it no longer ships, but a task or the project default still uses it.`,
        );
        continue;
      }
      log.info(
        `workflow migration: dropping "${row.name}" from project ${row.project_id}: it no longer ships and nothing uses it. Previous definition:\n${row.definition}`,
      );
      run('DELETE FROM workflows WHERE id = ?', row.id);
      dropped++;
      continue;
    }
    const next = JSON.stringify(seed);
    if (next === row.definition) continue;
    log.info(
      `workflow migration: replacing "${row.name}" in project ${row.project_id}. Previous definition:\n${row.definition}`,
    );
    run(
      'UPDATE workflows SET definition = ?, description = ?, updated_at = ? WHERE id = ?',
      next,
      seed.description,
      nowIso(),
      row.id,
    );
    changed++;
  }

  setSetting(KEY, nowIso());
  if (changed) log.info(`workflow migration: ${changed} builtin workflow(s) rewritten onto the current seeds.`);
  if (retired) log.info(`workflow migration: ${retired} retired builtin workflow(s) removed.`);
  if (renamed) log.info(`workflow migration: ${renamed} builtin workflow(s) renamed onto their successor seed.`);
  if (dropped) log.info(`workflow migration: ${dropped} unused builtin workflow(s) that no longer ship removed.`);
}

// docs/autopilot-plan.md, question 8 (Chunk G4): a stage that hands work forward
// with nothing else confirming it is an `agent` gate - Friday confirms it - so
// Feature's verify, Fix's reproduce and Investigate's investigate stage are.
//
// This is deliberately NOT another version of the migration above. That one
// replaces a builtin wholesale, so running it again would wipe every hand-edited
// builtin; bumping its key for a one-word change is the wrong tool. This is its
// own step under its own key, and it touches only a workflow that is still
// exactly what the previous seed wrote: the current seed with every `agent` gate
// put back to the 'auto' the previous seed had. Such a row is unedited, so the
// gate is set on its named stages and nothing else changes. Any workflow that
// differs by so much as a word of prompt is a person's, and is left as it is - it
// can be given the gate by hand in the workflow editor.
//
// Idempotent and safe to run on every boot: the key records that it ran, and a
// row it already updated no longer matches the old shape. A project made after
// this shipped gets the gates from the seed files directly.
const AGENT_GATES_KEY = 'builtin_workflow_agent_gates_v1';

function withoutAgentGates(seed: WorkflowDef): WorkflowDef {
  return { ...seed, stages: seed.stages.map(s => (s.gate === 'agent' ? { ...s, gate: 'auto' as const } : s)) };
}

export function applyAgentGates(): void {
  if (getSetting(AGENT_GATES_KEY)) return;
  if (!fs.existsSync(SEED_WORKFLOWS_DIR)) return;
  const seeds = new Map<string, WorkflowDef>();
  for (const f of fs.readdirSync(SEED_WORKFLOWS_DIR).filter(f => /\.ya?ml$/i.test(f))) {
    try {
      const def = workflowFromYaml(fs.readFileSync(path.join(SEED_WORKFLOWS_DIR, f), 'utf8'));
      seeds.set(def.name, def);
    } catch (err) {
      log.error(`seed workflow ${f} failed to parse; the agent-gate step skipped it`, err);
    }
  }
  if (!seeds.size) return;

  let updated = 0;
  let edited = 0;
  for (const row of many<WorkflowRow>(`SELECT * FROM workflows WHERE source = 'builtin'`)) {
    const seed = seeds.get(row.name);
    if (!seed || !seed.stages.some(s => s.gate === 'agent')) continue;
    if (row.definition === JSON.stringify(seed)) continue; // already carries the gates
    if (row.definition !== JSON.stringify(withoutAgentGates(seed))) {
      edited++;
      continue;
    }
    run('UPDATE workflows SET definition = ?, updated_at = ? WHERE id = ?', JSON.stringify(seed), nowIso(), row.id);
    updated++;
  }
  setSetting(AGENT_GATES_KEY, nowIso());
  if (updated)
    log.info(`workflow migration: ${updated} builtin workflow(s) now have Friday confirm a hand-off (agent gate).`);
  if (edited)
    log.info(
      `workflow migration: ${edited} edited builtin workflow(s) left as they are; set the agent gate by hand if wanted.`,
    );
}

// Builtins that no longer ship, and the seeded workflow their tasks move to.
// A successor that has no row in the project yet is a rename, applied to the
// row in place; one that already exists is a retirement, and the old row goes
// after its tasks and the project default have been moved onto it.
const RETIRED_BUILTINS: Record<string, string> = {
  // Its parallel build stage became Feature's judged implement stage.
  'Feature (Parallel)': 'Feature',
  // Feature's plan stage names the repositories a change touches, which was
  // all this workflow added (docs/workflow-simplification-plan.md, Phase 2).
  'Cross-repo change': 'Feature',
  // Its baseline-and-prove pair became `baseline: true` on a check, so the
  // shape is a check option now rather than a workflow of its own. The
  // marketplace carries it for anyone who wants it back.
  Refactor: 'Feature',
  // Renamed, not replaced.
  Bugfix: 'Fix',
  Quickfix: 'Quick',
};

// Every new project starts with the builtin workflows as editable per-project copies.
export function seedBuiltinWorkflows(projectId: number, userId: number | null): void {
  if (!fs.existsSync(SEED_WORKFLOWS_DIR)) return;
  for (const f of fs
    .readdirSync(SEED_WORKFLOWS_DIR)
    .filter(f => /\.ya?ml$/i.test(f))
    .sort()) {
    try {
      const def = workflowFromYaml(fs.readFileSync(path.join(SEED_WORKFLOWS_DIR, f), 'utf8'));
      if (one('SELECT id FROM workflows WHERE project_id = ? AND name = ?', projectId, def.name)) continue;
      insert('workflows', {
        project_id: projectId,
        name: def.name,
        description: def.description,
        definition: JSON.stringify(def),
        source: 'builtin',
        origin_id: null,
        created_by: userId,
        created_at: nowIso(),
        updated_at: null,
      });
    } catch (err) {
      log.error(`seed workflow ${f} failed`, err);
    }
  }
}

// The workflow a project's tasks start on when nobody picks one: Feature,
// whatever the repository count. It used to be "Cross-repo change" for a
// project with more than one non-reference repository; that workflow was
// folded into Feature, whose plan stage asks for the repositories a change
// touches (docs/workflow-simplification-plan.md, Phase 2). Returns null when
// the builtin is not there to point at - the seed directory is missing, or a
// person deleted the row - so the caller leaves the project's existing default
// alone rather than write a null over it.
export function defaultWorkflowFor(projectId: number): number | null {
  return (
    one<Pick<WorkflowRow, 'id'>>(
      `SELECT id FROM workflows WHERE project_id = ? AND name = 'Feature' ORDER BY id LIMIT 1`,
      projectId,
    )?.id ?? null
  );
}
