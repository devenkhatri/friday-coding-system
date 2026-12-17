// The code map: a small folder of markdown, committed with the code at
// docs/map/, that says what each area of a repository is, where it lives and
// how it fits together. A stage agent reads the index and opens two or three
// area files instead of exploring the tree; the pull request that changes the
// code refreshes the files its own diff made stale, and a merge Friday did not
// make is caught up on the base branch. See docs/code-map-plan.md.
//
// This file is the module's public surface and nothing else. The
// implementation lives under ./codeMap/, one file per concern:
//
//   format.ts  the header comment, and reading docs/map/ into MapFiles
//   stale.ts   prefix coverage, staleness, and the changes since a commit
//   agent.ts   the code_map agent's prompts, its confinement to docs/map/,
//              and the server's own stamping of `synced`
//   sync.ts    refreshForRun() inside a pull request, syncBase() on the base
//              branch, afterMerge(), startSync() and the status the
//              Repositories tab reads
//
// Sub-modules import each other directly and never import this barrel.

export * from './codeMap/index.js';
