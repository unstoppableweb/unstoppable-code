import { createHash } from 'node:crypto';
import type { Metadata } from 'next';
import type { WebBrandRuntime } from '@canopy/protocol/brand';
import type { SharedArtifact } from '@canopy/protocol/canopy-core';
import { sharedArtifactSharePath } from '@canopy/protocol/shared-artifacts';
import { buildBrandMetadata, composeBrandTitle } from '@/lib/metadata';
import { SHARED_ARTIFACT_GENERIC_TITLE } from './link-preview-title';

/**
 * The share page's title and link preview (unfurl). Two audiences see them:
 *
 * - The reader's tab title (`<title>`) names the artifact for anyone who can
 *   read it, since only they see their own tab.
 * - The unfurl tags (OpenGraph and Twitter title, description and image) are
 *   shown to everyone in the conversation a link is pasted into, so they
 *   carry the artifact only when its public link is in effect: then anyone
 *   with the link can open it, and unfurlers (which fetch signed out) read
 *   no more than any of them could. Otherwise they stay generic and match a
 *   missing artifact's, so an unfurl is never an existence oracle.
 */

export const SHARED_ARTIFACT_LINK_PREVIEW_SIZE = {
  width: 1200,
  height: 630,
} as const;

/**
 * `public.enabled && publicSharingAllowed && takedown === null`, from the
 * DTO this reader got. A signed-out read also needs the publisher's account
 * to be active, which the DTO doesn't carry. So a signed-in reader of a
 * public artifact whose publisher is inactive can get named tags, and a card
 * URL that answers 404. Only that reader's own HTML carries them: unfurlers
 * read signed out, get no artifact, and so get the generic tags.
 */
export function isSharedArtifactEffectivelyPublic(
  artifact: SharedArtifact,
): boolean {
  return (
    artifact.public.enabled &&
    artifact.publicSharingAllowed &&
    artifact.takedown === null
  );
}

/** What kind of thing the link opens, as a noun phrase. */
export function sharedArtifactKindPhrase(artifact: SharedArtifact): string {
  switch (artifact.kind) {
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

/** The unfurl description of a public artifact. */
export function sharedArtifactLinkDescription(
  artifact: SharedArtifact,
  brand: WebBrandRuntime,
): string {
  return `${sharedArtifactKindPhrase(artifact)} shared on ${brand.web.title}`;
}

/** The unfurl description when the artifact isn't public, or isn't there. */
export function sharedArtifactGenericLinkDescription(
  brand: WebBrandRuntime,
): string {
  return `Shared on ${brand.web.title}. Sign in to view it.`;
}

/**
 * Changes whenever the public card's content does (title, kind, poster, page
 * count), so an unfurler's cached image is refetched after a republish.
 */
export function sharedArtifactCardVersion(artifact: SharedArtifact): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        artifact.title,
        artifact.kind,
        artifact.latestRevision.poster?.sha256 ?? null,
        artifact.latestRevision.pageCount ?? null,
      ]),
    )
    .digest('hex')
    .slice(0, 16);
}

/** The public card, `GET /api/v1/shared-artifacts/<id>/card`. */
export function sharedArtifactCardPath(artifact: SharedArtifact): string {
  return `/api/v1/shared-artifacts/${artifact.id}/card?v=${sharedArtifactCardVersion(artifact)}`;
}

/** The generic card, `GET /api/v1/shared-artifacts/card`. */
export const SHARED_ARTIFACT_GENERIC_CARD_PATH =
  '/api/v1/shared-artifacts/card';

/**
 * The share page's metadata for this reader. `artifact` is the page's own
 * server read for the request's viewer, or null when there is none (not
 * found, not readable, rate limited or failed). Never indexed or followed:
 * a public link is for whoever holds it, not for search.
 */
export function buildSharedArtifactPageMetadata({
  brand,
  origin,
  artifact,
}: {
  readonly brand: WebBrandRuntime;
  readonly origin: URL;
  readonly artifact: SharedArtifact | null;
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
  // No `url`: the OpenGraph URL stays the site root, never carrying the id.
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
  // A reader who isn't seeing a public link: their own tab names the
  // artifact, and only the unfurl tags stay generic. Unfurlers prefer
  // `og:title` to `<title>`, so a preview fetched with the reader's cookies
  // still shows nothing of it.
  return { ...generic, title: readerTitle(artifact, brand) };
}

/**
 * The tab title, composed here rather than by the root `%s · <brand>`
 * template: a user's title goes in verbatim (the template fills `%s` with
 * `String.replace`, which would expand `$&`), with a trailing brand suffix
 * collapsed, exactly as the viewer's own setter composes it.
 */
function readerTitle(
  artifact: SharedArtifact,
  brand: WebBrandRuntime,
): { absolute: string } {
  return { absolute: composeBrandTitle(artifact.title, brand) };
}
