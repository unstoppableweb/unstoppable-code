import type { MarketplaceShareLinkKind } from '@canopy/protocol/marketplace';
import { MODEL_PRESET_LABEL } from './model-preset-labels';

export type MarketplaceUnshareKind =
  | 'skill'
  | 'collection'
  | 'plugin'
  | 'agent';

export const MARKETPLACE_UNSHARE_KIND_LABELS: Readonly<
  Record<MarketplaceUnshareKind, string>
> = {
  skill: 'skill',
  collection: 'collection',
  plugin: 'plugin',
  agent: MODEL_PRESET_LABEL.toLowerCase(),
};

export function isMarketplaceUnshareKind(
  kind: string,
): kind is MarketplaceUnshareKind {
  return Object.hasOwn(MARKETPLACE_UNSHARE_KIND_LABELS, kind);
}

export const MARKETPLACE_UNSHARE_LABEL = 'Unshare';
export const MARKETPLACE_UNSHARE_BUSY_LABEL = 'Unsharing…';

export function marketplaceUnshareMenuLabel(audienceCount: number): string {
  void audienceCount;
  return MARKETPLACE_UNSHARE_LABEL;
}

export type MarketplaceUnshareFailureReason =
  | 'forbidden'
  | 'not-found'
  | 'in-use'
  | 'unknown';

export class MarketplaceUnshareError extends Error {
  readonly reason: MarketplaceUnshareFailureReason;
  readonly alreadyReported: boolean;

  constructor(
    reason: MarketplaceUnshareFailureReason,
    message?: string,
    options?: { readonly alreadyReported?: boolean },
  ) {
    super(message ?? `Unshare failed: ${reason}`);
    this.name = 'MarketplaceUnshareError';
    this.reason = reason;
    this.alreadyReported = options?.alreadyReported ?? false;
  }
}

export function marketplaceUnshareReasonForStatus(
  status: number | undefined,
): MarketplaceUnshareFailureReason {
  if (status === 401 || status === 403) return 'forbidden';
  if (status === 404) return 'not-found';
  if (status === 409) return 'in-use';
  return 'unknown';
}

export function marketplaceUnshareMessage(
  kind: MarketplaceShareLinkKind,
  ownerName?: string | null,
): string {
  const label =
    kind === 'pipeline'
      ? 'workflow'
      : kind === 'automation'
        ? 'automation'
        : MARKETPLACE_UNSHARE_KIND_LABELS[kind];
  const audience = ownerName?.trim()
    ? `People in ${ownerName.trim()}`
    : 'People it was shared with';
  const sentences = [
    `${audience} will no longer find this ${label} in Marketplace.`,
    'If it has a public link, that link stops working too.',
  ];
  if (kind === 'collection') {
    sentences.push('The skills in it are not unshared.');
  }
  return sentences.join(' ');
}

export function marketplaceUnshareErrorMessage(
  kind: MarketplaceShareLinkKind,
  reason: MarketplaceUnshareFailureReason,
): string {
  const label =
    kind === 'pipeline'
      ? 'workflow'
      : kind === 'automation'
        ? 'automation'
        : MARKETPLACE_UNSHARE_KIND_LABELS[kind];
  switch (reason) {
    case 'forbidden':
      return `You no longer have permission to unshare this ${label}. Refresh the page to see its current status.`;
    case 'not-found':
      return `This ${label} is no longer shared, or was already unshared. Refresh the page to see the current list.`;
    case 'in-use':
      return 'Couldn’t unshare this skill because shared collections include it. Remove it from those collections, then try again.';
    case 'unknown':
      return `Couldn’t unshare this ${label}. Try again.`;
  }
}

export function marketplaceUnsharedNotice(name: string): string {
  return `Unshared “${name}”`;
}
