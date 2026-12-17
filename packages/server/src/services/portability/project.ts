// A whole project, in and out. The implementation is split by direction:
//
//   projectExport.ts  exportProject
//   projectImport.ts  describeProjectImport, importProject, and the
//                      dependency-edge resolution a project import needs that
//                      a single-task import does not
//
// This file is a thin barrel so index.ts (and everything outside this
// folder, through it) can keep importing from one place.

export { exportProject } from './projectExport.js';
export type { ProjectExportTaskFilter, ProjectExportResult } from './projectExport.js';
export { describeProjectImport, importProject } from './projectImport.js';
