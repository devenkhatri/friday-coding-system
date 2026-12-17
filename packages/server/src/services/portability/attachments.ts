import * as attachments from '../attachments.js';
import { isRecord, str } from './bundle.js';
import { omittedNote, type FileBudget } from './limits.js';

// Files that ride along with an exported task. A plan session's attachments
// never travel - only a real task's do - so the owner is fixed rather than
// taken as a parameter.

export interface ExportedAttachment {
  kind: string;
  filename: string;
  media_type: string;
  title: string | null;
  created_at: string;
  data_base64: string;
  // Present when the file did not fit in the bundle; see limits.ts.
  omitted?: string;
}

export function exportAttachments(taskId: number, budget: FileBudget): ExportedAttachment[] {
  return attachments.listFor('task', taskId).map(a => ({
    kind: a.kind,
    filename: a.filename,
    media_type: a.media_type,
    title: a.title,
    created_at: a.created_at,
    ...budget.inline(`attachment "${a.filename}"`, attachments.blobBytes(a), () => attachments.readBlob(a)),
  }));
}

export function importAttachments(items: unknown, taskId: number, userId: number | null, notes: string[] = []): number {
  if (!Array.isArray(items)) return 0;
  const list: unknown[] = items;
  let saved = 0;
  for (const rawItem of list) {
    const raw = isRecord(rawItem) ? rawItem : {};
    try {
      const data = Buffer.from(str(raw.data_base64), 'base64');
      if (!data.length) {
        const note = omittedNote('attachment', str(raw.filename, 'file'), raw);
        if (note) notes.push(note);
        continue;
      }
      attachments.save({
        data,
        filename: str(raw.filename, 'file'),
        mediaType: str(raw.media_type),
        ownerKind: 'task',
        ownerId: taskId,
        kind: raw.kind === 'evidence' ? 'evidence' : 'input',
        title: raw.title ? str(raw.title) : null,
        userId,
      });
      saved++;
    } catch {
      // A file that will not import must not cost the ticket it belongs to.
    }
  }
  // An imported file was attached on the instance it came from, long before this
  // one read it - it belongs to the ticket's history, not to the composer's next
  // message.
  if (saved) attachments.markSent('task', taskId);
  return saved;
}
