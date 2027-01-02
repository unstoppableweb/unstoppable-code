export function hasNativeErrorBrand(value: unknown): value is Error {
  try {
    const isError: unknown = Reflect.get(Error, 'isError');
    return (
      typeof isError === 'function' &&
      Reflect.apply(isError, Error, [value]) === true
    );
  } catch {
    return false;
  }
}

const nativeFrames = new WeakMap<object, readonly string[]>();
const STACK_FORMATTER = 'prepareStackTrace';

function ownStackGetter(error: Error): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(error, 'stack');
  return descriptor && Reflect.get(descriptor, 'get');
}

const readV8Stack = ownStackGetter(new Error());

export function rememberAppErrorNativeFrames(error: unknown): void {
  try {
    if (!hasNativeErrorBrand(error) || nativeFrames.has(error)) return;
    nativeFrames.set(error, []);
    if (
      typeof readV8Stack !== 'function' ||
      typeof ownStackGetter(error) !== 'function'
    )
      return;
    const previous = Object.getOwnPropertyDescriptor(Error, STACK_FORMATTER);
    if (previous && !('value' in previous)) return;
    const format: unknown = Reflect.get(Error, STACK_FORMATTER);
    const capture = (
      target: Error,
      sites: readonly { toString(): string }[],
    ): unknown => {
      const lines = sites.map((site) => `    at ${site.toString()}`);
      if (target === error) {
        nativeFrames.set(
          error,
          lines.filter((line) => !/[\r\n]/.test(line)),
        );
      }
      return typeof format === 'function'
        ? Reflect.apply(format, Error, [target, sites])
        : [Error.prototype.toString.call(target), ...lines].join('\n');
    };
    if (
      !Reflect.defineProperty(Error, STACK_FORMATTER, {
        ...previous,
        value: capture,
        configurable: true,
      })
    )
      return;
    try {
      Reflect.apply(readV8Stack, error, []);
    } finally {
      if (previous) Object.defineProperty(Error, STACK_FORMATTER, previous);
      else Reflect.deleteProperty(Error, STACK_FORMATTER);
    }
  } catch {}
}

export function appErrorNativeFrames(error: unknown): readonly string[] {
  rememberAppErrorNativeFrames(error);
  return typeof error === 'object' && error !== null
    ? (nativeFrames.get(error) ?? [])
    : [];
}

export function rememberedAppErrorNativeFrames(
  error: object,
): readonly string[] | undefined {
  return nativeFrames.get(error);
}
