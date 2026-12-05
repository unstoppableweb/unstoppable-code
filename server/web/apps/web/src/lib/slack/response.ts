// ---------------------------------------------------------------------------
// Reading fields from Slack Web API responses, which arrive as `unknown` JSON.
// ---------------------------------------------------------------------------

/** `value[field]` when `value` is an object, else `undefined` (`null` included). */
export function readField(value: unknown, field: string): unknown {
  return value !== null && typeof value === 'object'
    ? Reflect.get(value, field)
    : undefined;
}

/**
 * An error's name and string `code`, for a log line. The channel core owns
 * it now (CAN-9039), so every channel logs the same fields.
 */
export { errorLogFields } from '@/lib/messaging-channels/core/log-fields';
