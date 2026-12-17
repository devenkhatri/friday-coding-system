// Flat ESLint config (ESLint 9).
//
// Layout:
//  1. Global ignores - generated output, vendored assets, and data directories
//     that should never be linted.
//  2. TypeScript, type-checked, split per package (server/web/desktop) so each
//     gets the right globals and, for web, React-specific plugins.
//  3. Plain JavaScript (.js/.mjs) for scripts and the e2e package - no type
//     checking, just @eslint/js recommended.
//  4. Rule policy: the type-safety and promise rules run at error severity;
//     the codebase was brought to zero on them in the code quality program
//     (docs/code-quality-plan.md). Test files get extra slack since they build
//     fixtures loosely on purpose. react-refresh/only-export-components stays a
//     warning because it is a dev-experience hint, not a defect.
//  5. eslint-config-prettier last, so no stylistic rule fights Prettier.
import { defineConfig, globalIgnores } from 'eslint/config';
import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import reactHooks from 'eslint-plugin-react-hooks';
import reactRefresh from 'eslint-plugin-react-refresh';
import globals from 'globals';
import eslintConfigPrettier from 'eslint-config-prettier';

const typeSafetyRules = {
  '@typescript-eslint/no-explicit-any': 'error',
  '@typescript-eslint/no-unsafe-assignment': 'error',
  '@typescript-eslint/no-unsafe-member-access': 'error',
  '@typescript-eslint/no-unsafe-argument': 'error',
  '@typescript-eslint/no-unsafe-call': 'error',
  '@typescript-eslint/no-unsafe-return': 'error',
  '@typescript-eslint/no-floating-promises': 'error',
  '@typescript-eslint/no-misused-promises': 'error',
  '@typescript-eslint/require-await': 'error',
  '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', caughtErrors: 'none' }],
};

export default defineConfig([
  globalIgnores([
    'node_modules',
    '.claude', // Claude Code's own state, including the worktrees it nests under .claude/worktrees
    '**/dist',
    'coverage',
    '**/coverage',
    'packages/desktop/release',
    'packages/desktop/server',
    'packages/desktop/build',
    'packages/web/public',
    // A self-contained Remotion project copied into each project's video repository;
    // its own `npm run check` (tsc, then a smoke render) is its gate, against its own dependencies.
    'packages/server/video-template',
    'data',
    'projects',
    'memory',
    'e2e-evidence',
    'verify-screenshots',
    'NVIDIA Corporation',
  ]),

  // --- Shared: TypeScript, type-checked. Types only, so no globals of its own ---
  {
    files: ['packages/shared/src/**/*.ts'],
    extends: [tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: typeSafetyRules,
  },

  // --- Server: TypeScript, type-checked, Node globals ---
  {
    files: ['packages/server/src/**/*.ts'],
    extends: [tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
      globals: globals.node,
    },
    rules: typeSafetyRules,
  },

  // --- Computer: TypeScript, type-checked, Node globals (the host processes) ---
  {
    files: ['packages/computer/src/**/*.ts', 'packages/computer/test/**/*.ts'],
    extends: [tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
      globals: globals.node,
    },
    rules: typeSafetyRules,
  },

  // --- Server: routes depend on services, never the other way around. A route
  // parses, validates, calls a service and responds; the service layer (and
  // db/**, auth.ts, sse.ts, which sit below routes too) must never import
  // anything from routes/. index.ts is the one exception that matters in
  // practice - the composition root mounts each route's Router - so its two
  // Router imports carry an inline disable rather than widening the rule.
  {
    files: [
      'packages/server/src/services/**/*.ts',
      'packages/server/src/index.ts',
      'packages/server/src/db/**/*.ts',
      'packages/server/src/auth.ts',
      'packages/server/src/sse.ts',
    ],
    ignores: ['**/*.test.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/routes/*', '../routes/*', './routes/*'],
              message: 'Services must not depend on routes. Move the shared logic into a service instead.',
            },
          ],
        },
      ],
    },
  },

  // --- Desktop: TypeScript, type-checked, Node globals (Electron main process) ---
  {
    files: ['packages/desktop/src/**/*.ts'],
    extends: [tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
      globals: globals.node,
    },
    rules: typeSafetyRules,
  },

  // --- Web: TypeScript, type-checked, browser globals, React hooks + refresh ---
  {
    files: ['packages/web/src/**/*.{ts,tsx}'],
    extends: [tseslint.configs.recommendedTypeChecked, reactHooks.configs['recommended-latest']],
    plugins: {
      'react-refresh': reactRefresh,
    },
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
      globals: globals.browser,
    },
    rules: {
      ...typeSafetyRules,
      ...reactRefresh.configs.vite.rules,
      'react-hooks/exhaustive-deps': 'error',
      // Splitting every file that mixes a component with a constant/hook
      // export into two files is not a tiny fix; warn instead for now.
      'react-refresh/only-export-components': ['warn', { allowConstantExport: true }],
    },
  },

  // --- Plain JavaScript: e2e package, scripts, and root - no type checking ---
  {
    files: [
      'packages/e2e/**/*.{js,mjs}',
      'scripts/**/*.{js,mjs}',
      'packages/*/scripts/**/*.{js,mjs}',
      'packages/*/bin/**/*.{js,mjs}',
      'packages/computer/test/**/*.{js,mjs}',
      '*.{js,mjs}',
    ],
    extends: [js.configs.recommended],
    languageOptions: {
      globals: globals.node,
    },
    rules: {
      'no-unused-vars': ['warn', { argsIgnorePattern: '^_', caughtErrors: 'none' }],
    },
  },

  // --- Test files: loosen the type-safety rules that fight loose test fixtures ---
  {
    files: ['**/*.test.ts', '**/*.test.tsx', '**/src/test/**'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-argument': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/no-unsafe-return': 'off',
      // Mock stubs are declared async without awaiting anything, on purpose.
      '@typescript-eslint/require-await': 'off',
      // `expect(obj.method).toHaveBeenCalledWith(...)` reads a method off its
      // object without calling it, which is exactly what this rule polices -
      // it is a false positive baked into how Vitest/Jest assertions work.
      '@typescript-eslint/unbound-method': 'off',
    },
  },

  eslintConfigPrettier,
]);
