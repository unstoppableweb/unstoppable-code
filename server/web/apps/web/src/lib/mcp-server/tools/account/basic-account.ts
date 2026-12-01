import { z } from 'zod';
import {
  PROFILE_NAME_MAX_LENGTH,
  PROFILE_NAME_MIN_LENGTH,
} from '@/lib/account-api-contracts';
import { defineTool } from '../../define-tool';
import { toolError } from '../../tool-errors';
import type {
  ServerAuthorizedToolContext,
  ToolPrepareResult,
} from '../../types';

const profileUpdateInput = z
  .strictObject({
    name: z
      .string()
      .trim()
      .min(PROFILE_NAME_MIN_LENGTH)
      .max(PROFILE_NAME_MAX_LENGTH)
      .optional(),
    // Avatar creation remains on the moderated upload/commit path.
    image: z.null().optional(),
  })
  .superRefine((input, issueContext) => {
    if (input.name === undefined && input.image === undefined) {
      issueContext.addIssue({
        code: 'custom',
        message: 'At least one supported profile field is required.',
      });
    }
  });

const profileOutput = z.strictObject({
  name: z.string().max(PROFILE_NAME_MAX_LENGTH),
  image: z.string().nullable(),
});

const notificationSettingsOutput = z.strictObject({
  pushEnabled: z.boolean(),
});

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

async function prepareCurrentUser(
  context: ServerAuthorizedToolContext,
  fallbackName: string,
  notFoundMessage: string,
): Promise<ToolPrepareResult> {
  const { prisma } = await import('@/lib/prisma');
  const user = await prisma.user.findUnique({
    where: { id: context.user.id },
    select: { name: true },
  });
  if (user === null) {
    return {
      ok: false,
      error: toolError('not_found', notFoundMessage),
    };
  }

  const name = typeof user.name === 'string' ? safeDisplayName(user.name) : '';
  return {
    ok: true,
    resolvedTargets: [
      { resourceKind: 'user', displayName: name || fallbackName },
    ],
  };
}

/** Updates only the authenticated connection user's display name/avatar. */
export const accountProfileUpdate = defineTool({
  name: 'account_profile_update',
  server: 'account',
  title: 'Change your display name',
  description:
    'Updates your display name and can clear your avatar. Avatar uploads are not supported by this tool.',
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
    action: 'Update the profile for {user}',
    effects: [
      'Changes your display name and removes its organization-specific overrides.',
      'Clears your avatar when requested.',
    ],
    targetResolvers: [],
  },
  markers: {
    defaultOff: false,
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
  parityTestReference: {
    status: 'wired',
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/account/basic-account.test.ts',
    testCase:
      'matches the account profile PATCH route for a connection-bound self-update',
  },
  shippingPreconditions: [],
  shippingSlice: 'S3',
  input: profileUpdateInput,
  output: profileOutput,
  prepare: (_input, context) =>
    prepareCurrentUser(
      context,
      'your profile',
      'The current profile could not be found.',
    ),
  run: async (input, context) => {
    const { updateUserProfile } = await import('@/lib/account/profile-service');
    const updated = await updateUserProfile({
      userId: context.user.id,
      data: input,
      // The profile service falls back to the explicit connection user ID
      // when no browser session is present.
      headers: new Headers(),
    });
    return {
      ok: true,
      output: { name: updated.name, image: updated.image },
      text: 'Your account profile was updated.',
    };
  },
});

/** Returns the authenticated connection user's push-notification preference. */
export const accountNotificationSettingsGet = defineTool({
  name: 'account_notification_settings_get',
  server: 'account',
  title: 'See your notification settings',
  description:
    'Returns whether push notifications are enabled for your account.',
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
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/account/basic-account.test.ts',
    testCase:
      'matches the notification-preferences service default for the connection user',
  },
  shippingPreconditions: [],
  shippingSlice: 'S3',
  input: z.strictObject({}),
  output: notificationSettingsOutput,
  run: async (_input, context) => {
    const { getNotificationPreferences } =
      await import('@/lib/account/notification-preferences-service');
    const preferences = await getNotificationPreferences({
      id: context.user.id,
    });
    return {
      ok: true,
      output: { pushEnabled: preferences.pushEnabled },
      text: `Push notifications are ${preferences.pushEnabled ? 'enabled' : 'disabled'}.`,
    };
  },
});

/** Sets the authenticated connection user's push-notification preference. */
export const accountNotificationSettingsUpdate = defineTool({
  name: 'account_notification_settings_update',
  server: 'account',
  title: 'Change your notification settings',
  description: 'Enables or disables push notifications for your account.',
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
    class: 'settings',
    action: 'Change notification settings for {user}',
    effects: [
      'Changes whether push notifications are enabled for your account.',
    ],
    targetResolvers: [],
  },
  markers: {
    defaultOff: false,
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
  parityTestReference: {
    status: 'wired',
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/account/basic-account.test.ts',
    testCase:
      'matches the notification-preferences update service for the connection user',
  },
  shippingPreconditions: [],
  shippingSlice: 'S3',
  input: z.strictObject({ pushEnabled: z.boolean() }),
  output: notificationSettingsOutput,
  prepare: (_input, context) =>
    prepareCurrentUser(
      context,
      'your account',
      'The current account could not be found.',
    ),
  run: async (input, context) => {
    const { updateNotificationPreferences } =
      await import('@/lib/account/notification-preferences-service');
    const preferences = await updateNotificationPreferences(
      { id: context.user.id },
      input,
    );
    return {
      ok: true,
      output: { pushEnabled: preferences.pushEnabled },
      text: `Push notifications are ${preferences.pushEnabled ? 'enabled' : 'disabled'}.`,
    };
  },
});
