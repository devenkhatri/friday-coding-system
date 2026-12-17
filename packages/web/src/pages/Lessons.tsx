// Barrel: Lessons.tsx was split into packages/web/src/pages/lessons/* to keep
// each file focused (docs/memory-categories-plan.md, Phase 4). This file only
// re-exports the default page so the rest of the app and the tests keep
// importing from './Lessons'. It lives at pages/lessons/, not pages/memory/,
// because a folder literally named memory/ is gitignored in this repo.
export { default } from './lessons/Lessons';
