import { jest } from '@jest/globals';

jest.mock('@/components/remote-control/office/office-worker-factory', () => ({
  createOfficeWorker: jest.fn(),
}));
