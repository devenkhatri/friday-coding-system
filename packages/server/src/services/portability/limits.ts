import { MAX_EXPORT_BYTES } from './bundle.js';

// Every file in a bundle rides inline as base64 inside one JSON document, and
// both ends hold that document in memory (and a JavaScript string tops out near
// 512 MB), so a bundle cannot carry unbounded bytes. Instead of failing the
// whole export - or, worse, dropping a file without a word - the export inlines
// files until a budget is spent and then lists every remaining file as omitted,
// with a warning in the bundle that the import reads back out as a note.
//
// The three limits are derived from one another so export and import can never
// disagree: the budget is what the export inlines, the export limit is the most
// JSON it will produce, and the import limit is that plus a little slack for the
// upload's own envelope. An export that succeeds is always an import that fits.

const MB = 1024 * 1024;

// Raw bytes of file content one bundle inlines (about 213 MB once base64).
export const INLINE_BUDGET_BYTES = 160 * MB;

// The most JSON one export produces; see MAX_EXPORT_BYTES in bundle.ts.
export { MAX_EXPORT_BYTES };

// What POST /api/imports accepts.
export const IMPORT_MAX_BYTES = MAX_EXPORT_BYTES + 16 * MB;

export function importLimitMessage(): string {
  const mb = Math.round(IMPORT_MAX_BYTES / MB);
  return `this file is over the ${mb} MB import limit; export the project again with fewer tasks, or upload the large files separately`;
}

export interface InlinedFile {
  data_base64: string;
  // Set instead of data when the file did not fit; says why, in words a person
  // can act on.
  omitted?: string;
}

// Hands out the budget one file at a time, in the order the export meets them,
// and remembers what it had to leave out.
export class FileBudget {
  private remaining: number;
  readonly warnings: string[] = [];

  constructor(bytes: number = INLINE_BUDGET_BYTES) {
    this.remaining = bytes;
  }

  inline(label: string, size: number, read: () => Buffer): InlinedFile {
    if (size > this.remaining) return this.omit(label, size);
    let data: Buffer;
    try {
      data = read();
    } catch {
      return this.omit(label, size, 'its file could not be read');
    }
    this.remaining -= data.length;
    return { data_base64: data.toString('base64') };
  }

  private omit(label: string, size: number, why?: string): InlinedFile {
    const mb = Math.max(1, Math.round(size / MB));
    const reason =
      why ?? `it is ${mb} MB and the file would exceed the ${Math.round(INLINE_BUDGET_BYTES / MB)} MB a bundle carries`;
    const omitted = `left out of this export: ${reason}. Upload it again after importing.`;
    this.warnings.push(`${label} ${omitted}`);
    return { data_base64: '', omitted };
  }
}

// What an import says about an entry the export left out.
export function omittedNote(kind: string, label: string, raw: Record<string, unknown>): string | null {
  return typeof raw.omitted === 'string' && raw.omitted ? `${kind} "${label}" was ${raw.omitted}` : null;
}
