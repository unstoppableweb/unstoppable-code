import { parseDigestPreferencesPatch } from '@canopy/protocol/digests';
import { z } from 'zod';
import { prisma } from '@/lib/prisma';
import { defineTool } from '../../define-tool';
import { toolError } from '../../tool-errors';
import type {
  ServerAuthorizedToolContext,
  ToolPrepareResult,
} from '../../types';
import {
  canonicalUuidSchema,
  digestSurfaceUnavailable,
  isDigestSurfaceEnabled,
  mapDigestPreferencesError,
  resolveDigestOrganization,
  safeDigestDisplayName,
} from './common';

const digestPreferencesSchema = z.strictObject({
  daily: z.boolean(),
  weekly: z.boolean(),
  monthly: z.boolean(),
  weeklyAnchorDay: z.number().int().min(1).max(7),
  monthlyAnchorDay: z.number().int().min(1).max(31),
});

const settingsGetInputSchema = z.strictObject({
  organizationId: canonicalUuidSchema.optional(),
});

const settingsUpdateInputSchema = z.strictObject({
  organizationId: settingsGetInputSchema.shape.organizationId,
  preferences: digestPreferencesSchema,
});

type SettingsGetInput = z.infer<typeof settingsGetInputSchema>;
type SettingsUpdateInput = z.infer<typeof settingsUpdateInputSchema>;
type DigestPreferences = z.infer<typeof digestPreferencesSchema>;

function projectPreferences(value: unknown): DigestPreferences | null {
  const parsed = digestPreferencesSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** Returns complete preferences for the caller or an explicitly selected org. */
export const digestsSettingsGet = defineTool({
  name: 'digests_settings_get',
  server: 'account',
  title: 'Get digest settings',
  description:
    'Returns your complete digest cadence and anchor settings, or settings for an explicitly selected organization you administer.',
  group: 'digests',
  access: 'read',
  requiredScope: 'digests:read',
  minOrganizationRole: null,
  lapsedOrganization: 'requires_teams',
  backingStatus: 'existing',
  featureGates: ['digests:preferences'],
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
  // No parity test exists for this tool yet, so the reference stays pending
  // rather than naming a test file that isn't there.
  parityTestReference: { status: 'pending', path: null, testCase: null },
  shippingPreconditions: [],
  shippingSlice: 'S3',
  input: settingsGetInputSchema,
  output: digestPreferencesSchema,
  run: async (
    input: SettingsGetInput,
    context: ServerAuthorizedToolContext,
  ): Promise<
    | { ok: true; output: DigestPreferences; text: string }
    | { ok: false; error: ReturnType<typeof toolError> }
  > => {
    const surface = input.organizationId
      ? 'org-digest-preferences'
      : 'digest-preferences';
    if (!(await isDigestSurfaceEnabled(surface))) {
      return { ok: false, error: digestSurfaceUnavailable() };
    }

    try {
      const preferencesService =
        await import('@/lib/digests/preferences-service');
      let preferences: unknown;
      if (input.organizationId === undefined) {
        preferences = await preferencesService.getUserDigestPreferences(
          context.user.id,
        );
      } else {
        const target = await resolveDigestOrganization(
          context,
          input.organizationId,
          'read',
          'ADMIN',
        );
        if (!target.ok) return target;
        preferences = await preferencesService.getOrgDigestPreferences(
          context.user.id,
          target.organization.externalId,
        );
      }
      const output = projectPreferences(preferences);
      if (output === null) {
        return {
          ok: false,
          error: toolError(
            'internal_error',
            'Digest preferences could not be safely projected.',
          ),
        };
      }
      return {
        ok: true,
        output,
        text: 'Digest settings were loaded.',
      };
    } catch (error) {
      return { ok: false, error: mapDigestPreferencesError(error) };
    }
  },
});

async function prepareDigestSettingsUpdate(
  input: SettingsUpdateInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolPrepareResult> {
  const surface = input.organizationId
    ? 'org-digest-preferences'
    : 'digest-preferences';
  if (!(await isDigestSurfaceEnabled(surface))) {
    return { ok: false, error: digestSurfaceUnavailable() };
  }
  if (input.organizationId !== undefined) {
    const target = await resolveDigestOrganization(
      context,
      input.organizationId,
      'write',
      'ADMIN',
    );
    if (!target.ok) return target;
    return {
      ok: true,
      resolvedTargets: [
        {
          resourceKind: 'organization',
          displayName: safeDigestDisplayName(target.organization.name),
        },
      ],
    };
  }

  const user = await prisma.user.findUnique({
    where: { id: context.user.id },
    select: { externalId: true, name: true },
  });
  if (user === null || user.externalId !== context.user.externalId) {
    return {
      ok: false,
      error: toolError('not_found', 'The current account could not be found.'),
    };
  }
  const displayName =
    typeof user.name === 'string' ? safeDigestDisplayName(user.name) : '';
  return {
    ok: true,
    resolvedTargets: [
      {
        resourceKind: 'user',
        displayName: displayName.length > 0 ? displayName : 'your account',
      },
    ],
  };
}

/** Replaces a complete digest preference object after confirmation. */
export const digestsSettingsUpdate = defineTool({
  name: 'digests_settings_update',
  server: 'account',
  title: 'Update digest settings',
  description:
    'Replaces the complete digest cadence and anchor settings for your account or an explicitly selected organization you administer. Digests are off unless a cadence is turned on, and each scheduled digest uses the account’s or organization’s AI Credits. Saving settings uses no credits.',
  group: 'digests',
  access: 'write',
  requiredScope: 'digests:write',
  minOrganizationRole: null,
  lapsedOrganization: 'requires_teams',
  backingStatus: 'existing',
  featureGates: ['digests:preferences'],
  hostSupport: null,
  hostFeatureGates: null,
  requiredHostCapability: null,
  paging: null,
  confirmation: {
    class: 'settings',
    // `prepare` returns either a user or organization resource name. The
    // confirmation formatter appends that authoritative target because this
    // descriptor intentionally has no single resource-kind placeholder.
    action: 'Change digest settings',
    effects: [
      'Replaces the selected account or organization digest cadence and schedule anchors.',
    ],
    targetResolvers: [
      {
        argument: 'organizationId',
        resourceKind: 'organization',
        resolution: 'server_authoritative',
      },
    ],
  },
  markers: {
    defaultOff: false,
    // Saving a preference charges nothing; the digests it schedules are
    // billed when they're generated (see the description).
    spendsCredits: false,
    sendsEmail: false,
    publicEffect: false,
    actsOnRemote: false,
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  idempotency: 'inherent',
  // No parity test exists for this tool yet, so the reference stays pending
  // rather than naming a test file that isn't there.
  parityTestReference: { status: 'pending', path: null, testCase: null },
  shippingPreconditions: [],
  shippingSlice: 'S3',
  input: settingsUpdateInputSchema,
  output: digestPreferencesSchema,
  prepare: prepareDigestSettingsUpdate,
  run: async (
    input: SettingsUpdateInput,
    context: ServerAuthorizedToolContext,
  ): Promise<
    | { ok: true; output: DigestPreferences; text: string }
    | { ok: false; error: ReturnType<typeof toolError> }
  > => {
    const surface = input.organizationId
      ? 'org-digest-preferences'
      : 'digest-preferences';
    if (!(await isDigestSurfaceEnabled(surface))) {
      return { ok: false, error: digestSurfaceUnavailable() };
    }
    const parsed = parseDigestPreferencesPatch(input.preferences);
    if (
      parsed === null ||
      parsed.weeklyAnchorDay === undefined ||
      parsed.monthlyAnchorDay === undefined
    ) {
      return {
        ok: false,
        error: toolError(
          'invalid_argument',
          'All digest cadence settings and schedule anchors are required.',
        ),
      };
    }

    try {
      const preferencesService =
        await import('@/lib/digests/preferences-service');
      let preferences: unknown;
      if (input.organizationId === undefined) {
        preferences = await preferencesService.updateUserDigestPreferences(
          context.user.id,
          parsed,
        );
      } else {
        const target = await resolveDigestOrganization(
          context,
          input.organizationId,
          'write',
          'ADMIN',
        );
        if (!target.ok) return target;
        preferences = await preferencesService.updateOrgDigestPreferences(
          context.user.id,
          target.organization.externalId,
          parsed,
        );
      }
      const output = projectPreferences(preferences);
      if (output === null) {
        return {
          ok: false,
          error: toolError(
            'internal_error',
            'Digest preferences could not be safely projected.',
          ),
        };
      }
      return {
        ok: true,
        output,
        text: 'Digest settings were updated.',
      };
    } catch (error) {
      return { ok: false, error: mapDigestPreferencesError(error) };
    }
  },
});
