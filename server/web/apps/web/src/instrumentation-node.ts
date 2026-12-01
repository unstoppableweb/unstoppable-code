// ---------------------------------------------------------------------------
// Node-only half of the server-start hook in `instrumentation.ts`.
//
// Next compiles `instrumentation.ts` for both the Node and the edge runtime
// and flags every Node API it finds there, even behind a runtime check. This
// module is imported only from the `NEXT_RUNTIME === 'nodejs'` branch of
// `register()`, so the edge build never sees `process.on`, `process.stderr` or
// `process.exit` (https://nextjs.org/docs/app/guides/instrumentation#importing-runtime-specific-code).
// ---------------------------------------------------------------------------

import { safeErrorMeta } from '@canopy/backend-logging';

/** Marks this process once its error listeners are installed (survives HMR). */
const PROCESS_HANDLERS_INSTALLED = Symbol.for(
  'canopy.web.process-error-handlers',
);

/**
 * Log process-level failures through the shared logger.
 *
 * Both listeners only observe. Next's own server already registers log-only
 * `uncaughtException` and `unhandledRejection` listeners, so neither event
 * takes the process down today; ours adds the structured line without changing
 * that. `uncaughtExceptionMonitor` (rather than an `uncaughtException`
 * listener) is deliberate: it fires for the same events but never counts as
 * handling one, so it cannot suppress Node's crash behavior should Next ever
 * stop registering its own listener.
 */
async function installProcessErrorHandlers(): Promise<void> {
  if (Reflect.get(globalThis, PROCESS_HANDLERS_INSTALLED) === true) return;

  const { loggerFor } = await import('@/lib/logger');
  const log = loggerFor('next');
  // A throw inside either listener would itself be fatal (or a fresh uncaught
  // exception), so a failure is dropped rather than surfaced. Building the
  // metadata is inside the guard too: it reads properties of an arbitrary value.
  const logSafely = (
    event: string,
    meta: () => Record<string, unknown>,
  ): void => {
    try {
      log.error(event, meta());
    } catch {
      // Nothing safe left to report to.
    }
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

/** The Node server's one-time startup work, called from `register()`. */
export async function registerNodeServer(): Promise<void> {
  // First, and never allowed to fail startup: a logger problem must not stop
  // the prewarm below or the server.
  await installProcessErrorHandlers().catch(() => undefined);

  // A production build strips every test-only switch, so one that is set is a
  // misconfiguration: refuse to start (CAN-8179). The `NODE_ENV` test is a
  // build constant, so `next dev` drops this check and `next start` always
  // runs it. The Docker boot check refuses first; this covers `next start`
  // and a direct `node server.js`. Next never calls `register()` during
  // `next build`, so a build with a switch in its environment is unaffected.
  if (process.env.NODE_ENV === 'production') {
    const { findTestSwitches, testSwitchRefusalMessage } =
      await import('@/lib/config/test-switches');
    const switches = findTestSwitches(process.env);
    if (switches.length > 0) {
      process.stderr.write(`${testSwitchRefusalMessage(switches)}\n`);
      process.exit(1);
    }
  }

  // The one deliberate exception to "never block startup" (CAN-7958): an
  // unusable `CANOPY_FLAGS_FILE` stops the process, so a typo cannot leave a
  // flag at its default. The Docker boot check catches it first; this covers
  // `next start` and any entrypoint that skips that check. Exits explicitly
  // rather than relying on Next to treat a throwing `register()` as fatal.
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

  // Imported dynamically, mirroring the lazy-import pattern the route wrappers
  // use for their heavy deps: the LaunchDarkly server SDK is Node-native.
  const { prewarmLaunchDarklyServerClient } =
    await import('@/lib/feature-flags/server');
  // Fire-and-forget: a no-op without an SDK key, and initialization failures
  // resolve internally to the same fallback path requests already take.
  prewarmLaunchDarklyServerClient();
}
