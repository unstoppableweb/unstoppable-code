/** @type {import('jest').Config} */
module.exports = {
  clearMocks: true,
  resetMocks: true,
  restoreMocks: true,
  testEnvironment: 'node',
  testMatch: ['<rootDir>/src/**/__tests__/**/*.test.ts'],
  moduleNameMapper: {
    '^@canopy/backend-logging$':
      '<rootDir>/../../packages/backend-logging/src/index.ts',
    '^@canopy/protocol/device-relay$':
      '<rootDir>/../../packages/protocol/src/device-relay/index.ts',
    '^@canopy/protocol/pipeline-relay$':
      '<rootDir>/../../packages/protocol/src/pipeline-relay/index.ts',
  },
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  transform: require('../../scripts/lib/jest-swc-transform.cjs').transform,
};
