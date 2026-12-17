# Project Docs Plan

A Docs tab inside every project: a library of documents (uploaded files and markdown notes written in place) that people can reference from anywhere they write to an agent.
A reference hands the document to the agent as a real file it can open, so a spec, a design PDF, or a data sample written once serves every plan, whiteboard turn, chat, task, and workflow that points at it.

Shipped as four stacked PRs, foundation first, so main stays green after every step and no PR mixes a missing foundation with the feature that needs it.
Each phase has an exit criterion.
A phase is not done until its criterion holds.

## Decisions already made

- Docs live in Friday's data directory, not inside the project folder.
  They reuse the content-addressed attachment store (`packages/server/src/services/attachments.ts`), so a PDF attached to a task and uploaded as a doc costs one blob, and deleting either cannot blank the other.
  Project memory stays in `<project>/.friday/memory` because it is small markdown meant to travel with a clone; docs include binaries and would otherwise end up committed to the user's repo.
  Moving a project between Friday instances already goes through the portability export, which will carry docs.
- Agents never receive document bytes in the prompt.
  A referenced doc is staged as a real file under `.friday/docs/` in the session's working directory and named in a `## Referenced documents` block, mirroring `## Attached files`.
  Claude's own Read tool handles markdown, PDFs, and images, and the prompt stays small no matter how big the document is.
- A reference is the token `@doc:<slug>` written inline in text.
  The slug is per project, lowercase, `a-z 0-9 -`, generated from the title, and stable across export and import; ids mean nothing across instances, so references never use numeric ids.
  The `@` prefix is the mention gesture people already know; the `doc:` part keeps it unambiguous next to npm scopes like `@friday/web`, which appear in this product's prompts constantly.
- Every doc is one attachment row owned by `('doc', doc.id)` plus a `docs` row for title, slug, and description.
  A note written in the app is simply a `text/markdown` doc; any text-typed doc is editable in place, and editing writes a new blob and drops the old row.
  No separate note table and no `kind` column.
- The description is a one-line "what this is for".
  It shows in the picker so a person picks the right doc, and it goes into the prompt so the agent knows why it was handed the file before opening it.
- Nothing is included automatically.
  Only explicit references reach an agent.
  A "hand this to every run" toggle is a plausible follow-up, but the memory tier already covers always-on context, and it stays out of this plan.
- Docs are not versioned in this plan.
  The task spec has version history because agents rewrite it; docs are edited by people, and a history can come later without changing the schema (a `doc_versions` table keyed by doc id).
- Files staged into a worktree must never be committed.
  This repo already carries `.friday/attachments/image.png`, committed by an agent run in `badc199`, because nothing excludes staged files.
  Docs staging would widen that hole, so closing it is part of the foundation.

## Phase 1 - Server foundation

Ships on its own, before any UI depends on it.

### 1a. Schema

File: `packages/server/src/db.ts`, next to `attachments`.

```sql
CREATE TABLE IF NOT EXISTS docs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  created_by INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(project_id, slug)
);
CREATE INDEX IF NOT EXISTS idx_docs_project ON docs(project_id);
```

`SCHEMA` runs `CREATE TABLE IF NOT EXISTS` on every boot, so an existing database picks the table up without a migration entry.
`attachments.OwnerKind` gains `'doc'`, and `ownerOf` in `routes/attachments.ts` resolves a doc owner to its project so the existing `GET /api/attachments/:id` serves doc files with the same membership check.

### 1b. Service

File: `packages/server/src/services/docs.ts`.

- `list(projectId)` returns docs with their current attachment (filename, media type, bytes) joined in, ordered by updated time.
- `get(id)`, `bySlug(projectId, slug)`.
- `create(projectId, { title, description, data, filename, mediaType, userId })` saves the attachment first, then the row; a `text/markdown` note is `create` with the note body as `data`.
- `update(id, { title?, description?, slug?, content? })`; `content` is only accepted for text media types, writes a new attachment, and removes the old one.
- `replaceFile(id, { data, filename, mediaType })` for uploading a new version of a file doc.
- `remove(id)` deletes the row and its attachment.
- `slugify(title)` and `uniqueSlug(projectId, base)` append `-2`, `-3` on collision.
  Renaming a slug is allowed and the UI warns that existing references stop resolving.
- `findRefs(text)` returns the distinct slugs matched by `/@doc:([a-z0-9][a-z0-9-]{0,59})/g`.
- `resolve(projectId, texts)` returns the docs referenced anywhere in the given strings, deduplicated, in first-mention order; unknown slugs are dropped.
- `stage(docs, dir)` copies each doc's blob to `<dir>/<slug>.<ext>` and returns one line per doc: path, title, description, media type.
- `promptSection(lines)` wraps them as `## Referenced documents` with the same "open with the Read tool" instruction attachments use.

The file limits and the media type allow-list are the attachment ones, unchanged.

### 1c. Routes

File: `packages/server/src/routes/docs.ts`, mounted like `routes/attachments.ts`.

- `GET /api/projects/:id/docs` - list.
- `POST /api/projects/:id/docs` - JSON `{ title, description, content }` creates a markdown note.
- `POST /api/projects/:id/docs/upload` - raw body is the file, filename in `x-filename`, media type in `Content-Type`, title and description in query parameters; the same shape as attachment upload, so no multipart parser.
- `GET /api/docs/:id` - metadata plus `content` for text media types.
- `PUT /api/docs/:id` - `{ title?, description?, slug?, content? }`.
- `PUT /api/docs/:id/file` - raw body replaces the file.
- `DELETE /api/docs/:id`.

Reads and writes require project membership through `requireProject`, the same rule Memory files follow.
Every write calls `emitState()` so open pages refetch through the existing blanket invalidation.

### 1d. Worktree hygiene

File: `packages/server/src/services/gitops.ts`, in `ensureWorktree`.

After the worktree exists, make sure the repo's `.git/info/exclude` contains `.friday/attachments/` and `.friday/docs/`.
`info/exclude` lives in the common git dir, so one write covers every worktree of that repo and nothing is committed to the user's repository.
In this repository, `git rm --cached .friday/attachments/image.png` and add the two paths to `.gitignore`, since this checkout is itself the Friday AI project.

### 1e. Portability

File: `packages/server/src/services/portability.ts`.

The project export gains `docs: [{ slug, title, description, filename, media_type, created_at, data_base64 }]`.
Import creates each doc under its slug and skips a slug the target project already has, reporting the skips the way repos and workflows do.
`PROJECT_FORMAT` stays `friday.project/1`: readers ignore a missing `docs` array, so old exports still import.

### 1f. Tests

- `services/docs.test.ts`: slug generation and collision, `findRefs` on text with two mentions of one slug and an npm scope that must not match, `resolve` dropping unknown slugs, `stage` writing the file under the slug name and returning the description line, editing a note replacing the blob and leaving a shared blob alone when another row still points at it.
- `routes/docs.test.ts` in the `withApp` style of `routes/tasks.test.ts`: create note, upload with `x-filename`, list, update, replace file, delete, a non-member getting 403, and `GET /api/attachments/:id` serving a doc file to a member.
- `services/gitops.test.ts`: `ensureWorktree` writes the exclude entries once and does not duplicate them on the second call.
- `services/portability.test.ts`: a project round-trip carries a doc and its bytes.

### Exit criterion

Server suite green.
On the live instance, a doc created with `curl` against the new routes is served back byte-identical through `/api/attachments/:id`, and a fresh worktree's repo has the exclude entries.

## Phase 2 - Docs tab

### 2a. Routing and tab

- `packages/web/src/App.tsx`: routes `docs` and `docs/:slug` under the project shell.
- `packages/web/src/layout/ProjectShell.tsx`: a Docs tab with the `FileText` icon between Workflows and Memory, hidden label on small screens like its neighbours.

### 2b. Page

File: `packages/web/src/pages/Docs.tsx`, modelled on `Memory.tsx` (list on the left, the selected item on the right).

Left column:
- Search box filtering by title, slug, and description.
- New note and Upload buttons; the whole column is a drop target, reusing the drop and paste handling in `components/Attachments.tsx`.
- One row per doc: title, description, media type badge, updated time.
- Empty state explaining what docs are for and how `@doc:` references work.

Right column, for the selected doc:
- Title and description fields, saved on blur or Enter.
- The reference chip `@doc:<slug>` with a copy button, and a slug rename behind a small edit control with the "existing references stop resolving" warning.
- Preview by media type: `MarkdownView` with the raw and preview toggle for text and markdown, `img` for images, an `iframe` for PDFs, monospace text for CSV and JSON.
- Text docs are editable in place with the same dirty tracking, Save, and discard confirmation Memory uses.
- Replace file and Delete, delete confirming first.

### 2c. Reference chips in rendered text

`MarkdownView` in `packages/web/src/ui.tsx` turns `@doc:<slug>` into a chip linking to `/projects/:id/docs/:slug`.
The chip needs the project id, which every rendering site already has from the shell; a slug that no longer exists renders the chip in the warning colour so a broken reference is visible where it was written.

### 2d. Client

`packages/web/src/api.ts` gains `Doc` and `DocDetail` types and the pages use the query key `['docs', projectId]`.

### 2e. Tests

`pages/Docs.test.tsx` in the `Memory.test.tsx` style with an in-memory fetch mock: list renders, creating a note adds a row and selects it, uploading posts a raw body with `x-filename`, editing saves, deleting asks first, the copy button puts `@doc:<slug>` on the clipboard, and a `MarkdownView` test asserts the chip and its link.

### Exit criterion

Web suite green.
In the running desktop app, upload a PDF and write a note, see both in the list, open each preview, copy a reference, and confirm the task description preview renders it as a chip.

## Phase 3 - References reach agents

Every surface that assembles a prompt scans its text for references, stages the docs next to the attachments, and appends the `## Referenced documents` block.
The staging directory is `.friday/docs/` inside whatever directory the session already uses for attachments.

### 3a. Runs

File: `packages/server/src/services/runner.ts`, in `contextBlocks()`, directly after the attachments block.

Texts scanned: task title and description, open task updates, `@friday` comments, intervention and follow-up text folded into the brief, the stage prompt, and the judge prompt.
The judge prompt in the check stage gets the same block, so a reviewer can read the spec the implementer was given.
The workflow editor's Preview prompt goes through the same builder and shows the block with no extra work.

### 3b. Whiteboard and chat

Files: `services/planMode.ts` in `runTurn` next to the attachment staging, and the equivalent turn builder in `services/chat.ts`.

Texts scanned: the message being sent.
A doc referenced in an earlier turn is already on disk in the session directory and was already named to the agent, so each turn only stages what it newly mentions.

### 3c. Improve with AI and fold

Files: `services/improve.ts` at the `attachments.promptSection` join, and `services/fold.ts` in `foldPrompt`.

Texts scanned: the human's draft title and description; for the fold, the current spec and the selected updates.

### 3d. Workflow drafting

File: `services/workflowDraft.ts`, `describePrompt` and `stageWritePrompt`.

Texts scanned: the description or the note the person typed.
References the person leaves inside a stage prompt are not resolved at draft time; they resolve on every run through 3a, which is the point of putting one in a workflow.

### 3e. Tests

One test per seam asserting the block appears when the text carries a reference and is absent when it does not, plus a runner test that the staged path is inside the worktree under `.friday/docs/` and that a doc mentioned in both the description and the stage prompt is staged once.

### Exit criterion

Server suite green.
On the live instance, a task whose description says `@doc:<slug>` runs, and the transcript shows the agent calling Read on `.friday/docs/<slug>.<ext>`.

## Phase 4 - The picker

### 4a. Component

File: `packages/web/src/components/DocMention.tsx`.

- `useDocMentions(projectId, textareaRef, value, onChange)` watches the caret: typing `@` opens a floating list of the project's docs filtered by what follows, arrow keys move, Enter or Tab inserts `@doc:<slug> ` at the caret, Escape closes.
- `MentionTextarea` wraps the shared `Textarea` with the hook, so a page opts a field in by swapping the component.
- A `DocMentionButton` (book icon) opens the same list from a button for people who do not know the `@` gesture; selecting inserts at the caret.

### 4b. Surfaces

- `components/PromptBox.tsx` (new task, generate with AI, quick change): the hook on its textarea and the button beside the paperclip.
- `components/LiveComposer.tsx` (message, add to the spec, active run): the hook on its textarea and the button in its action row.
- `pages/PlanMode.tsx` whiteboard message field, `pages/Chat.tsx` message field, `pages/WorkflowNew.tsx` description and notes, `pages/WorkflowEditor.tsx` stage prompt, judge prompt, and write-with-AI note: swap to `MentionTextarea`.

### 4c. Tests

`components/DocMention.test.tsx`: typing `@` lists docs, typing further filters, Enter inserts the token and closes, Escape closes without inserting, the button inserts at the caret.
One test per surface confirming the field is wired (the list appears on `@`).

### Exit criterion

Web suite green.
In the running desktop app, type `@` in the whiteboard, pick a doc, send, and the agent's reply uses the document's content; do the same in a new task description and the created task shows the chip.

## Follow-ups not in this plan

- A per-doc "hand to every run" toggle.
- Doc version history.
- Generating a doc from a whiteboard session or a run's plan (the `plan_files` a whiteboard already produces are the obvious source).
- Full-text search across doc contents.
