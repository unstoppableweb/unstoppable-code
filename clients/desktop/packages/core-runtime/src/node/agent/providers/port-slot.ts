/*
 * Reusable host/runtime port slot for provider boundaries (CAN-9909, Lane 3 PR 6).
 *
 * Matches the single-host configuration and Jest lazy-resolver semantics of
 * `AgentSessionHostPort` / `AgentSessionRuntimePort`.
 */

export interface PortSlot<T> {
  configure(value: T): void;
  has(): boolean;
  get(): T;
  setTestResolver(resolver: (() => T) | undefined): void;
  resetForTests(): void;
}

export function createPortSlot<T>(options: {
  readonly readGlobalTestResolver: () => (() => T) | undefined;
  readonly writeGlobalTestResolver: (resolver: (() => T) | undefined) => void;
  readonly createNotConfiguredError: () => Error;
  readonly createAlreadyConfiguredError: () => Error;
}): PortSlot<T> {
  let configured: T | undefined;
  let configuredByTestResolver = false;
  let testResolver: (() => T) | undefined;
  let testResolverDisabled = false;

  const activeTestResolver = (): (() => T) | undefined => {
    if (testResolverDisabled) return undefined;
    return testResolver ?? options.readGlobalTestResolver();
  };

  return {
    configure(value: T): void {
      if (
        configured !== undefined &&
        configured !== value &&
        !configuredByTestResolver
      ) {
        throw options.createAlreadyConfiguredError();
      }
      configured = value;
      configuredByTestResolver = false;
    },
    has(): boolean {
      return configured !== undefined;
    },
    get(): T {
      if (configured !== undefined) return configured;
      const resolver = activeTestResolver();
      if (resolver) {
        const resolved = resolver();
        configured = resolved;
        configuredByTestResolver = true;
        return resolved;
      }
      throw options.createNotConfiguredError();
    },
    setTestResolver(resolver: (() => T) | undefined): void {
      testResolver = resolver;
      testResolverDisabled = false;
      options.writeGlobalTestResolver(resolver);
    },
    resetForTests(): void {
      configured = undefined;
      configuredByTestResolver = false;
      testResolver = undefined;
      testResolverDisabled = true;
    },
  };
}
