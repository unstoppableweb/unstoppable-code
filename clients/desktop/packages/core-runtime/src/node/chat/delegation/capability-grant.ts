import { createHash } from 'node:crypto';
import {
  DELEGATION_CAPABILITY_ID_PATTERN,
  DELEGATION_CAPABILITY_LIMITS,
  type DelegationCapabilityKind,
  type DelegationCapabilitySkipReason,
  type DelegationCapabilitySource,
  type DelegationCapabilitySummary,
} from '@canopy/protocol/delegation';
import type {
  ResolvedAgentRouteSnapshot,
  ResolvedCapabilityOverlaySnapshot,
} from './types';

export interface DelegationCapabilityGrant {
  readonly inherit: boolean;
  readonly explicit: readonly string[];
  readonly discovery: boolean;
  readonly loaded: readonly string[];
  readonly skipped: readonly {
    readonly id: string;
    readonly reason: DelegationCapabilitySkipReason;
  }[];
  readonly overlayHash: string;
  readonly summary: DelegationCapabilitySummary;
}

export const DELEGATION_CAPABILITY_GRANT_LIMITS = Object.freeze({
  explicit: DELEGATION_CAPABILITY_LIMITS.explicit,
  loaded: 256,
  skipped: 256,
});

export const MAX_CAPABILITY_EXTENSIONS_PER_RUN = 3;

export const EMPTY_CAPABILITY_OVERLAY_HASH = createHash('sha256')
  .update('canopy-delegation-empty-capability-overlay-v3')
  .digest('hex');

export function isDelegationCapabilityId(value: unknown): value is string {
  return (
    typeof value === 'string' && DELEGATION_CAPABILITY_ID_PATTERN.test(value)
  );
}

export function delegationCapabilityDisplayName(value: string): string {
  const cleaned = value.replace(/[\0\r\n]+/g, ' ').trim() || 'Unnamed';
  const limit = DELEGATION_CAPABILITY_LIMITS.nameCharacters;
  return cleaned.length <= limit ? cleaned : `${cleaned.slice(0, limit - 1)}…`;
}

export interface DelegationCapabilitySummaryInput {
  readonly inherit: boolean;
  readonly discovery: boolean;
  readonly items: readonly {
    readonly kind: DelegationCapabilityKind;
    readonly name: string;
    readonly source: DelegationCapabilitySource;
  }[];
  readonly skipped: readonly {
    readonly kind: DelegationCapabilityKind;
    readonly name: string;
    readonly reason: DelegationCapabilitySkipReason;
  }[];
}

export function summarizeDelegationCapabilities(
  input: DelegationCapabilitySummaryInput,
): DelegationCapabilitySummary {
  const itemLimit = DELEGATION_CAPABILITY_LIMITS.summaryItems;
  const skippedLimit = DELEGATION_CAPABILITY_LIMITS.summarySkipped;
  const items = input.items.slice(0, itemLimit).map((item) =>
    Object.freeze({
      kind: item.kind,
      name: delegationCapabilityDisplayName(item.name),
      source: item.source,
    }),
  );
  const skipped = input.skipped.slice(0, skippedLimit).map((item) =>
    Object.freeze({
      kind: item.kind,
      name: delegationCapabilityDisplayName(item.name),
      reason: item.reason,
    }),
  );
  const omittedItems = input.items.length - items.length;
  const omittedSkipped = input.skipped.length - skipped.length;
  return Object.freeze({
    inherit: input.inherit,
    discovery: input.discovery,
    items: Object.freeze(items),
    skipped: Object.freeze(skipped),
    ...(omittedItems > 0 ? { omittedItems } : {}),
    ...(omittedSkipped > 0 ? { omittedSkipped } : {}),
  });
}

export function resolveDelegationCapabilityDiscovery(input: {
  readonly callerDepth: number;
  readonly rootDeferredToolsAllowed: boolean | undefined;
  readonly parentGrant:
    | Pick<DelegationCapabilityGrant, 'discovery'>
    | undefined;
  readonly requested: boolean | undefined;
}): boolean {
  if (input.callerDepth === 0)
    return input.rootDeferredToolsAllowed === true && (input.requested ?? true);
  const ceiling = input.parentGrant?.discovery === true;
  return ceiling && (input.requested ?? ceiling);
}

export interface DelegationCapabilityExtensionRequest {
  readonly delegationId: string;
  readonly runGeneration: number;
  readonly loaded: readonly string[];
  readonly capabilityOverlay: ResolvedCapabilityOverlaySnapshot | undefined;
  readonly overlayHash: string;
  readonly summary: DelegationCapabilitySummary;
}

export type DelegationCapabilityExtensionRefusal =
  | 'unknown_delegation'
  | 'no_grant'
  | 'not_running'
  | 'generation_mismatch'
  | 'reload_limit'
  | 'invalid_request'
  | 'write_failed';

export type DelegationCapabilityExtensionResult =
  | {
      readonly ok: true;
      readonly grant: DelegationCapabilityGrant;
      readonly route: ResolvedAgentRouteSnapshot;
      readonly extensions: number;
    }
  | {
      readonly ok: false;
      readonly reason: DelegationCapabilityExtensionRefusal;
    };

export interface DelegationCapabilityContext {
  readonly delegationId: string;
  readonly runGeneration: number;
  readonly grant?: DelegationCapabilityGrant;
  readonly route?: ResolvedAgentRouteSnapshot;
}
