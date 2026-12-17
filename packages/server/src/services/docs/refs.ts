import fs from 'node:fs';
import path from 'node:path';
import { many } from '../../db.js';
import * as attachments from '../attachments.js';
import { bySlug, fileOf, withFile, type Doc, type DocRow } from './core.js';

// Reaching documents from text: `@doc:<slug>` references, and staging the files
// where an agent can open them. Split out of core.ts to keep both under the size limit.

// The `doc:` part keeps a reference unambiguous next to npm scopes like
// @friday/web, which show up in this product's prompts all the time.
const REF_RE = /@doc:([a-z0-9][a-z0-9-]{0,59})/g;

// ---------- references ----------

// Distinct slugs in first-mention order.
export function findRefs(text: string | null | undefined): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const m of String(text ?? '').matchAll(REF_RE)) {
    if (!seen.has(m[1])) {
      seen.add(m[1]);
      out.push(m[1]);
    }
  }
  return out;
}

// The docs referenced anywhere in the given texts, deduplicated, unknown slugs dropped.
export function resolve(projectId: number, texts: Array<string | null | undefined>): Doc[] {
  const out: Doc[] = [];
  const seen = new Set<string>();
  for (const text of texts) {
    for (const slug of findRefs(text)) {
      if (seen.has(slug)) continue;
      seen.add(slug);
      const doc = bySlug(projectId, slug);
      if (doc) out.push(doc);
    }
  }
  return out;
}

// The plan document(s) whose breakdown created this task, i.e. the ones whose
// `umbrella_task_id` names it - normally one, but nothing stops two documents
// from being broken down onto the same umbrella. Empty for a task that is not
// an umbrella at all, which is the common case, so callers can call this with
// any task's parent id and get nothing back for free.
export function plansForUmbrella(taskId: number): Doc[] {
  return many<DocRow>('SELECT * FROM docs WHERE umbrella_task_id = ? ORDER BY id', taskId).map(withFile);
}

// Files are named by slug so the line in the prompt, the mention in the text and
// the path on disk all say the same thing.
export function stagedPath(doc: Doc, dir: string): string {
  return path.join(dir, `${doc.slug}${path.extname(doc.filename)}`);
}

// One line of the prompt section: the reference, where the file is, what it is.
export function describeLine(doc: Doc, dest: string): string {
  const about = doc.description ? `${doc.title} - ${doc.description}` : doc.title;
  return `- @doc:${doc.slug}: ${dest} - ${about} (${doc.media_type})`;
}

// The line for a plan document reached through umbrella_task_id rather than an
// explicit @doc: reference - the task never named it, so its line says why it
// is there instead of repeating the @doc: form nothing in the task's text used.
export function describePlanLine(doc: Doc, dest: string): string {
  return `- The plan this task comes from: ${doc.title} (staged at ${dest})`;
}

// Put the files where an agent can open them and describe them for the prompt.
// `lineFor` is how each staged file is described; callers that reach a
// document some way other than an explicit @doc: reference (a plan pinned to
// the task's umbrella, for one) pass describePlanLine instead of the default.
export function stage(docs: Doc[], dir: string, lineFor: (doc: Doc, dest: string) => string = describeLine): string[] {
  if (!docs.length) return [];
  fs.mkdirSync(dir, { recursive: true });
  const lines: string[] = [];
  for (const doc of docs) {
    const f = fileOf(doc.id);
    if (!f) continue;
    const dest = stagedPath(doc, dir);
    try {
      fs.writeFileSync(dest, attachments.readBlob(f));
      lines.push(lineFor(doc, dest));
    } catch {
      // A missing blob must not take the turn down; the agent is simply not told
      // about a file it could not have opened.
    }
  }
  return lines;
}

// The prompt section for staged docs, or '' when there are none.
export function promptSection(lines: string[]): string {
  if (!lines.length) return '';
  return [
    '## Referenced documents',
    'The text above refers to these project documents by @doc: name. Open them with the Read tool - it handles markdown, images and PDFs.',
    ...lines,
  ].join('\n');
}
