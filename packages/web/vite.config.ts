/// <reference types="vitest/config" />
import path from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
      // @friday/shared ships TypeScript source with no build step. The workspace
      // symlink alone would work, but pointing straight at the source keeps Vite's
      // dep optimizer from treating a linked package as a prebundlable dependency,
      // and gives vitest the same resolution as the dev server and the build.
      '@friday/shared': path.resolve(__dirname, '../shared/src/index.ts'),
    },
  },
  server: {
    port: 4521,
    proxy: {
      '/api': { target: 'http://localhost:4520', changeOrigin: false },
    },
  },
  build: { outDir: 'dist', sourcemap: false },
  // Whisper runs in a module worker (src/assistant/whisper.worker.ts), and
  // transformers.js reaches for onnxruntime's wasm glue through dynamic
  // imports, which Vite's default IIFE worker bundle cannot express.
  worker: { format: 'es' },
  test: {
    environment: 'jsdom',
    // Several userEvent-driven page tests take 2 to 4 seconds on their own and slow down further
    // under coverage instrumentation or a loaded CI box; the default 5 s budget made them flaky.
    testTimeout: 20000,
    setupFiles: ['./src/test/setup.ts'],
    globals: true,
    coverage: {
      provider: 'v8',
      reporter: ['text-summary', 'lcov'],
      include: ['src/**/*.{ts,tsx}'],
      exclude: ['src/**/*.test.*', 'src/test/**'],
      // Floors sit a few points under the measured value (2026-09-05: statements 64, branches 61,
      // functions 57, lines 65). Raise them as coverage grows; never lower them to make CI pass.
      thresholds: { statements: 61, branches: 58, functions: 55, lines: 63 },
    },
  },
});
