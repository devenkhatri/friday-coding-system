// "Generate with AI" / "Improve with AI" on the new-task form: a human writes a
// rough line of intent and a cheap single-turn agent hands back a whole draft
// - sharper title, an executable description, and the routing fields filled
// in. Since docs/product-tasks-plan.md's Phase 3c ("The drafter knows the
// product") it also knows the project's repositories, their roles and their
// interface manifests, and writes the ticket in product terms rather than
// naming one.
//
// This file is now a thin barrel; the implementation lives under ./improve/,
// split by concern the same way services/runner.ts and services/repoContext.ts
// are:
//
//   types.ts   constants and interfaces shared between prompt.ts and index.ts
//   prompt.ts  what the drafter is told - the project, the product's
//              repositories block, the rules, and the marker it answers in
//   index.ts   the draft store, and what happens with the agent's answer
//
// Sub-modules import each other directly and never import this barrel.

export * from './improve/index.js';
