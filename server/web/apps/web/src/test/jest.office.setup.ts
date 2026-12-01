import { jest } from '@jest/globals';

// The host factory uses import.meta.url, which CommonJS Jest cannot evaluate.
// Real worker bootstrapping is exercised by the portal Electron specs.
jest.mock('@/components/remote-control/office/office-worker-factory', () => ({
  createOfficeWorker: jest.fn(),
}));
