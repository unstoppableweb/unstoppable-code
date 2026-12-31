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

interface TestResolverGlobal<T> {
  read(): (() => T) | undefined;
  write(resolver: (() => T) | undefined): void;
}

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

export function configureClaudeRuntimeHostPort(
  port: BoundClaudeRuntimeHostPort,
): void {
  hostSlot.configure(port);
}

export function hasClaudeRuntimeHostPort(): boolean {
  return hostSlot.has();
}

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

export function configureClaudeRuntime(runtime: BoundClaudeRuntimePort): void {
  runtimeSlot.configure(runtime);
}

export function hasClaudeRuntime(): boolean {
  return runtimeSlot.has();
}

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
