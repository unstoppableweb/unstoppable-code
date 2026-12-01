import { jest } from '@jest/globals';

// Component tests render outside Next's app-router provider. Keep the other
// navigation exports real, and let suites override this default when they
// need to assert routing behavior. `jest` comes from `@jest/globals` so ESM
// integration configs, which have no injected global, can load this file.
jest.mock('next/navigation', () => {
  const navigation =
    jest.requireActual<typeof import('next/navigation')>('next/navigation');
  const router = {
    push: jest.fn(),
    replace: jest.fn(),
    refresh: jest.fn(),
    back: jest.fn(),
    forward: jest.fn(),
    prefetch: jest.fn(),
  };
  return { ...navigation, useRouter: () => router };
});
