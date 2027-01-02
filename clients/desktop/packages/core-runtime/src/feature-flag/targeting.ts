import type { FeatureFlagTargetingContext } from '@canopy/protocol/canopy-core';

export interface FeatureFlagTargetingInput {
  readonly anonymousKey: string;
  readonly operatingSystem: string;
  readonly architecture: string;
  readonly appVersion: string;
  readonly github: {
    readonly id: string | null;
    readonly username: string | null;
    readonly email: string | null;
  };
  readonly claude: { readonly email: string | null };
  readonly codex: { readonly email: string | null };
  readonly canopy: {
    readonly userIds: readonly string[];
    readonly emails: readonly string[];
    readonly organizationIds: readonly string[];
    readonly teamIds: readonly string[];
  };
  readonly reduced?: boolean;
}

function sortUnique(values: readonly string[]): string[] {
  return Array.from(
    new Set(values.filter((value) => value.trim().length > 0)),
  ).sort();
}

function normalizeFeatureFlagEmail(value: string): string {
  return value.trim().toLowerCase();
}

type FeatureFlagIdentity = Omit<
  FeatureFlagTargetingContext,
  | 'kind'
  | 'operatingSystem'
  | 'architecture'
  | 'appVersion'
  | 'canopyOrganizationIds'
  | 'canopyTeamIds'
>;

function personFeatureFlagIdentity(
  input: FeatureFlagTargetingInput,
): FeatureFlagIdentity {
  const canopyUserIds = sortUnique(input.canopy.userIds);
  const canopyUserEmails = sortUnique(input.canopy.emails);
  const email = sortUnique(
    input.canopy.emails
      .map(normalizeFeatureFlagEmail)
      .filter((value) => value.length > 0),
  )[0];
  const key =
    canopyUserIds[0] ??
    input.github.id ??
    input.claude.email ??
    input.codex.email ??
    input.anonymousKey;
  return {
    key,
    anonymous: key === input.anonymousKey,
    ...(email !== undefined ? { email } : {}),
    githubUserId: input.github.id,
    githubUsername: input.github.username,
    githubEmail: input.github.email,
    claudeEmail: input.claude.email,
    codexEmail: input.codex.email,
    canopyUserIds,
    canopyUserEmails,
  };
}

export function buildFeatureFlagTargetingContext(
  input: FeatureFlagTargetingInput,
): FeatureFlagTargetingContext {
  return {
    kind: 'user',
    ...(input.reduced === true
      ? { key: input.anonymousKey, anonymous: true }
      : personFeatureFlagIdentity(input)),
    operatingSystem: input.operatingSystem,
    architecture: input.architecture,
    appVersion: input.appVersion,
    canopyOrganizationIds: sortUnique(input.canopy.organizationIds),
    canopyTeamIds: sortUnique(input.canopy.teamIds),
  };
}
