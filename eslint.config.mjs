// @ts-check
import eslint from '@eslint/js';
import comments from '@eslint-community/eslint-plugin-eslint-comments/configs';
import prettier from 'eslint-config-prettier';
import { defineConfig, globalIgnores } from 'eslint/config';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default defineConfig(
  globalIgnores(['**/dist/', '**/coverage/', 'web/']),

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

  // Must stay last: turns off style rules that Prettier owns.
  prettier,
);
