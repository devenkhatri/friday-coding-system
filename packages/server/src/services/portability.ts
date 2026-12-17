// Moving work between Fridays: one task as a file, or a whole project as a
// file. This file is the public surface and nothing else. The implementation
// lives in ./portability/, one module per concern - see its index.ts for the
// split.

export {
  FORMAT,
  PROJECT_FORMAT,
  MAX_EXPORT_BYTES,
  INLINE_BUDGET_BYTES,
  IMPORT_MAX_BYTES,
  importLimitMessage,
  FileBudget,
  stage,
  read,
  discard,
  sweep,
  IMPORTS_DIR,
  STAGED_TTL_MS,
  exportTask,
  describeTaskImport,
  suggestMapping,
  importTask,
  exportProject,
  describeProjectImport,
  importProject,
} from './portability/index.js';

export type {
  ExportedAttachment,
  TaskImportMapping,
  StoredStage,
  StagedUpload,
  TaskExportResult,
  ProjectExportTaskFilter,
  ProjectExportResult,
} from './portability/index.js';
