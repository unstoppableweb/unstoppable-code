// The resolved manifest path minus its `/package.json` (or `\package.json`).
const packageDirectory = (name) =>
  require
    .resolve(`${name}/package.json`, { paths: [__dirname] })
    .slice(0, -'/package.json'.length);
const reactDirectory = packageDirectory('react');
const reactDomDirectory = packageDirectory('react-dom');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const localJest = require('../../scripts/lib/local-jest-workers.mjs');
const maxWorkers = localJest.getLocalJestMaxWorkers();

/** @type {import('jest').Config} */
module.exports = {
  testEnvironment: 'node',
  ...(maxWorkers === undefined ? {} : { maxWorkers }),
  // The workspace packages moduleNameMapper resolves into must be in the
  // module map, or --findRelatedTests finds no web test for a change to them.
  // testMatch still limits the suite to this app's tests.
  roots: ['<rootDir>', '<rootDir>/../../packages'],
  // Golden tests live in __tests__/ (see scripts/golden-suites.mjs). Local TDD
  // tests live in gitignored __scratch__/ directories and are never committed.
  testMatch: [
    '<rootDir>/src/**/__tests__/**/*.test.{ts,tsx}',
    '<rootDir>/src/**/__scratch__/**/*.test.{ts,tsx}',
  ],
  // Suites run in band on 2-vCPU CI runners, where a full garbage collection
  // can pause the process for seconds. Jest's 5s default timed out ordinary
  // RemoteControlShell renders that take ~150ms locally.
  testTimeout: 15_000,
  // Production E2E builds also contain a standalone copy of this workspace.
  modulePathIgnorePatterns: ['<rootDir>/\\.next(?:-[^/]+)?/'],
  moduleNameMapper: {
    '^@canopy/mcp-oauth-core$':
      '<rootDir>/../../packages/mcp-oauth-core/src/index.ts',
    '^@canopy/pipeline-interop$':
      '<rootDir>/../../packages/pipeline-interop/src/index.ts',
    '^@canopy/pipeline-interop/(.*)$':
      '<rootDir>/../../packages/pipeline-interop/src/$1',
    '\\.(css|less|sass|scss)$': '<rootDir>/src/test/styleMock.ts',
    '^server-only$': '<rootDir>/src/test/mocks/server-only.ts',
    '^@/(.*)$': '<rootDir>/src/$1',
    '^(?:\\.\\./)+generated/client$':
      '<rootDir>/src/test/mocks/prisma-client.ts',
    '^@canopy/protocol$': '<rootDir>/../../packages/protocol/src/index.ts',
    '^@canopy/protocol/(.*)$': '<rootDir>/../../packages/protocol/src/$1',
    '^@canopy/artifact-crypto$':
      '<rootDir>/../../packages/artifact-crypto/src/index.ts',
    '^@canopy/artifact-crypto/(.*)$':
      '<rootDir>/../../packages/artifact-crypto/src/$1',
    '^@canopy/plugin-interop$':
      '<rootDir>/../../packages/plugin-interop/src/index.ts',
    '^@canopy/plugin-interop/(.*)$':
      '<rootDir>/../../packages/plugin-interop/src/$1',
    '^@canopy/agent-actions$':
      '<rootDir>/../../packages/agent-actions/src/index.ts',
    '^@canopy/agent-actions/(.*)$':
      '<rootDir>/../../packages/agent-actions/src/$1',
    '^@canopy/remote-session$':
      '<rootDir>/../../packages/remote-session/src/index.ts',
    '^@canopy/agent-transcript$':
      '<rootDir>/../../packages/agent-transcript/src/index.ts',
    '^@canopy/agent-transcript/(.*)$':
      '<rootDir>/../../packages/agent-transcript/src/$1',
    '^@canopy/ui-shared$': '<rootDir>/../../packages/ui-shared/src/index.ts',
    // Kebab-case subpath export that resolves to a PascalCase file through the
    // package's `exports` map. The generic rewrite below is a literal
    // path substitution and cannot follow that rename, so it needs its own
    // entry (ordered first: Jest applies these in insertion order).
    '^@canopy/ui-shared/components/org-enforced-consent-list$':
      '<rootDir>/../../packages/ui-shared/src/components/OrgEnforcedConsentList.tsx',
    '^@canopy/ui-shared/(.*)$': '<rootDir>/../../packages/ui-shared/src/$1',
    '^@canopy/ui-rich$': '<rootDir>/../../packages/ui-rich/src/index.ts',
    '^@canopy/ui-rich/(.*)$': '<rootDir>/../../packages/ui-rich/src/$1',
    '^@canopy/app-core$': '<rootDir>/../../packages/app-core/src/index.ts',
    '^@canopy/ipc-canopy-client$':
      '<rootDir>/../../packages/ipc-canopy-client/src/index.ts',
    '^@canopy/ipc-canopy-client/(.*)$':
      '<rootDir>/../../packages/ipc-canopy-client/src/$1',
    '^@canopy/app-core/(.*)$': '<rootDir>/../../packages/app-core/src/$1',
    '^@canopy/app-state$': '<rootDir>/../../packages/app-state/src/index.ts',
    '^@canopy/app-state/(.*)$': '<rootDir>/../../packages/app-state/src/$1',
    '^@canopy/memory-engine$':
      '<rootDir>/../../packages/memory-engine/src/index.ts',
    '^@canopy/memory-engine/(.*)$':
      '<rootDir>/../../packages/memory-engine/src/$1',
    '^@canopy/memory-consolidation$':
      '<rootDir>/../../packages/memory-consolidation/src/index.ts',
    '^@canopy/memory-consolidation/(.*)$':
      '<rootDir>/../../packages/memory-consolidation/src/$1',
    '^@canopy/email-events$':
      '<rootDir>/../../packages/events/email/src/index.ts',
    '^@canopy/email-events/(.*)$':
      '<rootDir>/../../packages/events/email/src/$1',
    '^@canopy/email-templates$':
      '<rootDir>/../../packages/events/email-templates/src/index.ts',
    '^@canopy/pubsub$': '<rootDir>/../../packages/pubsub/src/index.ts',
    '^@canopy/pubsub/(.*)$': '<rootDir>/../../packages/pubsub/src/$1',
    '^@canopy/ui-app$': '<rootDir>/../../packages/ui-app/src/index.ts',
    '^@canopy/ui-app/(.*)$': '<rootDir>/../../packages/ui-app/src/$1',
    '^@canopy/brand/current$':
      '<rootDir>/../../.cache/brand/current/desktop-brand.ts',
    '^@canopy/brand/web$': '<rootDir>/../../.cache/brand/web-brands.ts',
    // Pin React to the app's own copy so shared package components and web
    // components share one hook dispatcher under jest, wherever the package
    // manager placed it.
    '^react$': reactDirectory,
    '^react/(.*)$': `${reactDirectory}/$1`,
    '^react-dom$': reactDomDirectory,
    '^react-dom/(.*)$': `${reactDomDirectory}/$1`,
  },
  // Generates the mapped .cache/brand modules when they are missing, so a
  // direct `jest <file>` run needs no pretest hook (CAN-9907).
  globalSetup: '<rootDir>/../../scripts/lib/jest-brand-cache.mjs',
  setupFiles: [
    '<rootDir>/src/test/jest.setup.ts',
    '<rootDir>/src/test/jest.next-navigation.setup.ts',
    '<rootDir>/src/test/jest.office.setup.ts',
  ],
  clearMocks: true,
  resetMocks: true,
  restoreMocks: true,
  // ESM-only packages that Jest must transform: ansi_up plus the mdast /
  // micromark Markdown parser stack that `@canopy/ui-shared` uses to flatten
  // share descriptions (mirrors the root jest config's allowlist), and jose
  // for real OAuth client-assertion signing in tests.
  transformIgnorePatterns: [
    '/node_modules/(?!(?:ansi_up|mdast-util-[^/]+|micromark[^/]*|unist-util-[^/]+|decode-named-character-reference|devlop|character-entities|ccount|escape-string-regexp|longest-streak|markdown-table|zwitch|dequal|jose)/)',
  ],
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  transform: require('../../scripts/lib/jest-swc-transform.cjs').transform,
};
