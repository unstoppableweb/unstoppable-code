import { createHash } from 'node:crypto';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import type { CanopyHandlerContext } from '../runtime/types';

type ForwardedInstruction = (
  params: unknown,
  context: CanopyHandlerContext,
) => unknown;

export function peerScopedIdempotencyKey(
  caller: Pick<CanopyCallerDescriptor, 'principalId' | 'clientInstanceId'>,
  idempotencyKey: string,
): string {
  return `peer:${createHash('sha256')
    .update(
      JSON.stringify([
        caller.principalId,
        caller.clientInstanceId,
        idempotencyKey,
      ]),
    )
    .digest('base64url')}`;
}

export function scopeForwardedIdempotency(
  instructions: Readonly<Record<string, ForwardedInstruction>>,
  names: ReadonlySet<string>,
): Readonly<Record<string, ForwardedInstruction>> {
  return Object.fromEntries(
    Object.entries(instructions).map(([name, forward]) => [
      name,
      names.has(name)
        ? (params: unknown, context: CanopyHandlerContext): unknown => {
            const key = context.metadata.idempotencyKey;
            return forward(
              params,
              key === undefined
                ? context
                : {
                    ...context,
                    metadata: {
                      ...context.metadata,
                      idempotencyKey: peerScopedIdempotencyKey(
                        context.caller,
                        key,
                      ),
                    },
                  },
            );
          }
        : forward,
    ]),
  );
}
