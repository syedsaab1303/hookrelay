// @ts-check

/**
 * One Jest config, three projects:
 *   pnpm test              -> unit tests (*.test.ts): no Docker needed, fast
 *   pnpm test:integration  -> integration tests (*.int.test.ts): need `docker compose up -d --wait`
 *   pnpm test:e2e          -> end-to-end tests (e2e/test/*.e2e.test.ts): real api, worker and
 *                             mock-receiver processes; need the compose stack too
 *   pnpm chaos:*           -> not Jest: manual scripts (e2e/chaos/run.ts), see docs/CHAOS.md
 *
 * TypeScript is compiled by SWC (fast, no type checking). Types are checked by `pnpm typecheck`.
 */

/**
 * Dependencies that ship only ESM. Jest runs tests as CommonJS, so these few are compiled
 * to CommonJS by SWC at test time (everything else in node_modules is loaded untouched).
 * - cookie: used by light-my-request, which powers Fastify's app.inject()
 */
const ESM_ONLY_DEPS = ['cookie'];

/** @type {import('jest').Config} */
const shared = {
  testEnvironment: 'node',
  // e2e/ is here for the chaos helpers' unit and integration tests; its *.e2e.test.ts files run only
  // in the e2e project below. loadtest/ has the load test's report helpers.
  roots: [
    '<rootDir>/apps',
    '<rootDir>/packages',
    '<rootDir>/evals',
    '<rootDir>/e2e',
    '<rootDir>/loadtest',
  ],
  transform: {
    '^.+\\.ts$': [
      '@swc/jest',
      {
        jsc: { parser: { syntax: 'typescript' }, target: 'es2022' },
        module: { type: 'commonjs' },
        sourceMaps: 'inline',
      },
    ],
    '^.+\\.m?js$': [
      '@swc/jest',
      {
        jsc: { parser: { syntax: 'ecmascript' }, target: 'es2022' },
        module: { type: 'commonjs' },
      },
    ],
  },
  // Skip node_modules except the ESM-only packages above (pnpm keeps them under node_modules/.pnpm/<name>@<version>).
  transformIgnorePatterns: [`/node_modules/(?!(\\.pnpm/)?(${ESM_ONLY_DEPS.join('|')})(@|/))`],
  // Resolve workspace packages (e.g. @hookrelay/core) to their TypeScript source, so tests need no build.
  testEnvironmentOptions: {
    customExportConditions: ['node', 'node-addons', '@hookrelay/source'],
  },
  modulePathIgnorePatterns: ['<rootDir>/.*/dist/'],
};

/** @type {import('jest').Config} */
module.exports = {
  projects: [
    {
      ...shared,
      displayName: 'unit',
      testMatch: ['**/test/**/*.test.ts'],
      testPathIgnorePatterns: ['/node_modules/', '\\.int\\.test\\.ts$', '\\.e2e\\.test\\.ts$'],
    },
    {
      ...shared,
      displayName: 'integration',
      testMatch: ['**/test/**/*.int.test.ts'],
      setupFiles: ['<rootDir>/scripts/jest-load-env.js'],
    },
    {
      ...shared,
      displayName: 'e2e',
      roots: ['<rootDir>/e2e'],
      testMatch: ['**/test/**/*.e2e.test.ts'],
      setupFiles: ['<rootDir>/scripts/jest-load-env.js'],
    },
  ],
};
