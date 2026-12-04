import type * as Operations from '@canopy/core-runtime/node/operations';

// The desktop runtime builds the daemon-backed operation service where the
// daemon holds the ledger (CAN-6986 L5). Jest has no daemon, so the runtime's
// default service stays in-process here; suites that exercise the daemon
// path build that adapter themselves.
jest.mock('@canopy/core-runtime/node/operations', () => ({
  ...jest.requireActual<typeof Operations>(
    '@canopy/core-runtime/node/operations',
  ),
  DAEMON_OPERATION_LEDGER_PLATFORMS: {
    darwin: false,
    linux: false,
    win32: false,
  },
}));
