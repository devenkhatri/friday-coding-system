import path from 'node:path';
import type { SaidAttachment } from '@friday/shared';
import * as attachments from '../attachments.js';
import * as docs from '../docs.js';
import { HttpError } from '../../util.js';
import type { RunRow } from './state.js';

// What a message typed into a stage's box carries besides its words: files the
// box uploaded against the task, and the @doc: references in the text. A stage's
// brief already names both (prompts.ts), but a message reaches an agent that has
// read its brief - live on stdin, or as a resumed session's next turn - so
// whatever arrives with the message has to be named in the message itself.

// The files a box says it is sending, checked against the run's own task: an id
// from another task, or one that is not a person's own upload, is refused rather
// than quietly dropped.
export function sayFiles(run: RunRow, ids: number[]): attachments.Attachment[] {
  return [...new Set(ids)].map(id => {
    const file = attachments.get(id);
    if (!file || file.owner_kind !== 'task' || file.owner_id !== run.task_id || file.kind !== 'input')
      throw new HttpError(400, `attachment ${id} is not one of this task's files`);
    return file;
  });
}

// The files as the stage's chat shows them.
export function saidAttachments(files: attachments.Attachment[]): SaidAttachment[] {
  return files.map(f => ({ id: f.id, filename: f.filename, media_type: f.media_type }));
}

// The "Attached files" and "Referenced documents" sections to put after the
// words, staged in the same worktree folders the brief uses, or '' when the
// message carries neither.
export function saySections(run: RunRow, text: string, files: attachments.Attachment[]): string {
  if (!run.worktree) return '';
  const base = path.join(run.worktree, '.friday');
  const fileLines = files.length
    ? attachments.stage(
        attachments.listFor('task', run.task_id, 'input'),
        path.join(base, 'attachments'),
        new Set(files.map(f => f.id)),
      )
    : [];
  const docLines = docs.stage(docs.resolve(run.project_id, [text]), path.join(base, 'docs'));
  return [attachments.promptSection(fileLines), docs.promptSection(docLines)].filter(Boolean).join('\n\n');
}
