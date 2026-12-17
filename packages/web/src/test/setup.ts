import '@testing-library/jest-dom/vitest';
import { configure } from '@testing-library/react';

// waitFor() and findBy*() do not read vitest's `testTimeout`; they have their
// own budget, and its default is one second. vite.config.ts already raised the
// per-test budget to 20s because "a loaded box made them flaky" - but that
// raise never reached the async utilities, so every awaited assertion in this
// suite still gave up after 1s while the test around it had 19 more to spare.
// On a machine running this suite next to anything else (the live instance,
// another worktree's agents) a render plus a query resolution overruns that
// easily, and the test that loses the race is whichever one happened to be
// scheduled during the starvation - which is why the failures moved from run
// to run instead of pointing at one bad test.
//
// 5s is the same trade the test budget made: far enough above the machine's
// worst observed scheduling delay to stop reporting load as failure, and still
// well under testTimeout so a genuine hang is reported by the assertion that
// hung - with its DOM dump - rather than as a bare test timeout.
configure({ asyncUtilTimeout: 5000 });

// jsdom implements no Pointer Events API and no scrollIntoView, both of which
// Radix's listbox calls while opening. Without them a dropdown test still passes
// but throws an uncaught TypeError on the way, which vitest reports as an
// unhandled error and which hides real failures in the noise.
if (typeof Element !== 'undefined') {
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.setPointerCapture ??= () => {};
  Element.prototype.releasePointerCapture ??= () => {};
  Element.prototype.scrollIntoView ??= () => {};
}
