// The documents service. The implementation lives in docs/ (core: rows, writes,
// validation; refs: @doc: references and staging) and in docsBrand.ts; this file
// keeps every existing `import * as docs from './docs.js'` working.
export * from './docs/core.js';
export * from './docs/refs.js';
export * from './docsBrand.js';
