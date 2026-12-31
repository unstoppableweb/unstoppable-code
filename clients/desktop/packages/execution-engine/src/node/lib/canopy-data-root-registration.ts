let registered: (() => string) | undefined;

export function registerCanopyDataRootResolver(
  resolver: (() => string) | undefined,
): void {
  registered = resolver;
}

export function clearCanopyDataRootResolver(): void {
  registered = undefined;
}

export function registeredCanopyDataRootResolver(): (() => string) | undefined {
  return registered;
}

let secure: (() => string) | undefined;

export function registerCanopySecureRootResolver(resolver: () => string): void {
  secure = resolver;
}

export function registeredCanopySecureRootResolver():
  | (() => string)
  | undefined {
  return secure;
}
