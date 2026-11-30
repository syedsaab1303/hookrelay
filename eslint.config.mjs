// @ts-check
import eslint from '@eslint/js';
import comments from '@eslint-community/eslint-plugin-eslint-comments/configs';
import prettier from 'eslint-config-prettier';
import { defineConfig, globalIgnores } from 'eslint/config';
import globals from 'globals';
import reactHooks from 'eslint-plugin-react-hooks';
import tseslint from 'typescript-eslint';

export default defineConfig(
  globalIgnores(['**/dist/', '**/coverage/']),

  eslint.configs.recommended,
  tseslint.configs.recommendedTypeChecked,
  comments.recommended,

  {
    languageOptions: {
      globals: globals.node,
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // "No `any` without a comment explaining why" (BUILD_SPEC 1.2): `any` is an error,
      // and every eslint-disable comment must carry a description (`-- reason`).
      '@typescript-eslint/no-explicit-any': 'error',
      '@eslint-community/eslint-comments/require-description': 'error',
      '@eslint-community/eslint-comments/no-unused-disable': 'error',

      '@typescript-eslint/consistent-type-imports': ['error', { fixStyle: 'inline-type-imports' }],
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      // Async route handlers and hooks without `await` are normal in Fastify.
      '@typescript-eslint/require-await': 'off',
      // Logs go through pino, never console.
      'no-console': 'error',
    },
  },

  // The React dashboard (M5): browser code, hooks rules, and TYPES ONLY from the backend.
  {
    files: ['web/**/*.{ts,tsx}'],
    extends: [reactHooks.configs.flat.recommended],
    languageOptions: { globals: globals.browser },
    rules: {
      'react-hooks/exhaustive-deps': 'error',
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: '@hookrelay/core/schemas',
              allowTypeImports: true,
              message: 'The dashboard imports only types from the backend (BUILD_SPEC 8.1).',
            },
            {
              name: '@hookrelay/core',
              message:
                'Use `import type` from @hookrelay/core/schemas (no Node code in the browser).',
            },
          ],
        },
      ],
    },
  },

  // Plain JS config files and scripts are not part of a TypeScript project.
  {
    files: ['**/*.{js,mjs,cjs}'],
    extends: [tseslint.configs.disableTypeChecked],
  },
  {
    // .js files at the root are CommonJS (Jest config and setup), where require() is correct.
    files: ['**/*.{js,cjs}'],
    rules: { '@typescript-eslint/no-require-imports': 'off' },
  },
  {
    files: ['scripts/**'],
    rules: { 'no-console': 'off' },
  },
  // The k6 script runs inside k6 (not Node): k6's own globals and modules.
  {
    files: ['loadtest/ingest.js'],
    languageOptions: { globals: { __ENV: 'readonly', __VU: 'readonly', __ITER: 'readonly' } },
  },

  // Must stay last: turns off style rules that Prettier owns.
  prettier,
);
