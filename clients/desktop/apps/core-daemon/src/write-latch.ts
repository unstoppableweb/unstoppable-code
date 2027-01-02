import { CanopyOperationError } from '@canopy/core-runtime';

export type WriteLatchWriter = 'host' | 'client';

export type WriteLatchState = 'closed' | 'host' | 'open';

export interface WriteLatch {
  admit(writer: WriteLatchWriter): void;
  admitHost(): void;
  open(): void;
  state(): WriteLatchState;
}

export interface WriteLatchOptions {
  readonly message: string;
  readonly reason: string;
  readonly onRefused?: () => void;
}

export function createWriteLatch(options: WriteLatchOptions): WriteLatch {
  let state: WriteLatchState = 'closed';
  return {
    admit(writer): void {
      if (state === 'open' || (writer === 'host' && state === 'host')) return;
      if (writer === 'client') options.onRefused?.();
      throw new CanopyOperationError({
        kind: 'unavailable',
        message: options.message,
        details: { reason: options.reason },
        retry: { kind: 'same_request' },
      });
    },
    admitHost(): void {
      if (state === 'closed') state = 'host';
    },
    open(): void {
      state = 'open';
    },
    state: () => state,
  };
}
