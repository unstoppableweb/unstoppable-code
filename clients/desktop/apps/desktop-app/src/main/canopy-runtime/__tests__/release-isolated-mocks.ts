/**
 * Releases what a `jest.isolateModules(Async)` block registered so the
 * isolated module graph it loaded (about 400 MB for the daemon runtime client
 * suites) can be collected before the test file ends (CAN-9907).
 *
 * Jest keeps three things after the isolated registry is dropped:
 * - `jest.doMock` factories. `jest.dontMock` only flips the path back to the
 *   real module and keeps the factory. A factory made inside the isolate
 *   callback shares that callback's scope and, through it, whatever the
 *   enclosing function holds (a `loaded` module, a host, a dispose function).
 * - Mocks that a factory produced after the block returned. Code from the
 *   isolated graph that runs later (an `await import(...)`, a lazy require)
 *   resolves against the file's own registry, so the factory result is cached
 *   there until the file ends. No Jest API evicts one entry, so use and
 *   dispose the graph inside the block, or make sure the factory's scope no
 *   longer reaches it.
 * - Every test and hook closure, until the file ends. A describe-scope `let`
 *   that holds an isolated module keeps its graph alive for the rest of the
 *   file unless an afterAll (or afterEach) clears it.
 */
const releasedFactory = (): object => ({});

/**
 * Unmocks each path and drops the factory registered for it. Jest resolves a
 * relative path against this file, so callers must live in this directory.
 */
export function releaseMocks(paths: readonly string[]): void {
  for (const path of paths) {
    jest.doMock(path, releasedFactory);
    jest.dontMock(path);
  }
}
