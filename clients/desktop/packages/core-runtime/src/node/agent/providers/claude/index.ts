/*
 * Claude runtime port slots (CAN-9909, Lane 3 PR 4a).
 *
 * Two ports meet here:
 * - `ClaudeRuntimeHostPort`: what the Claude runtime in
 *   `@canopy/desktop-shared/node/agent/providers/claude/*` and the shared Claude
 *   launch helpers in `@canopy/desktop-shared/node/claude/*` ask of the process
 *   that hosts them (Electron main, or later the core daemon's agent host).
 * - `ClaudeRuntimePort`: what the host process asks of the Claude runtime
 *   without importing its implementation.
 *
 * Their shapes name Claude SDK, execution-engine and desktop-shared types,
 * which core-runtime may not import, so they are declared type-only in
 * `@canopy/desktop-shared/node/agent/providers/claude/ports` and bound to these
 * slots through `ClaudeRuntimePortRegistry`, as
 * `AgentSessionHostExtensionRegistry` binds the session host's types. This
 * module holds only the slots: configure, read, and the test seams.
 */

/**
 * Bound by `@canopy/desktop-shared/node/agent/providers/claude/ports` with
 * `host: ClaudeRuntimeHostPort` and `runtime: ClaudeRuntimePort`.
 */
export interface ClaudeRuntimePortRegistry {
  readonly __claudeRuntimePortBrand?: never;
}

type Bound<K extends string> = K extends keyof ClaudeRuntimePortRegistry
  ? NonNullable<ClaudeRuntimePortRegistry[K]>
  : never;

export type BoundClaudeRuntimeHostPort = Bound<'host'>;
export type BoundClaudeRuntimePort = Bound<'runtime'>;

export class ClaudeRuntimePortNotConfiguredError extends Error {
  constructor(port: string) {
    super(`No host has configured its ${port}.`);
    this.name = 'ClaudeRuntimePortNotConfiguredError';
  }
}

export class ClaudeRuntimePortAlreadyConfiguredError extends Error {
  constructor(port: string) {
    super(`Another host already configured its ${port}.`);
    this.name = 'ClaudeRuntimePortAlreadyConfiguredError';
  }
}

interface Slot<T> {
  configure(value: T): void;
  has(): boolean;
  get(): T;
  setTestResolver(resolver: (() => T) | undefined): void;
  resetForTests(): void;
}

declare global {
  var __canopyClaudeRuntimeHostPortTestResolver:
    | (() => BoundClaudeRuntimeHostPort)
    | undefined;
  var __canopyClaudeRuntimeTestResolver:
    | (() => BoundClaudeRuntimePort)
    | undefined;
}

/** Where a slot keeps its test resolver across `jest.resetModules()`. */
interface TestResolverGlobal<T> {
  read(): (() => T) | undefined;
  write(resolver: (() => T) | undefined): void;
}

/*
 * One slot per port. Configuring the same value again is a no-op; a second
 * host's value throws, so one process never answers from two hosts. A test
 * resolver answers only while nothing is configured. It is also kept on
 * `globalThis`, as the session ports keep theirs, so it survives
 * `jest.resetModules()`; `resetForTests` turns it off until the next
 * `setTestResolver`.
 */
function createSlot<T>(
  name: string,
  resolverGlobal: TestResolverGlobal<T>,
): Slot<T> {
  let configured: T | undefined;
  let byTestResolver = false;
  let testResolver: (() => T) | undefined;
  let testResolverDisabled = false;
  const activeTestResolver = (): (() => T) | undefined => {
    if (testResolverDisabled) return undefined;
    return testResolver ?? resolverGlobal.read();
  };
  return {
    configure(value: T): void {
      if (configured !== undefined && configured !== value && !byTestResolver)
        throw new ClaudeRuntimePortAlreadyConfiguredError(name);
      configured = value;
      byTestResolver = false;
    },
    has(): boolean {
      return configured !== undefined;
    },
    get(): T {
      if (configured !== undefined) return configured;
      const resolver = activeTestResolver();
      if (resolver) {
        configured = resolver();
        byTestResolver = true;
        return configured;
      }
      throw new ClaudeRuntimePortNotConfiguredError(name);
    },
    setTestResolver(resolver: (() => T) | undefined): void {
      testResolver = resolver;
      testResolverDisabled = false;
      resolverGlobal.write(resolver);
    },
    resetForTests(): void {
      configured = undefined;
      byTestResolver = false;
      testResolver = undefined;
      testResolverDisabled = true;
    },
  };
}

const hostSlot = createSlot<BoundClaudeRuntimeHostPort>(
  'ClaudeRuntimeHostPort',
  {
    read: () => globalThis.__canopyClaudeRuntimeHostPortTestResolver,
    write: (resolver) => {
      globalThis.__canopyClaudeRuntimeHostPortTestResolver = resolver;
    },
  },
);
const runtimeSlot = createSlot<BoundClaudeRuntimePort>('ClaudeRuntimePort', {
  read: () => globalThis.__canopyClaudeRuntimeTestResolver,
  write: (resolver) => {
    globalThis.__canopyClaudeRuntimeTestResolver = resolver;
  },
});

/** Called by the composing host before any Claude runtime code runs. */
export function configureClaudeRuntimeHostPort(
  port: BoundClaudeRuntimeHostPort,
): void {
  hostSlot.configure(port);
}

/** Whether a host port has been configured or resolved for this process. */
export function hasClaudeRuntimeHostPort(): boolean {
  return hostSlot.has();
}

/** The composing host's port; throws when no host configured one. */
export function claudeRuntimeHostPort(): BoundClaudeRuntimeHostPort {
  return hostSlot.get();
}

export function setClaudeRuntimeHostPortTestResolver(
  resolver: (() => BoundClaudeRuntimeHostPort) | undefined,
): void {
  hostSlot.setTestResolver(resolver);
}

export function resetClaudeRuntimeHostPortForTests(): void {
  hostSlot.resetForTests();
}

/** Called by the composing host with the Claude runtime it loaded. */
export function configureClaudeRuntime(runtime: BoundClaudeRuntimePort): void {
  runtimeSlot.configure(runtime);
}

/** Whether a Claude runtime has been configured or resolved for this process. */
export function hasClaudeRuntime(): boolean {
  return runtimeSlot.has();
}

/** The Claude runtime the host composed; throws when none was. */
export function claudeRuntime(): BoundClaudeRuntimePort {
  return runtimeSlot.get();
}

export function setClaudeRuntimeTestResolver(
  resolver: (() => BoundClaudeRuntimePort) | undefined,
): void {
  runtimeSlot.setTestResolver(resolver);
}

export function resetClaudeRuntimeForTests(): void {
  runtimeSlot.resetForTests();
}
