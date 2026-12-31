import { createHash } from 'node:crypto';
import type { Metadata } from 'next';
import type { WebBrandRuntime } from '@canopy/protocol/brand';
import type { AnySharedArtifact } from '@canopy/protocol/canopy-core';
import { sharedArtifactSharePath } from '@canopy/protocol/shared-artifacts';
import { buildBrandMetadata, composeBrandTitle } from '@/lib/metadata';
import { SHARED_ARTIFACT_GENERIC_TITLE } from './link-preview-title';

export const SHARED_ARTIFACT_LINK_PREVIEW_SIZE = {
  width: 1200,
  height: 630,
} as const;

export function isSharedArtifactEffectivelyPublic(
  artifact: AnySharedArtifact,
): boolean {
  return (
    artifact.public.enabled &&
    artifact.publicSharingAllowed &&
    artifact.takedown === null
  );
}

export function sharedArtifactKindPhrase(artifact: AnySharedArtifact): string {
  switch (artifact.kind) {
    case 'live':
      return 'Live app';
    case 'html':
      return 'Web page';
    case 'site': {
      const pages = artifact.latestRevision.pageCount;
      return pages === undefined || pages < 2
        ? 'Website'
        : `${pages}-page website`;
    }
    case 'markdown':
      return 'Document';
    case 'image':
      return 'Image';
    case 'pdf':
      return 'PDF';
  }
}

export function sharedArtifactLinkDescription(
  artifact: AnySharedArtifact,
  brand: WebBrandRuntime,
): string {
  return `${sharedArtifactKindPhrase(artifact)} shared on ${brand.web.title}`;
}

export function sharedArtifactGenericLinkDescription(
  brand: WebBrandRuntime,
): string {
  return `Shared on ${brand.web.title}. Sign in to view it.`;
}

export function sharedArtifactCardVersion(artifact: AnySharedArtifact): string {
  const revision = artifact.kind === 'live' ? null : artifact.latestRevision;
  return createHash('sha256')
    .update(
      JSON.stringify([
        artifact.title,
        artifact.kind,
        revision?.poster?.sha256 ?? null,
        revision?.pageCount ?? null,
      ]),
    )
    .digest('hex')
    .slice(0, 16);
}

export function sharedArtifactCardPath(artifact: AnySharedArtifact): string {
  return `/api/v1/shared-artifacts/${artifact.id}/card?v=${sharedArtifactCardVersion(artifact)}`;
}

export const SHARED_ARTIFACT_GENERIC_CARD_PATH =
  '/api/v1/shared-artifacts/card';

export function buildSharedArtifactPageMetadata({
  brand,
  origin,
  artifact,
}: {
  readonly brand: WebBrandRuntime;
  readonly origin: URL;
  readonly artifact: AnySharedArtifact | null;
}): Metadata {
  const common = { brand, origin, index: false, follow: false } as const;
  if (artifact !== null && isSharedArtifactEffectivelyPublic(artifact)) {
    const metadata = buildBrandMetadata({
      ...common,
      title: artifact.title,
      description: sharedArtifactLinkDescription(artifact, brand),
      url: new URL(sharedArtifactSharePath(artifact.id), origin),
      images: [
        {
          url: sharedArtifactCardPath(artifact),
          ...SHARED_ARTIFACT_LINK_PREVIEW_SIZE,
          type: 'image/png',
          alt: artifact.title,
        },
      ],
    });
    return { ...metadata, title: readerTitle(artifact, brand) };
  }
  const generic = buildBrandMetadata({
    ...common,
    title: SHARED_ARTIFACT_GENERIC_TITLE,
    description: sharedArtifactGenericLinkDescription(brand),
    images: [
      {
        url: SHARED_ARTIFACT_GENERIC_CARD_PATH,
        ...SHARED_ARTIFACT_LINK_PREVIEW_SIZE,
        type: 'image/png',
        alt: SHARED_ARTIFACT_GENERIC_TITLE,
      },
    ],
  });
  if (artifact === null) return generic;
  return { ...generic, title: readerTitle(artifact, brand) };
}

function readerTitle(
  artifact: AnySharedArtifact,
  brand: WebBrandRuntime,
): { absolute: string } {
  return { absolute: composeBrandTitle(artifact.title, brand) };
}
