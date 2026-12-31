import { safeErrorMeta } from '@canopy/backend-logging';

const PROCESS_HANDLERS_INSTALLED = Symbol.for(
  'canopy.web.process-error-handlers',
);

async function installProcessErrorHandlers(): Promise<void> {
  if (Reflect.get(globalThis, PROCESS_HANDLERS_INSTALLED) === true) return;

  const { loggerFor } = await import('@/lib/logger');
  const log = loggerFor('next');
  const logSafely = (
    event: string,
    meta: () => Record<string, unknown>,
  ): void => {
    try {
      log.error(event, meta());
    } catch {}
  };
  Reflect.set(globalThis, PROCESS_HANDLERS_INSTALLED, true);
  process.on('uncaughtExceptionMonitor', (error, origin) => {
    logSafely('process.uncaught_exception', () => ({
      origin,
      ...safeErrorMeta(error),
    }));
  });
  process.on('unhandledRejection', (reason) => {
    logSafely('process.unhandled_rejection', () => safeErrorMeta(reason));
  });
}

export async function registerNodeServer(): Promise<void> {
  await installProcessErrorHandlers().catch(() => undefined);

  if (process.env.NODE_ENV === 'production') {
    const { findTestSwitches, testSwitchRefusalMessage } =
      await import('@/lib/config/test-switches');
    const switches = findTestSwitches(process.env);
    if (switches.length > 0) {
      process.stderr.write(`${testSwitchRefusalMessage(switches)}\n`);
      process.exit(1);
    }
  }

  const { assertStaticFlagsLoadable } =
    await import('@/lib/feature-flags/overrides');
  try {
    assertStaticFlagsLoadable();
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(1);
  }

  const { prewarmLaunchDarklyServerClient } =
    await import('@/lib/feature-flags/server');
  prewarmLaunchDarklyServerClient();
}
