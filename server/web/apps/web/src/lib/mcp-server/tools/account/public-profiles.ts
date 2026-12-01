import { z } from 'zod';
import { PROFILE_SOCIAL_PLATFORMS } from '@canopy/protocol/profile';
import type { UpdatePublicProfileRequest } from '@/lib/account-api-contracts';
import { defineTool } from '../../define-tool';
import { toolError } from '../../tool-errors';
import type {
  PublicProfileResponse,
  PublicProfileArtifactCard,
} from '@canopy/protocol/profile';
import type {
  ServerAuthorizedToolContext,
  ToolPrepareResult,
} from '../../types';
import type { UsernameAvailability } from '@/lib/profile/public-profile-settings-service';

const socialLinkSchema = z.strictObject({
  platform: z.enum(PROFILE_SOCIAL_PLATFORMS),
  url: z.string(),
});

const settingsSchema = z.strictObject({
  username: z.string().nullable(),
  enabled: z.boolean(),
  bio: z.string().nullable(),
  links: z.array(socialLinkSchema),
  showCost: z.boolean(),
  showHeatmap: z.boolean(),
});

const usernameAvailabilitySchema = z.discriminatedUnion('available', [
  z.strictObject({ available: z.literal(true) }),
  z.strictObject({
    available: z.literal(false),
    reason: z.enum(['invalid', 'reserved', 'taken']),
  }),
]);

const profileIdentitySchema = z.strictObject({
  username: z.string(),
  name: z.string(),
  image: z.string().nullable(),
  bio: z.string().nullable(),
  links: z.array(
    z.strictObject({
      label: z.string(),
      url: z.string(),
    }),
  ),
  joinedAtIso: z.string(),
});

const profileCardSchema = z.strictObject({
  key: z.string(),
  label: z.string(),
  value: z.number(),
  previousValue: z.number().nullable(),
  unit: z.enum(['currency', 'count', 'tokens']),
});

const publicArtifactBase = {
  id: z.string().uuid(),
  title: z.string(),
  publishedAt: z.string(),
};

const publicRunRollupSchema = z.strictObject({
  inputTokens: z.number(),
  outputTokens: z.number(),
  cacheReadInputTokens: z.number(),
  cacheCreationInputTokens: z.number(),
  totalCostUsd: z.number(),
  toolUseCount: z.number(),
  turnCount: z.number(),
  durationMs: z.number().optional(),
  provider: z.string(),
  model: z.string().optional(),
  status: z.string(),
});

const publicArtifactSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    ...publicArtifactBase,
    kind: z.literal('skill'),
    pinnedName: z.string(),
    pinnedDescription: z.string(),
    shareUrl: z.url(),
  }),
  z.strictObject({
    ...publicArtifactBase,
    kind: z.literal('run'),
    summary: z.string(),
    rollup: publicRunRollupSchema,
  }),
  z.strictObject({
    ...publicArtifactBase,
    kind: z.literal('plan'),
  }),
  z.strictObject({
    ...publicArtifactBase,
    kind: z.literal('pipeline'),
    description: z.string(),
  }),
]);

const publicProfileSchema = z.strictObject({
  identity: profileIdentitySchema,
  impactScore: z.number(),
  recentImpactScore: z.number(),
  weekImpactScore: z.number(),
  subscriptionLineup: z
    .strictObject({
      canopyTier: z.enum(['free', 'individual', 'business']),
      providers: z.array(
        z.strictObject({
          planLabel: z.string(),
          count: z.number(),
        }),
      ),
    })
    .nullable(),
  lifetimeCards: z.array(profileCardSchema),
  recentCards: z.array(profileCardSchema),
  weekCards: z.array(profileCardSchema),
  heatmap: z
    .array(
      z.strictObject({
        date: z.string(),
        count: z.number(),
      }),
    )
    .nullable(),
  artifacts: z.array(publicArtifactSchema),
  sharedItems: z.array(
    z.strictObject({
      kind: z.enum(['skill', 'pipeline']),
      name: z.string(),
      description: z.string(),
      shareUrl: z.url(),
      sharedAt: z.string(),
    }),
  ),
});

const publicProfileOutputSchema = z.strictObject({
  profile: publicProfileSchema,
});

function mapUsernameAvailability(
  outcome: UsernameAvailability,
): z.output<typeof usernameAvailabilitySchema> {
  if (outcome === 'available') {
    return { available: true };
  }
  if (outcome === 'taken') {
    return { available: false, reason: 'taken' };
  }
  if (outcome === 'reserved') {
    return { available: false, reason: 'reserved' };
  }
  return { available: false, reason: 'invalid' };
}

function safeDisplayName(name: string): string {
  return [
    ...name
      .normalize('NFKC')
      .replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
  ]
    .slice(0, 200)
    .join('');
}

async function preparePublicProfileUpdate(
  _input: {
    username?: string;
    enabled?: boolean;
    bio?: string | null;
    links?: {
      platform: (typeof PROFILE_SOCIAL_PLATFORMS)[number];
      url: string;
    }[];
    showCost?: boolean;
    showHeatmap?: boolean;
  },
  context: ServerAuthorizedToolContext,
): Promise<ToolPrepareResult> {
  const { prisma } = await import('@/lib/prisma');
  const user = await prisma.user.findUnique({
    where: { id: context.user.id },
    select: { name: true },
  });
  if (user === null) {
    return {
      ok: false,
      error: toolError('not_found', 'The current profile could not be found.'),
    };
  }

  const name = typeof user.name === 'string' ? safeDisplayName(user.name) : '';
  return {
    ok: true,
    resolvedTargets: [
      { resourceKind: 'user', displayName: name || 'your profile' },
    ],
  };
}

function projectPublicArtifact(
  artifact: PublicProfileArtifactCard,
  origin: string,
): z.output<typeof publicArtifactSchema> {
  if (artifact.kind === 'skill') {
    return {
      id: artifact.id,
      title: artifact.title,
      publishedAt: artifact.publishedAt,
      kind: artifact.kind,
      pinnedName: artifact.pinnedName,
      pinnedDescription: artifact.pinnedDescription,
      shareUrl: new URL(artifact.sharePath, origin).href,
    };
  }
  if (artifact.kind === 'run') {
    return {
      id: artifact.id,
      title: artifact.title,
      publishedAt: artifact.publishedAt,
      kind: artifact.kind,
      summary: artifact.summary,
      rollup: {
        inputTokens: artifact.rollup.inputTokens,
        outputTokens: artifact.rollup.outputTokens,
        cacheReadInputTokens: artifact.rollup.cacheReadInputTokens,
        cacheCreationInputTokens: artifact.rollup.cacheCreationInputTokens,
        totalCostUsd: artifact.rollup.totalCostUsd,
        toolUseCount: artifact.rollup.toolUseCount,
        turnCount: artifact.rollup.turnCount,
        ...(artifact.rollup.durationMs === undefined
          ? {}
          : { durationMs: artifact.rollup.durationMs }),
        provider: artifact.rollup.provider,
        ...(artifact.rollup.model === undefined
          ? {}
          : { model: artifact.rollup.model }),
        status: artifact.rollup.status,
      },
    };
  }
  if (artifact.kind === 'plan') {
    return {
      id: artifact.id,
      title: artifact.title,
      publishedAt: artifact.publishedAt,
      kind: artifact.kind,
    };
  }
  return {
    id: artifact.id,
    title: artifact.title,
    publishedAt: artifact.publishedAt,
    kind: artifact.kind,
    description: artifact.description,
  };
}

function projectPublicProfile(
  profile: PublicProfileResponse,
  origin: string,
): z.output<typeof publicProfileSchema> {
  return {
    identity: {
      username: profile.identity.username,
      name: profile.identity.name,
      image: profile.identity.image,
      bio: profile.identity.bio,
      links: profile.identity.links.map((link) => ({
        label: link.label,
        url: link.url,
      })),
      joinedAtIso: profile.identity.joinedAtIso,
    },
    impactScore: profile.impactScore,
    recentImpactScore: profile.recentImpactScore,
    weekImpactScore: profile.weekImpactScore,
    subscriptionLineup:
      profile.subscriptionLineup === null
        ? null
        : {
            canopyTier: profile.subscriptionLineup.canopyTier,
            providers: profile.subscriptionLineup.providers.map((provider) => ({
              planLabel: provider.planLabel,
              count: provider.count,
            })),
          },
    lifetimeCards: profile.lifetimeCards.map((card) => ({
      key: card.key,
      label: card.label,
      value: card.value,
      previousValue: card.previousValue,
      unit: card.unit,
    })),
    recentCards: profile.recentCards.map((card) => ({
      key: card.key,
      label: card.label,
      value: card.value,
      previousValue: card.previousValue,
      unit: card.unit,
    })),
    weekCards: profile.weekCards.map((card) => ({
      key: card.key,
      label: card.label,
      value: card.value,
      previousValue: card.previousValue,
      unit: card.unit,
    })),
    heatmap:
      profile.heatmap === null
        ? null
        : profile.heatmap.map((day) => ({ date: day.date, count: day.count })),
    artifacts: profile.artifacts.map((artifact) =>
      projectPublicArtifact(artifact, origin),
    ),
    sharedItems: profile.sharedItems.map((item) => ({
      kind: item.kind,
      name: item.name,
      description: item.description,
      shareUrl: new URL(item.sharePath, origin).href,
      sharedAt: item.sharedAt,
    })),
  };
}

/** Returns only the caller's public-profile settings and optional handle check. */
export const accountPublicProfileGet = defineTool({
  name: 'account_public_profile_get',
  server: 'account',
  title: 'Public profile settings',
  description:
    'Returns your public-profile settings and can check a candidate username for availability.',
  group: 'account',
  access: 'read',
  requiredScope: 'account:read',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'existing',
  featureGates: [],
  hostSupport: null,
  hostFeatureGates: null,
  requiredHostCapability: null,
  paging: null,
  confirmation: null,
  markers: {
    defaultOff: false,
    spendsCredits: false,
    sendsEmail: false,
    publicEffect: false,
    actsOnRemote: false,
  },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  idempotency: 'inherent',
  parityTestReference: {
    status: 'wired',
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/account/public-profiles.test.ts',
    testCase:
      'reads caller settings and checks candidate availability like the account routes',
  },
  shippingPreconditions: [],
  shippingSlice: 'S3',
  input: z.strictObject({ username: z.string().optional() }),
  output: z.strictObject({
    settings: settingsSchema.nullable(),
    usernameAvailability: usernameAvailabilitySchema.optional(),
  }),
  run: async (input, context) => {
    const { getPublicProfileSettings, checkUsernameAvailability } =
      await import('@/lib/profile/public-profile-settings-service');
    const settings = await getPublicProfileSettings(context.user.id);
    if (input.username === undefined) {
      return {
        ok: true,
        output: { settings },
        text: settings
          ? 'Your public profile settings are available.'
          : 'You do not have public-profile settings yet.',
      };
    }

    const outcome = await checkUsernameAvailability(
      input.username,
      context.user.id,
    );
    const usernameAvailability = mapUsernameAvailability(outcome);
    return {
      ok: true,
      output: { settings, usernameAvailability },
      text: usernameAvailability.available
        ? 'Your public profile settings are available, and the candidate username can be used.'
        : 'Your public profile settings are available, but the candidate username cannot be used.',
    };
  },
});

/** Updates the caller's opt-in public profile through its settings service. */
export const accountPublicProfileUpdate = defineTool({
  name: 'account_public_profile_update',
  server: 'account',
  title: 'Update public profile',
  description:
    'Updates your public-profile settings. This public-facing change is disabled until you explicitly enable the tool.',
  group: 'account',
  access: 'write',
  requiredScope: 'account:write',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'existing',
  featureGates: [],
  hostSupport: null,
  hostFeatureGates: null,
  requiredHostCapability: null,
  paging: null,
  confirmation: {
    class: 'profile',
    action: 'Update the public profile for {user}',
    effects: [
      'This changes your public-profile settings.',
      'When enabled, your public profile can be viewed by anyone who visits its page.',
      'Your selected biography, links, cost figures, and activity heatmap may be public.',
    ],
    targetResolvers: [],
  },
  markers: {
    defaultOff: true,
    spendsCredits: false,
    sendsEmail: false,
    publicEffect: true,
    actsOnRemote: false,
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  idempotency: 'inherent',
  parityTestReference: {
    status: 'wired',
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/account/public-profiles.test.ts',
    testCase:
      'matches PATCH success and validation/collision errors with safe profile confirmation',
  },
  shippingPreconditions: [],
  shippingSlice: 'S3',
  input: z
    .strictObject({
      username: z.string().optional(),
      enabled: z.boolean().optional(),
      bio: z.string().nullable().optional(),
      links: z.array(socialLinkSchema).optional(),
      showCost: z.boolean().optional(),
      showHeatmap: z.boolean().optional(),
    })
    .refine((patch) =>
      Object.values(patch).some((value) => value !== undefined),
    ),
  output: z.strictObject({ settings: settingsSchema }),
  prepare: preparePublicProfileUpdate,
  run: async (input, context) => {
    const {
      upsertPublicProfile,
      PublicProfileValidationError,
      UsernameTakenError,
    } = await import('@/lib/profile/public-profile-settings-service');
    const patch: UpdatePublicProfileRequest = {};
    if (input.username !== undefined) patch.username = input.username;
    if (input.enabled !== undefined) patch.enabled = input.enabled;
    if (input.bio !== undefined) patch.bio = input.bio;
    if (input.links !== undefined) patch.links = input.links;
    if (input.showCost !== undefined) patch.showCost = input.showCost;
    if (input.showHeatmap !== undefined) patch.showHeatmap = input.showHeatmap;

    try {
      const settings = await upsertPublicProfile(context.user.id, patch);
      return {
        ok: true,
        output: { settings },
        text: 'Your public-profile settings were updated.',
      };
    } catch (error) {
      if (error instanceof UsernameTakenError) {
        return {
          ok: false,
          error: toolError('already_exists', 'That username is already taken.'),
        };
      }
      if (error instanceof PublicProfileValidationError) {
        return {
          ok: false,
          error: toolError(
            'invalid_argument',
            'The public-profile update is invalid.',
          ),
        };
      }
      throw error;
    }
  },
});

/** Returns the public DTO for an enabled profile owned by an active user. */
export const publicProfileGet = defineTool({
  name: 'public_profile_get',
  server: 'account',
  title: 'Get public profile',
  description:
    'Returns the public profile for a username. Disabled or inactive profiles are reported as not found.',
  group: 'account',
  access: 'read',
  requiredScope: 'account:read',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'existing',
  featureGates: [],
  hostSupport: null,
  hostFeatureGates: null,
  requiredHostCapability: null,
  paging: null,
  confirmation: null,
  markers: {
    defaultOff: false,
    spendsCredits: false,
    sendsEmail: false,
    publicEffect: false,
    actsOnRemote: false,
  },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  idempotency: 'inherent',
  parityTestReference: {
    status: 'wired',
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/account/public-profiles.test.ts',
    testCase:
      'matches the public profile service for active owners and maps invalid, disabled, or inactive profiles to not_found',
  },
  shippingPreconditions: [],
  shippingSlice: 'S3',
  input: z.strictObject({ username: z.string() }),
  output: publicProfileOutputSchema,
  run: async (input, context) => {
    const { getPublicProfileResponse } =
      await import('@/lib/profile/public-profile-service');
    const profile = await getPublicProfileResponse(input.username);
    if (profile === null) {
      return {
        ok: false,
        error: toolError('not_found', 'This public profile was not found.'),
      };
    }
    return {
      ok: true,
      output: { profile: projectPublicProfile(profile, context.origin) },
      text: `Public profile for ${profile.identity.username}.`,
    };
  },
});
