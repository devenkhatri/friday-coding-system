// @friday/shared - the wire contract between the server and the web client.
//
// Consumed straight from TypeScript source: there is no build step, and no dist.
// The server imports from here with `import type` only, so `tsc -p
// tsconfig.build.json` emits nothing for it and the compiled server carries no
// runtime dependency on this package. The web bundles it through Vite.
export * from './api';
export * from './events';
