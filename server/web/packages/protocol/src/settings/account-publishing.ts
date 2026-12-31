export const PROFILE_ARTIFACT_PATH_KINDS = [
  'skills',
  'runs',
  'plans',
  'pipelines',
] as const;

export type ProfileArtifactPathKind =
  (typeof PROFILE_ARTIFACT_PATH_KINDS)[number];

export function isProfileArtifactPathKind(
  value: string,
): value is ProfileArtifactPathKind {
  const kinds: readonly string[] = PROFILE_ARTIFACT_PATH_KINDS;
  return kinds.includes(value);
}

export interface PublishableArtifactItem {
  id: string;
  title: string;
  updatedAt: string;
  published: boolean;
  publishedAt: string | null;
  publishedStale: boolean;
  sharePath?: string;
}

export interface ListPublishableArtifactsResponse {
  skills: PublishableArtifactItem[];
  runs: PublishableArtifactItem[];
  plans: PublishableArtifactItem[];
  pipelines: PublishableArtifactItem[];
}

export const ARTIFACT_SEARCH_LIMIT = 20;

export const MAX_FEATURED_ARTIFACTS = 24;

export const FEATURED_LIMIT_ERROR = `You can feature up to ${MAX_FEATURED_ARTIFACTS} items on your profile. Remove one to add another.`;

export interface PublishedProfileArtifactItem {
  kind: ProfileArtifactPathKind;
  id: string;
  title: string;
  publishedAt: string;
  publishedStale: boolean;
  sharePath?: string;
}

export interface ListPublishedProfileArtifactsResponse {
  items: PublishedProfileArtifactItem[];
}

export interface SearchPublishableArtifactsResponse {
  items: PublishableArtifactItem[];
}
