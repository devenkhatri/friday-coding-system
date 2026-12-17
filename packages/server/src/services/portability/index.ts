// Moving work between Fridays: one task as a file, or a whole project as a
// file. This is the public surface; the implementation is split by concern:
//
//   bundle.ts       the format tags, envelope schemas, and shape-coercing helpers
//                   both sides use
//   filename.ts     the download filename an export is saved under
//   staging.ts      where an uploaded bundle waits between a preview and a confirm
//   attachments.ts  a task's files, in and out
//   task.ts         export/import/preview for one task
//   project.ts      export/import/preview for a whole project
//
// Sub-modules import each other directly and never import this barrel.

export { FORMAT, PROJECT_FORMAT, MAX_EXPORT_BYTES } from './bundle.js';

export { INLINE_BUDGET_BYTES, IMPORT_MAX_BYTES, importLimitMessage, FileBudget } from './limits.js';

export type { ExportedAttachment } from './attachments.js';

export { stage, read, discard, sweep, IMPORTS_DIR, STAGED_TTL_MS } from './staging.js';
export type { StagedUpload } from './staging.js';

export { exportTask, describeTaskImport, suggestMapping, importTask } from './task.js';
export type { TaskImportMapping, StoredStage, TaskExportResult } from './task.js';

export { exportProject, describeProjectImport, importProject } from './project.js';
export type { ProjectExportTaskFilter, ProjectExportResult } from './project.js';
