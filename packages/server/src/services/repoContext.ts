// "Refresh repo memory": what a project's repositories already carry for Claude - the
// CLAUDE.md and AGENTS.md conventions, .claude/rules, skills, commands,
// agents, hooks, permissions and MCP servers - read into Friday so a project
// starts with the context its people already wrote, instead of a blank
// memory. Since the product-tasks program (docs/product-tasks-plan.md), a
// sync also proposes what part of the product a repository is and writes the
// interface manifest a sibling run reads instead of that repository's code.
//
// This file is the module's public surface and nothing else. The
// implementation lives under ./repoContext/, one file per concern:
//
//   scan.ts     the inventory: conventions, skills, commands, hooks, MCP servers
//   digest.ts   the conventions digest, written by a read-only agent, and the
//               synced memory file it and the tooling land in
//   roles.ts    proposing a repository's role and what it consumes, once
//   manifest.ts the interface manifest: routes, API calls made, or exported surface
//   sync.ts     syncRepo(), startSync() and the status the settings page reads
//
// Sub-modules import each other directly and never import this barrel.

export * from './repoContext/index.js';
