import {
  marketplaceShareLink,
  type SharedLinkKind,
} from '@canopy/ui-app/sharing';
import { marketplaceShareLinkPath } from '@canopy/protocol/marketplace';
import { isUuid } from '@canopy/protocol/uuid';
import { resolveCloudOrigin } from './cloud-origin';

import type { ShareDialogLink } from '@canopy/ui-app/sharing';

export const AGENT_PUBLIC_SHARE_CHANGED_EVENT =
  'canopy:agent-public-share-changed';

async function resolveCloudBaseUrl(): Promise<string | null> {
  if (typeof window.api?.getCanopyCloudBaseUrl !== 'function') {
    return null;
  }
  try {
    const base = await window.api.getCanopyCloudBaseUrl();
    if (!base) {
      return null;
    }
    const trimmed = base.replace(/\/+$/, '');
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

export async function resolveSharedRunUrl(
  externalId: string,
): Promise<string | null> {
  const base = await resolveCloudBaseUrl();
  return base ? `${base}/runs/${encodeURIComponent(externalId)}` : null;
}

export async function resolveSharedPlanUrl(
  remoteId: string,
): Promise<string | null> {
  const base = await resolveCloudBaseUrl();
  return base ? `${base}/plans/${encodeURIComponent(remoteId)}` : null;
}

export async function resolveSharedSkillUrl(
  sharePath: string,
): Promise<string | null> {
  const base = await resolveCloudBaseUrl();
  if (!base) return null;
  const normalizedPath = sharePath.startsWith('/')
    ? sharePath
    : `/${sharePath}`;
  return `${base}${normalizedPath}`;
}

export async function resolveSharedPipelineUrl(
  sharePath: string,
): Promise<string | null> {
  return resolveSharedSkillUrl(sharePath);
}

export async function resolveSharedPluginUrl(
  sharePath: string,
): Promise<string | null> {
  return resolveSharedSkillUrl(sharePath);
}

export async function resolveSharedAgentUrl(
  sharePath: string,
): Promise<string | null> {
  return resolveSharedSkillUrl(sharePath);
}

export const AUTOMATION_PUBLIC_SHARE_CHANGED_EVENT =
  'canopy:automation-public-share-changed';

export async function resolveSharedAutomationUrl(
  sharePath: string,
): Promise<string | null> {
  return resolveSharedSkillUrl(sharePath);
}

export type ShareLinkSource =
  | {
      readonly kind: 'public';
      readonly sharePath: string;
      readonly id?: string;
    }
  | { readonly kind: 'scoped'; readonly id: string };

export interface ShareLinkDetail {
  readonly id: string;
  readonly shareScope?: string;
  readonly publicShare?: { readonly sharePath: string } | null;
}

export interface ShareLinkResolver {
  readonly resolveLink: (source: ShareLinkSource) => Promise<ShareDialogLink>;
  readonly linkFromDetail: (
    detail: ShareLinkDetail,
  ) => Promise<ShareDialogLink | null>;
}

export function createShareLinkResolver(
  scopedSharePath: (id: string) => string,
  resolveUrl: (sharePath: string) => Promise<string | null>,
  marketplaceKind?: SharedLinkKind,
): ShareLinkResolver {
  const resolveLink = async (
    source: ShareLinkSource,
  ): Promise<ShareDialogLink> => {
    const path =
      source.kind === 'public' ? source.sharePath : scopedSharePath(source.id);
    if (marketplaceKind) {
      const id = source.id;
      if (!id || !isUuid(id)) return { url: '', kind: 'item' };
      return resolveMarketplaceDialogLink(marketplaceKind, id);
    }
    return { url: (await resolveUrl(path)) ?? path, kind: source.kind };
  };
  const linkFromDetail = async (
    detail: ShareLinkDetail,
  ): Promise<ShareDialogLink | null> => {
    const source: ShareLinkSource | null = detail.publicShare
      ? { kind: 'public', sharePath: detail.publicShare.sharePath }
      : detail.shareScope === 'team' || detail.shareScope === 'organization'
        ? { kind: 'scoped', id: detail.id }
        : null;
    if (source === null) return null;
    if (marketplaceKind) {
      const url = marketplaceShareLink(
        await resolveCloudOrigin(),
        marketplaceKind,
        detail.id,
      );
      return url ? { url, kind: 'item' } : null;
    }
    const path =
      source.kind === 'public' ? source.sharePath : scopedSharePath(source.id);
    const url = await resolveUrl(path);
    return url ? { url, kind: source.kind } : null;
  };
  return { resolveLink, linkFromDetail };
}

export async function resolveMarketplaceDialogLink(
  kind: SharedLinkKind,
  itemId: string,
): Promise<ShareDialogLink> {
  const origin = await resolveCloudOrigin();
  const url = marketplaceShareLink(origin, kind, itemId);
  if (url) return { url, kind: 'item' };
  let configured: string | null | undefined;
  try {
    configured = await window.api?.getCanopyCloudBaseUrl?.();
  } catch {
    return { url: '', kind: 'item' };
  }
  return {
    url:
      !configured && isUuid(itemId)
        ? marketplaceShareLinkPath(kind, itemId)
        : '',
    kind: 'item',
  };
}
