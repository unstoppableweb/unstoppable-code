const mockStartReap = jest.fn();

jest.mock('../script-run-startup-reap', () => ({
  startDesktopScriptRunStartupReap: (...args: unknown[]): unknown =>
    mockStartReap(...args),
}));

import { createDesktopRuntime } from '../../canopy-runtime/desktop-runtime';

describe('the script-run start-up reap starts only from launch (CAN-6485)', () => {
  it('building the desktop runtime alone never starts it', async () => {
    const runtime = createDesktopRuntime();
    try {
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(mockStartReap).not.toHaveBeenCalled();
    } finally {
      await runtime.shutdown();
    }
  });
});
