import type { MemberProfileLink } from '../team/index.js';
import type { TelemetryHeadlineCard } from '../telemetry/index.js';
import type { SharedRunRollup } from '../runs/index.js';

export type { MemberProfileLink } from '../team/index.js';
export type { TelemetryHeadlineCard } from '../telemetry/index.js';
export type { SharedRunRollup } from '../runs/index.js';

export const PUBLIC_USERNAME_MIN_LENGTH = 3;
export const PUBLIC_USERNAME_MAX_LENGTH = 40;

export const PUBLIC_USERNAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]*)$/;

export const PUBLIC_PROFILE_BIO_MAX_LENGTH = 512;
export const PUBLIC_PROFILE_MAX_LINKS = 5;

export type UsernameValidationError =
  | 'length'
  | 'charset'
  | 'hyphen'
  | 'reserved';

export type ValidatePublicUsernameResult =
  | { ok: true; username: string }
  | { ok: false; error: UsernameValidationError };

export const RESERVED_USERNAMES: ReadonlySet<string> = new Set([
  'api',
  'account',
  'admin',
  'administrator',
  'auth-complete',
  'brand',
  'checkout',
  'desktop-auth',
  'download',
  'favicon.ico',
  'icon.png',
  'invite',
  'login',
  'opengraph-image',
  'organization',
  'pending',
  'plans',
  'portal',
  'pricing',
  'privacy',
  'profile',
  'runs',
  's',
  'terms',
  'two-factor',
  '_next',
  'about',
  'assets',
  'badge',
  'blog',
  'docs',
  'help',
  'legal',
  'mail',
  'moderator',
  'official',
  'root',
  'security',
  'settings',
  'staff',
  'static',
  'status',
  'support',
  'team',
  'well-known',
  'www',
  'anthropic',
  'canopy',
  'claude',
  'ud',
  'unstoppable',
  'unstoppabledomains',
]);

export function validatePublicUsername(
  raw: string,
): ValidatePublicUsernameResult {
  const username = raw.trim().toLowerCase();
  if (
    username.length < PUBLIC_USERNAME_MIN_LENGTH ||
    username.length > PUBLIC_USERNAME_MAX_LENGTH
  ) {
    return { ok: false, error: 'length' };
  }
  if (!PUBLIC_USERNAME_PATTERN.test(username)) {
    return { ok: false, error: 'charset' };
  }
  if (username.endsWith('-') || username.includes('--')) {
    return { ok: false, error: 'hyphen' };
  }
  if (RESERVED_USERNAMES.has(username)) {
    return { ok: false, error: 'reserved' };
  }
  return { ok: true, username };
}

export const PROFILE_SOCIAL_PLATFORMS = [
  'x',
  'github',
  'linkedin',
  'youtube',
  'website',
] as const;

export type ProfileSocialPlatform = (typeof PROFILE_SOCIAL_PLATFORMS)[number];

export function isProfileSocialPlatform(
  value: string,
): value is ProfileSocialPlatform {
  const platforms: readonly string[] = PROFILE_SOCIAL_PLATFORMS;
  return platforms.includes(value);
}

export interface SocialLink {
  platform: ProfileSocialPlatform;
  url: string;
}

export type SocialLinkValidationError =
  | 'too-many'
  | 'unknown-platform'
  | 'duplicate-platform'
  | 'invalid-url'
  | 'not-https';

export type ValidateSocialLinksResult =
  | { ok: true; links: SocialLink[] }
  | { ok: false; error: SocialLinkValidationError };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function validateSocialLinks(value: unknown): ValidateSocialLinksResult {
  if (!Array.isArray(value)) {
    return { ok: false, error: 'invalid-url' };
  }
  if (value.length > PUBLIC_PROFILE_MAX_LINKS) {
    return { ok: false, error: 'too-many' };
  }
  const seen = new Set<ProfileSocialPlatform>();
  const links: SocialLink[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) {
      return { ok: false, error: 'invalid-url' };
    }
    const platform = entry.platform;
    const url = entry.url;
    if (typeof platform !== 'string' || !isProfileSocialPlatform(platform)) {
      return { ok: false, error: 'unknown-platform' };
    }
    if (seen.has(platform)) {
      return { ok: false, error: 'duplicate-platform' };
    }
    if (typeof url !== 'string') {
      return { ok: false, error: 'invalid-url' };
    }
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return { ok: false, error: 'invalid-url' };
    }
    if (parsed.protocol !== 'https:') {
      return { ok: false, error: 'not-https' };
    }
    seen.add(platform);
    links.push({ platform, url: parsed.toString() });
  }
  return { ok: true, links };
}

export interface PublicProfileHeatmapDay {
  date: string;
  count: number;
}

export interface PublicProfileIdentity {
  username: string;
  name: string;
  image: string | null;
  bio: string | null;
  links: ReadonlyArray<MemberProfileLink>;
  joinedAtIso: string;
}

export type CanopyPlanTier = 'free' | 'individual' | 'business';

export interface ProfileSubscriptionLine {
  planLabel: string;
  count: number;
}

export interface ProfileSubscriptionLineup {
  canopyTier: CanopyPlanTier;
  providers: ProfileSubscriptionLine[];
}

export type PublicArtifactKind = 'skill' | 'plan' | 'run' | 'pipeline';

export interface PublicArtifactBase {
  id: string;
  title: string;
  publishedAt: string;
}

export interface PublicSkillArtifactCard extends PublicArtifactBase {
  kind: 'skill';
  pinnedName: string;
  pinnedDescription: string;
  sharePath: string;
}

export interface PublicRunArtifactCard extends PublicArtifactBase {
  kind: 'run';
  summary: string;
  rollup: SharedRunRollup;
}

export interface PublicPlanArtifactCard extends PublicArtifactBase {
  kind: 'plan';
}

export interface PublicPipelineArtifactCard extends PublicArtifactBase {
  kind: 'pipeline';
  description: string;
}

export type PublicProfileArtifactCard =
  | PublicSkillArtifactCard
  | PublicRunArtifactCard
  | PublicPlanArtifactCard
  | PublicPipelineArtifactCard;

export interface PublicProfileSharedItem {
  kind: 'skill' | 'pipeline';
  name: string;
  description: string;
  sharePath: string;
  sharedAt: string;
}

export interface PublicProfileReusableSharedItem {
  kind:
    | 'skill'
    | 'pipeline'
    | 'automation'
    | 'agent'
    | 'collection'
    | 'plugin'
    | 'project-template';
  name: string;
  description: string;
  sharePath: string;
  sharedAt: string;
}

export interface PublicPlanArtifactDetail extends PublicPlanArtifactCard {
  content: string;
}

export interface PublicPipelineArtifactDetail extends PublicPipelineArtifactCard {
  rawPipeline: string;
}

export type PublicProfileArtifactDetail =
  | PublicRunArtifactCard
  | PublicPlanArtifactDetail
  | PublicPipelineArtifactDetail;

export interface PublicProfileResponse {
  identity: PublicProfileIdentity;
  impactScore: number;
  recentImpactScore: number;
  weekImpactScore: number;
  subscriptionLineup: ProfileSubscriptionLineup | null;
  lifetimeCards: TelemetryHeadlineCard[];
  recentCards: TelemetryHeadlineCard[];
  weekCards: TelemetryHeadlineCard[];
  heatmap: PublicProfileHeatmapDay[] | null;
  artifacts: PublicProfileArtifactCard[];
  sharedItems: PublicProfileSharedItem[];
}
