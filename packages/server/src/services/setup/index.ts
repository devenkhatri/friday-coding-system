// The setup service: the catalogue of things the Health page (and first-run
// setup) can do on this machine (steps.ts), and the in-memory job runner that
// drives one of them at a time (jobs.ts). See docs/health-setup-plan.md,
// "The setup service".
export * from './steps.js';
export * from './jobs.js';
