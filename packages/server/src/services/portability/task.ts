// One task, in and out. The implementation is split by direction:
//
//   taskExport.ts  exportTask, and the recursive body export subtasks reuse
//   taskImport.ts  describeTaskImport, suggestMapping, importTask, and the
//                  recursive body import subtasks reuse
//
// This file is a thin barrel so project.ts (and everything outside this
// folder, through index.ts) can keep importing from one place.

export { exportTask } from './taskExport.js';
export type { StoredStage, TaskBodyExport, TaskExportResult } from './taskExport.js';

export { describeTaskImport, suggestMapping, importTask } from './taskImport.js';
export type { TaskImportMapping } from './taskImport.js';
