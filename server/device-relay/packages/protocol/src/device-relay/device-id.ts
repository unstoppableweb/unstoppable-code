export const DEVICE_ID_PATTERN = /^[A-Za-z0-9_-]{22}$/;

export function isDeviceId(value: unknown): value is string {
  return typeof value === 'string' && DEVICE_ID_PATTERN.test(value);
}
