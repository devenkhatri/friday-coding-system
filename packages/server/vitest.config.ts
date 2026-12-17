import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    setupFiles: ['./src/test/setup.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text-summary', 'lcov'],
      include: ['src/**/*.{ts,tsx}'],
      exclude: ['src/**/*.test.*', 'src/test/**'],
      // Floors sit a few points under the measured value (2026-09-05: statements 70, branches 61,
      // functions 71, lines 72). Raise them as coverage grows; never lower them to make CI pass.
      thresholds: { statements: 68, branches: 59, functions: 69, lines: 70 },
    },
  },
});
