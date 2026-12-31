import { performance } from 'node:perf_hooks';

/** An opt-in clock for journeys measured from launch rather than setup. */
export function createLaunchWallClock(now = () => performance.now()) {
  let launchStartedAt;
  let fixturePrepareMs;
  return {
    async prepare(prepareFixture) {
      const startedAt = now();
      const fixture = await prepareFixture();
      fixturePrepareMs = now() - startedAt;
      return fixture;
    },
    start(launchedAt) {
      launchStartedAt = launchedAt;
    },
    finish() {
      return { durationMs: now() - launchStartedAt, fixturePrepareMs };
    },
  };
}
