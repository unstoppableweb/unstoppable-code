import type { W5WireCall } from './w5-boundary-operation';

export type { W5WireCall } from './w5-boundary-operation';

export function w5LifecycleReceiptCaller(
  source: string,
  wireCall: W5WireCall | undefined,
): string {
  return wireCall?.caller ?? `desktop-host:${source}`;
}
