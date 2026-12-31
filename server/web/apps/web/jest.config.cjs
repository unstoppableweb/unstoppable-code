const packageDirectory = (name) =>
  require
    .resolve(`${name}/package.json`, { paths: [__dirname] })
    .slice(0, -'/package.json'.length);
const reactDirectory = packageDirectory('react');
const reactDomDirectory = packageDirectory('react-dom');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const localJest = require('../../scripts/lib/local-jest-workers.mjs');
const maxWorkers = localJest.getLocalJestMaxWorkers();

module.exports = {
  testEnvironment: 'node',
  ...(maxWorkers === undefined ? {} : { maxWorkers }),
  roots: ['<rootDir>', '<rootDir>/../../packages'],
  testMatch: [
    '<rootDir>/src/**/__tests__/**/*.test.{ts,tsx}',
    '<rootDir>/src/**/__scratch__/**/*.test.{ts,tsx}',
  ],
  testTimeout: 15_000,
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
    '^react$': reactDirectory,
    '^react/(.*)$': `${reactDirectory}/$1`,
    '^react-dom$': reactDomDirectory,
    '^react-dom/(.*)$': `${reactDomDirectory}/$1`,
  },
  globalSetup: '<rootDir>/../../scripts/lib/jest-brand-cache.mjs',
  setupFiles: [
    '<rootDir>/src/test/jest.setup.ts',
    '<rootDir>/src/test/jest.next-navigation.setup.ts',
    '<rootDir>/src/test/jest.office.setup.ts',
  ],
  clearMocks: true,
  resetMocks: true,
  restoreMocks: true,
  transformIgnorePatterns: [
    '/node_modules/(?!(?:ansi_up|mdast-util-[^/]+|micromark[^/]*|unist-util-[^/]+|decode-named-character-reference|devlop|character-entities|ccount|escape-string-regexp|longest-streak|markdown-table|zwitch|dequal|jose)/)',
  ],
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  transform: require('../../scripts/lib/jest-swc-transform.cjs').transform,
};
