// Barrel: ProjectSettings.tsx was split into packages/web/src/pages/projectSettings/*
// to keep each tab focused. This file only re-exports the default page.
//
// The subpath import is explicit ('./projectSettings/ProjectSettings') rather than
// bare ('./projectSettings') because Windows' case-insensitive filesystem otherwise
// resolves the bare specifier back to this very file (it differs from the folder
// name only in the case of its first letter) instead of the folder's index.
import ProjectSettings from './projectSettings/ProjectSettings';

export default ProjectSettings;
