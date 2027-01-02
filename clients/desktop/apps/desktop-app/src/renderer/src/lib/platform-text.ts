type Platform = NodeJS.Platform;

export type PlatformText<T = string> =
  | T
  | ({ default: T } & Partial<Record<'darwin' | 'win32' | 'linux', T>>);

function isPlatformTextObject<T>(
  value: PlatformText<T>,
): value is { default: T } & Partial<Record<'darwin' | 'win32' | 'linux', T>> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    'default' in (value as Record<string, unknown>)
  );
}

export function resolvePlatformText<T>(
  value: PlatformText<T>,
  platform: Platform | undefined = typeof window !== 'undefined'
    ? window.platform
    : undefined,
): T {
  if (!isPlatformTextObject(value)) {
    return value;
  }

  if (platform === 'darwin' && value.darwin !== undefined) {
    return value.darwin;
  }
  if (platform === 'win32' && value.win32 !== undefined) {
    return value.win32;
  }
  if (platform === 'linux' && value.linux !== undefined) {
    return value.linux;
  }

  return value.default;
}

export function pt<T>(value: PlatformText<T>): T {
  return resolvePlatformText(value);
}
