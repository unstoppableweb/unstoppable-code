// ---------------------------------------------------------------------------
// Wire shapes for the /account "Published work" manager. They now live in
// `@canopy/protocol/settings` so the hosted settings table, desktop, and web
// share one definition; this module keeps the existing web import path.
// ---------------------------------------------------------------------------

export {
  PROFILE_ARTIFACT_PATH_KINDS,
  isProfileArtifactPathKind,
  ARTIFACT_SEARCH_LIMIT,
  MAX_FEATURED_ARTIFACTS,
  FEATURED_LIMIT_ERROR,
  type ProfileArtifactPathKind,
  type PublishableArtifactItem,
  type ListPublishableArtifactsResponse,
  type PublishedProfileArtifactItem,
  type ListPublishedProfileArtifactsResponse,
  type SearchPublishableArtifactsResponse,
} from '@canopy/protocol/settings/account-publishing';
