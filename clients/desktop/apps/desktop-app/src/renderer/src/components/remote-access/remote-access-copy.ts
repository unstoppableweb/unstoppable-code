export const THIS_COMPUTER_LABEL = 'This computer';
export const ALLOW_INCOMING_LABEL =
  'Allow your other devices to control this computer';

export function describeError(cause: unknown, fallback: string): string {
  if (cause instanceof Error && cause.message.trim().length > 0) {
    return cause.message;
  }
  return fallback;
}
