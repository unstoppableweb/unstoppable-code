import { safeErrorMeta } from '@canopy/backend-logging';

import { main } from './main';

void main().catch((error: unknown) => {
  process.stderr.write(
    `${JSON.stringify({
      severity: 'ERROR',
      message: 'device relay failed to start',
      errorName: error instanceof Error ? error.name : 'UnknownError',
      // EADDRINUSE and similar: the name alone cannot tell a bind failure apart.
      errorCode: safeErrorMeta(error).errorCode,
      errorMessage:
        error instanceof Error && error.name === 'DeviceRelayConfigError'
          ? error.message
          : undefined,
    })}\n`,
  );
  process.exitCode = 1;
});
