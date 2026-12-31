import { jest } from '@jest/globals';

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
