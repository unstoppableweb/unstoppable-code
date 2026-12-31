export function readField(value: unknown, field: string): unknown {
  return value !== null && typeof value === 'object'
    ? Reflect.get(value, field)
    : undefined;
}

export { errorLogFields } from '@/lib/messaging-channels/core/log-fields';
