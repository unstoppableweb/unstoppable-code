import { createHash } from 'node:crypto';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import type { CanopyHandlerContext } from './types';

const digest = (value: unknown): string =>
  createHash('sha256').update(JSON.stringify(value)).digest('base64url');

const DIGEST = /^[A-Za-z0-9_-]{43}$/;

export function dispatchTagPrincipal(principalId: string): string {
  return digest(principalId);
}

export const DESKTOP_DISPATCH_TAG_PRINCIPAL = 'local-desktop';

export function isDesktopPeerCaller(
  caller: Pick<CanopyCallerDescriptor, 'dispatchTagPrincipal'>,
): boolean {
  return caller.dispatchTagPrincipal === DESKTOP_DISPATCH_TAG_PRINCIPAL;
}

export const DAEMON_DISPATCH_TAGS_PER_PRINCIPAL_MAX = 524_288;

const DESKTOP_TAG_PRINCIPAL = dispatchTagPrincipal(
  DESKTOP_DISPATCH_TAG_PRINCIPAL,
);

export function daemonDispatchTagsForPrincipal(
  principal: string,
): number | undefined {
  return principal === DESKTOP_TAG_PRINCIPAL
    ? undefined
    : DAEMON_DISPATCH_TAGS_PER_PRINCIPAL_MAX;
}

export function dispatchTagPoolExcept(
  reservedPrincipalIds: readonly string[],
): (principal: string) => boolean {
  const reserved = new Set(reservedPrincipalIds.map(dispatchTagPrincipal));
  return (principal: string): boolean => !reserved.has(principal);
}

export function peerScopedDispatchTag(
  caller: Pick<
    CanopyCallerDescriptor,
    'principalId' | 'clientInstanceId' | 'dispatchTagPrincipal'
  >,
  tag: string,
): string {
  const principal = caller.dispatchTagPrincipal ?? caller.principalId;
  return `peer:${dispatchTagPrincipal(principal)}:${digest([principal, caller.clientInstanceId])}:${digest(tag)}`;
}

export interface DispatchTagScope {
  readonly principal: string;
  readonly peer: string;
}

export function dispatchTagScope(tag: string): DispatchTagScope | undefined {
  const [scheme, principal, peer, rest, ...extra] = tag.split(':');
  return scheme === 'peer' &&
    extra.length === 0 &&
    principal !== undefined &&
    peer !== undefined &&
    rest !== undefined &&
    DIGEST.test(principal) &&
    DIGEST.test(peer) &&
    DIGEST.test(rest)
    ? { principal, peer }
    : undefined;
}

type Handler = (params: unknown, context: CanopyHandlerContext) => unknown;

export function scopeForwardedDispatchTags(
  instructions: Readonly<Record<string, Handler>>,
): Readonly<Record<string, Handler>> {
  return Object.fromEntries(
    Object.entries(instructions).map(([name, forward]) => [
      name,
      (params: unknown, context: CanopyHandlerContext): unknown => {
        const tag = context.metadata.dispatchId;
        return forward(
          params,
          tag === undefined
            ? context
            : {
                ...context,
                metadata: {
                  ...context.metadata,
                  dispatchId: peerScopedDispatchTag(context.caller, tag),
                },
              },
        );
      },
    ]),
  );
}
