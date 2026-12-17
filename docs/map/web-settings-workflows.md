<!-- friday-map covers=packages/web/src/pages/projectSettings/,packages/web/src/pages/ProjectSettings.tsx,packages/web/src/pages/Workflows.tsx,packages/web/src/pages/WorkflowEditor.tsx,packages/web/src/pages/WorkflowNew.tsx,packages/web/src/pages/WorkflowMemoryFields.tsx,packages/web/src/pages/StageScopeField.tsx,packages/web/src/pages/RungModelSelect.tsx,packages/web/src/pages/stageMemoryDefaults.ts,packages/web/src/pages/workflowMap/,packages/web/src/pages/Docs.tsx,packages/web/src/pages/docs/,packages/web/src/pages/PlanMode.tsx,packages/web/src/pages/planMode/,packages/web/src/pages/settings/,packages/web/src/pages/SystemSettings.tsx,packages/web/src/pages/setup/,packages/web/src/pages/MachineSetup.tsx,packages/web/src/pages/Login.tsx,packages/web/src/pages/Setup.tsx,packages/web/src/pages/InviteAccept.tsx,packages/web/src/pages/Marketplace.tsx,packages/web/src/components/settings/ synced=af8aa1119cb1800103a748d0ce9e88e3dda78a00 -->
# Web: settings, workflows and docs

Configuration pages: a project's own settings, its workflows, its documents and plan breakdowns; the instance-wide Settings pages; and the small stand-alone pages outside any shell (login, first-run setup, invite accept, the marketplace). No single lifecycle - each is a destination a person navigates to directly, not a flow with steps.

## Files

**Project settings** (`projectSettings/`, barrel `ProjectSettings.tsx`)
- `RepositoriesTab.tsx` - per-repository sync status (`RoleAndConsumes.tsx` for role/consumes, `ManifestStatus.tsx` for the interface manifest, `CodeMapStatus.tsx` for the code map badge/button - "map current"/"stale"/"no code map yet"/"map failed"/"map push refused", plus a separate "N files uncovered" badge from ten or more), `RepoPicker.tsx`; its own checkout/sync actions go through the same `routes/repos.ts` endpoints (`server-http.md`) as the sidebar's `ProjectRepoStatus.tsx` (`web-shell.md`), so neither screen grows its own idea of who may do what.
- `GeneralTab.tsx` / `PeopleTab.tsx` / `RunsTab.tsx` - name/default repo/base branch (`BaseBranchPicker.tsx`), membership, the project's own run history.
- `ModelLadderSection.tsx` - the think/build/mechanical rung editor (model + effort per rung).
- `VerificationTab.tsx` - how a verify stage starts this project's product (web/Android/desktop/other/off), saved as one object.
- `ToolsTab.tsx` - which MCP servers this project's agents may use, and whether read-only.
- `DataTab.tsx` - project export/import (`ExportProjectButton`/`ImportProjectButton` from `web-shell.md`'s `Portability.tsx`), and project deletion.
- `AccountPicker.tsx` - the project's pinned GitHub write account.
- `ReferenceModal.tsx` - uploading/editing a reference document from within settings.
- `useProjectAct.ts` / `tabs.ts` - the shared PATCH-and-toast hook project-settings tabs use, and the tab list.

**Workflows**
- `Workflows.tsx` - the list of a project's workflows, with marketplace publish/import entry points.
- `WorkflowEditor.tsx` - the per-stage editor, with a List/Map switch over its stages (`workflowMap/StageViewSwitch.tsx`); gate (`'auto'`/`'agent'`/`'human'`), `StageScopeField.tsx` ("This repository"/"Whole project"/"Automatic"), `RungModelSelect.tsx` (a rung or an explicit model), `WorkflowMemoryFields.tsx`/`stageMemoryDefaults.ts` (the Memory row's category picker and derived defaults), `extends:` preset choice.
- `workflowMap/` (`WorkflowMap.tsx` + `workflowTree.ts`, task #142) - the Map view: the workflow, its stages, a stage's check and "When the run ends" drawn with `web-shell.md`'s `components/nodeMap/`; it only selects - a click opens that stage (a check opens its stage) in the editor's own form below, where every edit still happens.
- `WorkflowNew.tsx` - creating a workflow from scratch, a preset, or a marketplace entry.
- `Marketplace.tsx` - browsing/importing/publishing community workflows against `marketplace-registry/`.

**Docs and plans**
- `Docs.tsx` (barrel) / `docs/` - `DocList.tsx` (Reference and Plans sections), `DocPane.tsx`, `UploadForm.tsx` (kind picker), `InlineField.tsx` (the `@doc:` inline reference), `PlanBadge.tsx` (the five derived plan states), `helpers.tsx`.
- `PlanMode.tsx` (barrel) / `planMode/BreakdownModal.tsx` - the whiteboard's and a plan document's shared "break down into tasks" review dialog, with Create and Create-and-start.

**Instance settings** (`settings/`, barrel `SystemSettings.tsx`)
- `index.tsx` / `tabs.ts` - the tab shell and tab list.
- `Access.tsx` / `People.tsx` / `GithubAccounts.tsx` - instance roles, the people list, connected GitHub accounts.
- `Agents.tsx` / `BuiltinAgentsSection.tsx` - per-built-in-agent model/effort choices (`server-ai-features.md`'s `builtinAgents.ts`).
- `Health.tsx` / `MachineSetup.tsx` (barrel) / `setup/` (`index.tsx`, `RowGroup.tsx`, `ReadyList.tsx`) - the Health page's step catalogue and job runner UI (`server-integrations.md`'s `setup/`).
- `MediaProviders.tsx` / `MediaUsage.tsx` - the media providers a Video run generates through and their recorded spend (`server-autopilot-media.md`).
- `Desktop.tsx` / `Tunnel.tsx` / `Integrations.tsx` / `Usage.tsx` / `Personal.tsx` / `draft.ts` - the desktop-build section, the remote-access tunnel toggle, third-party integrations, recorded spend, and a person's own settings.
- `VoiceAssistant.tsx` - the assistant's talk shortcut (recorded by pressing it, checked against the OS before it is saved), whether holding it talks or pressing it toggles, the wake word phrase, and whether the widget floats over every app or stays inside Friday's window. Rendered by `Personal.tsx` only inside the desktop app, because all four are preferences of that machine's shell rather than rows on the server; the hold-or-toggle choice is replaced by the one thing it can do where `holdToTalkSupported` (`assistant/hotkey.ts`) says a held shortcut cannot be read as held.
- `components/settings/SettingsShell.tsx` / `useSettingsDraft.ts` - the `Section` wrapper and the debounced-save-with-toast hook every settings tab (project and instance) is built on.

**Stand-alone pages**
- `Login.tsx` (`AuthCard`, reused by `Setup.tsx`/`InviteAccept.tsx`) / `Setup.tsx` (first-run: create the owner account) / `InviteAccept.tsx` (accept an invite by token).

## How it fits

`ProjectShell`/`AppShell` (`web-shell.md`) route into these pages; `useProjectAct.ts` and `useSettingsDraft.ts` both PATCH through `api.ts` and call `toastError` on failure.
Workflow pages read/write `WorkflowDef`/`StageDef` from `@friday/shared`, validated server-side by `server-tasks-workflows.md`'s `workflow-schema.ts`.
`Docs.tsx`/`PlanMode.tsx` call `server-integrations.md`'s `docs.ts`/`docPlans.ts`/`planBreakdownFromDoc.ts`.

## Rules

- `StageScopeField.tsx` and `RungModelSelect.tsx` are kept as their own files rather than growing `WorkflowEditor.tsx` further, which is already past the house file-size guideline - follow that pattern for the next stage-editor control rather than adding it inline.
- A settings tab saves through `useProjectAct.ts`/`useSettingsDraft.ts`, not a hand-rolled PATCH call, so every tab debounces and toasts the same way.
- The Docs list's badge (`PlanBadge.tsx`) is always derived from server data on every read - never cache or locally compute a plan's state.
- Click through `userEvent` in this folder's tests, not raw DOM events or direct handler calls.
